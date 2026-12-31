// Live crypto perpetuals daemon for predicted-perps-week-01 (Node 22+, stdlib only).
// v5.0 Multi-Wave Ratcheted-Floor Compounding: Confirmed-Cash Wave Banking + Cluster Hygiene + 23:25Z Pre-Close Flatten.
//
// Usage:
//   Dry run (0 orders sent): node src/bot.mjs --dry-run
//   Live single cycle:       RACE_COMMIT8=<8hex> CT_API_KEY=... node src/bot.mjs --once
//   Live daemon:             RACE_COMMIT8=<8hex> CT_API_KEY=... node src/bot.mjs

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchJsonWithTimeout, fetchMarketSnapshots, MAX_ACTIVE_PERPS, PERP_SYMBOL_RE } from './hyperliquid-feeds.mjs';
import { rankSignalsCrossSectionally, scorePerpSnapshot } from './signals.mjs';
import {
  createInitialState,
  floorToIncrement,
  formatQty,
  isProtectedBindOrder,
  isValidRaceCommit8,
  planRebalanceOrders,
  RISK_DEFAULTS,
  updateDailySplitState,
} from './risk.mjs';

const DEFAULT_API_URL = 'https://api.predicted.gg';
const DEFAULT_POLL_SEC = 60;
const DRY_RUN_PLACEHOLDER_COMMIT8 = '00000000';

export function loadBotState(stateFile, equity, nowMs = Date.now()) {
  if (!stateFile) {
    return createInitialState(equity, nowMs);
  }
  const candidates = [stateFile, `${stateFile}.bak`];
  let sawExistingFile = false;
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    sawExistingFile = true;
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (typeof parsed === 'object' && parsed !== null) {
        const legacyNormalizedMode = parsed.dayMode
          ?? (parsed.dayHalted ? 'HARD_DAILY_LOCK' : 'ACTIVE_WAVE');
        return {
          ...createInitialState(equity, nowMs),
          ...parsed,
          dayMode: legacyNormalizedMode,
          seq: Math.max(Number(parsed.seq ?? 0), Math.floor(nowMs / 1000)),
        };
      }
    } catch (err) {
      console.warn(`[${new Date(nowMs).toISOString()}] state parse warning (${candidate}): ${err.message}`);
    }
  }
  if (sawExistingFile) {
    // Existing state file and backup were both unreadable: fail closed into defensive HARD_FLATTEN rather than silently rebasing!
    console.error(`[${new Date(nowMs).toISOString()}] corrupt state files; latching defensive HARD_FLATTEN for current UTC split`);
    return {
      ...createInitialState(equity, nowMs),
      dayMode: 'HARD_FLATTEN',
      dayHalted: true,
      dayHaltReason: 'corrupt_state_fail_closed',
      cashConfirmed: false,
    };
  }
  return createInitialState(equity, nowMs);
}

export function saveBotState(stateFile, state) {
  if (!stateFile) return;
  const dir = dirname(stateFile);
  mkdirSync(dir, { recursive: true });
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  const tmpPath = `${stateFile}.tmp`;
  writeFileSync(tmpPath, serialized, 'utf8');
  if (existsSync(stateFile)) {
    try {
      writeFileSync(`${stateFile}.bak`, readFileSync(stateFile));
    } catch {
      // Ignore non-fatal backup error
    }
  }
  renameSync(tmpPath, stateFile);
}

function apiUrl(baseUrl, path) {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

export async function fetchAccountAndPositions(baseUrl, apiKey) {
  const headers = { authorization: `Bearer ${apiKey}` };
  let ordersReadOk = true;
  const [account, posList, fillsPage, openOrdersPage] = await Promise.all([
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/account'), { headers }, 20_000),
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/positions'), { headers }, 20_000),
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/fills?limit=200'), { headers }, 20_000).catch(() => ({ items: [] })),
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/orders?status=open'), { headers }, 20_000).catch((err) => {
      ordersReadOk = false;
      console.warn(`[${new Date().toISOString()}] open-orders read failed (blocking opens / unconfirmed cash): ${err.message}`);
      return { items: [] };
    }),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!(equity > 0) || !Number.isFinite(equity)) {
    throw new Error(`Invalid account equity: ${String(account.equity)}`);
  }
  const positionsBySymbol = new Map();
  for (const item of posList.items ?? []) {
    const symbol = String(item.symbol ?? '');
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const rawQtyStr = String(item.qty ?? '0').trim();
    const qty = Number(rawQtyStr);
    if (!(Math.abs(qty) > 0)) continue;
    positionsBySymbol.set(symbol, {
      symbol,
      qty,
      absQtyText: rawQtyStr.replace(/^-/, ''),
      avgCost: Number(item.avg_cost ?? 0),
      markPrice: Number(item.mark_price ?? 0),
      unrealizedPnl: Number(item.unrealized_pnl ?? 0),
      unsettledAccrual: Number(item.unsettled_accrual ?? 0),
    });
  }
  const livePerpFills = (fillsPage.items ?? []).filter((f) => PERP_SYMBOL_RE.test(String(f.symbol ?? ''))).length;
  const openPerpOrders = (openOrdersPage.items ?? []).filter((o) => !isProtectedBindOrder(o) && PERP_SYMBOL_RE.test(String(o.symbol ?? '')));
  return { account, equity, positionsBySymbol, livePerpFills, openPerpOrders, ordersReadOk };
}

