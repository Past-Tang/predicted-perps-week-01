// MPPM(gamma=10) convexity, zero-liquidation leverage cap, UTC daily split protection,
// and triple-locked bind order guard for predicted-perps-week-01.

import { PERP_SYMBOL_RE } from './hyperliquid-feeds.mjs';

export const RISK_DEFAULTS = {
  maxGrossLeverage: 1.35, // vs 5x exchange cap => zero-liquidation safety buffer
  maxSinglePerpFrac: 0.22, // max 22% equity per perp
  maxOrderFrac: 0.12, // max 12% equity per order (well below 25% cap)
  minRebalanceFrac: 0.025, // skip tiny churn below 2.5% equity
  minOrderUsd: 50,
  targetBarVol: 0.0030, // 30 bps per 15m bar reference volatility for vol-parity sizing
  perPositionStopPct: 0.025, // -2.5% adverse mark move closes single perp
  breakevenArmPct: 0.014, // once unrealized >= +1.4%, arm profit-protect stop
  breakevenLockPct: 0.0025, // lock +0.25% gain on armed winners
  stopCooldownMs: 30 * 60 * 1000, // 30m cooldown after per-position stop
  dailyStopLossPct: -0.0075, // -0.75% UTC daily split hard stop
  profitLockTiers: [
    { peakPct: 0.042, lockPct: 0.031 },
    { peakPct: 0.028, lockPct: 0.0195 },
    { peakPct: 0.0165, lockPct: 0.0105 },
    { peakPct: 0.0085, lockPct: 0.0045 },
  ],
};

export function utcDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Triple-locked protection: never cancel, modify, or trade bind / spot orders. */
export function isProtectedBindOrder(order) {
  if (!order || typeof order !== 'object') return false;
  const cid = String(order.client_order_id ?? '');
  const sym = String(order.symbol ?? '');
  if (cid.startsWith('mf1:')) return true;
  if (sym === 'BTC-USD') return true;
  if (sym && !PERP_SYMBOL_RE.test(sym)) return true;
  return false;
}

export function isValidRaceCommit8(commit8) {
  return typeof commit8 === 'string' && /^[0-9a-f]{8}$/i.test(commit8.trim());
}

export function createInitialState(equity, nowMs = Date.now()) {
  const safeEq = equity > 0 ? equity : 100_000;
  return {
    seq: Math.floor(nowMs / 1000),
    utcDay: utcDayKey(nowMs),
    dayOpenEquity: safeEq,
    dayPeakEquity: safeEq,
    dayLockedFloorPct: null,
    dayHalted: false,
    dayHaltReason: null,
    cooldowns: {}, // { symbol: unlockTimestampMs }
    entryPrices: {}, // { symbol: { side, avgCost, openedAtMs } }
  };
}

/** Updates UTC daily split boundary, peak equity, hard stop-loss, and 4-tier profit-lock ratchet. */
export function updateDailySplitState(state, equity, nowMs = Date.now(), cfg = RISK_DEFAULTS) {
  const day = utcDayKey(nowMs);
  const next = {
    ...state,
    cooldowns: { ...(state.cooldowns ?? {}) },
    entryPrices: { ...(state.entryPrices ?? {}) },
  };

  if (next.utcDay !== day || !(next.dayOpenEquity > 0)) {
    next.utcDay = day;
    next.dayOpenEquity = equity;
    next.dayPeakEquity = equity;
    next.dayLockedFloorPct = null;
    next.dayHalted = false;
    next.dayHaltReason = null;
  }

  if (equity > next.dayPeakEquity) {
    next.dayPeakEquity = equity;
  }

  const dayReturnPct = (equity - next.dayOpenEquity) / next.dayOpenEquity;
  const peakReturnPct = (next.dayPeakEquity - next.dayOpenEquity) / next.dayOpenEquity;

  // Check highest reached profit-lock tier (ratchet only moves upward).
  for (const tier of cfg.profitLockTiers) {
    if (peakReturnPct >= tier.peakPct) {
      if (next.dayLockedFloorPct === null || tier.lockPct > next.dayLockedFloorPct) {
        next.dayLockedFloorPct = tier.lockPct;
      }
      break;
    }
  }

  if (!next.dayHalted) {
    if (dayReturnPct <= cfg.dailyStopLossPct) {
      next.dayHalted = true;
      next.dayHaltReason = `daily_stop_loss_${(dayReturnPct * 100).toFixed(2)}pct`;
    } else if (next.dayLockedFloorPct !== null && dayReturnPct <= next.dayLockedFloorPct) {
      next.dayHalted = true;
      next.dayHaltReason = `profit_lock_hit_${(dayReturnPct * 100).toFixed(2)}pct_floor_${(next.dayLockedFloorPct * 100).toFixed(2)}pct`;
    }
  }

  return {
    state: next,
    dayReturnPct,
    peakReturnPct,
    lockedFloorPct: next.dayLockedFloorPct,
    halted: next.dayHalted,
    haltReason: next.dayHaltReason,
  };
}

