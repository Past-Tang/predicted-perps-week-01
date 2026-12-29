import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractPerpBase,
  isTradableHyperliquidPerp,
  parseMetaAndAssetCtxs,
  computeSpreadBps,
} from '../src/hyperliquid-feeds.mjs';
import {
  scorePerpSnapshot,
  rankSignalsCrossSectionally,
  computeRsi,
  computeRealizedVol,
  computeTrendEfficiency,
  evaluateFundingCarry,
} from '../src/signals.mjs';
import {
  computeDynamicProfitLockFloor,
  createInitialState,
  countSignificantFigures,
  enforceGrossAndNetCaps,
  evaluatePositionStop,
  floorToIncrement,
  formatHyperliquidLimitPrice,
  isProtectedBindOrder,
  isValidRaceCommit8,
  planRebalanceOrders,
  updateDailySplitState,
  RISK_DEFAULTS,
} from '../src/risk.mjs';
import { buildVolumeCapRetryOrder } from '../src/bot.mjs';

function makeCandles(closes, stepMs = 15 * 60 * 1000, startMs = 1_700_000_000_000) {
  return closes.map((c, idx) => ({
    t: startMs + idx * stepMs,
    o: idx > 0 ? closes[idx - 1] : c,
    h: c * 1.002,
    l: c * 0.998,
    c,
    v: 100,
  }));
}

test('strictly filters tradable Hyperliquid perpetuals and rejects spot BTC-USD', () => {
  assert.equal(extractPerpBase('BTC-PERP.HYPERLIQUID'), 'BTC');
  assert.equal(extractPerpBase('BTC-USD'), null);
  assert.equal(extractPerpBase('AAPL'), null);

  assert.equal(
    isTradableHyperliquidPerp({ symbol: 'ETH-PERP.HYPERLIQUID', asset_class: 'crypto', instrument_type: 'perp', status: 'active', tradable: true, close_only: false }),
    true,
  );
  assert.equal(
    isTradableHyperliquidPerp({ symbol: 'BTC-USD', asset_class: 'crypto', instrument_type: 'spot', status: 'active', tradable: true, close_only: false }),
    false,
  );
  assert.equal(
    isTradableHyperliquidPerp({ symbol: 'SOL-PERP.HYPERLIQUID', asset_class: 'crypto', instrument_type: 'perp', status: 'active', tradable: true, close_only: true }),
    false,
  );
});

test('parses Hyperliquid metaAndAssetCtxs, computes spread bps, and sorts by liquidity', () => {
  const instruments = [
    { symbol: 'BTC-PERP.HYPERLIQUID', base: 'BTC', qtyIncrement: 0.00001, qtyDecimals: 5, minQty: 0.00001, priceIncrement: 0.1 },
    { symbol: 'NEAR-PERP.HYPERLIQUID', base: 'NEAR', qtyIncrement: 0.1, qtyDecimals: 1, minQty: 0.1, priceIncrement: 0.00001 },
  ];
  const payload = [
    { universe: [{ name: 'NEAR', maxLeverage: 10 }, { name: 'BTC', maxLeverage: 40 }, { name: 'UNLISTED', maxLeverage: 5 }] },
    [
      { markPx: '2.24', oraclePx: '2.239', midPx: '2.24', funding: '0.00001', openInterest: '1000', dayNtlVlm: '8000000', impactPxs: ['2.239', '2.241'] },
      { markPx: '50000', oraclePx: '50000', midPx: '50000', funding: '0.0000125', openInterest: '50000', dayNtlVlm: '1200000000', impactPxs: ['49999', '50001'] },
      { markPx: '1', oraclePx: '1', midPx: '1', funding: '0', openInterest: '1', dayNtlVlm: '999999999999', impactPxs: ['1', '1'] },
    ],
  ];
  const snaps = parseMetaAndAssetCtxs(payload, instruments, 10);
  assert.equal(snaps.length, 2);
  assert.equal(snaps[0].symbol, 'BTC-PERP.HYPERLIQUID');
  assert.ok(computeSpreadBps(['49999', '50001'], 50000) < 1);
  assert.ok(snaps[1].spreadBps > 8 && snaps[1].spreadBps < 9.5);
});