export function buildVolumeCapRetryOrder(entry, errBodyJson, commit8, nextSeq, cfg = RISK_DEFAULTS) {
  const details = errBodyJson?.details ?? errBodyJson?.error?.details ?? null;
  const reason = details?.reason ?? errBodyJson?.reason ?? '';
  const origQty = Number(entry?.request?.qty ?? 0);
  const origLimit = Number(entry?.request?.limit_price ?? 0);
  const nearest = Array.isArray(details?.nearest_prices) ? details.nearest_prices : null;

  if (reason === 'price_increment' && nearest && nearest.length > 0 && entry.request.type === 'limit' && origLimit > 0) {
    // Only accept a nearest tick that stays strictly INSIDE the original entry collar!
    const validTicks = nearest
      .map((p) => ({ str: String(p), num: Number(p) }))
      .filter((p) => p.num > 0 && (entry.request.side === 'buy' ? p.num <= origLimit + 1e-12 : p.num >= origLimit - 1e-12));
    if (validTicks.length === 0) return null;
    validTicks.sort((a, b) => a.num - b.num);
    const chosenPrice = entry.request.side === 'buy'
      ? validTicks[validTicks.length - 1].str
      : validTicks[0].str;
    return {
      ...entry.request,
      client_order_id: `mf1.${commit8}.${nextSeq}`,
      limit_price: chosenPrice,
    };
  }

  const maxQty = Number(details?.max_qty ?? 0);
  if (reason !== 'volume_cap' && !(maxQty > 0)) return null;
  if (!(maxQty > 0) || !(origQty > 0)) return null;
  const meta = entry.meta ?? {};
  const inc = meta.qtyIncrement ?? 0.0001;
  const dec = meta.qtyDecimals ?? 4;
  const minQty = meta.minQty ?? inc;
  const markPx = meta.markPx ?? 0;
  const mult = meta.multiplier ?? 1;
  // Never enlarge original order intent when downsizing for volume_cap!
  const cappedTargetQty = Math.min(origQty, maxQty * (cfg.volumeCapRetryFactor ?? 0.88));
  const scaledQty = floorToIncrement(cappedTargetQty, inc, dec);
  if (scaledQty < minQty || scaledQty > origQty + 1e-12) return null;
  if (markPx > 0 && scaledQty * markPx * mult < cfg.minOrderUsd) return null;
  return {
    ...entry.request,
    client_order_id: `mf1.${commit8}.${nextSeq}`,
    qty: formatQty(scaledQty, dec),
  };
}

export function parseArgs(argv) {
  const flags = {
    dryRun: argv.includes('--dry-run'),
    once: argv.includes('--once') || process.env.ONCE === '1',
  };
  return flags;
}

export function resolveApiKey(dryRun) {
  const fromEnv = process.env.CT_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  if (dryRun) {
    const vaultPath = process.env.PREDICTED_VAULT_FILE?.trim();
    if (vaultPath && existsSync(vaultPath)) {
      const parsed = JSON.parse(readFileSync(vaultPath, 'utf8'));
      if (parsed?.api_key) return String(parsed.api_key).trim();
    }
  }
  throw new Error('Missing CT_API_KEY environment variable');
}

