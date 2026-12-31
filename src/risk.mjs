// MPPM(gamma=10) convexity, zero-liquidation leverage cap, UTC daily split protection,
// and triple-locked bind order guard for predicted-perps-week-01.

import { PERP_SYMBOL_RE } from './hyperliquid-feeds.mjs';

export const RISK_DEFAULTS = {
  maxGrossLeverage: 1.72, // v4.0 High-Conviction scale: 1.25x-1.72x gross within 2.0x buying power (0 liquidation risk)
  maxNetDeltaFrac: 1.65, // allow full multi-leader directional crypto breakouts up to 1.65x
  minLeaderFrac: 0.40, // 0.40x-0.55x equity per confirmed ER >= 0.36 multi-horizon leader
  maxSinglePerpFrac: 0.55,
  maxOrderFrac: 0.22, // 22% equity per single order (safely below predicted.gg 25% per-order rule; pyramids in 2-3 tranches)
  pyramidThirdTranchePnlPct: 0.0030, // require >= +0.30% unrealized profit before adding >0.44x pyramid tranche
  maxConcurrentPositions: 4, // up to 4 concurrent leaders
  minRebalanceUsd: 2500, // absolute deadband floor ($2,500)
  relativeDeadbandFrac: 0.15, // 15% relative notional deadband once target reached
  buyingPowerBufferFrac: 0.12, // keep >= 12% equity (~$12k) unused buying-power margin buffer under 2.0x limit
  minOrderUsd: 50,
  limitCollarBps: 10, // 10 bps marketable collared-limit buffer on entries/pyramids
  highVolDampenThreshold: 0.011, // dampen leader size only if 15m bar sigma > 1.10%
  perPositionStopPct: 0.0075, // tight -0.75% per-perp price stop
  breakevenArmPct: 0.0095, // once underlying move >= +0.95%, protect +0.25% breakeven
  breakevenLockPct: 0.0025,
  positionTrailArmPct: 0.0180, // winning runner >= +1.80% underlying move trails uncapped at peakMove - 0.70%
  positionTrailDrawbackPct: 0.0070,
  flipCooldownMs: 45 * 60 * 1000, // 45m per-symbol flip/whipsaw cooldown
  stopCooldownMs: 45 * 60 * 1000, // 45m cooldown after per-position stop
  dailyStopLossPct: -0.0120, // disciplined -1.20% hard daily split stop
  postHaltUnlockDelayMs: 5_000, // wait until 00:00:05Z next UTC day after a halted split
  initialLockArmPct: 0.0180, // arm +1.10% daily profit floor ONLY once dayPeakReturn >= +1.80%
  initialLockFloorPct: 0.0110,
  trailingArmPct: 0.0220, // above +2.20%, trail continuously uncapped at dayPeakReturn - 0.60%
  trailingDrawbackPct: 0.0060,
  tier1MinLockEquityUsd: 101_500, // require total equity >= $101,500 before Tier-1 daily lock halts trading
  paceTargetFills: 14, // PACE probes disabled once window_fills >= 14
  paceSliceUsd: 1850,
  paceMinUsd: 1500,
  paceMaxUsd: 2200,
  paceCooldownMs: 45 * 60 * 1000,
  volumeCapRetryFactor: 0.88, // adaptive HTTP 422 volume_cap downsizing (details.max_qty * 0.88)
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
    postHaltUnlockAtMs: 0,
    raceFillsEstimate: 0,
    cooldowns: {}, // { symbol: unlockTimestampMs }
    flipLocks: {}, // { symbol: { closedSide, untilMs } }
    paceLastAt: {}, // { symbol: lastPaceOrderMs }
    entryPrices: {}, // { symbol: { side, avgCost, peakPnlPct, openedAtMs } }
  };
}

