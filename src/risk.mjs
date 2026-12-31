// MPPM(gamma=10) convexity, zero-liquidation leverage cap, UTC daily split protection,
// and triple-locked bind order guard for predicted-perps-week-01.

import { PERP_SYMBOL_RE } from './hyperliquid-feeds.mjs';

export const CONTEST_ENTRY_FREEZE_MS = Date.parse('2027-01-02T23:20:00Z');
export const CONTEST_PRE_CLOSE_FLATTEN_MS = Date.parse('2027-01-02T23:25:00Z');

export const RISK_DEFAULTS = {
  maxGrossLeverage: 1.72, // Wave 1 target ceiling within 2.0x buying power (hard ceiling <= 3.20x if margin allows)
  hardCeilingGrossLeverage: 3.20,
  maxNetDeltaFrac: 1.05, // Directional net cap across correlated crypto perps
  maxBetaNetFrac: 1.15, // BTC-beta-weighted directional cap
  maxClusterSameSideFrac: 0.80, // Max same-side gross across pairwise-correlated (rho >= 0.70) cluster
  maxSameSideAlts: 2, // At most 2 non-BTC/ETH alts on the same directional side
  correlationClusterThreshold: 0.70,
  minLeaderFrac: 0.38,
  maxMajorPerpFrac: 0.52, // BTC / ETH per-leg cap
  maxSinglePerpFrac: 0.45, // Alt per-leg cap
  maxOrderFrac: 0.22, // Target child tranche (22% equity)
  hardSingleOrderCapFrac: 0.242, // Hard <= 24.2% guard under predicted.gg's 25% single-order opening/adding rule
  pyramidThirdTranchePnlPct: 0.0030, // require >= +0.30% unrealized profit before adding 3rd tranche
  maxConcurrentPositions: 3, // Max 3 concurrent leaders (eliminates 4-way simultaneous alt wick)
  minRebalanceUsd: 2500,
  relativeDeadbandFrac: 0.15,
  buyingPowerBufferFrac: 0.12, // >= 12% equity unused buying-power headroom
  minOrderUsd: 50,
  limitCollarBps: 10, // 10 bps maximum collar around markPx (rounded strictly INSIDE collar!)
  highVolDampenThreshold: 0.011,
  perPositionStopPct: 0.0075, // tight -0.75% per-perp price stop
  modeledExitFrictionPct: 0.0035, // 35 bps fee + slippage + funding stress buffer for riskBudgetAboveFloor
  breakevenArmPct: 0.0095, // +0.95% -> +0.25% breakeven
  breakevenLockPct: 0.0025,
  positionTrailArmPct: 0.0180, // >= +1.80% underlying move trails uncapped at peakMove - 0.70%
  positionTrailDrawbackPct: 0.0070,
  flipCooldownMs: 45 * 60 * 1000, // 45m anti-whipsaw cooldown
  stopCooldownMs: 45 * 60 * 1000,
  dailyStopLossPct: -0.0115, // Initial Wave-1 adverse daily floor (-1.15%)
  floorSafetyCushionPct: 0.0005, // 5 bps cash cushion above ratchetedDailyFloorPct
  postBankFloorBufferPct: 0.0042, // Banked wave sets ratchetedDailyFloorPct = max(floor, realizedDayRet - 0.42%)
  waveBankArmTier1Pct: 0.0160, // Wave gain >= +1.60% pulling back 0.40% banks wave (e.g. +1.60% -> +1.20%)
  waveBankDrawbackTier1Pct: 0.0040,
  waveBankArmTier2Pct: 0.0300, // Wave gain >= +3.00% pulling back 0.55% banks uncapped runner wave
  waveBankDrawbackTier2Pct: 0.0055,
  nextWaveMaxDrawdownPct: 0.0042, // Later wave cannot lose > 0.42% of dayOpenEquity from waveStartEquity
  waveCooldownMs: 25 * 60 * 1000, // 25m cooldown in confirmed cash between waves
  maxWavesPerDay: 4,
  postHaltUnlockDelayMs: 5_000, // 00:00:05Z unlock after halted split
  contestEntryFreezeMs: CONTEST_ENTRY_FREEZE_MS,
  contestFlattenMs: CONTEST_PRE_CLOSE_FLATTEN_MS,
  paceTargetFills: 14,
  paceSliceUsd: 1850,
  paceMinUsd: 1500,
  paceMaxUsd: 2200,
  paceCooldownMs: 45 * 60 * 1000,
  volumeCapRetryFactor: 0.88,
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

export function createInitialState(equity, nowMs = Date.now(), cfg = RISK_DEFAULTS) {
  const safeEq = equity > 0 ? equity : 100_000;
  const flattenCutoff = cfg.contestFlattenMs ?? CONTEST_PRE_CLOSE_FLATTEN_MS;
  const isPreClose = nowMs >= flattenCutoff;
  return {
    seq: Math.floor(nowMs / 1000),
    utcDay: utcDayKey(nowMs),
    dayOpenEquity: safeEq,
    dayPeakEquity: safeEq,
    dayMode: isPreClose ? 'PRE_CLOSE_FLATTEN' : 'ACTIVE_WAVE',
    waveIndex: 1,
    waveStartEquity: safeEq,
    wavePeakEquity: safeEq,
    waveCooldownUntilMs: 0,
    ratchetedDailyFloorPct: cfg.dailyStopLossPct ?? -0.0115,
    dayLockedFloorPct: null,
    dayHalted: isPreClose,
    dayHaltReason: isPreClose ? 'contest_pre_close_flatten_23_25Z' : null,
    cashConfirmed: true,
    postHaltUnlockAtMs: 0,
    raceFillsEstimate: 0,
    cooldowns: {}, // { symbol: unlockTimestampMs }
    flipLocks: {}, // { symbol: { closedSide, untilMs } }
    paceLastAt: {}, // { symbol: lastPaceOrderMs }
    entryPrices: {}, // { symbol: { side, avgCost, peakPnlPct, openedAtMs } }
  };
}

/**
 * Computes the current wave's dynamic profit-banking pullback floor (measured in wave gain fraction of dayOpenEquity):
 * - Below +1.60% wave peak: null (let wave compound)
 * - [+1.60%, +3.00%) wave peak: `wavePeakGainPct - 0.40%` (e.g. +1.60% -> +1.20%)
 * - >= +3.00% wave peak: `wavePeakGainPct - 0.55%` (e.g. +4.00% -> +3.45%)
 */
export function computeDynamicProfitLockFloor(wavePeakGainPct, cfg = RISK_DEFAULTS) {
  if (!Number.isFinite(wavePeakGainPct)) return null;
  const t2Arm = cfg.waveBankArmTier2Pct ?? 0.0300;
  const t2Draw = cfg.waveBankDrawbackTier2Pct ?? 0.0055;
  const t1Arm = cfg.waveBankArmTier1Pct ?? 0.0160;
  const t1Draw = cfg.waveBankDrawbackTier1Pct ?? 0.0040;
  if (wavePeakGainPct >= t2Arm) {
    return Math.max(t1Arm - t1Draw, wavePeakGainPct - t2Draw);
  }
  if (wavePeakGainPct >= t1Arm) {
    return wavePeakGainPct - t1Draw;
  }
  return null;
}

/**
 * Computes maximum admissible gross leverage from `riskBudgetAboveFloor` so even a simultaneous
 * worst-case stop+friction event across the entire book stays above `ratchetedDailyFloorPct`.
 */
export function computeRiskBudgetGrossCap(dayReturnPct, ratchetedFloorPct, waveIndex = 1, cfg = RISK_DEFAULTS) {
  const cushion = cfg.floorSafetyCushionPct ?? 0.0005;
  const roomAboveFloor = dayReturnPct - ratchetedFloorPct - cushion;
  if (!(roomAboveFloor > 0)) return 0;
  const unitLoss = (cfg.perPositionStopPct ?? 0.0075) + (cfg.modeledExitFrictionPct ?? 0.0035);
  const rawGross = roomAboveFloor / Math.max(0.002, unitLoss);
  const waveCeiling = Number(waveIndex) >= 2
    ? Math.min(cfg.hardCeilingGrossLeverage ?? 3.20, cfg.maxGrossLeverage ?? 1.72)
    : (cfg.maxGrossLeverage ?? 1.72);
  // Wave 1 with full -1.15% room gets full configured target ceiling (e.g. 1.72x); Wave 2+ scales strictly to roomAboveFloor.
  if (Number(waveIndex) <= 1 && ratchetedFloorPct < 0 && roomAboveFloor >= Math.abs(cfg.dailyStopLossPct ?? -0.0115) * 0.75) {
    return waveCeiling;
  }
  return Math.max(0, Math.min(waveCeiling, rawGross));
}

/**
 * Multi-Wave Ratcheted-Floor UTC Split State Machine (`v5.0`):
 * - Separates wave profit-banking (`ACTIVE_WAVE -> WAVE_FLATTEN -> WAVE_COOLDOWN -> ACTIVE_WAVE`)
 *   from hard adverse risk halts (`HARD_FLATTEN -> HARD_DAILY_LOCK`) and `2027-01-02T23:25:00Z` contest-end auto-flatten.
 * - Enforces the Confirmed-Cash Invariant: NEVER marks a wave banked or hard-locked in cash until
 *   `cashConfirmed === true` (`positions === 0 && nonBindOpenOrders === 0 && ordersReadOk === true`).
 */
export function updateDailySplitState(state, equity, nowMs = Date.now(), cashConfirmed = true, cfg = RISK_DEFAULTS) {
  const day = utcDayKey(nowMs);
  const flattenCutoff = cfg.contestFlattenMs ?? CONTEST_PRE_CLOSE_FLATTEN_MS;
  const entryFreezeCutoff = cfg.contestEntryFreezeMs ?? CONTEST_ENTRY_FREEZE_MS;

  // Normalize legacy v4.0 state files where `dayHalted: true` existed without `dayMode`.
  const normalizedIncomingMode = state?.dayMode
    ?? (state?.dayHalted ? 'HARD_DAILY_LOCK' : 'ACTIVE_WAVE');

  const next = {
    ...createInitialState(equity, nowMs, cfg),
    ...state,
    dayMode: normalizedIncomingMode,
    cooldowns: { ...(state?.cooldowns ?? {}) },
    flipLocks: { ...(state?.flipLocks ?? {}) },
    paceLastAt: { ...(state?.paceLastAt ?? {}) },
    entryPrices: { ...(state?.entryPrices ?? {}) },
    cashConfirmed: Boolean(cashConfirmed),
  };

  // 1. Absolute 2027-01-02T23:25:00Z contest-end auto-flatten latch (survives restarts & midnight).
  if (nowMs >= flattenCutoff || next.dayMode === 'PRE_CLOSE_FLATTEN') {
    if (next.utcDay !== day || !(next.dayOpenEquity > 0)) {
      next.utcDay = day;
      next.dayOpenEquity = equity;
      next.dayPeakEquity = equity;
    }
    if (equity > next.dayPeakEquity) next.dayPeakEquity = equity;
    next.dayMode = 'PRE_CLOSE_FLATTEN';
    next.dayHalted = true;
    next.dayHaltReason = cashConfirmed ? 'contest_pre_close_cash_confirmed' : 'contest_pre_close_flattening';
    const dayReturnPct = (equity - next.dayOpenEquity) / next.dayOpenEquity;
    const peakReturnPct = (next.dayPeakEquity - next.dayOpenEquity) / next.dayOpenEquity;
    return {
      state: next,
      dayReturnPct,
      peakReturnPct,
      lockedFloorPct: next.ratchetedDailyFloorPct,
      ratchetedDailyFloorPct: next.ratchetedDailyFloorPct,
      dayMode: next.dayMode,
      waveIndex: next.waveIndex,
      riskBudgetGrossCap: 0,
      entriesFrozen: true,
      mustFlattenAll: true,
      halted: true,
      awaitingMidnightUnlock: false,
      haltReason: next.dayHaltReason,
    };
  }

  // 2. UTC midnight split boundary rollover.
  if (next.utcDay !== day || !(next.dayOpenEquity > 0)) {
    const prevWasHaltedOrFlattening = Boolean(
      next.dayHalted
      || ['HARD_FLATTEN', 'HARD_DAILY_LOCK', 'WAVE_FLATTEN'].includes(String(next.dayMode)),
    );
    const dayStartMs = Date.parse(`${day}T00:00:00.000Z`);
    next.utcDay = day;
    next.dayOpenEquity = equity;
    next.dayPeakEquity = equity;
    next.waveIndex = 1;
    next.waveStartEquity = equity;
    next.wavePeakEquity = equity;
    next.waveCooldownUntilMs = 0;
    next.ratchetedDailyFloorPct = cfg.dailyStopLossPct ?? -0.0115;
    next.dayLockedFloorPct = null;
    next.postHaltUnlockAtMs = prevWasHaltedOrFlattening ? dayStartMs + (cfg.postHaltUnlockDelayMs ?? 5_000) : 0;
    if (prevWasHaltedOrFlattening && !cashConfirmed) {
      // Carry unfinished flatten across midnight until confirmed flat in cash!
      next.dayMode = 'WAVE_FLATTEN';
      next.dayHalted = false;
      next.dayHaltReason = 'rollover_reconciling_residual_flatten';
    } else {
      next.dayMode = 'ACTIVE_WAVE';
      next.dayHalted = false;
      next.dayHaltReason = null;
    }
  }

  if (!Number.isFinite(next.ratchetedDailyFloorPct)) {
    next.ratchetedDailyFloorPct = cfg.dailyStopLossPct ?? -0.0115;
  }
  if (!(next.waveStartEquity > 0)) next.waveStartEquity = next.dayOpenEquity;
  if (!(next.wavePeakEquity > 0)) next.wavePeakEquity = Math.max(equity, next.waveStartEquity);

  if (equity > next.dayPeakEquity) next.dayPeakEquity = equity;
  if (equity > next.wavePeakEquity) next.wavePeakEquity = equity;

  const dayReturnPct = (equity - next.dayOpenEquity) / next.dayOpenEquity;
  const peakReturnPct = (next.dayPeakEquity - next.dayOpenEquity) / next.dayOpenEquity;
  const waveBaseReturnPct = (next.waveStartEquity - next.dayOpenEquity) / next.dayOpenEquity;
  const waveGainPct = (equity - next.waveStartEquity) / next.dayOpenEquity;
  const wavePeakGainPct = (next.wavePeakEquity - next.waveStartEquity) / next.dayOpenEquity;

  // Compute current wave profit-banking floor relative to dayOpenEquity.
  const waveLockGainFloor = computeDynamicProfitLockFloor(wavePeakGainPct, cfg);
  const activeWaveLockDayPct = waveLockGainFloor !== null ? waveBaseReturnPct + waveLockGainFloor : null;
  if (activeWaveLockDayPct !== null && (next.dayLockedFloorPct === null || activeWaveLockDayPct > next.dayLockedFloorPct)) {
    next.dayLockedFloorPct = activeWaveLockDayPct;
  }

  // 3. Hard adverse daily floor check (supersedes wave states!).
  const breachedHardFloor = dayReturnPct <= next.ratchetedDailyFloorPct;
  const breachedLaterWaveLossCap = Number(next.waveIndex) >= 2
    && waveGainPct <= -(cfg.nextWaveMaxDrawdownPct ?? 0.0042);

  if (next.dayMode !== 'HARD_DAILY_LOCK' && next.dayMode !== 'HARD_FLATTEN' && (breachedHardFloor || breachedLaterWaveLossCap)) {
    next.dayMode = cashConfirmed ? 'HARD_DAILY_LOCK' : 'HARD_FLATTEN';
    next.dayHalted = true;
    next.dayHaltReason = breachedHardFloor
      ? `hard_daily_floor_${(dayReturnPct * 100).toFixed(3)}pct_le_${(next.ratchetedDailyFloorPct * 100).toFixed(2)}pct`
      : `wave${next.waveIndex}_loss_cap_${(waveGainPct * 100).toFixed(3)}pct`;
  }

  // 4. Advance state transitions cleanly respecting Confirmed-Cash Invariant.
  if (next.dayMode === 'HARD_FLATTEN' && cashConfirmed) {
    next.dayMode = 'HARD_DAILY_LOCK';
    next.dayHalted = true;
  } else if (next.dayMode === 'HARD_DAILY_LOCK' && !cashConfirmed) {
    // Late fill arrived after lock -> immediately return to HARD_FLATTEN!
    next.dayMode = 'HARD_FLATTEN';
    next.dayHalted = true;
  } else if (next.dayMode === 'ACTIVE_WAVE') {
    if (next.dayLockedFloorPct !== null && dayReturnPct <= next.dayLockedFloorPct) {
      next.dayMode = 'WAVE_FLATTEN';
      next.dayHaltReason = `wave${next.waveIndex}_bank_pullback_${(dayReturnPct * 100).toFixed(3)}pct`;
    }
  }

  if (next.dayMode === 'WAVE_FLATTEN' && cashConfirmed) {
    // Confirmed 0 positions & 0 working orders in cash -> raise ratchetedDailyFloorPct & enter WAVE_COOLDOWN!
    if (dayReturnPct > 0.0050) {
      const candidateRatchet = dayReturnPct - (cfg.postBankFloorBufferPct ?? 0.0042);
      next.ratchetedDailyFloorPct = Math.max(next.ratchetedDailyFloorPct, candidateRatchet);
    }
    const nextWaveNum = Number(next.waveIndex ?? 1) + 1;
    if (nextWaveNum > (cfg.maxWavesPerDay ?? 4)) {
      next.dayMode = 'HARD_DAILY_LOCK';
      next.dayHalted = true;
      next.dayHaltReason = `max_waves_banked_${(dayReturnPct * 100).toFixed(2)}pct`;
    } else {
      next.dayMode = 'WAVE_COOLDOWN';
      next.dayHalted = false;
      next.waveIndex = nextWaveNum;
      next.waveCooldownUntilMs = nowMs + (cfg.waveCooldownMs ?? 25 * 60 * 1000);
      next.waveStartEquity = equity;
      next.wavePeakEquity = equity;
      next.dayLockedFloorPct = null;
      next.dayHaltReason = `wave${nextWaveNum - 1}_banked_floor_${(next.ratchetedDailyFloorPct * 100).toFixed(2)}pct`;
    }
  } else if (next.dayMode === 'WAVE_COOLDOWN') {
    if (!cashConfirmed) {
      next.dayMode = 'WAVE_FLATTEN';
    } else if (nowMs >= Number(next.waveCooldownUntilMs ?? 0)) {
      next.dayMode = 'ACTIVE_WAVE';
      next.waveStartEquity = equity;
      next.wavePeakEquity = equity;
      next.dayLockedFloorPct = null;
      next.dayHaltReason = null;
    }
  }

  const mustFlattenAll = ['WAVE_FLATTEN', 'HARD_FLATTEN', 'HARD_DAILY_LOCK', 'PRE_CLOSE_FLATTEN'].includes(next.dayMode);
  const awaitingMidnightUnlock = !mustFlattenAll && Number(next.postHaltUnlockAtMs ?? 0) > nowMs;
  const entriesFrozen = mustFlattenAll
    || next.dayMode === 'WAVE_COOLDOWN'
    || awaitingMidnightUnlock
    || nowMs >= entryFreezeCutoff;
  const riskBudgetGrossCap = entriesFrozen
    ? 0
    : computeRiskBudgetGrossCap(dayReturnPct, next.ratchetedDailyFloorPct, next.waveIndex, cfg);

  return {
    state: next,
    dayReturnPct,
    peakReturnPct,
    lockedFloorPct: next.dayLockedFloorPct ?? next.ratchetedDailyFloorPct,
    ratchetedDailyFloorPct: next.ratchetedDailyFloorPct,
    dayMode: next.dayMode,
    waveIndex: next.waveIndex,
    riskBudgetGrossCap,
    entriesFrozen,
    mustFlattenAll,
    halted: next.dayHalted || mustFlattenAll,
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

function inferTickDecimals(stepNum) {
  const s = String(stepNum);
  if (s.includes('e-')) {
    const [mant, exp] = s.split('e-');
    const mDec = mant.includes('.') ? mant.split('.')[1].length : 0;
    return Number(exp) + mDec;
  }
  const dot = s.indexOf('.');
  return dot < 0 ? 0 : s.slice(dot + 1).replace(/0+$/, '').length;
}

function findFiveSigFigLatticeStep(inc, sig5Step, incDec) {
  if (!(sig5Step > inc)) return inc;
  const scale = 10 ** Math.min(10, Math.max(incDec, inferTickDecimals(sig5Step)) + 2);
  const incInt = Math.max(1, Math.round(inc * scale));
  const sigInt = Math.max(1, Math.round(sig5Step * scale));
  for (let k = 1; k <= 10_000; k += 1) {
    const candInt = k * incInt;
    if (candInt >= sigInt && candInt % sigInt === 0) {
      return candInt / scale;
    }
  }
  return Math.ceil(sig5Step / inc) * inc;
}

/**
 * Exact tick-lattice & <=5-sig-fig Hyperliquid collared limit price formatter:
 * - Uses exact LCM lattice step between `priceIncrement` and 5-sig-fig decimal quantum so fractional ticks
 *   (`0.025` -> `"0.375"`, `0.0025` -> `"12.355"`) stay exact integer multiples of `priceIncrement` AND <=5 sig figs!
 * - Rounds strictly INSIDE the admissible collar (`buy` rounds DOWN <= maxBuyCollar; `sell` rounds UP >= minSellCollar).
 */
export function formatHyperliquidLimitPrice(markPx, priceIncrement, side, collarBps = RISK_DEFAULTS.limitCollarBps) {
  const px = Number(markPx);
  const inc = Number(priceIncrement ?? 0) > 0 ? Number(priceIncrement) : 0.0001;
  if (!(px > 0)) throw new Error(`Invalid markPx for limit price: ${String(markPx)}`);
  const mult = side === 'buy' ? 1 + collarBps / 10_000 : 1 - collarBps / 10_000;
  const collarBound = px * mult;

  const incDec = inferTickDecimals(inc);
  let effectiveStep;
  if (collarBound >= 10_000 && inc <= 1 && Math.abs(Math.round(1 / inc) - 1 / inc) < 1e-6) {
    effectiveStep = 1;
  } else {
    const sig5Step = 10 ** Math.floor(Math.log10(collarBound) - 4);
    effectiveStep = findFiveSigFigLatticeStep(inc, sig5Step, incDec);
  }

  const stepDec = Math.max(incDec, inferTickDecimals(effectiveStep));
  const ticks = side === 'buy'
    ? Math.floor(collarBound / effectiveStep + 1e-9)
    : Math.ceil(collarBound / effectiveStep - 1e-9);
  const snapped = Math.max(effectiveStep, ticks * effectiveStep);
  const formatted = snapped.toFixed(stepDec).replace(/\.0+$/, '').replace(/(\.\d*?[1-9])0+$/, '$1');
  if (formatted.includes('.') && countSignificantFigures(formatted) > 5 && Number(formatted) < 10_000) {
    const coarserSigStep = 10 ** (Math.floor(Math.log10(Number(formatted)) - 4));
    const coarserStep = findFiveSigFigLatticeStep(inc, coarserSigStep, incDec);
    const cDec = Math.max(incDec, inferTickDecimals(coarserStep));
    const cTicks = side === 'buy'
      ? Math.floor(collarBound / coarserStep + 1e-9)
      : Math.ceil(collarBound / coarserStep - 1e-9);
    return Math.max(coarserStep, cTicks * coarserStep).toFixed(cDec).replace(/\.0+$/, '').replace(/(\.\d*?[1-9])0+$/, '$1');
  }
  return formatted;
}

export function computePearsonCorrelation(xs, ys) {
  if (!Array.isArray(xs) || !Array.isArray(ys)) return 0;
  const n = Math.min(xs.length, ys.length);
  if (n < 12) return 0;
  const ax = xs.slice(-n);
  const ay = ys.slice(-n);
  const mx = ax.reduce((a, b) => a + b, 0) / n;
  const my = ay.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let vx = 0;
  let vy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = ax[i] - mx;
    const dy = ay[i] - my;
    num += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  if (!(vx > 0) || !(vy > 0)) return 0;
  return num / Math.sqrt(vx * vy);
}

export function estimateBtcBeta(assetReturns, btcReturns) {
  const defaultBeta = 1.15;
  if (!Array.isArray(assetReturns) || !Array.isArray(btcReturns)) return defaultBeta;
  const n = Math.min(assetReturns.length, btcReturns.length);
  if (n < 12) return defaultBeta;
  const ar = assetReturns.slice(-n);
  const br = btcReturns.slice(-n);
  const ma = ar.reduce((a, b) => a + b, 0) / n;
  const mb = br.reduce((a, b) => a + b, 0) / n;
  let cov = 0;
  let vb = 0;
  for (let i = 0; i < n; i += 1) {
    cov += (ar[i] - ma) * (br[i] - mb);
    vb += (br[i] - mb) ** 2;
  }
  if (!(vb > 1e-12)) return defaultBeta;
  const rawBeta = cov / vb;
  const shrunk = 1 + 0.75 * (rawBeta - 1);
  return Math.min(2.2, Math.max(0.45, shrunk));
}

export function isMajorPerp(symbol) {
  return symbol === 'BTC-PERP.HYPERLIQUID' || symbol === 'ETH-PERP.HYPERLIQUID';
}

export function enforceGrossAndNetCaps(notionalMap, equity, cfg = RISK_DEFAULTS, customGrossLeverage = null, signalsBySymbol = null) {
  const out = new Map(notionalMap);
  const effectiveGrossLev = customGrossLeverage !== null ? customGrossLeverage : cfg.maxGrossLeverage;

  // 0. Enforce correlated cluster & alt-count hygiene on each side when signals metadata is provided.
  if (signalsBySymbol && signalsBySymbol.size > 0) {
    const btcReturns = signalsBySymbol.get('BTC-PERP.HYPERLIQUID')?.recentLogReturns ?? [];
    for (const sideSign of [1, -1]) {
      const sideEntries = [...out.entries()].filter(([, val]) => Math.sign(val) === sideSign && Math.abs(val) > 0);
      // Cap same-side non-BTC/ETH alts to maxSameSideAlts (2).
      const alts = sideEntries
        .filter(([sym]) => !isMajorPerp(sym))
        .sort((a, b) => Math.abs(signalsBySymbol.get(b[0])?.score ?? 0) - Math.abs(signalsBySymbol.get(a[0])?.score ?? 0));
      const maxAlts = cfg.maxSameSideAlts ?? 2;
      for (let idx = maxAlts; idx < alts.length; idx += 1) {
        out.set(alts[idx][0], 0);
      }

      // Pairwise correlation cluster cap (rho >= 0.70 or fallback high-beta alt cluster <= 0.80x equity).
      const activeSide = [...out.entries()].filter(([, val]) => Math.sign(val) === sideSign && Math.abs(val) > 0);
      if (activeSide.length >= 2) {
        const visited = new Set();
        const clusterCapUsd = equity * (cfg.maxClusterSameSideFrac ?? 0.80);
        for (let i = 0; i < activeSide.length; i += 1) {
          const symI = activeSide[i][0];
          if (visited.has(symI)) continue;
          const comp = [symI];
          visited.add(symI);
          for (let j = i + 1; j < activeSide.length; j += 1) {
            const symJ = activeSide[j][0];
            if (visited.has(symJ)) continue;
            const retI = signalsBySymbol.get(symI)?.recentLogReturns ?? [];
            const retJ = signalsBySymbol.get(symJ)?.recentLogReturns ?? [];
            const rho = (retI.length >= 12 && retJ.length >= 12)
              ? computePearsonCorrelation(retI, retJ)
              : (!isMajorPerp(symI) && !isMajorPerp(symJ) ? 0.75 : 0.55);
            if (rho >= (cfg.correlationClusterThreshold ?? 0.70)) {
              comp.push(symJ);
              visited.add(symJ);
            }
          }
          if (comp.length >= 2) {
            const clusterGross = comp.reduce((acc, s) => acc + Math.abs(out.get(s) ?? 0), 0);
            if (clusterGross > clusterCapUsd + 1e-6) {
              const scale = clusterCapUsd / clusterGross;
              for (const s of comp) out.set(s, (out.get(s) ?? 0) * scale);
            }
          }
        }
      }
    }

    // BTC-beta-weighted directional cap |sum(beta_i * x_i)| <= maxBetaNetFrac * equity.
    let betaNetUsd = 0;
    for (const [sym, val] of out.entries()) {
      if (val === 0) continue;
      const beta = sym === 'BTC-PERP.HYPERLIQUID'
        ? 1.0
        : estimateBtcBeta(signalsBySymbol.get(sym)?.recentLogReturns, btcReturns);
      betaNetUsd += beta * val;
    }
    const maxBetaUsd = equity * (cfg.maxBetaNetFrac ?? 1.15);
    if (Math.abs(betaNetUsd) > maxBetaUsd + 1e-6) {
      const domSign = Math.sign(betaNetUsd);
      let domBetaSum = 0;
      let oppBetaSum = 0;
      for (const [sym, val] of out.entries()) {
        if (val === 0) continue;
        const beta = sym === 'BTC-PERP.HYPERLIQUID'
          ? 1.0
          : estimateBtcBeta(signalsBySymbol.get(sym)?.recentLogReturns, btcReturns);
        if (Math.sign(val) === domSign) domBetaSum += Math.abs(beta * val);
        else oppBetaSum += Math.abs(beta * val);
      }
      if (domBetaSum > 0) {
        const scale = Math.max(0, (oppBetaSum + maxBetaUsd) / domBetaSum);
        for (const [sym, val] of out.entries()) {
          if (Math.sign(val) === domSign) out.set(sym, val * scale);
        }
      }
    }
  }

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

  // 2. Enforce gross notional cap (longUsd + shortUsd) <= effectiveGrossLev * equity.
  let grossUsd = 0;
  for (const val of out.values()) grossUsd += Math.abs(val);
  const maxGrossUsd = equity * effectiveGrossLev;
  if (grossUsd > maxGrossUsd + 1e-6) {
    const scale = maxGrossUsd >= 0 ? maxGrossUsd / grossUsd : 0;
    for (const [sym, val] of out.entries()) {
      out.set(sym, val * scale);
    }
  }
  return out;
}

/** Compute v4.0 high-conviction leader target fraction in [0.40x, 0.55x] equity. */
export function computeLeaderAllocationFrac(sig, cfg = RISK_DEFAULTS) {
  const minFrac = cfg.minLeaderFrac ?? 0.38;
  const maxFrac = isMajorPerp(sig?.symbol)
    ? (cfg.maxMajorPerpFrac ?? 0.52)
    : (cfg.maxSinglePerpFrac ?? 0.45);
  const er = Number(sig.efficiencyRatio ?? 0.36);
  const absScore = Math.abs(Number(sig.score ?? 0));
  const erNorm = Math.min(1, Math.max(0, (er - 0.36) / 0.24));
  const scoreNorm = Math.min(1, Math.max(0, (absScore - 0.38) / 0.44));
  let frac = minFrac + Math.max(0, maxFrac - minFrac) * (0.55 * erNorm + 0.45 * scoreNorm);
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
  const flattenCutoff = cfg.contestFlattenMs ?? CONTEST_PRE_CLOSE_FLATTEN_MS;
  const freezeCutoff = cfg.contestEntryFreezeMs ?? CONTEST_ENTRY_FREEZE_MS;
  const dayMode = state.dayMode ?? (state.dayHalted ? 'HARD_DAILY_LOCK' : 'ACTIVE_WAVE');
  const mustFlatten = state.dayHalted
    || ['WAVE_FLATTEN', 'HARD_FLATTEN', 'HARD_DAILY_LOCK', 'PRE_CLOSE_FLATTEN'].includes(dayMode)
    || nowMs >= flattenCutoff;

  if (mustFlatten || !(equity > 0)) {
    return targets;
  }

  const inWaveCooldown = dayMode === 'WAVE_COOLDOWN' && nowMs < Number(state.waveCooldownUntilMs ?? 0);
  if (inWaveCooldown) {
    return targets;
  }

  const entriesFrozen = Number(state.postHaltUnlockAtMs ?? 0) > nowMs || nowMs >= freezeCutoff;
  const dayOpenEq = Number(state.dayOpenEquity ?? equity) || equity;
  const dayReturnPct = (equity - dayOpenEq) / dayOpenEq;
  const ratchetedFloor = Number.isFinite(state.ratchetedDailyFloorPct)
    ? state.ratchetedDailyFloorPct
    : (cfg.dailyStopLossPct ?? -0.0115);
  const waveIndex = Number(state.waveIndex ?? 1);
  const budgetGrossLev = computeRiskBudgetGrossCap(dayReturnPct, ratchetedFloor, waveIndex, cfg);
  if (!(budgetGrossLev > 0)) {
    return targets;
  }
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
      const canScaleIn = !entriesFrozen
        && Math.abs(sig.score) >= (waveIndex >= 2 ? 0.44 : 0.38)
        && (sig.efficiencyRatio ?? 0) >= (waveIndex >= 2 ? 0.42 : 0.36)
        && posPnlPct >= -0.0015;
      const keepUsd = canScaleIn && Math.abs(fullTargetUsd) > Math.abs(currentNotional)
        ? fullTargetUsd
        : currentNotional;
      heldContinuing.push({ sig, desiredUsd: keepUsd, lockedHold: false });
      continue;
    }

    // Block new entries during freeze, post-halt midnight buffer, or 45m anti-whipsaw cooldown.
    if (entriesFrozen || nowMs < cooldownUntil) continue;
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
  const sigBySym = new Map(signals.map((s) => [s.symbol, s]));
  return enforceGrossAndNetCaps(targets, equity, cfg, budgetGrossLev, sigBySym);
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
  pendingOpenOrders = [],
  ordersReadOk = true,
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

  const flattenCutoff = cfg.contestFlattenMs ?? CONTEST_PRE_CLOSE_FLATTEN_MS;
  const freezeCutoff = cfg.contestEntryFreezeMs ?? CONTEST_ENTRY_FREEZE_MS;
  const dayMode = state.dayMode ?? (state.dayHalted ? 'HARD_DAILY_LOCK' : 'ACTIVE_WAVE');
  const mustFlattenAll = Boolean(
    state.dayHalted
    || ['WAVE_FLATTEN', 'HARD_FLATTEN', 'HARD_DAILY_LOCK', 'PRE_CLOSE_FLATTEN'].includes(dayMode)
    || nowMs >= flattenCutoff,
  );
  const blockAllOpens = mustFlattenAll
    || !ordersReadOk
    || dayMode === 'WAVE_COOLDOWN'
    || nowMs >= freezeCutoff
    || Number(state.postHaltUnlockAtMs ?? 0) > nowMs;

  // Reserve notional of all still-working open orders so uncancelled/pending entries can never breach caps.
  const workingSymbols = new Set(pendingSymbols);
  let reservedPendingGrossUsd = 0;
  let reservedPendingNetUsd = 0;
  for (const ord of pendingOpenOrders) {
    const sym = String(ord?.symbol ?? '');
    if (!PERP_SYMBOL_RE.test(sym)) continue;
    workingSymbols.add(sym);
    const snap = bySymbol.get(sym);
    const mult = snap?.multiplier ?? 1;
    const refPx = Math.max(Number(ord?.limit_price ?? 0), Number(snap?.markPx ?? 0));
    const remQty = Math.max(0, Number(ord?.qty ?? 0) - Number(ord?.filled_qty ?? 0));
    const remUsd = remQty * refPx * mult;
    if (remUsd > 0) {
      reservedPendingGrossUsd += remUsd;
      reservedPendingNetUsd += ord?.side === 'buy' ? remUsd : -remUsd;
    }
  }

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

  const dayOpenEq = Number(state.dayOpenEquity ?? equity) || equity;
  const dayReturnPct = (equity - dayOpenEq) / dayOpenEq;
  const ratchetedFloor = Number.isFinite(state.ratchetedDailyFloorPct)
    ? state.ratchetedDailyFloorPct
    : (cfg.dailyStopLossPct ?? -0.0115);
  const activeGrossCapLev = mustFlattenAll
    ? 0
    : computeRiskBudgetGrossCap(dayReturnPct, ratchetedFloor, Number(state.waveIndex ?? 1), cfg);

  let currentBookGrossUsd = 0;
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const snap = bySymbol.get(symbol);
    const mult = snap?.multiplier ?? 1;
    const refPx = snap?.markPx || pos.markPrice || pos.avgCost || 0;
    currentBookGrossUsd += Math.abs(Number(pos.qty ?? 0) * refPx * mult);
  }
  const bookExceedsCap = currentBookGrossUsd + reservedPendingGrossUsd > equity * activeGrossCapLev + 1e-6;

  // Flatten any open perp EVEN WITHOUT A MARK PRICE (`markPx <= 0`) when halted, wave-flattening, pre-close, or stopped!
  const allSymbols = new Set([...bySymbol.keys(), ...positionsBySymbol.keys()]);
  let seq = Number(state.seq ?? Math.floor(nowMs / 1000));
  const maxOrderUsd = equity * Math.min(cfg.maxOrderFrac, cfg.hardSingleOrderCapFrac ?? 0.242);
  const hardOrderCapUsd = equity * (cfg.hardSingleOrderCapFrac ?? 0.242);

  for (const symbol of allSymbols) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const snap = bySymbol.get(symbol);
    const pos = positionsBySymbol.get(symbol) ?? { qty: 0, absQtyText: '', avgCost: 0, markPrice: 0 };
    const currentQty = Number(pos.qty ?? 0);
    const markPx = snap?.markPx ?? pos.markPrice ?? 0;
    const mult = snap?.multiplier ?? 1;

    // Emergency / markless close path: no mark or candle is required to flatten a known open position!
    if ((mustFlattenAll || stoppedSymbols.has(symbol)) && currentQty !== 0) {
      const closeSide = currentQty > 0 ? 'sell' : 'buy';
      const closeQty = Math.abs(currentQty);
      const dec = snap?.qtyDecimals ?? 6;
      const qtyStr = pos.absQtyText ? String(pos.absQtyText) : formatQty(closeQty, dec).replace(/\.?0+$/, '') || String(closeQty);
      nextCooldowns[symbol] = nowMs + cfg.flipCooldownMs;
      nextFlipLocks[symbol] = { closedSide: Math.sign(currentQty), untilMs: nowMs + cfg.flipCooldownMs };
      delete nextEntryPrices[symbol];
      seq += 1;
      const fallbackPx = markPx > 0 ? markPx : (pos.avgCost > 0 ? pos.avgCost : 0);
      closeOrders.push({
        priority: 'close',
        reason: mustFlattenAll
          ? (state.dayHaltReason || dayMode.toLowerCase())
          : stoppedSymbols.get(symbol),
        meta: {
          qtyIncrement: snap?.qtyIncrement ?? 0.0001,
          qtyDecimals: snap?.qtyDecimals ?? 4,
          minQty: snap?.minQty ?? 0.0001,
          priceIncrement: snap?.priceIncrement ?? 0.0001,
          markPx: fallbackPx,
          multiplier: mult,
        },
        request: {
          client_order_id: `mf1.${commit8}.${seq}`,
          symbol,
          asset_class: 'crypto',
          side: closeSide,
          type: 'market',
          qty: qtyStr,
          time_in_force: 'gtc',
        },
        estNotionalUsd: closeQty * fallbackPx * mult,
      });
      continue;
    }

    if (!mustFlattenAll && !stoppedSymbols.has(symbol) && workingSymbols.has(symbol)) {
      continue;
    }
    if (!(markPx > 0)) continue;

    const sig = sigBySymbol.get(symbol);
    const currentNotional = currentQty * markPx * mult;
    // Preserve HOLD_EXISTING on missing candles EXCEPT when book breaches active risk-budget cap!
    if (!bookExceedsCap && sig?.holdExisting && currentQty !== 0) {
      continue;
    }

    const targetNotional = targets.has(symbol) ? targets.get(symbol) : currentNotional;
    const deltaNotional = targetNotional - currentNotional;

    const fillsUnderPaceCap = Number(state.raceFillsEstimate ?? 0) < cfg.paceTargetFills;
    const isPaceSlice = !blockAllOpens
      && fillsUnderPaceCap
      && currentQty === 0
      && Math.abs(targetNotional) >= cfg.paceMinUsd * 0.95
      && Math.abs(targetNotional) <= cfg.paceMaxUsd * 1.05;

    const minDeadbandUsd = isPaceSlice
      ? cfg.paceMinUsd * 0.95
      : Math.max(cfg.minRebalanceUsd ?? 2500, (cfg.relativeDeadbandFrac ?? 0.15) * Math.abs(targetNotional));

    const isFullExit = Math.abs(targetNotional) < 1e-6 && Math.abs(currentQty) > 0;
    const isFlip = currentQty !== 0 && targetNotional !== 0 && Math.sign(currentQty) !== Math.sign(targetNotional);
    const reducing = Math.abs(targetNotional) < Math.abs(currentNotional);

    // Force cap-breach trims even if smaller than ordinary rebalance deadband!
    if (!isFullExit && !isFlip && !(reducing && bookExceedsCap) && Math.abs(deltaNotional) < minDeadbandUsd) {
      continue;
    }

    const inc = snap?.qtyIncrement ?? 0.0001;
    const dec = snap?.qtyDecimals ?? 4;
    const minQty = snap?.minQty ?? inc;
    const pxInc = snap?.priceIncrement ?? 0.0001;

    if (isFullExit || isFlip) {
      const closeSide = currentQty > 0 ? 'sell' : 'buy';
      const closeQty = Math.abs(currentQty);
      nextCooldowns[symbol] = nowMs + cfg.flipCooldownMs;
      nextFlipLocks[symbol] = { closedSide: Math.sign(currentQty), untilMs: nowMs + cfg.flipCooldownMs };
      delete nextEntryPrices[symbol];
      if (closeQty >= minQty * 0.5 || pos.absQtyText) {
        seq += 1;
        closeOrders.push({
          priority: 'close',
          reason: isFlip ? 'signal_flip_close' : 'signal_exit',
          meta: { qtyIncrement: inc, qtyDecimals: dec, minQty, priceIncrement: pxInc, markPx, multiplier: mult },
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
      continue;
    }

    if (!reducing && (blockAllOpens || snap?.tradableForOpen === false)) {
      continue;
    }
    const side = deltaNotional > 0 ? 'buy' : 'sell';
    if (!reducing && side === 'sell' && snap?.shortable === false) {
      continue;
    }

    const sliceCapUsd = !reducing && isPaceSlice
      ? Math.min(maxOrderUsd, cfg.paceMaxUsd)
      : maxOrderUsd;
    const cappedDeltaUsd = reducing
      ? Math.abs(deltaNotional)
      : Math.min(Math.abs(deltaNotional), sliceCapUsd);

    const limitPriceStr = !reducing ? formatHyperliquidLimitPrice(markPx, pxInc, side, cfg.limitCollarBps) : null;
    const worstValuationPx = !reducing
      ? Math.max(markPx, Number(limitPriceStr) || markPx) * mult
      : markPx * mult;

    // Value opening/adding order at worst of mark and limit price * multiplier so single order NEVER exceeds 24.2% (<25% venue rule)!
    const maxSafeQtyUsd = !reducing ? Math.min(cappedDeltaUsd, hardOrderCapUsd) : cappedDeltaUsd;
    const qty = floorToIncrement(maxSafeQtyUsd / worstValuationPx, inc, dec);
    if (qty < minQty || qty * worstValuationPx < cfg.minOrderUsd) continue;
    seq += 1;
    if (!reducing && isPaceSlice) {
      nextPaceLastAt[symbol] = nowMs;
    }
    const request = !reducing
      ? {
          client_order_id: `mf1.${commit8}.${seq}`,
          symbol,
          asset_class: 'crypto',
          side,
          type: 'limit',
          qty: formatQty(qty, dec),
          limit_price: limitPriceStr,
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
      meta: { qtyIncrement: inc, qtyDecimals: dec, minQty, priceIncrement: pxInc, markPx, multiplier: mult },
      request,
      estNotionalUsd: qty * worstValuationPx,
    };
    if (reducing) closeOrders.push(orderEntry);
    else openOrders.push(orderEntry);
  }

  // IMPORTANT INVARIANT: Do NOT subtract unfilled proposed closeOrders from projectedGrossUsd before fills confirm,
  // and DO include reservedPendingGrossUsd of working open orders!
  let projectedGrossUsd = currentBookGrossUsd + reservedPendingGrossUsd;
  let projectedNetUsd = reservedPendingNetUsd;
  for (const [symbol, pos] of positionsBySymbol.entries()) {
    if (!PERP_SYMBOL_RE.test(symbol)) continue;
    const snap = bySymbol.get(symbol);
    const mult = snap?.multiplier ?? 1;
    const signedUsd = Number(pos.qty ?? 0) * (snap?.markPx || pos.markPrice || pos.avgCost || 0) * mult;
    projectedNetUsd += signedUsd;
  }

  openOrders.sort((a, b) => {
    const aSign = a.request.side === 'buy' ? 1 : -1;
    const bSign = b.request.side === 'buy' ? 1 : -1;
    const aHedges = projectedNetUsd !== 0 && aSign !== Math.sign(projectedNetUsd) ? 1 : 0;
    const bHedges = projectedNetUsd !== 0 && bSign !== Math.sign(projectedNetUsd) ? 1 : 0;
    return bHedges - aHedges;
  });

  const grossCapUsd = equity * activeGrossCapLev;
  const netCapUsd = equity * cfg.maxNetDeltaFrac;
  const boundedOpenOrders = [];
  if (!blockAllOpens) {
    for (const entry of openOrders) {
      const signedOrderUsd = entry.request.side === 'buy' ? entry.estNotionalUsd : -entry.estNotionalUsd;
      if (projectedGrossUsd + entry.estNotionalUsd > grossCapUsd + 1e-6) continue;
      if (Math.abs(projectedNetUsd + signedOrderUsd) > netCapUsd + 1e-6) continue;
      projectedGrossUsd += entry.estNotionalUsd;
      projectedNetUsd += signedOrderUsd;
      boundedOpenOrders.push(entry);
    }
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
    activeGrossCapLev,
  };
}