test('rounds quantities strictly down to exact instrument qty_increment', () => {
  assert.equal(floorToIncrement(0.1234567, 0.00001, 5), 0.12345);
  assert.equal(floorToIncrement(12.999, 1, 0), 12);
  assert.equal(floorToIncrement(3.49, 0.1, 1), 3.4);
  assert.equal(floorToIncrement(0.009, 0.01, 2), 0);
});

test('sniper ER>=0.32 + aligned EMAs + funding-aware L/S selection blocks chop and holds winners down to ER>=0.18', () => {
  // Smooth high-efficiency uptrend (ER ~0.45 >= 0.32, RSI ~72 < 76, bullAligned = true).
  const upCloses = [];
  let p = 100;
  for (let i = 0; i < 48; i += 1) {
    p *= i % 3 === 1 ? 0.9976 : 1.0032;
    upCloses.push(Number(p.toFixed(4)));
  }
  const longSig = scorePerpSnapshot({
    symbol: 'SOL-PERP.HYPERLIQUID',
    base: 'SOL',
    markPx: upCloses[upCloses.length - 1],
    funding: -0.00004,
    spreadBps: 0.5,
    basisBps: -4,
    candles: makeCandles(upCloses),
  }, 0);
  assert.equal(longSig.desiredSide, 1);
  assert.ok(longSig.score >= 0.42);
  assert.ok(computeTrendEfficiency(upCloses, 16) >= 0.32);

  // Choppy low-efficiency oscillation (ER < 0.32) MUST NOT open a fresh position!
  const chopCloses = [];
  p = 100;
  for (let i = 0; i < 48; i += 1) {
    p *= i % 2 === 0 ? 1.0035 : 0.9970;
    chopCloses.push(Number(p.toFixed(4)));
  }
  const chopSig = scorePerpSnapshot({
    symbol: 'BTC-PERP.HYPERLIQUID',
    base: 'BTC',
    markPx: chopCloses[chopCloses.length - 1],
    funding: 0,
    spreadBps: 0.4,
    candles: makeCandles(chopCloses),
  }, 0);
  assert.ok(chopSig.efficiencyRatio < 0.32);
  assert.equal(chopSig.desiredSide, 0);
  assert.equal(chopSig.paceEligible, false);

  // Negative-momentum perp paying positive hourly funding boosts SHORT sniper entry!
  const downCloses = [];
  p = 100;
  for (let i = 0; i < 48; i += 1) {
    p *= i % 3 === 1 ? 1.0024 : 0.9968;
    downCloses.push(Number(p.toFixed(4)));
  }
  const shortSig = scorePerpSnapshot({
    symbol: 'BTC-PERP.HYPERLIQUID',
    base: 'BTC',
    markPx: downCloses[downCloses.length - 1],
    funding: 0.000035, // +0.0035%/hr paid to shorts
    spreadBps: 0.4,
    basisBps: 5,
    candles: makeCandles(downCloses),
  }, 0);
  assert.equal(shortSig.desiredSide, -1);
  assert.ok(shortSig.score <= -0.42);

  // Elevated funding > +0.0025%/hr penalizes LONG, and >= +0.010%/hr hard-blocks LONG.
  const elevatedLongCarry = evaluateFundingCarry(0.00005, 0.004);
  assert.ok(elevatedLongCarry.longPenalty <= -0.16);
  const blockedLongCarry = evaluateFundingCarry(0.00012, 0.004);
  assert.equal(blockedLongCarry.blockLong, true);

  // Overbought parabolic rally must be guarded against late long entry.
  const parabolic = Array.from({ length: 48 }, (_, i) => Number((100 * 1.005 ** i).toFixed(4)));
  const obSig = scorePerpSnapshot({
    symbol: 'ETH-PERP.HYPERLIQUID',
    base: 'ETH',
    markPx: parabolic[parabolic.length - 1],
    funding: 0,
    spreadBps: 0.5,
    candles: makeCandles(parabolic),
  }, 0);
  assert.equal(obSig.desiredSide, 0);
  assert.match(obSig.reason, /rsi_ob_guard/);
  assert.ok(computeRealizedVol(upCloses, 20) > 0);
  assert.ok(computeRsi(upCloses, 14) > 50);
});

