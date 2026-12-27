import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractPerpBase,
  isTradableHyperliquidPerp,
  parseMetaAndAssetCtxs,
  computeSpreadBps,
} from '../src/hyperliquid-feeds.mjs';
import { scorePerpSnapshot, computeRsi, computeRealizedVol, evaluateFundingCarry } from '../src/signals.mjs';
import {
  createInitialState,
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
  // Realistic wave uptrend keeping RSI below overbought guard (~62-70).
  const upCloses = [];
  let p = 100;
  for (let i = 0; i < 48; i += 1) {
    p *= i % 3 === 1 ? 0.9968 : 1.0028;
    upCloses.push(Number(p.toFixed(4)));
  }
  const longSig = scorePerpSnapshot({
    symbol: 'SOL-PERP.HYPERLIQUID',
    base: 'SOL',
    markPx: upCloses[upCloses.length - 1],
    funding: -0.00008,
    spreadBps: 0.5,
    basisBps: -2,
    candles: makeCandles(upCloses),
  }, 0);
  assert.equal(longSig.desiredSide, 1);
  assert.ok(longSig.score > 0.30);

  const downCloses = [];
  p = 100;
  for (let i = 0; i < 48; i += 1) {
    p *= i % 3 === 1 ? 1.0032 : 0.9972;
    downCloses.push(Number(p.toFixed(4)));
  }
  const shortSig = scorePerpSnapshot({
    symbol: 'BTC-PERP.HYPERLIQUID',
    base: 'BTC',
    markPx: downCloses[downCloses.length - 1],
    funding: 0.00022,
    spreadBps: 0.4,
    basisBps: 4,
    candles: makeCandles(downCloses),
  }, 0);
  assert.equal(shortSig.desiredSide, -1);
  assert.ok(shortSig.score < -0.30);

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

test('arms trailing breakeven lock and enforces hard per-position stop-loss', () => {
  const longPos = { symbol: 'ETH-PERP.HYPERLIQUID', qty: 1, avgCost: 2000 };
  const armed = evaluatePositionStop(longPos, 2032, { side: 1, peakPnlPct: 0.01 });
  assert.equal(armed.stopped, false);
  assert.ok(armed.peakPnlPct >= 0.015);

  const lockHit = evaluatePositionStop(longPos, 2004, { side: 1, peakPnlPct: armed.peakPnlPct });
  assert.equal(lockHit.stopped, true);
  assert.equal(lockHit.reason, 'position_breakeven_lock');

  const shortPos = { symbol: 'BTC-PERP.HYPERLIQUID', qty: -0.2, avgCost: 50_000 };
  const hardStop = evaluatePositionStop(shortPos, 51_400, null);
  assert.equal(hardStop.stopped, true);
  assert.equal(hardStop.reason, 'position_stop_loss');
});

test('enforces UTC daily hard stop-loss and 4-tier profit-lock ratchet with next-day reset', () => {
  const t0 = Date.parse('2026-12-27T01:00:00Z');
  let state = createInitialState(100_000, t0);

  // Hit +1.70% peak (locks +1.05%), pull back to +1.00% -> flatten and halt.
  let res = updateDailySplitState(state, 101_700, t0 + 1000);
  assert.equal(res.halted, false);
  assert.equal(res.lockedFloorPct, 0.0105);

  res = updateDailySplitState(res.state, 101_000, t0 + 2000);
  assert.equal(res.halted, true);
  assert.match(res.haltReason, /profit_lock_hit/);

  // Next UTC day resets cleanly.
  const nextDay = Date.parse('2026-12-28T00:01:00Z');
  res = updateDailySplitState(res.state, 101_000, nextDay);
  assert.equal(res.halted, false);
  assert.equal(res.lockedFloorPct, null);
  assert.equal(res.state.dayOpenEquity, 101_000);

  // Hard daily stop-loss at -0.75%.
  res = updateDailySplitState(res.state, 100_200, nextDay + 5000);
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

test('caps total gross leverage <= 1.35x and flattens all open perps on UTC daily halt', () => {
  const nowMs = Date.parse('2026-12-27T12:00:00Z');
  const syms = ['BTC', 'ETH', 'SOL', 'ZEC', 'HYPE', 'XRP', 'NEAR'];
  const snapshots = syms.map((base) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    qtyIncrement: 0.01,
    qtyDecimals: 2,
    minQty: 0.01,
  }));
  const signals = syms.map((base, i) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    desiredSide: i % 2 === 0 ? 1 : -1,
    score: i % 2 === 0 ? 0.95 : -0.95,
    realizedVol: 0.002,
  }));

  const state = createInitialState(100_000, nowMs);
  const plan = planRebalanceOrders({
    snapshots,
    signals,
    positionsBySymbol: new Map(),
    equity: 100_000,
    state,
    commit8: 'cafe1234',
    nowMs,
  });
  const totalOpen = plan.orders.reduce((acc, o) => acc + o.estNotionalUsd, 0);
  assert.ok(totalOpen <= 100_000 * RISK_DEFAULTS.maxGrossLeverage + 1);

  const haltedState = { ...state, dayHalted: true, dayHaltReason: 'daily_stop_loss_-0.75pct' };
  const openPos = new Map([
    ['BTC-PERP.HYPERLIQUID', { symbol: 'BTC-PERP.HYPERLIQUID', qty: 100, absQtyText: '100', avgCost: 100, markPrice: 100 }],
    ['HYPE-PERP.HYPERLIQUID', { symbol: 'HYPE-PERP.HYPERLIQUID', qty: -100, absQtyText: '100', avgCost: 100, markPrice: 100 }],
  ]);
  const haltPlan = planRebalanceOrders({
    snapshots,
    signals,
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