/**
 * Computes the v4.0 high-scale uncapped dynamic High-Water-Mark daily profit-lock floor:
 * - Below +1.80% peak: null (no micro-halt; let multi-horizon trends compound!)
 * - [+1.80%, +2.20%) peak: +1.10% floor (gated by total equity >= $101,500 in updateDailySplitState)
 * - >= +2.20% peak: continuous uncapped `dayPeakReturn - 0.60%` (+3.0% -> +2.4%, +5.0% -> +4.4%, +8.0% -> +7.4%)
 */
export function computeDynamicProfitLockFloor(peakReturnPct, cfg = RISK_DEFAULTS) {
  if (!(Number.isFinite(peakReturnPct))) return null;
  const trailArm = cfg.trailingArmPct ?? 0.0220;
  const trailDrawback = cfg.trailingDrawbackPct ?? 0.0060;
  const initArm = cfg.initialLockArmPct ?? 0.0180;
  const initFloor = cfg.initialLockFloorPct ?? 0.0110;

  if (peakReturnPct >= trailArm) {
    return Math.max(initFloor, peakReturnPct - trailDrawback);
  }
  if (peakReturnPct >= initArm) {
    return initFloor;
  }
  return null;
}

/**
 * Seamless 00:00:00Z UTC split rollover, v4.0 high-scale HWM trailing ratchet (+1.80% -> +1.10%,
 * >= +2.20% -> peak - 0.60%), $101,500 Tier-1 equity gate, and -1.20% hard daily split stop.
 */