test('HOLD_EXISTING preserves open position on transient insufficient_candles while enforcing mark stops', () => {
  // Short candle snapshot (< 36 bars) while holding LONG ETH-PERP must NOT flatten!
  const shortCandles = makeCandles([1600, 1602, 1605]);
  const holdSig = scorePerpSnapshot({
    symbol: 'ETH-PERP.HYPERLIQUID',
    base: 'ETH',
    markPx: 1605,
    funding: 0.00001,
    spreadBps: 0.6,
    candles: shortCandles,
  }, 1);
  assert.equal(holdSig.holdExisting, true);
  assert.equal(holdSig.desiredSide, 1);
  assert.match(holdSig.reason, /HOLD_EXISTING/);

  const nowMs = Date.parse('2026-12-28T02:00:00Z');
  const state = createInitialState(100_000, nowMs);
  const snapshots = [{ symbol: 'ETH-PERP.HYPERLIQUID', markPx: 1605, qtyIncrement: 0.0001, qtyDecimals: 4, minQty: 0.0001 }];
  const positions = new Map([
    ['ETH-PERP.HYPERLIQUID', { symbol: 'ETH-PERP.HYPERLIQUID', qty: 5, absQtyText: '5', avgCost: 1600, markPrice: 1605 }],
  ]);
  const planHold = planRebalanceOrders({
    snapshots,
    signals: [holdSig],
    positionsBySymbol: positions,
    equity: 100_000,
    state,
    commit8: 'deadbeef',
    nowMs,
  });
  assert.equal(planHold.orders.length, 0);

  // Even during insufficient_candles, an adverse mark move (-1.5% stop) MUST still close the position!
  const crashSnap = [{ symbol: 'ETH-PERP.HYPERLIQUID', markPx: 1570, qtyIncrement: 0.0001, qtyDecimals: 4, minQty: 0.0001 }];
  const planStop = planRebalanceOrders({
    snapshots: crashSnap,
    signals: [{ ...holdSig, markPx: 1570 }],
    positionsBySymbol: positions,
    equity: 100_000,
    state,
    commit8: 'deadbeef',
    nowMs,
  });
  assert.equal(planStop.orders.length, 1);
  assert.equal(planStop.orders[0].priority, 'close');
  assert.equal(planStop.orders[0].reason, 'position_stop_loss');
});

test('arms per-position breakeven (+0.75% -> +0.20%), uncapped HWM trail (>=+1.40% -> peak-0.65%), and -1.1% hard stop', () => {
  const longPos = { symbol: 'ETH-PERP.HYPERLIQUID', qty: 1, avgCost: 2000 };
  // +0.80% peak arms +0.20% initial breakeven lock without prematurely choking at +0.50%.
  const armed = evaluatePositionStop(longPos, 2016, { side: 1, peakPnlPct: 0.002 });
  assert.equal(armed.stopped, false);
  assert.ok(armed.peakPnlPct >= 0.0075);

  const lockHit = evaluatePositionStop(longPos, 2003.5, { side: 1, peakPnlPct: armed.peakPnlPct });
  assert.equal(lockHit.stopped, true);
  assert.equal(lockHit.reason, 'position_breakeven_lock');

  // Uncapped per-position HWM trail: +3.00% peak trails at +2.35% (2000 * 1.0235 = 2047).
  const runnerHold = evaluatePositionStop(longPos, 2052, { side: 1, peakPnlPct: 0.03 });
  assert.equal(runnerHold.stopped, false);
  const runnerLocked = evaluatePositionStop(longPos, 2046, { side: 1, peakPnlPct: 0.03 });
  assert.equal(runnerLocked.stopped, true);
  assert.equal(runnerLocked.reason, 'position_hwm_trail_lock');

  const shortPos = { symbol: 'BTC-PERP.HYPERLIQUID', qty: -0.2, avgCost: 50_000 };
  const hardStop = evaluatePositionStop(shortPos, 50_600, null);
  assert.equal(hardStop.stopped, true);
  assert.equal(hardStop.reason, 'position_stop_loss');
});

