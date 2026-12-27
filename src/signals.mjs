// Symmetric Long/Short Funding-Carry + Volatility-Normalized Momentum engine.
// Designed for annualized MPPM(gamma=10): high win-rate carry tilt with strict extension guards.

export const SIGNAL_DEFAULTS = {
  minCandles: 36,
  fastEma: 12,
  slowEma: 36,
  rsiPeriod: 14,
  volPeriod: 20,
  efficiencyPeriod: 16,
  minEfficiencyRatio: 0.18,
  entryThreshold: 0.45,
  holdThreshold: 0.15,
  paceSignalThreshold: 0.15,
  paceMaxSpreadBps: 3.0,
  paceMajors: ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID', 'SOL-PERP.HYPERLIQUID'],
  extremeFundingRate: 0.00015, // +0.015%/hr (+1.5 bps/hr)
  negativeFundingBoost: -0.00005, // -0.005%/hr (-0.5 bps/hr)
  rsiOverbought: 76,
  rsiOversold: 24,
  minVol: 0.0008, // floor 8 bps per 15m bar for calm BTC/ETH sessions
  maxBarVol: 0.040, // skip chaotic >4.0% 15m sigma spikes
  maxSpreadBps: 6.0,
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
  // Align carry symmetrically: short bias when funding is elevated and trend rolls over;
  // long bias when funding is negative or neutral with upward impulse.
  let carryScore = 0;
  let blockLong = false;
  let blockShort = false;

  if (fundingRate >= cfg.extremeFundingRate) {
    carryScore = trendDiff <= 0 ? -0.45 : -0.25;
    blockLong = true;
  } else if (fundingRate <= -cfg.extremeFundingRate) {
    carryScore = trendDiff >= 0 ? 0.45 : 0.25;
    blockShort = true;
  } else if (fundingRate <= cfg.negativeFundingBoost && trendDiff >= 0) {
    carryScore = 0.22;
  } else if (fundingRate >= -cfg.negativeFundingBoost && trendDiff <= 0) {
    carryScore = -0.14;
  } else {
    carryScore = clamp(-fundingRate / cfg.extremeFundingRate, -1, 1) * 0.12;
  }
  return { carryScore, blockLong, blockShort };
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
  const rawTrendDiff = (fast - slow) / slow;
  const emaSpreadVol = clamp(rawTrendDiff / (realizedVol * 1.8), -2.5, 2.5);

  // Recent 3-bar impulse captures momentum turning points early without chasing.
  const prevClose = closes[Math.max(0, closes.length - 4)];
  const shortImpulse = prevClose > 0 ? clamp(((markPx - prevClose) / prevClose) / (realizedVol * 1.6), -2, 2) : 0;
  const zScore = computeBreakoutZScore(candles.slice(0, -1), markPx, cfg.volPeriod);
  const rsi = computeRsi(closes, cfg.rsiPeriod);

  const { carryScore, blockLong, blockShort } = evaluateFundingCarry(funding, rawTrendDiff, cfg);
  const basisBps = Number(snapshot?.basisBps ?? 0);
  const basisTilt = Number.isFinite(basisBps) && Math.abs(basisBps) > 3
    ? clamp(-basisBps / cfg.basisTiltCapBps, -1, 1) * 0.08
    : 0;

  const rawMomentum = clamp(emaSpreadVol * 0.48 + shortImpulse * 0.30 + (zScore / 3) * 0.22, -1, 1);
  // Dampen choppy, low-efficiency signals to avoid whipsaw in sideways ranges.
  const effMultiplier = efficiencyRatio < cfg.minEfficiencyRatio ? 0.62 : Math.min(1.12, 0.82 + 0.38 * efficiencyRatio);
  const momentumComponent = clamp(rawMomentum * effMultiplier, -1, 1);
  let score = clamp(momentumComponent * 0.72 + carryScore + basisTilt, -1, 1);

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

  const entryReady = efficiencyRatio >= cfg.minEfficiencyRatio;
  let desiredSide = 0;
  if (currentSide > 0) {
    desiredSide = score > cfg.holdThreshold ? 1 : (entryReady && score <= -cfg.entryThreshold ? -1 : 0);
  } else if (currentSide < 0) {
    desiredSide = score < -cfg.holdThreshold ? -1 : (entryReady && score >= cfg.entryThreshold ? 1 : 0);
  } else if (entryReady && score >= cfg.entryThreshold) {
    desiredSide = 1;
  } else if (entryReady && score <= -cfg.entryThreshold) {
    desiredSide = -1;
  }

  const isPaceMajor = cfg.paceMajors.includes(snapshot?.symbol ?? '');
  const tightSpread = spreadBps === null || spreadBps <= cfg.paceMaxSpreadBps;
  const paceEligible = !blocked && isPaceMajor && tightSpread && Math.abs(score) >= cfg.paceSignalThreshold;

  return {
    ...baseResult,
    realizedVol,
    efficiencyRatio,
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
    reason: desiredSide > 0 ? `long_conviction${guardNote}` : desiredSide < 0 ? `short_conviction${guardNote}` : `flat${guardNote}`,
  };
}