export async function runCycle(cfg, runtimeState) {
  const nowMs = cfg.nowFn ? cfg.nowFn() : Date.now();
  const { account, equity, positionsBySymbol, livePerpFills, openPerpOrders, ordersReadOk } = await fetchAccountAndPositions(cfg.baseUrl, cfg.apiKey);
  const buyingPower = Number(account.buying_power);
  const hasValidBuyingPower = Number.isFinite(buyingPower) && buyingPower >= 0;

  const syncedState = {
    ...runtimeState,
    raceFillsEstimate: Math.max(Number(runtimeState.raceFillsEstimate ?? 0), livePerpFills),
  };

  // Pre-cancel check: cash is confirmed ONLY when ordersReadOk === true, 0 open perp positions, and 0 open non-bind perp orders.
  const initialCashConfirmed = ordersReadOk && positionsBySymbol.size === 0 && openPerpOrders.length === 0;
  let split = updateDailySplitState(syncedState, equity, nowMs, initialCashConfirmed);
  let state = split.state;

  // Cancel stale (>75s) or flatten-mode resting perp orders (TRIPLE-LOCKED against touching mf1: bind order or BTC-USD).
  const activeWorkingSymbols = new Set();
  const remainingWorkingOrders = [];
  if (openPerpOrders.length > 0) {
    for (const ord of openPerpOrders) {
      if (isProtectedBindOrder(ord)) continue;
      const acceptedAtMs = Date.parse(String(ord.accepted_at ?? ''));
      const ageMs = Number.isFinite(acceptedAtMs) ? nowMs - acceptedAtMs : 999_999;
      if (!cfg.dryRun && (split.mustFlattenAll || split.entriesFrozen || ageMs >= 75_000)) {
        let cancelOk = false;
        try {
          await fetchJsonWithTimeout(apiUrl(cfg.baseUrl, `/v1/orders/${encodeURIComponent(ord.id)}`), {
            method: 'DELETE',
            headers: { authorization: `Bearer ${cfg.apiKey}` },
          }, 15_000);
          cancelOk = true;
        } catch (cancelErr) {
          console.warn(`  cancel warning order=${ord.id} sym=${ord.symbol}: ${cancelErr.message}`);
        }
        // An async cancel request (202) still leaves order unresolved until next cycle confirms openPerpOrders === 0!
        if (!cancelOk || split.mustFlattenAll) {
          remainingWorkingOrders.push(ord);
          activeWorkingSymbols.add(String(ord.symbol ?? ''));
        }
      } else {
        remainingWorkingOrders.push(ord);
        activeWorkingSymbols.add(String(ord.symbol ?? ''));
      }
    }
  }

  // Keep flattening independent of candle/Hyperliquid outage: if Hyperliquid fails during flatten, close directly from positions!
  const heldSymbols = new Set([...positionsBySymbol.keys(), ...activeWorkingSymbols]);
  let snapshots = [];
  try {
    snapshots = await fetchMarketSnapshots(cfg.baseUrl, cfg.apiKey, cfg.symbolFilter, cfg.maxPerps, heldSymbols);
  } catch (feedErr) {
    console.warn(`[${new Date(nowMs).toISOString()}] market feed warning (continuing position risk/flatten path): ${feedErr.message}`);
    snapshots = [];
  }

  const currentSides = new Map();
  for (const [sym, pos] of positionsBySymbol.entries()) {
    currentSides.set(sym, Math.sign(pos.qty));
  }
  const waveIdx = Number(state.waveIndex ?? 1);
  const rawSignals = snapshots.map((snap) => scorePerpSnapshot(snap, currentSides.get(snap.symbol) ?? 0, undefined, waveIdx));
  const signals = rankSignalsCrossSectionally(rawSignals, currentSides, undefined, waveIdx);

  const plan = planRebalanceOrders({
    snapshots,
    signals,
    positionsBySymbol,
    pendingSymbols: activeWorkingSymbols,
    pendingOpenOrders: remainingWorkingOrders,
    ordersReadOk: ordersReadOk && hasValidBuyingPower,
    equity,
    state,
    commit8: cfg.commit8,
    nowMs,
  });

  state = {
    ...state,
    seq: plan.seq,
    cooldowns: plan.cooldowns,
    flipLocks: plan.flipLocks,
    paceLastAt: plan.paceLastAt,
    entryPrices: plan.entryPrices,
  };

  let grossOpenUsd = 0;
  let netOpenUsd = 0;
  for (const pos of positionsBySymbol.values()) {
    const signedUsd = pos.qty * (pos.markPrice || pos.avgCost || 0);
    grossOpenUsd += Math.abs(signedUsd);
    netOpenUsd += signedUsd;
  }

  const floorText = `${(split.ratchetedDailyFloorPct * 100).toFixed(2)}%`;
  console.log(
    `[${new Date(nowMs).toISOString()}] equity=$${equity.toFixed(2)} dayRet=${(split.dayReturnPct * 100).toFixed(3)}% ` +
    `peak=${(split.peakReturnPct * 100).toFixed(3)}% mode=${split.dayMode}(w${split.waveIndex}) floor=${floorText} ` +
    `capLev=${(plan.activeGrossCapLev ?? 0).toFixed(2)}x openPerps=${positionsBySymbol.size} ` +
    `grossLev=${(grossOpenUsd / equity).toFixed(3)}x netDelta=${(netOpenUsd / equity).toFixed(3)}x ` +
    `fillsEst=${state.raceFillsEstimate} signals=${signals.length} plannedOrders=${plan.orders.length}${cfg.dryRun ? ' [DRY-RUN]' : ''}`,
  );

  for (const sig of signals) {
    const sideLabel = sig.holdExisting
      ? `HOLD(${sig.desiredSide > 0 ? 'L' : 'S'})`
      : (sig.desiredSide > 0 ? 'LONG' : sig.desiredSide < 0 ? 'SHORT' : (sig.paceEligible ? 'PACE' : 'FLAT'));
    console.log(
      `  sig ${sig.symbol.padEnd(22)} px=${sig.markPx.toFixed(4)} fund=${(sig.funding * 100).toFixed(4)}%/h ` +
      `eff=${(sig.efficiencyRatio ?? 0).toFixed(2)} vol=${(sig.realizedVol * 100).toFixed(2)}% rsi=${sig.rsi.toFixed(1)} ` +
      `score=${sig.score.toFixed(3)} side=${sideLabel} (${sig.reason})`,
    );
  }

  const results = [];
  const bpBufferUsd = equity * (RISK_DEFAULTS.buyingPowerBufferFrac ?? 0.12);
  let remainingBp = hasValidBuyingPower ? buyingPower : 0;
  for (const entry of plan.orders) {
    let req = entry.request;
    let estUsd = entry.estNotionalUsd;
    if (isProtectedBindOrder(req)) {
      console.warn(`  BLOCKED protected bind/non-perp order: ${req.symbol} ${req.client_order_id}`);
      continue;
    }
    if (entry.priority === 'open') {
      const usableBp = Math.max(0, remainingBp - bpBufferUsd);
      if (usableBp < RISK_DEFAULTS.minOrderUsd) {
        console.warn(`  SKIPPED open order (preserving 12% buying-power buffer, remBp=$${remainingBp.toFixed(0)}): ${req.symbol}`);
        continue;
      }
      if (estUsd > usableBp) {
        const meta = entry.meta ?? {};
        const worstPx = Math.max(Number(meta.markPx ?? 0), Number(req.limit_price ?? 0)) * Number(meta.multiplier ?? 1);
        const inc = meta.qtyIncrement ?? 0.0001;
        const dec = meta.qtyDecimals ?? 4;
        const minQty = meta.minQty ?? inc;
        if (worstPx > 0) {
          const fitQty = floorToIncrement(usableBp / worstPx, inc, dec);
          if (fitQty < minQty || fitQty * worstPx < RISK_DEFAULTS.minOrderUsd) continue;
          req = { ...req, qty: formatQty(fitQty, dec) };
          estUsd = fitQty * worstPx;
        }
      }
    }
    if (cfg.dryRun) {
      const pxDesc = req.limit_price ? `@<=${req.limit_price}` : '@mkt';
      console.log(`  [DRY-RUN] would ${req.side} ${req.qty} ${req.symbol} ${pxDesc} (~$${estUsd.toFixed(2)}) tag=${req.client_order_id} (${entry.reason})`);
      if (entry.priority === 'open') remainingBp -= estUsd;
      results.push({ dryRun: true, ...entry, request: req, estNotionalUsd: estUsd });
      continue;
    }
    // Persist monotonic sequence before outbound POST so crashes never reuse client_order_id!
    if (cfg.stateFile) saveBotState(cfg.stateFile, state);
    try {
      const accepted = await fetchJsonWithTimeout(apiUrl(cfg.baseUrl, '/v1/orders'), {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(req),
      }, 25_000);
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      const status = accepted.order?.status ?? 'accepted';
      // Reserve buying power on open; NEVER credit buying power on unconfirmed close acceptance!
      if (entry.priority === 'open') remainingBp = Math.max(0, remainingBp - estUsd);
      if (status === 'filled' || status === 'partially_filled') {
        state.raceFillsEstimate = Number(state.raceFillsEstimate ?? 0) + 1;
      }
      console.log(`  sent ${req.side} ${req.qty} ${req.symbol} id=${req.client_order_id} order=${orderId} status=${status} (${entry.reason})`);
      results.push({ accepted: true, orderId, status, ...entry, request: req, estNotionalUsd: estUsd });
    } catch (err) {
      if (err.status === 422 && err.bodyJson) {
        state.seq = Number(state.seq ?? Math.floor(nowMs / 1000)) + 1;
        if (cfg.stateFile) saveBotState(cfg.stateFile, state);
        const retrySource = { ...entry, request: req };
        const retryReq = buildVolumeCapRetryOrder(retrySource, err.bodyJson, cfg.commit8, state.seq);
        if (retryReq) {
          try {
            const retried = await fetchJsonWithTimeout(apiUrl(cfg.baseUrl, '/v1/orders'), {
              method: 'POST',
              headers: { authorization: `Bearer ${cfg.apiKey}` },
              body: JSON.stringify(retryReq),
            }, 25_000);
            const rOrderId = retried.receipt?.order_id ?? retried.order?.id ?? '';
            const rStatus = retried.order?.status ?? 'accepted';
            const meta = entry.meta ?? {};
            const retryWorstPx = Math.max(Number(meta.markPx ?? 0), Number(retryReq.limit_price ?? 0)) * Number(meta.multiplier ?? 1);
            const retryEstUsd = Number(retryReq.qty) * retryWorstPx;
            if (entry.priority === 'open') remainingBp = Math.max(0, remainingBp - retryEstUsd);
            if (rStatus === 'filled' || rStatus === 'partially_filled') {
              state.raceFillsEstimate = Number(state.raceFillsEstimate ?? 0) + 1;
            }
            console.log(`  volume_cap retry sent ${retryReq.side} ${retryReq.qty} ${retryReq.symbol} id=${retryReq.client_order_id} order=${rOrderId} status=${rStatus}`);
            results.push({ accepted: true, retried: true, orderId: rOrderId, status: rStatus, ...entry, request: retryReq, estNotionalUsd: retryEstUsd });
            continue;
          } catch (retryErr) {
            console.error(`  volume_cap retry refused ${req.symbol}: ${retryErr.message}`);
          }
        }
      }
      console.error(`  order refused ${req.symbol} id=${req.client_order_id}: ${err.message}`);
      results.push({ accepted: false, error: err.message, ...entry });
    }
  }

  if (!cfg.dryRun && cfg.stateFile) {
    saveBotState(cfg.stateFile, state);
  }
  return { state, split, signals, plan, results };
}