test('enforces uncapped dynamic HWM trailing ratchet (peak-0.12%), sub-par lock guard ($99,960..$100,035), -0.18% hard stop, and 00:00Z rollover', () => {
  // Verify exact dynamic floor anchors: <+0.18% -> null, +0.18% -> +0.08%, +0.32% -> +0.20%, +0.50% -> +0.38%, +1.00% -> +0.88%, +1.60% -> +1.48%.
  assert.equal(computeDynamicProfitLockFloor(0.0015), null);
  assert.equal(computeDynamicProfitLockFloor(0.0018), 0.0008);
  assert.equal(computeDynamicProfitLockFloor(0.0028), 0.0008);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0032) - 0.0020) < 1e-9);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0050) - 0.0038) < 1e-9);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0100) - 0.0088) < 1e-9);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0160) - 0.0148) < 1e-9);

  const t0 = Date.parse('2026-12-29T14:00:00Z');
  const state = createInitialState(100_000, t0);

  // Seamless 00:00:00Z rollover on an unhalted day NEVER halts or flattens healthy positions!
  const midUnHalted = Date.parse('2026-12-30T00:00:01Z');
  let res = updateDailySplitState(state, 99_900, midUnHalted);
  assert.equal(res.halted, false);
  assert.equal(res.awaitingMidnightUnlock, false);
  assert.equal(res.state.dayOpenEquity, 99_900);

  // Sub-par lock guard: dayOpen = $99,900, peak hits $100,090 (+0.190% >= +0.18%, < +0.32%),
  // then pulls back to $99,975 (+0.075% <= +0.08% floor, inside [$99,960, $100,035) sub-par band).
  // Must NOT halt -$25 shy of $100,000 par!
  res = updateDailySplitState(res.state, 100_090, midUnHalted + 30_000);
  assert.equal(res.halted, false);
  assert.equal(res.lockedFloorPct, 0.0008);

  res = updateDailySplitState(res.state, 99_975, midUnHalted + 60_000);
  assert.equal(res.subParGuardActive, true);
  assert.equal(res.halted, false);

  // Now trend breaks out to +1.00% ($99,900 * 1.01 = $100,899) -> never halts while rising, arms +0.88% HWM floor!
  res = updateDailySplitState(res.state, 100_899, midUnHalted + 120_000);
  assert.equal(res.halted, false);
  assert.ok(Math.abs(res.lockedFloorPct - 0.0088) < 1e-6);

  // Pullback to +0.87% ($99,900 * 1.0087 = $100,769.13) banks 87%+ of breakout into cash!
  res = updateDailySplitState(res.state, 100_769.13, midUnHalted + 180_000);
  assert.equal(res.halted, true);
  assert.match(res.haltReason, /hwm_profit_lock/);

  // At 00:00:02Z next UTC day after a halted split, awaitingMidnightUnlock is true until 00:00:05Z!
  const nextMidnight2s = Date.parse('2026-12-31T00:00:02Z');
  res = updateDailySplitState(res.state, 100_769.13, nextMidnight2s);
  assert.equal(res.halted, false);
  assert.equal(res.awaitingMidnightUnlock, true);

  const nextMidnight6s = Date.parse('2026-12-31T00:00:06Z');
  res = updateDailySplitState(res.state, 100_769.13, nextMidnight6s);
  assert.equal(res.awaitingMidnightUnlock, false);
  assert.equal(res.lockedFloorPct, null);

  // Hard daily stop-loss at -0.18% ($100,769.13 * (1 - 0.0019) = $100,577.67).
  res = updateDailySplitState(res.state, 100_577, nextMidnight6s + 10_000);
  assert.equal(res.halted, true);
  assert.match(res.haltReason, /daily_stop_loss/);
});

