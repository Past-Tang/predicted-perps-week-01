// Symmetric Long/Short Funding-Carry + Volatility-Normalized Momentum engine.
// Designed for annualized MPPM(gamma=10): high win-rate carry tilt with strict extension guards.

export const SIGNAL_DEFAULTS = {
  minCandles: 36,
  fastEma: 12,
  slowEma: 36,
  rsiPeriod: 14,
  volPeriod: 20,
  efficiencyPeriod: 16,
  entryEfficiencyFloor: 0.32, // v3 sniper gate: block ER < 0.32 chop entries completely
  holdEfficiencyFloor: 0.18, // hold open aligned winners down to ER >= 0.18
  entryThreshold: 0.42,
  holdThreshold: 0.12,
  paceSignalThreshold: 0.28,
  paceMaxSpreadBps: 3.0,
  paceMajors: ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID', 'HYPE-PERP.HYPERLIQUID'],
  longPenaltyFundingRate: 0.000025, // > +0.0025%/hr penalizes LONG entries
  extremeFundingRate: 0.00010, // >= +0.0100%/hr hard-blocks LONG entries
  negativeFundingBoost: -0.000015, // negative funding boosts aligned LONG entries
  rsiOverbought: 76,
  rsiOversold: 24,
  minVol: 0.0008, // floor 8 bps per 15m bar for calm BTC/ETH sessions
  maxBarVol: 0.038, // skip chaotic >3.8% 15m sigma spikes
  maxSpreadBps: 4.0, // v3 tight spread filter <= 4.0 bps
  basisTiltCapBps: 12, // mark-vs-oracle dislocation cap for mean-reversion tilt
};

export function computeTrendEfficiency(closes, period = 16) {
  if (!Array.isArray(closes) || closes.length < 3) return 0;
  const n = closes.length;
  const start = Math.max(0, n - 1 - period);
  const netMove = Math.abs(closes[n - 1] - closes[start]);
  let pathMove = 0;
  for (let i = start + 1; i < n; i += 1) {
    pathMove += Math.abs(closes[i] - closes[i - 1]);
  }
  if (!(pathMove > 0)) return 0;
  return Math.min(1, netMove / pathMove);
}

export function emaSeries(values, period) {
  if (!values.length || period <= 0) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i += 1) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

export function computeRsi(closes, period = 14) {
  if (closes.length < period + 1) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i += 1) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return gains === 0 ? 50 : 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