async function main() {
  const { dryRun, once } = parseArgs(process.argv.slice(2));
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || DEFAULT_API_URL;
  const apiKey = resolveApiKey(dryRun);
  const rawCommit8 = process.env.RACE_COMMIT8?.trim().toLowerCase() ?? '';
  if (!dryRun && !isValidRaceCommit8(rawCommit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 lowercase hex characters before live trading');
  }
  const commit8 = dryRun ? (isValidRaceCommit8(rawCommit8) ? rawCommit8 : DRY_RUN_PLACEHOLDER_COMMIT8) : rawCommit8;
  const pollSec = Math.max(15, Number(process.env.POLL_INTERVAL_SEC) || DEFAULT_POLL_SEC);
  const maxPerps = Math.max(1, Math.min(20, Number(process.env.MAX_ACTIVE_PERPS) || MAX_ACTIVE_PERPS));
  const symbolRaw = process.env.TRADE_SYMBOLS?.trim() ?? '';
  const symbolFilter = symbolRaw
    ? new Set(symbolRaw.split(',').map((s) => s.trim()).filter((s) => PERP_SYMBOL_RE.test(s)))
    : null;
  const stateFile = process.env.BOT_STATE_FILE?.trim() || '';

  const initEquity = 100_000;
  let state = dryRun ? createInitialState(initEquity) : loadBotState(stateFile, initEquity);
  const cfg = { baseUrl, apiKey, commit8, dryRun, pollSec, maxPerps, symbolFilter, stateFile };

  console.log(
    `Starting Aegis Sniper Perps v5.0 daemon (mode=${dryRun ? 'dry-run' : 'live'}, commit8=${commit8}, ` +
    `pollSec=${pollSec}, maxPerps=${maxPerps}, once=${once || dryRun})`,
  );

  let backoffSec = 0;
  while (true) {
    try {
      const outcome = await runCycle(cfg, state);
      state = outcome.state;
      backoffSec = 0;
    } catch (err) {
      backoffSec = Math.min(180, backoffSec === 0 ? 10 : backoffSec * 2);
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message} (retry in ${backoffSec}s)`);
    }
    if (dryRun || once) break;
    const waitSec = backoffSec > 0 ? backoffSec : pollSec;
    await new Promise((r) => setTimeout(r, waitSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