test('triple-locks bind orders, validates commit8, and plans close-first tagged orders', () => {
  assert.equal(isProtectedBindOrder({ client_order_id: 'mf1:abc123', symbol: 'BTC-PERP.HYPERLIQUID' }), true);
  assert.equal(isProtectedBindOrder({ client_order_id: 'mf1.abcdef12.1', symbol: 'BTC-USD' }), true);
  assert.equal(isProtectedBindOrder({ client_order_id: 'mf1.abcdef12.1', symbol: 'BTC-PERP.HYPERLIQUID' }), false);
  assert.equal(isValidRaceCommit8('a1b2c3d4'), true);
  assert.equal(isValidRaceCommit8('0000000'), false);

  const nowMs = Date.parse('2026-12-27T08:00:00Z');
  const state = createInitialState(100_000, nowMs);
  const snapshots = [
    { symbol: 'BTC-PERP.HYPERLIQUID', markPx: 50_000, qtyIncrement: 0.00001, qtyDecimals: 5, minQty: 0.00001 },
    { symbol: 'ETH-PERP.HYPERLIQUID', markPx: 2_000, qtyIncrement: 0.0001, qtyDecimals: 4, minQty: 0.0001 },
  ];
  const signals = [
    { symbol: 'BTC-PERP.HYPERLIQUID', desiredSide: -1, score: -0.8, realizedVol: 0.0045 },
    { symbol: 'ETH-PERP.HYPERLIQUID', desiredSide: 1, score: 0.85, realizedVol: 0.0045 },
  ];
  const positions = new Map([
    ['BTC-PERP.HYPERLIQUID', { symbol: 'BTC-PERP.HYPERLIQUID', qty: 0.25, absQtyText: '0.25', avgCost: 50_000, markPrice: 50_000 }],
  ]);

  const plan = planRebalanceOrders({
    snapshots,
    signals,
    positionsBySymbol: positions,
    equity: 100_000,
    state,
    commit8: 'deadbeef',
    nowMs,
  });

  // First order must be closing the old long BTC before opening short BTC or long ETH.
  assert.equal(plan.orders[0].priority, 'close');
  assert.equal(plan.orders[0].request.side, 'sell');
  assert.equal(plan.orders[0].request.qty, '0.25');
  for (const o of plan.orders) {
    assert.match(o.request.client_order_id, /^mf1\.deadbeef\.\d+$/);
    assert.equal(o.request.asset_class, 'crypto');
    if (o.priority === 'open') {
      assert.ok(o.estNotionalUsd <= 100_000 * RISK_DEFAULTS.maxOrderFrac + 1);
    }
  }
});

