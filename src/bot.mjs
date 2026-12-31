// Live crypto perpetuals daemon for predicted-perps-week-01 (Node 22+, stdlib only).
// v4.0 High-Conviction Scale-Up: 1.25x-1.72x multi-horizon (15m+1h+4h, ER>=0.36) breakouts + uncapped HWM daily ratchet.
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
  if (!stateFile || !existsSync(stateFile)) {
    return createInitialState(equity, nowMs);
  }
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) {
      return createInitialState(equity, nowMs);
    }
    return {
      ...createInitialState(equity, nowMs),
      ...parsed,
      seq: Math.max(Number(parsed.seq ?? 0), Math.floor(nowMs / 1000)),
    };
  } catch (err) {
    console.warn(`[${new Date(nowMs).toISOString()}] state load fallback: ${err.message}`);
    return createInitialState(equity, nowMs);
  }
}

export function saveBotState(stateFile, state) {
  if (!stateFile) return;
  const dir = dirname(stateFile);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${stateFile}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, stateFile);
}

function apiUrl(baseUrl, path) {
  return `${baseUrl.replace(/\/+$/, '')}${path}`;
}

export async function fetchAccountAndPositions(baseUrl, apiKey) {
  const headers = { authorization: `Bearer ${apiKey}` };
  const [account, posList, fillsPage, openOrdersPage] = await Promise.all([
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/account'), { headers }, 20_000),
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/positions'), { headers }, 20_000),
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/fills?limit=200'), { headers }, 20_000).catch(() => ({ items: [] })),
    fetchJsonWithTimeout(apiUrl(baseUrl, '/v1/orders?status=open'), { headers }, 20_000).catch(() => ({ items: [] })),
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
  return { account, equity, positionsBySymbol, livePerpFills, openPerpOrders };
}

export function buildVolumeCapRetryOrder(entry, errBodyJson, commit8, nextSeq, cfg = RISK_DEFAULTS) {
  const details = errBodyJson?.details ?? errBodyJson?.error?.details ?? null;
  const reason = details?.reason ?? errBodyJson?.reason ?? '';
  const nearest = Array.isArray(details?.nearest_prices) ? details.nearest_prices : null;
  if (reason === 'price_increment' && nearest && nearest.length > 0 && entry.request.type === 'limit') {
    const chosenPrice = entry.request.side === 'buy' ? String(nearest[nearest.length - 1]) : String(nearest[0]);
    return {
      ...entry.request,
      client_order_id: `mf1.${commit8}.${nextSeq}`,
      limit_price: chosenPrice,
    };
  }
  const maxQty = Number(details?.max_qty ?? 0);
  if (reason !== 'volume_cap' && !(maxQty > 0)) return null;
  if (!(maxQty > 0)) return null;
  const meta = entry.meta ?? {};
  const inc = meta.qtyIncrement ?? 0.0001;
  const dec = meta.qtyDecimals ?? 4;
  const minQty = meta.minQty ?? inc;
  const markPx = meta.markPx ?? 0;
  const scaledQty = floorToIncrement(maxQty * (cfg.volumeCapRetryFactor ?? 0.88), inc, dec);
  if (scaledQty < minQty || (markPx > 0 && scaledQty * markPx < cfg.minOrderUsd)) {
    return null;
  }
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
  const nowMs = Date.now();
  const { account, equity, positionsBySymbol, livePerpFills, openPerpOrders } = await fetchAccountAndPositions(cfg.baseUrl, cfg.apiKey);
  const buyingPower = Number(account.buying_power ?? equity);
  const syncedState = {
    ...runtimeState,
    raceFillsEstimate: Math.max(Number(runtimeState.raceFillsEstimate ?? 0), livePerpFills),
  };
  const split = updateDailySplitState(syncedState, equity, nowMs);
  let state = split.state;

  // Clean up any stale (>90s) or halted resting perp collared-limit orders (TRIPLE-LOCKED against touching mf1: bind order).
  const activeWorkingSymbols = new Set();
  if (openPerpOrders.length > 0) {
    for (const ord of openPerpOrders) {
      if (isProtectedBindOrder(ord)) continue;
      const acceptedAtMs = Date.parse(String(ord.accepted_at ?? ''));
      const ageMs = Number.isFinite(acceptedAtMs) ? nowMs - acceptedAtMs : 999_999;
      if (!cfg.dryRun && (state.dayHalted || ageMs >= 90_000)) {
        await fetchJsonWithTimeout(apiUrl(cfg.baseUrl, `/v1/orders/${encodeURIComponent(ord.id)}`), {
          method: 'DELETE',
          headers: { authorization: `Bearer ${cfg.apiKey}` },
        }, 15_000).catch(() => null);
      } else if (ageMs < 90_000) {
        activeWorkingSymbols.add(String(ord.symbol ?? ''));
      }
    }
  }

  const heldSymbols = new Set(positionsBySymbol.keys());
  const snapshots = await fetchMarketSnapshots(cfg.baseUrl, cfg.apiKey, cfg.symbolFilter, cfg.maxPerps, heldSymbols);
  const currentSides = new Map();
  for (const [sym, pos] of positionsBySymbol.entries()) {
    currentSides.set(sym, Math.sign(pos.qty));
  }
  const rawSignals = snapshots.map((snap) => scorePerpSnapshot(snap, currentSides.get(snap.symbol) ?? 0));
  const signals = rankSignalsCrossSectionally(rawSignals, currentSides);

  const plan = planRebalanceOrders({
    snapshots,
    signals,
    positionsBySymbol,
    pendingSymbols: activeWorkingSymbols,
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

  const floorText = split.lockedFloorPct === null
    ? 'none'
    : `${(split.lockedFloorPct * 100).toFixed(2)}%${split.subParGuardActive ? '(subParGuard)' : ''}`;
  console.log(
    `[${new Date(nowMs).toISOString()}] equity=$${equity.toFixed(2)} dayRet=${(split.dayReturnPct * 100).toFixed(3)}% ` +
    `peak=${(split.peakReturnPct * 100).toFixed(3)}% lockFloor=${floorText} halted=${split.halted} ` +
    `openPerps=${positionsBySymbol.size} grossLev=${(grossOpenUsd / equity).toFixed(3)}x netDelta=${(netOpenUsd / equity).toFixed(3)}x ` +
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
  let remainingBp = Number.isFinite(buyingPower) && buyingPower > 0 ? buyingPower : equity * 2;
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
      // Gracefully downsize opening tranche if needed to stay safely inside 2.0x buying power buffer.
      if (estUsd > usableBp) {
        const meta = entry.meta ?? {};
        const markPx = meta.markPx ?? 0;
        const inc = meta.qtyIncrement ?? 0.0001;
        const dec = meta.qtyDecimals ?? 4;
        const minQty = meta.minQty ?? inc;
        if (markPx > 0) {
          const fitQty = floorToIncrement(usableBp / markPx, inc, dec);
          if (fitQty < minQty || fitQty * markPx < RISK_DEFAULTS.minOrderUsd) continue;
          req = { ...req, qty: formatQty(fitQty, dec) };
          estUsd = fitQty * markPx;
        }
      }
    }
    if (cfg.dryRun) {
      const pxDesc = req.limit_price ? `@<=${req.limit_price}` : '@mkt';
      console.log(`  [DRY-RUN] would ${req.side} ${req.qty} ${req.symbol} ${pxDesc} (~$${estUsd.toFixed(2)}) tag=${req.client_order_id} (${entry.reason})`);
      if (entry.priority === 'open') remainingBp -= estUsd;
      else remainingBp += estUsd;
      results.push({ dryRun: true, ...entry, request: req, estNotionalUsd: estUsd });
      continue;
    }
    try {
      const accepted = await fetchJsonWithTimeout(apiUrl(cfg.baseUrl, '/v1/orders'), {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(req),
      }, 25_000);
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      const status = accepted.order?.status ?? 'accepted';
      if (entry.priority === 'open') remainingBp -= estUsd;
      else remainingBp += estUsd;
      if (status === 'filled' || status === 'partially_filled') {
        state.raceFillsEstimate = Number(state.raceFillsEstimate ?? 0) + 1;
      }
      console.log(`  sent ${req.side} ${req.qty} ${req.symbol} id=${req.client_order_id} order=${orderId} status=${status} (${entry.reason})`);
      results.push({ accepted: true, orderId, status, ...entry });
    } catch (err) {
      if (err.status === 422 && err.bodyJson) {
        state.seq = Number(state.seq ?? Math.floor(nowMs / 1000)) + 1;
        const retryReq = buildVolumeCapRetryOrder(entry, err.bodyJson, cfg.commit8, state.seq);
        if (retryReq) {
          try {
            const retried = await fetchJsonWithTimeout(apiUrl(cfg.baseUrl, '/v1/orders'), {
              method: 'POST',
              headers: { authorization: `Bearer ${cfg.apiKey}` },
              body: JSON.stringify(retryReq),
            }, 25_000);
            const rOrderId = retried.receipt?.order_id ?? retried.order?.id ?? '';
            const rStatus = retried.order?.status ?? 'accepted';
            if (rStatus === 'filled' || rStatus === 'partially_filled') {
              state.raceFillsEstimate = Number(state.raceFillsEstimate ?? 0) + 1;
            }
            console.log(`  volume_cap retry sent ${retryReq.side} ${retryReq.qty} ${retryReq.symbol} id=${retryReq.client_order_id} order=${rOrderId} status=${rStatus}`);
            results.push({ accepted: true, retried: true, orderId: rOrderId, status: rStatus, ...entry });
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
  const maxPerps = Math.max(1, Math.min(12, Number(process.env.MAX_ACTIVE_PERPS) || MAX_ACTIVE_PERPS));
  const symbolRaw = process.env.TRADE_SYMBOLS?.trim() ?? '';
  const symbolFilter = symbolRaw
    ? new Set(symbolRaw.split(',').map((s) => s.trim()).filter((s) => PERP_SYMBOL_RE.test(s)))
    : null;
  const stateFile = process.env.BOT_STATE_FILE?.trim() || '';

  const initEquity = 100_000;
  let state = dryRun ? createInitialState(initEquity) : loadBotState(stateFile, initEquity);
  const cfg = { baseUrl, apiKey, commit8, dryRun, pollSec, maxPerps, symbolFilter, stateFile };

  console.log(
    `Starting Aegis Sniper Perps v4.0 daemon (mode=${dryRun ? 'dry-run' : 'live'}, commit8=${commit8}, ` +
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
