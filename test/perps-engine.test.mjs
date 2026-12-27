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
  createInitialState,
  enforceGrossAndNetCaps,
  evaluatePositionStop,
  floorToIncrement,
  isProtectedBindOrder,
  isValidRaceCommit8,
  planRebalanceOrders,
  updateDailySplitState,
  RISK_DEFAULTS,
} from '../src/risk.mjs';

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

test('scores upward trend + negative funding as LONG and downward rollover + extreme funding as SHORT', () => {
  // Smooth high-efficiency uptrend keeping RSI below overbought guard (~72 < 76).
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
    funding: -0.00008,
    spreadBps: 0.5,
    basisBps: -4,
    candles: makeCandles(upCloses),
  }, 0);
  assert.equal(longSig.desiredSide, 1);
  assert.ok(longSig.score >= 0.45);
  assert.ok(computeTrendEfficiency(upCloses, 16) >= 0.18);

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
    funding: 0.00022,
    spreadBps: 0.4,
    basisBps: 5,
    candles: makeCandles(downCloses),
  }, 0);
  assert.equal(shortSig.desiredSide, -1);
  assert.ok(shortSig.score <= -0.45);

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

  // Funding carry blocks chasing a late long with extreme positive funding.
  const carryCheck = evaluateFundingCarry(0.00025, 0.005);
  assert.equal(carryCheck.blockLong, true);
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

test('arms trailing breakeven lock (+0.65% -> +0.18%) and enforces -1.5% per-position stop-loss', () => {
  const longPos = { symbol: 'ETH-PERP.HYPERLIQUID', qty: 1, avgCost: 2000 };
  const armed = evaluatePositionStop(longPos, 2015, { side: 1, peakPnlPct: 0.004 });
  assert.equal(armed.stopped, false);
  assert.ok(armed.peakPnlPct >= 0.0065);

  const lockHit = evaluatePositionStop(longPos, 2003, { side: 1, peakPnlPct: armed.peakPnlPct });
  assert.equal(lockHit.stopped, true);
  assert.equal(lockHit.reason, 'position_breakeven_lock');

  const shortPos = { symbol: 'BTC-PERP.HYPERLIQUID', qty: -0.2, avgCost: 50_000 };
  const hardStop = evaluatePositionStop(shortPos, 50_800, null);
  assert.equal(hardStop.stopped, true);
  assert.equal(hardStop.reason, 'position_stop_loss');
});

test('enforces UTC daily -0.35% hard stop-loss and early 4-tier profit-lock ratchet (+0.18% -> +0.08%)', () => {
  const t0 = Date.parse('2026-12-28T01:00:00Z');
  const state = createInitialState(100_000, t0);

  // Hit +0.20% peak (locks Tier 1 +0.08%), pull back to +0.07% -> flatten and halt green split!
  let res = updateDailySplitState(state, 100_200, t0 + 1000);
  assert.equal(res.halted, false);
  assert.equal(res.lockedFloorPct, 0.0008);

  res = updateDailySplitState(res.state, 100_070, t0 + 2000);
  assert.equal(res.halted, true);
  assert.match(res.haltReason, /profit_lock_hit/);

  // Next UTC day resets cleanly.
  const nextDay = Date.parse('2026-12-29T00:01:00Z');
  res = updateDailySplitState(res.state, 100_070, nextDay);
  assert.equal(res.halted, false);
  assert.equal(res.lockedFloorPct, null);
  assert.equal(res.state.dayOpenEquity, 100_070);

  // Hard daily stop-loss at -0.35% ($100,070 * 0.9964 = $99,709.75).
  res = updateDailySplitState(res.state, 99_700, nextDay + 5000);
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

test('caps gross <= 0.75x, net delta <= 0.35x, max 3 positions, 20m flip cooldown, and pace slices', () => {
  const nowMs = Date.parse('2026-12-28T12:00:00Z');
  const syms = ['BTC', 'ETH', 'SOL', 'ZEC', 'HYPE', 'XRP', 'NEAR'];
  const snapshots = syms.map((base) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    qtyIncrement: 0.01,
    qtyDecimals: 2,
    minQty: 0.01,
  }));
  // Even if all 7 fire LONG simultaneously, net delta must stay <= 35% ($35,000) across <= 3 positions!
  const allLongSignals = rankSignalsCrossSectionally(syms.map((base, idx) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    funding: 0.00001 * idx,
    spreadBps: 1.0,
    efficiencyRatio: 0.45,
    rsi: 58,
    desiredSide: 1,
    score: 0.85 - idx * 0.04,
    realizedVol: 0.002,
    holdExisting: false,
    paceEligible: false,
    reason: 'long_conviction',
  })));

  const state = { ...createInitialState(100_000, nowMs), raceFillsEstimate: 15 };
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

  // Verify direct enforceGrossAndNetCaps helper on 3 x $16,000 longs ($48,000 -> clamped to $35,000 net).
  const capped = enforceGrossAndNetCaps(new Map([['A', 16_000], ['B', 16_000], ['C', 16_000]]), 100_000);
  const sumNet = [...capped.values()].reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sumNet - 35_000) < 1);

  // Verify 20m flip lock blocks immediate SHORT entry right after closing LONG.
  const lockedState = {
    ...state,
    flipLocks: { 'BTC-PERP.HYPERLIQUID': { closedSide: 1, untilMs: nowMs + 10 * 60 * 1000 } },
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

  // Verify pace helper emits compact $1,500-$3,000 slice when raceFillsEstimate < 12 on tight-spread BTC-PERP.
  const paceState = { ...createInitialState(100_000, nowMs), raceFillsEstimate: 3 };
  const pacePlan = planRebalanceOrders({
    snapshots: [snapshots[0]],
    signals: [{ symbol: 'BTC-PERP.HYPERLIQUID', markPx: 100, desiredSide: 0, score: 0.24, realizedVol: 0.002, paceEligible: true }],
    positionsBySymbol: new Map(),
    equity: 100_000,
    state: paceState,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(pacePlan.orders.length, 1);
  assert.ok(pacePlan.orders[0].estNotionalUsd >= 1500 && pacePlan.orders[0].estNotionalUsd <= 3000);
  assert.equal(pacePlan.orders[0].reason, 'pace_calibrated_slice');

  // Verify full flatten on UTC daily halt.
  const haltedState = { ...state, dayHalted: true, dayHaltReason: 'daily_stop_loss_-0.35pct' };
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