/** Round quantity strictly down to the instrument's qty_increment. */
export function floorToIncrement(rawQty, qtyIncrement, qtyDecimals = null) {
  const qty = Number(rawQty);
  const inc = Number(qtyIncrement);
  if (!(qty > 0) || !(inc > 0)) return 0;
  const steps = Math.floor(qty / inc + 1e-12);
  const rounded = steps * inc;
  const decimals = qtyDecimals ?? Math.max(0, Math.ceil(-Math.log10(inc)));
  return Number(rounded.toFixed(decimals));
}

export function formatQty(qty, qtyDecimals) {
  return Number(qty).toFixed(Math.max(0, qtyDecimals));
}

export function computeTargetAllocations(signals, equity, state, nowMs = Date.now(), cfg = RISK_DEFAULTS) {
  const targets = new Map();
  if (state.dayHalted || !(equity > 0)) {
    for (const sig of signals) targets.set(sig.symbol, 0);
    return targets;
  }

  const rawWeights = [];
  let sumAbs = 0;

  for (const sig of signals) {
    const cooldownUntil = Number(state.cooldowns?.[sig.symbol] ?? 0);
    if (sig.desiredSide === 0 || nowMs < cooldownUntil) {
      targets.set(sig.symbol, 0);
      continue;
    }
    const volScale = Math.min(1.35, Math.max(0.35, cfg.targetBarVol / Math.max(sig.realizedVol, 0.001)));
    const convictionScale = Math.min(1, Math.max(0.45, Math.abs(sig.score)));
    const absFrac = Math.min(cfg.maxSinglePerpFrac, cfg.maxSinglePerpFrac * volScale * convictionScale);
    const signedFrac = sig.desiredSide * absFrac;
    rawWeights.push({ symbol: sig.symbol, signedFrac });
    sumAbs += Math.abs(signedFrac);
  }

  // Enforce strict zero-liquidation gross notional cap.
  const grossScale = sumAbs > cfg.maxGrossLeverage ? cfg.maxGrossLeverage / sumAbs : 1;
  for (const row of rawWeights) {
    targets.set(row.symbol, row.signedFrac * grossScale * equity);
  }
  return targets;
}

/** Check per-position hard stop-loss and armed breakeven profit lock for long or short perp. */
export function evaluatePositionStop(pos, markPx, entryMeta = null, cfg = RISK_DEFAULTS) {
  if (!pos || !(pos.qty !== 0) || !(pos.avgCost > 0) || !(markPx > 0)) {
    return { stopped: false, reason: null, peakPnlPct: 0, pnlPct: 0 };
  }
  const pnlPct = pos.qty > 0
    ? (markPx - pos.avgCost) / pos.avgCost
    : (pos.avgCost - markPx) / pos.avgCost;
  const prevPeak = Number(entryMeta?.peakPnlPct ?? 0);
  const peakPnlPct = Math.max(prevPeak, pnlPct);
  if (pnlPct <= -cfg.perPositionStopPct) {
    return { stopped: true, reason: 'position_stop_loss', peakPnlPct, pnlPct };
  }
  if (peakPnlPct >= cfg.breakevenArmPct && pnlPct <= cfg.breakevenLockPct) {
    return { stopped: true, reason: 'position_breakeven_lock', peakPnlPct, pnlPct };
  }
  return { stopped: false, reason: null, peakPnlPct, pnlPct };
}

