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
  computeMultiHorizonAlignment,
  computeRsi,
  computeRealizedVol,
  computeTrendEfficiency,
  evaluateFundingCarry,
} from '../src/signals.mjs';
import {
  computeDynamicProfitLockFloor,
  computeLeaderAllocationFrac,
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

test('multi-horizon (15m+1h+4h) + ER>=0.36 + funding-aware L/S selection blocks chop and holds winners', () => {
  // Smooth multi-horizon uptrend across 200 15m bars (50h: 15m + 1h + 4h all aligned, ER ~0.45 >= 0.36).
  const upCloses = [];
  let p = 100;
  for (let i = 0; i < 200; i += 1) {
    p *= i % 4 === 1 ? 0.9972 : 1.0028;
    upCloses.push(Number(p.toFixed(4)));
  }
  const mhfUp = computeMultiHorizonAlignment(upCloses, upCloses[upCloses.length - 1]);
  assert.equal(mhfUp.bull1h, true);
  assert.equal(mhfUp.bull4h, true);

  const longSig = scorePerpSnapshot({
    symbol: 'SOL-PERP.HYPERLIQUID',
    base: 'SOL',
    markPx: upCloses[upCloses.length - 1],
    funding: -0.00003,
    spreadBps: 0.5,
    basisBps: -3,
    bookSkewBps: 0.8,
    candles: makeCandles(upCloses),
  }, 0);
  assert.equal(longSig.desiredSide, 1);
  assert.ok(longSig.score >= 0.38);
  assert.ok(computeTrendEfficiency(upCloses, 16) >= 0.36);

  // Counter-trend 15m bounce against bearish 4h trend MUST be blocked by multi-horizon filter!
  const bear4hBounce15m = [];
  p = 120;
  for (let i = 0; i < 160; i += 1) {
    p *= 0.9975;
    bear4hBounce15m.push(Number(p.toFixed(4)));
  }
  for (let i = 0; i < 20; i += 1) {
    p *= 1.0012;
    bear4hBounce15m.push(Number(p.toFixed(4)));
  }
  const counterSig = scorePerpSnapshot({
    symbol: 'ETH-PERP.HYPERLIQUID',
    base: 'ETH',
    markPx: bear4hBounce15m[bear4hBounce15m.length - 1],
    funding: 0,
    spreadBps: 0.5,
    candles: makeCandles(bear4hBounce15m),
  }, 0);
  assert.notEqual(counterSig.desiredSide, 1);

  // Choppy low-efficiency oscillation (ER < 0.36) MUST NOT open a fresh position!
  const chopCloses = [];
  p = 100;
  for (let i = 0; i < 64; i += 1) {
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
  assert.ok(chopSig.efficiencyRatio < 0.36);
  assert.equal(chopSig.desiredSide, 0);
  assert.equal(chopSig.paceEligible, false);

  // Multi-horizon downtrend paying positive hourly funding boosts SHORT conviction!
  const downCloses = [];
  p = 100;
  for (let i = 0; i < 200; i += 1) {
    p *= i % 4 === 1 ? 1.0028 : 0.9972;
    downCloses.push(Number(p.toFixed(4)));
  }
  const shortSig = scorePerpSnapshot({
    symbol: 'BTC-PERP.HYPERLIQUID',
    base: 'BTC',
    markPx: downCloses[downCloses.length - 1],
    funding: 0.000035,
    spreadBps: 0.4,
    basisBps: 4,
    bookSkewBps: -0.8,
    candles: makeCandles(downCloses),
  }, 0);
  assert.equal(shortSig.desiredSide, -1);
  assert.ok(shortSig.score <= -0.38);

  // Elevated funding > +0.0030%/hr penalizes LONG, and >= +0.0080%/hr hard-blocks LONG.
  const elevatedLongCarry = evaluateFundingCarry(0.00005, 0.004);
  assert.ok(elevatedLongCarry.longPenalty <= -0.16);
  const blockedLongCarry = evaluateFundingCarry(0.00010, 0.004);
  assert.equal(blockedLongCarry.blockLong, true);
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

test('arms per-position breakeven (+0.95% -> +0.25%), uncapped runner trail (>=+1.80% -> peak-0.70%), and tight -0.75% hard stop', () => {
  const longPos = { symbol: 'ETH-PERP.HYPERLIQUID', qty: 10, avgCost: 2000 };
  const armed = evaluatePositionStop(longPos, 2020, { side: 1, peakPnlPct: 0.002 });
  assert.equal(armed.stopped, false);
  assert.ok(armed.peakPnlPct >= 0.0095);

  const lockHit = evaluatePositionStop(longPos, 2004, { side: 1, peakPnlPct: armed.peakPnlPct });
  assert.equal(lockHit.stopped, true);
  assert.equal(lockHit.reason, 'position_breakeven_lock');

  // Winning runner >= +1.80%: +3.00% peak trails uncapped at peak - 0.70% = +2.30% (2000 * 1.023 = 2046).
  const runnerHold = evaluatePositionStop(longPos, 2050, { side: 1, peakPnlPct: 0.03 });
  assert.equal(runnerHold.stopped, false);
  const runnerLocked = evaluatePositionStop(longPos, 2045, { side: 1, peakPnlPct: 0.03 });
  assert.equal(runnerLocked.stopped, true);
  assert.equal(runnerLocked.reason, 'position_hwm_trail_lock');

  // Tight -0.75% per-perp price stop (50,000 * 1.008 = 50,400 -> -0.80% on short).
  const shortPos = { symbol: 'BTC-PERP.HYPERLIQUID', qty: -0.5, avgCost: 50_000 };
  const hardStop = evaluatePositionStop(shortPos, 50_400, null);
  assert.equal(hardStop.stopped, true);
  assert.equal(hardStop.reason, 'position_stop_loss');
});

test('enforces v4.0 high-scale daily ratchet (+1.80%->+1.10% w/ $101.5k gate, >=+2.20%->peak-0.60%), -1.20% stop, and NO +0.08% micro-halt', () => {
  // No micro-halt at +0.20% or +1.50%!
  assert.equal(computeDynamicProfitLockFloor(0.0025), null);
  assert.equal(computeDynamicProfitLockFloor(0.0150), null);
  assert.equal(computeDynamicProfitLockFloor(0.0180), 0.0110);
  assert.equal(computeDynamicProfitLockFloor(0.0210), 0.0110);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0220) - 0.0160) < 1e-9);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0500) - 0.0440) < 1e-9);

  const t0 = Date.parse('2026-12-31T01:00:00Z');
  const state = createInitialState(99_700, t0);

  // Tier-1 $101,500 equity gate: dayOpen = $99,700, peak hits +1.90% ($101,594.30),
  // pulls back to +1.05% ($100,746.85 < $101,500) -> MUST NOT prematurely halt below $101,500!
  let res = updateDailySplitState(state, 101_594.30, t0 + 30_000);
  assert.equal(res.halted, false);
  assert.equal(res.lockedFloorPct, 0.0110);

  res = updateDailySplitState(res.state, 100_746.85, t0 + 60_000);
  assert.equal(res.subParGuardActive, true);
  assert.equal(res.halted, false);

  // Breakout runs to +4.00% ($99,700 * 1.04 = $103,688) -> trails uncapped at +3.40% ($103,089.80)!
  res = updateDailySplitState(res.state, 103_688, t0 + 120_000);
  assert.equal(res.halted, false);
  assert.ok(Math.abs(res.lockedFloorPct - 0.0340) < 1e-6);

  // Pullback to +3.35% ($103,039.95) banks +$3,340 daily win into cash!
  res = updateDailySplitState(res.state, 103_039.95, t0 + 180_000);
  assert.equal(res.halted, true);
  assert.match(res.haltReason, /hwm_profit_lock/);

  // Next UTC day resets and enforces disciplined -1.20% daily hard stop.
  const nextMidnight6s = Date.parse('2027-01-01T00:00:06Z');
  res = updateDailySplitState(res.state, 103_039.95, nextMidnight6s);
  assert.equal(res.halted, false);
  res = updateDailySplitState(res.state, 101_750, nextMidnight6s + 20_000);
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

