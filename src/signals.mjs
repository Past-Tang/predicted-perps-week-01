// Symmetric Long/Short Funding-Carry + Volatility-Normalized Momentum engine.
// Designed for annualized MPPM(gamma=10): high win-rate carry tilt with strict extension guards.

export const SIGNAL_DEFAULTS = {
  minCandles: 36,
  fastEma: 12,
  slowEma: 36,
  rsiPeriod: 14,
  volPeriod: 20,
  entryThreshold: 0.30,
  holdThreshold: 0.12,
  extremeFundingRate: 0.00015, // +0.015%/hr (+1.5 bps/hr)
  negativeFundingBoost: -0.00005, // -0.005%/hr (-0.5 bps/hr)
  rsiOverbought: 76,
  rsiOversold: 24,
  minVol: 0.0008, // floor 8 bps per 15m bar for calm BTC/ETH sessions
  maxBarVol: 0.045, // skip chaotic >4.5% 15m sigma spikes
  maxSpreadBps: 10,
  basisTiltCapBps: 12, // mark-vs-oracle dislocation cap for mean-reversion tilt
};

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
    emaSpreadVol: 0,
    zScore: 0,
    rsi: 50,
    carryScore: 0,
    score: 0,
    desiredSide: 0,
    reason: 'insufficient_candles',
  };

  if (!(markPx > 0) || candles.length < cfg.minCandles) {
    return baseResult;
  }
  if (spreadBps !== null && spreadBps > cfg.maxSpreadBps) {
    return { ...baseResult, reason: `wide_spread_${spreadBps.toFixed(1)}bps` };
  }

  // Append live mark price as the newest evaluation point to eliminate bar-close lag.
  const closes = candles.map((c) => c.c);
  if (Math.abs(closes[closes.length - 1] - markPx) / markPx > 0.0001) {
    closes[closes.length - 1] = markPx;
  }

  const realizedVol = computeRealizedVol(closes, cfg.volPeriod);
  if (realizedVol > cfg.maxBarVol) {
    return { ...baseResult, realizedVol, reason: `high_vol_${(realizedVol * 100).toFixed(2)}pct` };
  }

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

  const momentumComponent = clamp(emaSpreadVol * 0.48 + shortImpulse * 0.30 + (zScore / 3) * 0.22, -1, 1);
  let score = clamp(momentumComponent * 0.72 + carryScore + basisTilt, -1, 1);

  // RSI / extension guard: avoid buying blown-out tops or shorting exhausted bottoms.
  let guardNote = '';
  if (score > 0 && rsi >= cfg.rsiOverbought) {
    score = Math.min(score, cfg.holdThreshold * 0.8);
    guardNote = '_rsi_ob_guard';
  } else if (score < 0 && rsi <= cfg.rsiOversold) {
    score = Math.max(score, -cfg.holdThreshold * 0.8);
    guardNote = '_rsi_os_guard';
  }
  if (score > 0 && blockLong) {
    score = Math.min(score, 0);
    guardNote += '_funding_block_long';
  }
  if (score < 0 && blockShort) {
    score = Math.max(score, 0);
    guardNote += '_funding_block_short';
  }

  let desiredSide = 0;
  if (currentSide > 0) {
    desiredSide = score >= cfg.holdThreshold ? 1 : (score <= -cfg.entryThreshold ? -1 : 0);
  } else if (currentSide < 0) {
    desiredSide = score <= -cfg.holdThreshold ? -1 : (score >= cfg.entryThreshold ? 1 : 0);
  } else if (score >= cfg.entryThreshold) {
    desiredSide = 1;
  } else if (score <= -cfg.entryThreshold) {
    desiredSide = -1;
  }

  return {
    ...baseResult,
    realizedVol,
    emaSpreadVol,
    zScore,
    rsi,
    carryScore,
    basisBps,
    score,
    desiredSide,
    reason: desiredSide > 0 ? `long_conviction${guardNote}` : desiredSide < 0 ? `short_conviction${guardNote}` : `flat${guardNote}`,
  };
}