export function isPositionStopped(pos, markPx, cfg = RISK_DEFAULTS) {
  return evaluatePositionStop(pos, markPx, null, cfg).stopped;
}

/**
 * Plan safe, close-first orders tagged `mf1.<commit8>.<seq>`.
 * Reduces/flattens exiting positions before adding risk so gross leverage never transiently spikes.
 */
export function planRebalanceOrders({
  snapshots,
  signals,
  positionsBySymbol,
  equity,
  state,
  commit8,
  nowMs = Date.now(),
  cfg = RISK_DEFAULTS,
}) {
  const bySymbol = new Map(snapshots.map((s) => [s.symbol, s]));
  const nextCooldowns = { ...(state.cooldowns ?? {}) };
  const nextEntryPrices = {};
  const closeOrders = [];
  const openOrders = [];
  const stoppedSymbols = new Map();

  // 1. Prune expired cooldowns and evaluate per-position hard stops & trailing breakeven locks.
  for (const [sym, until] of Object.entries(nextCooldowns)) {
    if (!(Number(until) > nowMs)) delete nextCooldowns[sym];
  }
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const snap = bySymbol.get(symbol);
    const markPx = snap?.markPx ?? pos.markPrice ?? 0;
    const prevMeta = state.entryPrices?.[symbol];
    const side = Math.sign(pos.qty);
    const sameSideMeta = prevMeta && prevMeta.side === side ? prevMeta : null;
    const evalStop = evaluatePositionStop(pos, markPx, sameSideMeta, cfg);
    if (pos.qty !== 0 && evalStop.stopped) {
      stoppedSymbols.set(symbol, evalStop.reason);
      nextCooldowns[symbol] = nowMs + cfg.stopCooldownMs;
    } else if (pos.qty !== 0) {
      nextEntryPrices[symbol] = {
        side,
        avgCost: pos.avgCost,
        peakPnlPct: evalStop.peakPnlPct,
        openedAtMs: sameSideMeta?.openedAtMs ?? nowMs,
      };
    }
  }

  const effectiveSignals = signals.map((sig) => (stoppedSymbols.has(sig.symbol) ? { ...sig, desiredSide: 0 } : sig));
  const targets = computeTargetAllocations(effectiveSignals, equity, state, nowMs, cfg);

  // Also flatten any open perp missing from active snapshot list when halted or stopped.
  const allSymbols = new Set([...bySymbol.keys(), ...positionsBySymbol.keys()]);
  let seq = Number(state.seq ?? Math.floor(nowMs / 1000));
  const maxOrderUsd = equity * cfg.maxOrderFrac;

  for (const symbol of allSymbols) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const snap = bySymbol.get(symbol);
    const pos = positionsBySymbol.get(symbol) ?? { qty: 0, avgCost: 0, markPrice: 0 };
    const markPx = snap?.markPx ?? pos.markPrice ?? 0;
    if (!(markPx > 0)) continue;

    const currentQty = Number(pos.qty ?? 0);
    const currentNotional = currentQty * markPx;
    const targetNotional = state.dayHalted || stoppedSymbols.has(symbol)
      ? 0
      : (targets.has(symbol) ? targets.get(symbol) : currentNotional);
    const deltaNotional = targetNotional - currentNotional;

    const isFullExit = Math.abs(targetNotional) < 1e-6 && Math.abs(currentQty) > 0;
    const isFlip = currentQty !== 0 && targetNotional !== 0 && Math.sign(currentQty) !== Math.sign(targetNotional);
    if (!isFullExit && !isFlip && Math.abs(deltaNotional) < Math.max(cfg.minOrderUsd, equity * cfg.minRebalanceFrac)) {
      continue;
    }

    const inc = snap?.qtyIncrement ?? 0.0001;
    const dec = snap?.qtyDecimals ?? 4;
    const minQty = snap?.minQty ?? inc;

    if (isFullExit || isFlip) {
      const closeSide = currentQty > 0 ? 'sell' : 'buy';
      const closeQty = Math.abs(currentQty);
      if (closeQty >= minQty * 0.5) {
        seq += 1;
        closeOrders.push({
          priority: 'close',
          reason: state.dayHalted ? state.dayHaltReason : stoppedSymbols.has(symbol) ? stoppedSymbols.get(symbol) : isFlip ? 'signal_flip_close' : 'signal_exit',
          request: {
            client_order_id: `mf1.${commit8}.${seq}`,
            symbol,
            asset_class: 'crypto',
            side: closeSide,
            type: 'market',
            qty: String(pos.absQtyText || formatQty(closeQty, dec)),
            time_in_force: 'gtc',
          },
          estNotionalUsd: Math.abs(currentNotional),
        });
      }
      if (!isFlip || state.dayHalted || stoppedSymbols.has(symbol)) continue;
      // After close, open capped slice on the new side.
      const openUsd = Math.min(Math.abs(targetNotional), maxOrderUsd);
      const openQty = floorToIncrement(openUsd / markPx, inc, dec);
      if (openQty >= minQty && openUsd >= cfg.minOrderUsd) {
        seq += 1;
        openOrders.push({
          priority: 'open',
          reason: 'signal_flip_open',
          request: {
            client_order_id: `mf1.${commit8}.${seq}`,
            symbol,
            asset_class: 'crypto',
            side: targetNotional > 0 ? 'buy' : 'sell',
            type: 'market',
            qty: formatQty(openQty, dec),
            time_in_force: 'gtc',
          },
          estNotionalUsd: openQty * markPx,
        });
      }
      continue;
    }

    // Same-side scale up or partial trim.
    const reducing = Math.abs(targetNotional) < Math.abs(currentNotional);
    const cappedDeltaUsd = reducing
      ? Math.abs(deltaNotional)
      : Math.min(Math.abs(deltaNotional), maxOrderUsd);
    const qty = floorToIncrement(cappedDeltaUsd / markPx, inc, dec);
    if (qty < minQty || qty * markPx < cfg.minOrderUsd) continue;
    seq += 1;
    const orderEntry = {
      priority: reducing ? 'close' : 'open',
      reason: reducing ? 'risk_trim' : 'signal_scale_in',
      request: {
        client_order_id: `mf1.${commit8}.${seq}`,
        symbol,
        asset_class: 'crypto',
        side: deltaNotional > 0 ? 'buy' : 'sell',
        type: 'market',
        qty: formatQty(qty, dec),
        time_in_force: 'gtc',
      },
      estNotionalUsd: qty * markPx,
    };
    if (reducing) closeOrders.push(orderEntry);
    else openOrders.push(orderEntry);
  }

  let projectedGrossUsd = 0;
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const snap = bySymbol.get(symbol);
    projectedGrossUsd += Math.abs(Number(pos.qty ?? 0) * (snap?.markPx ?? pos.markPrice ?? 0));
  }
  for (const entry of closeOrders) {
    projectedGrossUsd = Math.max(0, projectedGrossUsd - entry.estNotionalUsd);
  }
  const grossCapUsd = equity * cfg.maxGrossLeverage;
  const boundedOpenOrders = [];
  for (const entry of openOrders) {
    if (projectedGrossUsd + entry.estNotionalUsd > grossCapUsd + 1e-6) continue;
    projectedGrossUsd += entry.estNotionalUsd;
    boundedOpenOrders.push(entry);
  }

  return {
    orders: [...closeOrders, ...boundedOpenOrders],
    seq,
    cooldowns: nextCooldowns,
    entryPrices: nextEntryPrices,
    stoppedSymbols: [...stoppedSymbols.keys()],
    targets,
  };
}