test('scales 0.40x-0.55x leaders up to 1.25x-1.72x gross across <=4 positions via <=22% tranches, 45m flip-lock, and 0.88x volume_cap retry', () => {
  // Verify leader target allocation sits cleanly in [0.40x, 0.55x].
  const baseLeaderFrac = computeLeaderAllocationFrac({ efficiencyRatio: 0.36, score: 0.40, realizedVol: 0.003 });
  const topLeaderFrac = computeLeaderAllocationFrac({ efficiencyRatio: 0.58, score: 0.82, realizedVol: 0.003 });
  assert.ok(baseLeaderFrac >= 0.399 && baseLeaderFrac <= 0.42);
  assert.ok(topLeaderFrac >= 0.53 && topLeaderFrac <= 0.55);

  // Verify Hyperliquid <= 5 significant figures & exact price_increment compliance across live perps.
  const samples = [
    [49920.3, 0.1, 'buy'],
    [1595.92, 0.01, 'sell'],
    [812.28, 0.0001, 'buy'],
    [60.621, 0.0001, 'buy'],
    [2.198, 0.00001, 'sell'],
    [0.8024, 0.000001, 'buy'],
  ];
  for (const [px, inc, side] of samples) {
    const formatted = formatHyperliquidLimitPrice(px, inc, side, 10);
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

  const nowMs = Date.parse('2026-12-31T15:00:00Z');
  const syms = ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE', 'DOGE', 'SUI'];
  const snapshots = syms.map((base) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    qtyIncrement: 0.01,
    qtyDecimals: 2,
    minQty: 0.01,
    priceIncrement: 0.01,
  }));
  const allLongSignals = rankSignalsCrossSectionally(syms.map((base, idx) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    funding: 0.000005 * idx,
    spreadBps: 1.0,
    efficiencyRatio: 0.52 - idx * 0.02,
    bullAligned: true,
    bullHoldAligned: true,
    rsi: 60,
    desiredSide: 1,
    score: 0.82 - idx * 0.04,
    realizedVol: 0.003,
    holdExisting: false,
    paceEligible: false,
    reason: 'long_mhf_breakout',
  })));

  // Cycle 1: selects top 4 leaders, each targeting ~0.43x ($43k+ -> $165k = 1.65x total target!),
  // sending 4 x $22,000 (0.22x <= 25% venue rule) initial tranches = $88,000 (0.88x) in Cycle 1.
  const state = { ...createInitialState(100_000, nowMs), raceFillsEstimate: 95 };
  const plan1 = planRebalanceOrders({
    snapshots,
    signals: allLongSignals,
    positionsBySymbol: new Map(),
    equity: 100_000,
    state,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(plan1.orders.length, 4);
  const targetSum = [...plan1.targets.values()].reduce((acc, v) => acc + Math.abs(v), 0);
  assert.ok(targetSum >= 125_000 && targetSum <= 172_000 + 1);
  assert.ok(plan1.orders.every((o) => o.estNotionalUsd <= 22_001 && o.request.type === 'limit'));

  // Cycle 2 (after Cycle 1 fills): pyramids second tranche up to full ~1.65x gross conviction!
  const filledCycle1 = new Map(plan1.orders.map((o) => [
    o.request.symbol,
    { symbol: o.request.symbol, qty: Number(o.request.qty), absQtyText: o.request.qty, avgCost: 100, markPrice: 100.4 },
  ]));
  const plan2 = planRebalanceOrders({
    snapshots: snapshots.map((s) => ({ ...s, markPx: 100.4 })),
    signals: allLongSignals.map((s) => ({ ...s, markPx: 100.4 })),
    positionsBySymbol: filledCycle1,
    equity: 100_350,
    state: { ...state, seq: plan1.seq },
    commit8: 'cafe1234',
    nowMs: nowMs + 60_000,
  });
  assert.ok(plan2.orders.length >= 3);
  const totalAfterCycle2 = [...filledCycle1.values()].reduce((a, p) => a + p.qty * 100.4, 0)
    + plan2.orders.reduce((a, o) => a + o.estNotionalUsd, 0);
  assert.ok(totalAfterCycle2 >= 125_000 && totalAfterCycle2 <= 100_350 * RISK_DEFAULTS.maxGrossLeverage + 1);

  // Verify 45m anti-whipsaw flip-lock blocks immediate entry right after closing LONG.
  const lockedState = {
    ...state,
    cooldowns: { 'BTC-PERP.HYPERLIQUID': nowMs + 42 * 60 * 1000 },
    flipLocks: { 'BTC-PERP.HYPERLIQUID': { closedSide: 1, untilMs: nowMs + 42 * 60 * 1000 } },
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

  // Verify full flatten on UTC daily halt.
  const haltedState = { ...state, dayHalted: true, dayHaltReason: 'daily_stop_loss_-1.200pct' };
  const openPos = new Map([
    ['BTC-PERP.HYPERLIQUID', { symbol: 'BTC-PERP.HYPERLIQUID', qty: 400, absQtyText: '400', avgCost: 100, markPrice: 100 }],
    ['HYPE-PERP.HYPERLIQUID', { symbol: 'HYPE-PERP.HYPERLIQUID', qty: -400, absQtyText: '400', avgCost: 100, markPrice: 100 }],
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
});