export function computeRealizedVol(closes, period = 20) {
  if (closes.length < 3) return SIGNAL_DEFAULTS.minVol;
  const slice = closes.slice(-Math.min(closes.length, period + 1));
  const returns = [];
  for (let i = 1; i < slice.length; i += 1) {
    if (slice[i - 1] > 0 && slice[i] > 0) {
      returns.push(Math.log(slice[i] / slice[i - 1]));
    }
  }
  if (returns.length < 2) return SIGNAL_DEFAULTS.minVol;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((acc, r) => acc + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.max(SIGNAL_DEFAULTS.minVol, Math.sqrt(Math.max(0, variance)));
}

export function clamp(val, lo, hi) {
  return Math.min(hi, Math.max(lo, val));
}

export function computeBreakoutZScore(candles, currentPrice, lookback = 20) {
  if (!candles.length || !(currentPrice > 0)) return 0;
  const window = candles.slice(-Math.min(candles.length, lookback));
  const closes = window.map((c) => c.c);
  const mean = closes.reduce((a, b) => a + b, 0) / closes.length;
  const sd = Math.sqrt(closes.reduce((acc, c) => acc + (c - mean) ** 2, 0) / Math.max(1, closes.length - 1));
  if (!(sd > 0)) return 0;
  return clamp((currentPrice - mean) / sd, -3, 3);
}

export function evaluateFundingCarry(fundingRate, trendDiff, cfg = SIGNAL_DEFAULTS) {
  // Positive funding means longs pay shorts every hour.
  // v3 Sniper rules:
  // 1) Penalize LONG entries whenever hourly funding > +0.0025%/hr (0.000025); hard-block LONG at >= +0.010%/hr.
  // 2) Boost SHORT conviction on negative-momentum perps with positive funding (collect hourly carry + short alpha).
  let carryScore = 0;
  let longPenalty = 0;
  let shortPenalty = 0;
  let blockLong = false;
  let blockShort = false;

  const penaltyFloor = cfg.longPenaltyFundingRate ?? 0.000025;
  const hardBlock = cfg.extremeFundingRate ?? 0.00010;

  if (fundingRate >= hardBlock) {
    blockLong = true;
    longPenalty = -0.36;
  } else if (fundingRate > penaltyFloor) {
    const excess = clamp((fundingRate - penaltyFloor) / Math.max(1e-6, hardBlock - penaltyFloor), 0, 1);
    longPenalty = -(0.16 + 0.18 * excess);
  }

  if (fundingRate <= -hardBlock) {
    blockShort = true;
    shortPenalty = 0.36;
  } else if (fundingRate < -penaltyFloor) {
    const excess = clamp((-fundingRate - penaltyFloor) / Math.max(1e-6, hardBlock - penaltyFloor), 0, 1);
    shortPenalty = 0.16 + 0.18 * excess;
  }

  if (trendDiff < 0 && fundingRate > 0) {
    // Weak negative-momentum perp paying positive hourly funding to shorts => boost SHORT conviction!
    const carryBoost = 0.14 + 0.20 * clamp(fundingRate / 0.00005, 0, 1);
    carryScore = -carryBoost;
  } else if (trendDiff > 0 && fundingRate < 0) {
    // Strong positive-momentum perp paying negative hourly funding to longs => boost LONG conviction!
    const carryBoost = 0.14 + 0.20 * clamp(-fundingRate / 0.00005, 0, 1);
    carryScore = carryBoost;
  } else if (trendDiff > 0 && fundingRate > penaltyFloor) {
    carryScore = longPenalty;
  } else if (trendDiff < 0 && fundingRate < -penaltyFloor) {
    carryScore = shortPenalty;
  } else {
    carryScore = clamp(-fundingRate / hardBlock, -1, 1) * 0.08;
  }

  return { carryScore, longPenalty, shortPenalty, blockLong, blockShort };
}

export function scorePerpSnapshot(snapshot, currentSide = 0, cfg = SIGNAL_DEFAULTS) {
  const candles = snapshot?.candles ?? [];
  const markPx = Number(snapshot?.markPx ?? 0);
  const funding = Number(snapshot?.funding ?? 0);
  const spreadBps = snapshot?.spreadBps ?? null;
  const baseResult = {
    symbol: snapshot?.symbol ?? '',
    base: snapshot?.base ?? '',
    markPx,
    funding,
    spreadBps,
    dayNtlVlm: Number(snapshot?.dayNtlVlm ?? 0),
    realizedVol: cfg.minVol,
    efficiencyRatio: 0,
    emaSpreadVol: 0,
    zScore: 0,
    rsi: 50,
    carryScore: 0,
    basisBps: Number(snapshot?.basisBps ?? 0),
    rawMomentum: 0,
    score: 0,
    desiredSide: currentSide !== 0 ? Math.sign(currentSide) : 0,
    holdExisting: false,
    paceEligible: false,
    reason: 'insufficient_candles',
  };

  // Transient candle outage / short snapshot guard: NEVER flatten an existing position on missing candles.
  if (!(markPx > 0) || snapshot?.candleError || candles.length < cfg.minCandles) {
    if (currentSide !== 0) {
      return {
        ...baseResult,
        desiredSide: Math.sign(currentSide),
        holdExisting: true,
        reason: 'HOLD_EXISTING_insufficient_candles',
      };
    }
    return { ...baseResult, desiredSide: 0 };
  }
  if (spreadBps !== null && spreadBps > cfg.maxSpreadBps) {
    if (currentSide !== 0) {
      return {
        ...baseResult,
        desiredSide: Math.sign(currentSide),
        holdExisting: true,
        reason: `HOLD_EXISTING_wide_spread_${spreadBps.toFixed(1)}bps`,
      };
    }
    return { ...baseResult, desiredSide: 0, reason: `wide_spread_${spreadBps.toFixed(1)}bps` };
  }

  // Append live mark price as the newest evaluation point to eliminate bar-close lag.
  const closes = candles.map((c) => c.c);
  if (Math.abs(closes[closes.length - 1] - markPx) / markPx > 0.0001) {
    closes[closes.length - 1] = markPx;
  }

  const realizedVol = computeRealizedVol(closes, cfg.volPeriod);
  if (realizedVol > cfg.maxBarVol) {
    return {
      ...baseResult,
      realizedVol,
      desiredSide: 0,
      reason: `high_vol_${(realizedVol * 100).toFixed(2)}pct`,
    };
  }

  const efficiencyRatio = computeTrendEfficiency(closes, cfg.efficiencyPeriod);
  const emaFastSeries = emaSeries(closes, cfg.fastEma);
  const emaSlowSeries = emaSeries(closes, cfg.slowEma);
  const fast = emaFastSeries[emaFastSeries.length - 1];
  const slow = emaSlowSeries[emaSlowSeries.length - 1];
  const fastPrev = emaFastSeries[Math.max(0, emaFastSeries.length - 3)];
  const rawTrendDiff = (fast - slow) / slow;
  const emaSpreadVol = clamp(rawTrendDiff / (realizedVol * 1.8), -2.5, 2.5);

  // Strict EMA alignment flags for sniper entries vs open-position holds.
  const bullAligned = markPx >= fast && fast > slow && fast >= fastPrev;
  const bearAligned = markPx <= fast && fast < slow && fast <= fastPrev;
  const bullHoldAligned = fast >= slow * 0.9992;
  const bearHoldAligned = fast <= slow * 1.0008;

  // Recent 3-bar impulse captures momentum turning points early without chasing.
  const prevClose = closes[Math.max(0, closes.length - 4)];
  const shortImpulse = prevClose > 0 ? clamp(((markPx - prevClose) / prevClose) / (realizedVol * 1.6), -2, 2) : 0;
  const zScore = computeBreakoutZScore(candles.slice(0, -1), markPx, cfg.volPeriod);
  const rsi = computeRsi(closes, cfg.rsiPeriod);

  const { carryScore, longPenalty, shortPenalty, blockLong, blockShort } = evaluateFundingCarry(funding, rawTrendDiff, cfg);
  const basisBps = Number(snapshot?.basisBps ?? 0);
  const basisTilt = Number.isFinite(basisBps) && Math.abs(basisBps) > 3
    ? clamp(-basisBps / cfg.basisTiltCapBps, -1, 1) * 0.08
    : 0;

  const rawMomentum = clamp(emaSpreadVol * 0.48 + shortImpulse * 0.30 + (zScore / 3) * 0.22, -1, 1);
  const entryErFloor = cfg.entryEfficiencyFloor ?? 0.32;
  const holdErFloor = cfg.holdEfficiencyFloor ?? 0.18;
  const effMultiplier = efficiencyRatio < holdErFloor
    ? 0.50
    : efficiencyRatio < entryErFloor
      ? 0.78
      : Math.min(1.18, 0.85 + 0.42 * efficiencyRatio);
  const momentumComponent = clamp(rawMomentum * effMultiplier, -1, 1);
  let score = clamp(momentumComponent * 0.74 + carryScore + basisTilt, -1, 1);
  if (score > 0 && longPenalty < 0 && carryScore >= 0) {
    score = clamp(score + longPenalty, -1, 1);
  } else if (score < 0 && shortPenalty > 0 && carryScore <= 0) {
    score = clamp(score + shortPenalty, -1, 1);
  }

  // RSI / extension guard: avoid buying blown-out tops or shorting exhausted bottoms.
  let guardNote = '';
  let blocked = false;
  if (score > 0 && rsi >= cfg.rsiOverbought) {
    score = Math.min(score, cfg.holdThreshold * 0.8);
    guardNote = '_rsi_ob_guard';
    blocked = true;
  } else if (score < 0 && rsi <= cfg.rsiOversold) {
    score = Math.max(score, -cfg.holdThreshold * 0.8);
    guardNote = '_rsi_os_guard';
    blocked = true;
  }
  if (score > 0 && blockLong) {
    score = Math.min(score, 0);
    guardNote += '_funding_block_long';
    blocked = true;
  }
  if (score < 0 && blockShort) {
    score = Math.max(score, 0);
    guardNote += '_funding_block_short';
    blocked = true;
  }

  const canEnterLong = !blocked && efficiencyRatio >= entryErFloor && bullAligned && score >= cfg.entryThreshold;
  const canEnterShort = !blocked && efficiencyRatio >= entryErFloor && bearAligned && score <= -cfg.entryThreshold;

  let desiredSide = 0;
  if (currentSide > 0) {
    const keepLong = efficiencyRatio >= holdErFloor && bullHoldAligned && score >= cfg.holdThreshold;
    desiredSide = keepLong ? 1 : (canEnterShort ? -1 : 0);
  } else if (currentSide < 0) {
    const keepShort = efficiencyRatio >= holdErFloor && bearHoldAligned && score <= -cfg.holdThreshold;
    desiredSide = keepShort ? -1 : (canEnterLong ? 1 : 0);
  } else if (canEnterLong) {
    desiredSide = 1;
  } else if (canEnterShort) {
    desiredSide = -1;
  }

  const isPaceMajor = cfg.paceMajors.includes(snapshot?.symbol ?? '');
  const tightSpread = spreadBps === null || spreadBps <= cfg.paceMaxSpreadBps;
  const paceAligned = (score > 0 && bullAligned && funding <= cfg.longPenaltyFundingRate)
    || (score < 0 && bearAligned && funding >= -cfg.longPenaltyFundingRate);
  const paceEligible = !blocked
    && isPaceMajor
    && tightSpread
    && efficiencyRatio >= entryErFloor
    && paceAligned
    && Math.abs(score) >= cfg.paceSignalThreshold;

  return {
    ...baseResult,
    realizedVol,
    efficiencyRatio,
    bullAligned,
    bearAligned,
    bullHoldAligned,
    bearHoldAligned,
    emaSpreadVol,
    zScore,
    rsi,
    carryScore,
    basisBps,
    rawMomentum,
    score,
    desiredSide,
    holdExisting: false,
    paceEligible,
    reason: desiredSide > 0 ? `long_sniper${guardNote}` : desiredSide < 0 ? `short_sniper${guardNote}` : `flat${guardNote}`,
  };
}

/**
 * Cross-sectional relative-momentum + funding-carry pairing adjustment:
 * Centers common crypto beta across scored instruments while preserving strict ER>=0.32 & EMA alignment gates.
 */
export function rankSignalsCrossSectionally(signals, currentSidesBySymbol = new Map(), cfg = SIGNAL_DEFAULTS) {
  const active = signals.filter((s) => !s.holdExisting && s.reason !== 'insufficient_candles' && !String(s.reason).startsWith('wide_spread'));
  if (active.length < 3) return signals;

  const entryErFloor = cfg.entryEfficiencyFloor ?? 0.32;
  const holdErFloor = cfg.holdEfficiencyFloor ?? 0.18;
  const meanScore = active.reduce((acc, s) => acc + s.score, 0) / active.length;
  const adjusted = signals.map((sig) => {
    if (sig.holdExisting || !active.includes(sig)) return sig;
    const centered = clamp(sig.score - 0.25 * meanScore, -1, 1);
    return { ...sig, centeredScore: centered };
  });

  const ranked = adjusted.filter((s) => typeof s.centeredScore === 'number').sort((a, b) => b.centeredScore - a.centeredScore);
  const topLong = ranked[0];
  const topShort = ranked[ranked.length - 1];
  const dispersion = topLong && topShort ? topLong.centeredScore - topShort.centeredScore : 0;

  return adjusted.map((sig) => {
    if (typeof sig.centeredScore !== 'number') return sig;
    let finalScore = sig.centeredScore;
    let pairTag = '';
    if (dispersion >= 0.44) {
      if (sig.symbol === topLong.symbol && sig.bullAligned && sig.funding <= cfg.longPenaltyFundingRate && sig.rsi < cfg.rsiOverbought) {
        finalScore = clamp(finalScore + 0.05, -1, 1);
        pairTag = '_rel_top_long';
      } else if (sig.symbol === topShort.symbol && sig.bearAligned && sig.funding >= 0 && sig.rsi > cfg.rsiOversold) {
        finalScore = clamp(finalScore - 0.05, -1, 1);
        pairTag = '_rel_top_short';
      }
    }

    const currentSide = Number(currentSidesBySymbol.get(sig.symbol) ?? 0);
    const guardBlocked = String(sig.reason).includes('_guard') || String(sig.reason).includes('_block_');
    const canEnterLong = !guardBlocked && sig.efficiencyRatio >= entryErFloor && Boolean(sig.bullAligned) && finalScore >= cfg.entryThreshold;
    const canEnterShort = !guardBlocked && sig.efficiencyRatio >= entryErFloor && Boolean(sig.bearAligned) && finalScore <= -cfg.entryThreshold;

    let desiredSide = 0;
    if (currentSide > 0) {
      const keepLong = sig.efficiencyRatio >= holdErFloor && (sig.bullHoldAligned !== false) && finalScore >= cfg.holdThreshold;
      desiredSide = keepLong ? 1 : (canEnterShort ? -1 : 0);
    } else if (currentSide < 0) {
      const keepShort = sig.efficiencyRatio >= holdErFloor && (sig.bearHoldAligned !== false) && finalScore <= -cfg.holdThreshold;
      desiredSide = keepShort ? -1 : (canEnterLong ? 1 : 0);
    } else if (canEnterLong) {
      desiredSide = 1;
    } else if (canEnterShort) {
      desiredSide = -1;
    }

    const isPaceMajor = cfg.paceMajors.includes(sig.symbol);
    const tightSpread = sig.spreadBps === null || sig.spreadBps <= cfg.paceMaxSpreadBps;
    const paceAligned = (finalScore > 0 && Boolean(sig.bullAligned) && sig.funding <= cfg.longPenaltyFundingRate)
      || (finalScore < 0 && Boolean(sig.bearAligned) && sig.funding >= -cfg.longPenaltyFundingRate);
    const paceEligible = !guardBlocked
      && isPaceMajor
      && tightSpread
      && sig.efficiencyRatio >= entryErFloor
      && paceAligned
      && Math.abs(finalScore) >= cfg.paceSignalThreshold;

    return {
      ...sig,
      score: finalScore,
      desiredSide,
      paceEligible,
      reason: desiredSide > 0
        ? `long_sniper${pairTag}`
        : desiredSide < 0
          ? `short_sniper${pairTag}`
          : sig.reason,
    };
  });
}