export function updateDailySplitState(state, equity, nowMs = Date.now(), cfg = RISK_DEFAULTS) {
  const day = utcDayKey(nowMs);
  const next = {
    ...state,
    cooldowns: { ...(state.cooldowns ?? {}) },
    flipLocks: { ...(state.flipLocks ?? {}) },
    paceLastAt: { ...(state.paceLastAt ?? {}) },
    entryPrices: { ...(state.entryPrices ?? {}) },
  };

  if (next.utcDay !== day || !(next.dayOpenEquity > 0)) {
    const wasHalted = Boolean(next.dayHalted && next.utcDay && next.utcDay !== day);
    const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
    next.utcDay = day;
    next.dayOpenEquity = equity;
    next.dayPeakEquity = equity;
    next.dayLockedFloorPct = null;
    next.dayHalted = false;
    next.dayHaltReason = null;
    next.postHaltUnlockAtMs = wasHalted ? dayStartMs + (cfg.postHaltUnlockDelayMs ?? 5_000) : 0;
  }

  if (equity > next.dayPeakEquity) {
    next.dayPeakEquity = equity;
  }

  const dayReturnPct = (equity - next.dayOpenEquity) / next.dayOpenEquity;
  const peakReturnPct = (next.dayPeakEquity - next.dayOpenEquity) / next.dayOpenEquity;

  // Monotonic dynamic HWM trailing profit-lock floor.
  const candidateFloor = computeDynamicProfitLockFloor(peakReturnPct, cfg);
  if (candidateFloor !== null && (next.dayLockedFloorPct === null || candidateFloor > next.dayLockedFloorPct)) {
    next.dayLockedFloorPct = candidateFloor;
  }

  // Require current total equity >= $101,500 before any Tier-1 (< +2.20% peak) daily lock halts trading!
  const minLockEq = cfg.tier1MinLockEquityUsd ?? 101_500;
  const trailArm = cfg.trailingArmPct ?? 0.0220;
  const tier1EquityGateBlocked = peakReturnPct < trailArm && equity < minLockEq;

  if (!next.dayHalted) {
    if (dayReturnPct <= cfg.dailyStopLossPct) {
      next.dayHalted = true;
      next.dayHaltReason = `daily_stop_loss_${(dayReturnPct * 100).toFixed(3)}pct`;
    } else if (next.dayLockedFloorPct !== null && dayReturnPct <= next.dayLockedFloorPct && !tier1EquityGateBlocked) {
      next.dayHalted = true;
      next.dayHaltReason = `hwm_profit_lock_${(dayReturnPct * 100).toFixed(3)}pct_floor_${(next.dayLockedFloorPct * 100).toFixed(2)}pct`;
    }
  }

  const awaitingMidnightUnlock = !next.dayHalted && Number(next.postHaltUnlockAtMs ?? 0) > nowMs;
  return {
    state: next,
    dayReturnPct,
    peakReturnPct,
    lockedFloorPct: next.dayLockedFloorPct,
    subParGuardActive: tier1EquityGateBlocked,
    halted: next.dayHalted,
    awaitingMidnightUnlock,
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

/** Count significant digits in a plain decimal price string (e.g. "0.80288" -> 5, "49930" -> 4). */
export function countSignificantFigures(priceStr) {
  const clean = String(priceStr ?? '').trim().replace(/^-/, '');
  if (!/^\d+(\.\d+)?$/.test(clean)) return 99;
  if (!clean.includes('.')) {
    return clean.replace(/^0+/, '').replace(/0+$/, '').length || 1;
  }
  const stripped = clean.replace('.', '').replace(/^0+/, '');
  return stripped.length || 1;
}

/**
 * Formats a marketable collared limit price valid for Hyperliquid perpetuals on predicted.gg:
 * exact multiple of `priceIncrement` AND at most 5 significant figures (or whole integer).
 */
export function formatHyperliquidLimitPrice(markPx, priceIncrement, side, collarBps = RISK_DEFAULTS.limitCollarBps) {
  const px = Number(markPx);
  const inc = Number(priceIncrement ?? 0) > 0 ? Number(priceIncrement) : 0.0001;
  if (!(px > 0)) throw new Error(`Invalid markPx for limit price: ${String(markPx)}`);
  const mult = side === 'buy' ? 1 + collarBps / 10_000 : 1 - collarBps / 10_000;
  const raw = px * mult;

  let effectiveStep;
  if (raw >= 10_000 && inc <= 1 && Math.abs(Math.round(1 / inc) - 1 / inc) < 1e-6) {
    effectiveStep = 1;
  } else {
    const sig5Step = 10 ** Math.floor(Math.log10(raw) - 4);
    effectiveStep = Math.max(sig5Step, inc);
    // Ensure effectiveStep is an integer multiple of inc
    const ratio = Math.ceil(effectiveStep / inc - 1e-9);
    effectiveStep = ratio * inc;
  }

  const ticks = side === 'buy'
    ? Math.ceil(raw / effectiveStep - 1e-9)
    : Math.floor(raw / effectiveStep + 1e-9);
  const snapped = Math.max(effectiveStep, ticks * effectiveStep);
  const decimals = effectiveStep >= 1 ? 0 : Math.max(0, Math.round(-Math.log10(effectiveStep)));
  return snapped.toFixed(decimals).replace(/\.0+$/, '').replace(/(\.\d*?[1-9])0+$/, '$1');
}

export function enforceGrossAndNetCaps(notionalMap, equity, cfg = RISK_DEFAULTS) {
  const out = new Map(notionalMap);
  let longUsd = 0;
  let shortUsd = 0;
  for (const val of out.values()) {
    if (val > 0) longUsd += val;
    else if (val < 0) shortUsd += Math.abs(val);
  }

  // 1. Enforce net directional delta cap |longUsd - shortUsd| <= maxNetDeltaFrac * equity.
  const maxDeltaUsd = equity * cfg.maxNetDeltaFrac;
  const netUsd = longUsd - shortUsd;
  if (Math.abs(netUsd) > maxDeltaUsd + 1e-6) {
    if (netUsd > 0 && longUsd > 0) {
      const targetLongUsd = shortUsd + maxDeltaUsd;
      const scale = Math.max(0, targetLongUsd / longUsd);
      for (const [sym, val] of out.entries()) {
        if (val > 0) out.set(sym, val * scale);
      }
    } else if (netUsd < 0 && shortUsd > 0) {
      const targetShortUsd = longUsd + maxDeltaUsd;
      const scale = Math.max(0, targetShortUsd / shortUsd);
      for (const [sym, val] of out.entries()) {
        if (val < 0) out.set(sym, val * scale);
      }
    }
  }

  // 2. Enforce gross notional cap (longUsd + shortUsd) <= maxGrossLeverage * equity.
  let grossUsd = 0;
  for (const val of out.values()) grossUsd += Math.abs(val);
  const maxGrossUsd = equity * cfg.maxGrossLeverage;
  if (grossUsd > maxGrossUsd + 1e-6) {
    const scale = maxGrossUsd / grossUsd;
    for (const [sym, val] of out.entries()) {
      out.set(sym, val * scale);
    }
  }
  return out;
}

/** Compute v4.0 high-conviction leader target fraction in [0.40x, 0.55x] equity. */
export function computeLeaderAllocationFrac(sig, cfg = RISK_DEFAULTS) {
  const minFrac = cfg.minLeaderFrac ?? 0.40;
  const maxFrac = cfg.maxSinglePerpFrac ?? 0.55;
  const er = Number(sig.efficiencyRatio ?? 0.36);
  const absScore = Math.abs(Number(sig.score ?? 0));
  const erNorm = Math.min(1, Math.max(0, (er - 0.36) / 0.24));
  const scoreNorm = Math.min(1, Math.max(0, (absScore - 0.38) / 0.44));
  let frac = minFrac + (maxFrac - minFrac) * (0.55 * erNorm + 0.45 * scoreNorm);
  const highVolCut = cfg.highVolDampenThreshold ?? 0.011;
  if (Number(sig.realizedVol ?? 0) > highVolCut) {
    const damp = Math.max(0.65, highVolCut / Number(sig.realizedVol));
    frac *= damp;
  }
  return Math.min(maxFrac, Math.max(minFrac * 0.65, frac));
}

export function computeTargetAllocations(signals, equity, state, nowMs = Date.now(), positionsBySymbol = new Map(), cfg = RISK_DEFAULTS) {
  const targets = new Map();
  for (const sig of signals) targets.set(sig.symbol, 0);
  if (state.dayHalted || !(equity > 0)) {
    return targets;
  }
  const entriesLockedUntilMidnight = Number(state.postHaltUnlockAtMs ?? 0) > nowMs;
  const fillsSoFar = Number(state.raceFillsEstimate ?? 0);

  // Partition candidates into: (a) continuing/pyramiding open runners, (b) fresh multi-horizon leaders, (c) <14-fill pace probes.
  const heldContinuing = [];
  const freshConviction = [];
  const paceCandidates = [];

  for (const sig of signals) {
    const pos = positionsBySymbol.get(sig.symbol);
    const currentQty = Number(pos?.qty ?? 0);
    const currentSide = Math.sign(currentQty);
    const markPx = Number(sig.markPx || pos?.markPrice || 0);
    const currentNotional = currentQty * markPx;
    const avgCost = Number(pos?.avgCost ?? 0);
    const posPnlPct = currentSide !== 0 && avgCost > 0 && markPx > 0
      ? (currentSide > 0 ? (markPx - avgCost) / avgCost : (avgCost - markPx) / avgCost)
      : 0;

    // Transient missing-candles / wide-spread hold guard: preserve exact existing notional.
    if (sig.holdExisting && currentSide !== 0) {
      heldContinuing.push({ sig, desiredUsd: currentNotional, lockedHold: true });
      continue;
    }

    const cooldownUntil = Number(state.cooldowns?.[sig.symbol] ?? 0);
    const flipLock = state.flipLocks?.[sig.symbol];
    const desiredSide = sig.desiredSide;

    // Hold or pyramid open runners! Even if 15m ER consolidates while runner is >= +0.80% in profit, hold and let HWM stop trail!
    const profitableRunnerHold = currentSide !== 0
      && posPnlPct >= 0.008
      && ((currentSide > 0 && sig.score >= -0.05) || (currentSide < 0 && sig.score <= 0.05));

    if (currentSide !== 0 && (desiredSide === currentSide || profitableRunnerHold)) {
      const leaderFrac = computeLeaderAllocationFrac(sig, cfg);
      // Allow pyramiding past 2 tranches (>0.44x) once position is >= +0.30% in profit; otherwise cap at 2 tranches (0.44x) or hold current.
      const maxAllowedFrac = posPnlPct >= (cfg.pyramidThirdTranchePnlPct ?? 0.0030)
        ? leaderFrac
        : Math.min(leaderFrac, Math.max(cfg.minLeaderFrac ?? 0.40, (cfg.maxOrderFrac ?? 0.22) * 2));
      const fullTargetUsd = currentSide * maxAllowedFrac * equity;
      const canScaleIn = !entriesLockedUntilMidnight
        && Math.abs(sig.score) >= 0.38
        && (sig.efficiencyRatio ?? 0) >= 0.36
        && posPnlPct >= -0.0015;
      const keepUsd = canScaleIn && Math.abs(fullTargetUsd) > Math.abs(currentNotional)
        ? fullTargetUsd
        : currentNotional;
      heldContinuing.push({ sig, desiredUsd: keepUsd, lockedHold: false });
      continue;
    }

    // Block new entries before 00:00:05Z post-halt unlock or while inside 45m anti-whipsaw cooldown.
    if (entriesLockedUntilMidnight || nowMs < cooldownUntil) continue;
    if (flipLock && nowMs < Number(flipLock.untilMs ?? 0)) continue;

    // Prevent in-position single-tick side flip within 45 minutes of opening (flatten instead).
    const openedAtMs = Number(state.entryPrices?.[sig.symbol]?.openedAtMs ?? 0);
    if (currentSide !== 0 && desiredSide !== 0 && desiredSide !== currentSide && openedAtMs > 0 && nowMs - openedAtMs < cfg.flipCooldownMs) {
      continue;
    }

    if (desiredSide !== 0) {
      const absFrac = computeLeaderAllocationFrac(sig, cfg);
      const desiredUsd = desiredSide * absFrac * equity;
      freshConviction.push({ sig, desiredUsd });
      continue;
    }

    // Calibrated PACE probes: strictly ONLY while window_fills < 14; once >= 14, disabled completely!
    const lastPaceAt = Number(state.paceLastAt?.[sig.symbol] ?? 0);
    if (fillsSoFar < cfg.paceTargetFills && sig.paceEligible && currentSide === 0 && nowMs - lastPaceAt >= cfg.paceCooldownMs) {
      const paceSide = Math.sign(sig.score);
      if (paceSide !== 0) {
        const sliceUsd = Math.min(cfg.paceMaxUsd, Math.max(cfg.paceMinUsd, cfg.paceSliceUsd));
        paceCandidates.push({ sig, desiredUsd: paceSide * sliceUsd, isPace: true });
      }
    }
  }

  // Select up to maxConcurrentPositions (3): keep held positions first, then prefer opposite-side hedges & highest |score|.
  heldContinuing.sort((a, b) => Math.abs(b.sig.score) - Math.abs(a.sig.score));
  const selected = heldContinuing.slice(0, cfg.maxConcurrentPositions);
  let runningNet = selected.reduce((acc, x) => acc + x.desiredUsd, 0);

  freshConviction.sort((a, b) => {
    const aHedges = runningNet !== 0 && Math.sign(a.desiredUsd) !== Math.sign(runningNet) ? 0.18 : 0;
    const bHedges = runningNet !== 0 && Math.sign(b.desiredUsd) !== Math.sign(runningNet) ? 0.18 : 0;
    return (Math.abs(b.sig.score) + bHedges) - (Math.abs(a.sig.score) + aHedges);
  });

  for (const cand of freshConviction) {
    if (selected.length >= cfg.maxConcurrentPositions) break;
    selected.push(cand);
    runningNet += cand.desiredUsd;
  }

  if (selected.length < cfg.maxConcurrentPositions && paceCandidates.length > 0) {
    paceCandidates.sort((a, b) => Math.abs(b.sig.score) - Math.abs(a.sig.score));
    for (const cand of paceCandidates) {
      if (selected.length >= cfg.maxConcurrentPositions) break;
      selected.push(cand);
    }
  }

  for (const item of selected) {
    targets.set(item.sig.symbol, item.desiredUsd);
  }
  return enforceGrossAndNetCaps(targets, equity, cfg);
}

/** Check per-position hard stop-loss and uncapped trailing profit lock for long or short perp. */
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
  const trailArm = cfg.positionTrailArmPct ?? 0.014;
  const trailDrawback = cfg.positionTrailDrawbackPct ?? 0.0065;
  if (peakPnlPct >= trailArm) {
    const dynamicPosFloor = Math.max(cfg.breakevenLockPct, peakPnlPct - trailDrawback);
    if (pnlPct <= dynamicPosFloor) {
      return { stopped: true, reason: 'position_hwm_trail_lock', peakPnlPct, pnlPct };
    }
  } else if (peakPnlPct >= cfg.breakevenArmPct && pnlPct <= cfg.breakevenLockPct) {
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
  pendingSymbols = new Set(),
  equity,
  state,
  commit8,
  nowMs = Date.now(),
  cfg = RISK_DEFAULTS,
}) {
  const bySymbol = new Map(snapshots.map((s) => [s.symbol, s]));
  const sigBySymbol = new Map(signals.map((s) => [s.symbol, s]));
  const nextCooldowns = { ...(state.cooldowns ?? {}) };
  const nextFlipLocks = { ...(state.flipLocks ?? {}) };
  const nextPaceLastAt = { ...(state.paceLastAt ?? {}) };
  const nextEntryPrices = {};
  const closeOrders = [];
  const openOrders = [];
  const stoppedSymbols = new Map();

  // 1. Prune expired cooldowns & flipLocks, and evaluate per-position hard stops & trailing breakeven locks.
  for (const [sym, until] of Object.entries(nextCooldowns)) {
    if (!(Number(until) > nowMs)) delete nextCooldowns[sym];
  }
  for (const [sym, lock] of Object.entries(nextFlipLocks)) {
    if (!(Number(lock?.untilMs ?? 0) > nowMs)) delete nextFlipLocks[sym];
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
      nextFlipLocks[symbol] = { closedSide: side, untilMs: nowMs + cfg.stopCooldownMs };
    } else if (pos.qty !== 0) {
      nextEntryPrices[symbol] = {
        side,
        avgCost: pos.avgCost,
        peakPnlPct: evalStop.peakPnlPct,
        openedAtMs: sameSideMeta?.openedAtMs ?? nowMs,
      };
    }
  }

  const effectiveSignals = signals.map((sig) => (stoppedSymbols.has(sig.symbol)
    ? { ...sig, desiredSide: 0, holdExisting: false, paceEligible: false }
    : sig));
  const tempState = { ...state, cooldowns: nextCooldowns, flipLocks: nextFlipLocks };
  const targets = computeTargetAllocations(effectiveSignals, equity, tempState, nowMs, positionsBySymbol, cfg);

  // Also flatten any open perp missing from active snapshot list when halted or stopped.
  const allSymbols = new Set([...bySymbol.keys(), ...positionsBySymbol.keys()]);
  let seq = Number(state.seq ?? Math.floor(nowMs / 1000));
  const maxOrderUsd = equity * cfg.maxOrderFrac;

  for (const symbol of allSymbols) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    // Skip duplicate non-emergency orders while an active perp order is already working on the venue.
    if (!state.dayHalted && !stoppedSymbols.has(symbol) && pendingSymbols.has(symbol)) {
      continue;
    }
    const snap = bySymbol.get(symbol);
    const pos = positionsBySymbol.get(symbol) ?? { qty: 0, avgCost: 0, markPrice: 0 };
    const markPx = snap?.markPx ?? pos.markPrice ?? 0;
    if (!(markPx > 0)) continue;

    const sig = sigBySymbol.get(symbol);
    const currentQty = Number(pos.qty ?? 0);
    const currentNotional = currentQty * markPx;
    // If HOLD_EXISTING (missing candles) and not halted/stopped, do zero rebalance churn.
    if (!state.dayHalted && !stoppedSymbols.has(symbol) && sig?.holdExisting && currentQty !== 0) {
      continue;
    }

    const targetNotional = state.dayHalted || stoppedSymbols.has(symbol)
      ? 0
      : (targets.has(symbol) ? targets.get(symbol) : currentNotional);
    const deltaNotional = targetNotional - currentNotional;

    const fillsUnderPaceCap = Number(state.raceFillsEstimate ?? 0) < cfg.paceTargetFills;
    const isPaceSlice = !state.dayHalted
      && fillsUnderPaceCap
      && currentQty === 0
      && Math.abs(targetNotional) >= cfg.paceMinUsd * 0.95
      && Math.abs(targetNotional) <= cfg.paceMaxUsd * 1.05;

    // 25% relative notional deadband: |targetUsd - currentUsd| >= max($1,600, 0.25 * |targetUsd|)
    const minDeadbandUsd = isPaceSlice
      ? cfg.paceMinUsd * 0.95
      : Math.max(cfg.minRebalanceUsd ?? 1600, (cfg.relativeDeadbandFrac ?? 0.25) * Math.abs(targetNotional));

    const isFullExit = Math.abs(targetNotional) < 1e-6 && Math.abs(currentQty) > 0;
    const isFlip = currentQty !== 0 && targetNotional !== 0 && Math.sign(currentQty) !== Math.sign(targetNotional);
    if (!isFullExit && !isFlip && Math.abs(deltaNotional) < minDeadbandUsd) {
      continue;
    }

    const inc = snap?.qtyIncrement ?? 0.0001;
    const dec = snap?.qtyDecimals ?? 4;
    const minQty = snap?.minQty ?? inc;
    const pxInc = snap?.priceIncrement ?? 0.0001;

    if (isFullExit || isFlip) {
      const closeSide = currentQty > 0 ? 'sell' : 'buy';
      const closeQty = Math.abs(currentQty);
      // Enforce 40m per-symbol anti-whipsaw cooldown & flip-lock after ANY close!
      nextCooldowns[symbol] = nowMs + cfg.flipCooldownMs;
      nextFlipLocks[symbol] = { closedSide: Math.sign(currentQty), untilMs: nowMs + cfg.flipCooldownMs };
      delete nextEntryPrices[symbol];
      if (closeQty >= minQty * 0.5) {
        seq += 1;
        closeOrders.push({
          priority: 'close',
          reason: state.dayHalted ? state.dayHaltReason : stoppedSymbols.has(symbol) ? stoppedSymbols.get(symbol) : isFlip ? 'signal_flip_close' : 'signal_exit',
          meta: { qtyIncrement: inc, qtyDecimals: dec, minQty, priceIncrement: pxInc, markPx },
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
      // Because 40m anti-whipsaw flip-lock activates on close, never flip straight into the opposite side on the same tick.
      continue;
    }

    // Same-side pyramid scale-in, fresh leader entry, or partial portfolio-cap trim.
    const reducing = Math.abs(targetNotional) < Math.abs(currentNotional);
    // Use $1,500-$2,200 collared-limit slices ONLY for initial <14-fill pace probes; full 0.22x tranches for v4.0 leaders.
    const sliceCapUsd = !reducing && isPaceSlice
      ? Math.min(maxOrderUsd, cfg.paceMaxUsd)
      : maxOrderUsd;
    const cappedDeltaUsd = reducing
      ? Math.abs(deltaNotional)
      : Math.min(Math.abs(deltaNotional), sliceCapUsd);
    const qty = floorToIncrement(cappedDeltaUsd / markPx, inc, dec);
    if (qty < minQty || qty * markPx < cfg.minOrderUsd) continue;
    seq += 1;
    if (!reducing && isPaceSlice) {
      nextPaceLastAt[symbol] = nowMs;
    }
    const side = deltaNotional > 0 ? 'buy' : 'sell';
    const useCollaredLimit = !reducing;
    const request = useCollaredLimit
      ? {
          client_order_id: `mf1.${commit8}.${seq}`,
          symbol,
          asset_class: 'crypto',
          side,
          type: 'limit',
          qty: formatQty(qty, dec),
          limit_price: formatHyperliquidLimitPrice(markPx, pxInc, side, cfg.limitCollarBps),
          time_in_force: 'gtc',
        }
      : {
          client_order_id: `mf1.${commit8}.${seq}`,
          symbol,
          asset_class: 'crypto',
          side,
          type: 'market',
          qty: formatQty(qty, dec),
          time_in_force: 'gtc',
        };
    const orderEntry = {
      priority: reducing ? 'close' : 'open',
      reason: reducing ? 'risk_trim' : (isPaceSlice ? 'pace_calibrated_slice' : 'sniper_entry'),
      meta: { qtyIncrement: inc, qtyDecimals: dec, minQty, priceIncrement: pxInc, markPx },
      request,
      estNotionalUsd: qty * markPx,
    };
    if (reducing) closeOrders.push(orderEntry);
    else openOrders.push(orderEntry);
  }

  let projectedGrossUsd = 0;
  let projectedNetUsd = 0;
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const snap = bySymbol.get(symbol);
    const signedUsd = Number(pos.qty ?? 0) * (snap?.markPx ?? pos.markPrice ?? 0);
    projectedGrossUsd += Math.abs(signedUsd);
    projectedNetUsd += signedUsd;
  }
  for (const entry of closeOrders) {
    projectedGrossUsd = Math.max(0, projectedGrossUsd - entry.estNotionalUsd);
    const signedDelta = entry.request.side === 'buy' ? entry.estNotionalUsd : -entry.estNotionalUsd;
    projectedNetUsd += signedDelta;
  }

  // Execute delta-reducing (hedging) opens before delta-extending opens, enforcing both gross & net caps sequentially.
  openOrders.sort((a, b) => {
    const aSign = a.request.side === 'buy' ? 1 : -1;
    const bSign = b.request.side === 'buy' ? 1 : -1;
    const aHedges = projectedNetUsd !== 0 && aSign !== Math.sign(projectedNetUsd) ? 1 : 0;
    const bHedges = projectedNetUsd !== 0 && bSign !== Math.sign(projectedNetUsd) ? 1 : 0;
    return bHedges - aHedges;
  });

  const grossCapUsd = equity * cfg.maxGrossLeverage;
  const netCapUsd = equity * cfg.maxNetDeltaFrac;
  const boundedOpenOrders = [];
  for (const entry of openOrders) {
    const signedOrderUsd = entry.request.side === 'buy' ? entry.estNotionalUsd : -entry.estNotionalUsd;
    if (projectedGrossUsd + entry.estNotionalUsd > grossCapUsd + 1e-6) continue;
    if (Math.abs(projectedNetUsd + signedOrderUsd) > netCapUsd + 1e-6) continue;
    projectedGrossUsd += entry.estNotionalUsd;
    projectedNetUsd += signedOrderUsd;
    boundedOpenOrders.push(entry);
  }

  return {
    orders: [...closeOrders, ...boundedOpenOrders],
    seq,
    cooldowns: nextCooldowns,
    flipLocks: nextFlipLocks,
    paceLastAt: nextPaceLastAt,
    entryPrices: nextEntryPrices,
    stoppedSymbols: [...stoppedSymbols.keys()],
    targets,
  };
}