/**
 * Cross-sectional relative-momentum + funding-carry pairing adjustment:
 * Centers common crypto beta across scored instruments so strongest relative LONG and
 * weakest positive-funding SHORT pair cleanly instead of stacking 100% one-way beta.
 */
export function rankSignalsCrossSectionally(signals, currentSidesBySymbol = new Map(), cfg = SIGNAL_DEFAULTS) {
  const active = signals.filter((s) => !s.holdExisting && s.reason !== 'insufficient_candles' && !String(s.reason).startsWith('wide_spread'));
  if (active.length < 3) return signals;

  const meanScore = active.reduce((acc, s) => acc + s.score, 0) / active.length;
  const adjusted = signals.map((sig) => {
    if (sig.holdExisting || !active.includes(sig)) return sig;
    // Partial market-beta centering (30% de-meaning) preserves absolute conviction while curbing 4-way herd beta.
    const centered = clamp(sig.score - 0.30 * meanScore, -1, 1);
    return { ...sig, centeredScore: centered };
  });

  // Identify #1 relative LONG and #1 relative SHORT candidates for spread-pair bonus when dispersed.
  const ranked = adjusted.filter((s) => typeof s.centeredScore === 'number').sort((a, b) => b.centeredScore - a.centeredScore);
  const topLong = ranked[0];
  const topShort = ranked[ranked.length - 1];
  const dispersion = topLong && topShort ? topLong.centeredScore - topShort.centeredScore : 0;

  return adjusted.map((sig) => {
    if (typeof sig.centeredScore !== 'number') return sig;
    let finalScore = sig.centeredScore;
    let pairTag = '';
    if (dispersion >= 0.42) {
      if (sig.symbol === topLong.symbol && sig.funding <= cfg.extremeFundingRate * 0.6 && sig.rsi < cfg.rsiOverbought) {
        finalScore = clamp(finalScore + 0.06, -1, 1);
        pairTag = '_rel_top_long';
      } else if (sig.symbol === topShort.symbol && sig.funding >= 0 && sig.rsi > cfg.rsiOversold) {
        finalScore = clamp(finalScore - 0.06, -1, 1);
        pairTag = '_rel_top_short';
      }
    }

    const currentSide = Number(currentSidesBySymbol.get(sig.symbol) ?? 0);
    const entryReady = sig.efficiencyRatio >= cfg.minEfficiencyRatio;
    const guardBlocked = String(sig.reason).includes('_guard') || String(sig.reason).includes('_block_');
    let desiredSide = 0;
    if (currentSide > 0) {
      desiredSide = finalScore > cfg.holdThreshold ? 1 : (!guardBlocked && entryReady && finalScore <= -cfg.entryThreshold ? -1 : 0);
    } else if (currentSide < 0) {
      desiredSide = finalScore < -cfg.holdThreshold ? -1 : (!guardBlocked && entryReady && finalScore >= cfg.entryThreshold ? 1 : 0);
    } else if (!guardBlocked && entryReady && finalScore >= cfg.entryThreshold) {
      desiredSide = 1;
    } else if (!guardBlocked && entryReady && finalScore <= -cfg.entryThreshold) {
      desiredSide = -1;
    }

    const isPaceMajor = cfg.paceMajors.includes(sig.symbol);
    const tightSpread = sig.spreadBps === null || sig.spreadBps <= cfg.paceMaxSpreadBps;
    const paceEligible = !guardBlocked && isPaceMajor && tightSpread && Math.abs(finalScore) >= cfg.paceSignalThreshold;

    return {
      ...sig,
      score: finalScore,
      desiredSide,
      paceEligible,
      reason: desiredSide > 0
        ? `long_conviction${pairTag}`
        : desiredSide < 0
          ? `short_conviction${pairTag}`
          : sig.reason,
    };
  });
}