test('formats 5-sig-fig collared limits, retries HTTP 422 volume_cap (0.88x), and enforces 0.30x/0.20x/40m/25%/<14-fill caps', () => {
  // Verify Hyperliquid <= 5 significant figures & exact price_increment compliance across all 7 live perps.
  const samples = [
    [49920.3, 0.1, 'buy'],
    [1595.92, 0.01, 'sell'],
    [812.28, 0.0001, 'buy'],
    [60.621, 0.0001, 'buy'],
    [2.198, 0.00001, 'sell'],
    [0.8024, 0.000001, 'buy'],
  ];
  for (const [px, inc, side] of samples) {
    const formatted = formatHyperliquidLimitPrice(px, inc, side, 8);
    const val = Number(formatted);
    assert.ok(val > 0);
    if (formatted.includes('.')) {
      assert.ok(countSignificantFigures(formatted) <= 5, `sigfigs exceeded for ${formatted}`);
    }
    const rem = Math.abs(val / inc - Math.round(val / inc));
    assert.ok(rem < 1e-6, `not multiple of ${inc}: ${formatted}`);
  }

  // Verify HTTP 422 volume_cap adaptive retry resizes to floor(max_qty * 0.88) with fresh mf1.<commit8>.<seq>.
  const mockEntry = {
    meta: { qtyIncrement: 0.01, qtyDecimals: 2, minQty: 0.01, priceIncrement: 0.0001, markPx: 70 },
    request: {
      client_order_id: 'mf1.cafe1234.10',
      symbol: 'HYPE-PERP.HYPERLIQUID',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '50.00',
      limit_price: '70.056',
      time_in_force: 'gtc',
    },
  };
  const retried = buildVolumeCapRetryOrder(mockEntry, { details: { reason: 'volume_cap', max_qty: '20.00' } }, 'cafe1234', 11);
  assert.ok(retried);
  assert.equal(retried.qty, '17.60');
  assert.equal(retried.client_order_id, 'mf1.cafe1234.11');

  const nowMs = Date.parse('2026-12-29T15:00:00Z');
  const syms = ['BTC', 'ETH', 'SOL', 'ZEC', 'HYPE', 'XRP', 'NEAR'];
  const snapshots = syms.map((base) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    qtyIncrement: 0.01,
    qtyDecimals: 2,
    minQty: 0.01,
    priceIncrement: 0.01,
  }));
  // Even if all 7 fire LONG simultaneously, gross <= $30,000 (0.30x), net delta <= $20,000 (0.20x), max 3 positions!
  const allLongSignals = rankSignalsCrossSectionally(syms.map((base, idx) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    funding: 0.000005 * idx,
    spreadBps: 1.0,
    efficiencyRatio: 0.45,
    bullAligned: true,
    bullHoldAligned: true,
    rsi: 58,
    desiredSide: 1,
    score: 0.85 - idx * 0.04,
    realizedVol: 0.002,
    holdExisting: false,
    paceEligible: false,
    reason: 'long_sniper',
  })));

  const state = { ...createInitialState(100_000, nowMs), raceFillsEstimate: 16 };
  const plan = planRebalanceOrders({
    snapshots,
    signals: allLongSignals,
    positionsBySymbol: new Map(),
    equity: 100_000,
    state,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.ok(plan.orders.length <= RISK_DEFAULTS.maxConcurrentPositions);
  const totalGross = plan.orders.reduce((acc, o) => acc + o.estNotionalUsd, 0);
  const totalNet = plan.orders.reduce((acc, o) => acc + (o.request.side === 'buy' ? o.estNotionalUsd : -o.estNotionalUsd), 0);
  assert.ok(totalGross <= 100_000 * RISK_DEFAULTS.maxGrossLeverage + 1);
  assert.ok(Math.abs(totalNet) <= 100_000 * RISK_DEFAULTS.maxNetDeltaFrac + 1);
  assert.ok(plan.orders.every((o) => o.request.type === 'limit' && Boolean(o.request.limit_price)));

  // Verify direct enforceGrossAndNetCaps helper on 3 x $11,000 longs ($33,000 -> clamped to $20,000 net).
  const capped = enforceGrossAndNetCaps(new Map([['A', 11_000], ['B', 11_000], ['C', 11_000]]), 100_000);
  const sumNet = [...capped.values()].reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumNet - 20_000) < 1);

  // Verify 25% relative notional deadband suppresses micro-rebalance when |target - current| < max($1600, 0.25*|target|).
  const openTenK = new Map([
    ['BTC-PERP.HYPERLIQUID', { symbol: 'BTC-PERP.HYPERLIQUID', qty: 92, absQtyText: '92', avgCost: 100, markPrice: 100 }],
  ]);
  const noMicroPlan = planRebalanceOrders({
    snapshots: [snapshots[0]],
    signals: [{ symbol: 'BTC-PERP.HYPERLIQUID', markPx: 100, efficiencyRatio: 0.40, desiredSide: 1, score: 0.90, realizedVol: 0.002 }],
    positionsBySymbol: openTenK,
    equity: 100_000,
    state,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(noMicroPlan.orders.length, 0);

  // Verify 40m anti-whipsaw flip-lock blocks immediate entry right after closing LONG.
  const lockedState = {
    ...state,
    cooldowns: { 'BTC-PERP.HYPERLIQUID': nowMs + 35 * 60 * 1000 },
    flipLocks: { 'BTC-PERP.HYPERLIQUID': { closedSide: 1, untilMs: nowMs + 35 * 60 * 1000 } },
  };
  const flipBlockedPlan = planRebalanceOrders({
    snapshots: [snapshots[0]],
    signals: [{ symbol: 'BTC-PERP.HYPERLIQUID', markPx: 100, desiredSide: -1, score: -0.75, realizedVol: 0.002 }],
    positionsBySymbol: new Map(),
    equity: 100_000,
    state: lockedState,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(flipBlockedPlan.orders.length, 0);

  // Verify calibrated $1,500-$2,200 collared-limit PACE slice when window_fills < 14, and completely disabled at >= 14!
  const paceUnder14 = { ...createInitialState(100_000, nowMs), raceFillsEstimate: 5 };
  const pacePlan = planRebalanceOrders({
    snapshots: [snapshots[0]],
    signals: [{ symbol: 'BTC-PERP.HYPERLIQUID', markPx: 100, desiredSide: 0, score: 0.31, realizedVol: 0.002, paceEligible: true }],
    positionsBySymbol: new Map(),
    equity: 100_000,
    state: paceUnder14,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(pacePlan.orders.length, 1);
  assert.ok(pacePlan.orders[0].estNotionalUsd >= 1500 && pacePlan.orders[0].estNotionalUsd <= 2200);
  assert.equal(pacePlan.orders[0].request.type, 'limit');
  assert.equal(pacePlan.orders[0].reason, 'pace_calibrated_slice');

  const paceAt14 = { ...createInitialState(100_000, nowMs), raceFillsEstimate: 14 };
  const disabledPacePlan = planRebalanceOrders({
    snapshots: [snapshots[0]],
    signals: [{ symbol: 'BTC-PERP.HYPERLIQUID', markPx: 100, desiredSide: 0, score: 0.31, realizedVol: 0.002, paceEligible: true }],
    positionsBySymbol: new Map(),
    equity: 100_000,
    state: paceAt14,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(disabledPacePlan.orders.length, 0);

  // Verify full flatten on UTC daily halt.
  const haltedState = { ...state, dayHalted: true, dayHaltReason: 'daily_stop_loss_-0.180pct' };
  const openPos = new Map([
    ['BTC-PERP.HYPERLIQUID', { symbol: 'BTC-PERP.HYPERLIQUID', qty: 100, absQtyText: '100', avgCost: 100, markPrice: 100 }],
    ['HYPE-PERP.HYPERLIQUID', { symbol: 'HYPE-PERP.HYPERLIQUID', qty: -100, absQtyText: '100', avgCost: 100, markPrice: 100 }],
  ]);
  const haltPlan = planRebalanceOrders({
    snapshots,
    signals: allLongSignals,
    positionsBySymbol: openPos,
    equity: 100_000,
    state: haltedState,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(haltPlan.orders.length, 2);
  assert.ok(haltPlan.orders.every((o) => o.priority === 'close'));
  assert.equal(haltPlan.orders.find((o) => o.request.symbol === 'BTC-PERP.HYPERLIQUID').request.side, 'sell');
  assert.equal(haltPlan.orders.find((o) => o.request.symbol === 'HYPE-PERP.HYPERLIQUID').request.side, 'buy');
});
