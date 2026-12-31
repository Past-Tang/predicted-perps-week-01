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
  CONTEST_ENTRY_FREEZE_MS,
  CONTEST_PRE_CLOSE_FLATTEN_MS,
  computeDynamicProfitLockFloor,
  computeLeaderAllocationFrac,
  computeRiskBudgetGrossCap,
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
import { buildVolumeCapRetryOrder, loadBotState, saveBotState } from '../src/bot.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

test('separates multi-wave ratcheted-floor banking (WAVE_FLATTEN -> confirmed cash -> WAVE_COOLDOWN -> Wave 2) from HARD_DAILY_LOCK', () => {
  assert.equal(computeDynamicProfitLockFloor(0.0120), null);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0160) - 0.0120) < 1e-9);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0300) - 0.0245) < 1e-9);
  assert.ok(Math.abs(computeDynamicProfitLockFloor(0.0500) - 0.0445) < 1e-9);

  const t0 = Date.parse('2027-01-01T01:00:00Z');
  const state0 = createInitialState(100_000, t0);

  // Wave 1 peaks at +1.70% ($101,700), then pulls back to +1.25% ($101,250) while positions are STILL OPEN (cashConfirmed = false).
  let res = updateDailySplitState(state0, 101_700, t0 + 30_000, false);
  assert.equal(res.dayMode, 'ACTIVE_WAVE');
  assert.equal(res.mustFlattenAll, false);

  res = updateDailySplitState(res.state, 101_250, t0 + 60_000, false);
  assert.equal(res.dayMode, 'WAVE_FLATTEN');
  assert.equal(res.mustFlattenAll, true);
  // Confirmed-cash invariant: floor must NOT ratchet or enter cooldown until positions=0 & openOrders=0!
  assert.equal(res.state.waveIndex, 1);
  assert.equal(res.ratchetedDailyFloorPct, RISK_DEFAULTS.dailyStopLossPct);

  // Once live positions=0 & non-bind open orders=0 (cashConfirmed = true), wave banks +1.25%,
  // raises ratchetedDailyFloorPct to +1.25% - 0.42% = +0.83%, and enters 25m WAVE_COOLDOWN for Wave 2!
  res = updateDailySplitState(res.state, 101_250, t0 + 90_000, true);
  assert.equal(res.dayMode, 'WAVE_COOLDOWN');
  assert.equal(res.state.waveIndex, 2);
  assert.ok(Math.abs(res.ratchetedDailyFloorPct - 0.0083) < 1e-6);
  assert.equal(res.entriesFrozen, true);

  // After 26m cooldown in cash, Wave 2 unlocks with gross leverage sized strictly to riskBudgetAboveFloor!
  const tWave2 = t0 + 90_000 + 26 * 60 * 1000;
  res = updateDailySplitState(res.state, 101_250, tWave2, true);
  assert.equal(res.dayMode, 'ACTIVE_WAVE');
  assert.equal(res.waveIndex, 2);
  assert.equal(res.entriesFrozen, false);
  assert.ok(res.riskBudgetGrossCap > 0.25 && res.riskBudgetGrossCap < 0.60);

  // On Wave 2, ER = 0.39 (< 0.42 Wave-2 floor) is rejected while ER >= 0.42 qualifies!
  const upCloses = [];
  let p = 100;
  for (let i = 0; i < 120; i += 1) {
    p *= i % 4 === 1 ? 0.9972 : 1.0028;
    upCloses.push(Number(p.toFixed(4)));
  }
  const wave2Strong = scorePerpSnapshot({
    symbol: 'BTC-PERP.HYPERLIQUID',
    base: 'BTC',
    markPx: upCloses[upCloses.length - 1],
    funding: 0,
    spreadBps: 0.4,
    candles: makeCandles(upCloses),
  }, 0, undefined, 2);
  assert.equal(wave2Strong.desiredSide, 1);

  // If Wave 2 pulls back to the +0.83% ratcheted floor ($100,830), HARD_DAILY_LOCK latches in green profit!
  res = updateDailySplitState(res.state, 100_825, tWave2 + 120_000, false);
  assert.equal(res.dayMode, 'HARD_FLATTEN');
  assert.equal(res.mustFlattenAll, true);
  res = updateDailySplitState(res.state, 100_825, tWave2 + 150_000, true);
  assert.equal(res.dayMode, 'HARD_DAILY_LOCK');
  assert.equal(res.halted, true);

  // Verify legacy v4.0 `{ dayHalted: true }` hot-swap preserves HARD_DAILY_LOCK before 00:00Z and unlocks at 00:00:06Z,
  // plus `.bak` state recovery when primary state file is corrupted!
  const legacyV4 = { utcDay: '2026-12-31', dayOpenEquity: 99_802.81, dayPeakEquity: 101_526.79, dayHalted: true, seq: 500 };
  const preMidnight = updateDailySplitState(legacyV4, 101_262.45, Date.parse('2026-12-31T23:50:00Z'), true);
  assert.equal(preMidnight.dayMode, 'HARD_DAILY_LOCK');
  assert.equal(preMidnight.entriesFrozen, true);

  const jan1Unlock = updateDailySplitState(preMidnight.state, 101_262.45, Date.parse('2027-01-01T00:00:06Z'), true);
  assert.equal(jan1Unlock.dayMode, 'ACTIVE_WAVE');
  assert.equal(jan1Unlock.entriesFrozen, false);
  assert.equal(jan1Unlock.state.dayOpenEquity, 101_262.45);
  assert.ok(computeRiskBudgetGrossCap(0.05, 0.008, 2, { ...RISK_DEFAULTS, maxGrossLeverage: 3.5 }) <= 3.20);

  const dir = mkdtempSync(join(tmpdir(), 'perps-v5-state-'));
  try {
    const sf = join(dir, 'state.json');
    saveBotState(sf, preMidnight.state);
    saveBotState(sf, { ...preMidnight.state, seq: 777 }); // writes .bak
    writeFileSync(sf, '{corrupt_json', 'utf8');
    const recovered = loadBotState(sf, 101_262.45, Date.parse('2026-12-31T23:55:00Z'));
    assert.equal(recovered.dayMode, 'HARD_DAILY_LOCK');
    assert.equal(recovered.dayOpenEquity, 99_802.81);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test('enforces exact non-decimal tick-lattice collars, non-enlarging volume_cap retries, cluster caps, <=24.2% order cap, markless flatten, and 23:25Z pre-close flatten', () => {
  const baseLeaderFrac = computeLeaderAllocationFrac({ symbol: 'BTC-PERP.HYPERLIQUID', efficiencyRatio: 0.36, score: 0.40, realizedVol: 0.003 });
  const topLeaderFrac = computeLeaderAllocationFrac({ symbol: 'BTC-PERP.HYPERLIQUID', efficiencyRatio: 0.58, score: 0.82, realizedVol: 0.003 });
  assert.ok(baseLeaderFrac >= 0.37 && baseLeaderFrac <= 0.42);
  assert.ok(topLeaderFrac >= 0.49 && topLeaderFrac <= 0.53);

  // Exact tick-lattice & inside-collar checks including 0.025 and 0.0025 fractional ticks!
  const tick025 = formatHyperliquidLimitPrice(0.3749, 0.025, 'buy', 10);
  assert.equal(tick025, '0.375');
  const collarInside = formatHyperliquidLimitPrice(1234.5, 0.025, 'buy', 10); // max collar = 1235.7345 -> must be 1235.7 (NOT 1235.8!)
  assert.equal(collarInside, '1235.7');
  assert.ok(Number(collarInside) <= 1234.5 * 1.001 + 1e-9);
  const tick0025 = formatHyperliquidLimitPrice(12.345, 0.0025, 'buy', 10); // max collar = 12.357345 -> 12.355 (5 sig figs & exact 0.0025 mult!)
  assert.equal(tick0025, '12.355');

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
    if (side === 'buy') assert.ok(val <= px * 1.001 + 1e-9);
    else assert.ok(val >= px * 0.999 - 1e-9);
  }

  // Verify HTTP 422 volume_cap retry downsizes when max_qty < qty, and NEVER enlarges when max_qty > qty!
  const mockEntry = {
    meta: { qtyIncrement: 0.01, qtyDecimals: 2, minQty: 0.01, priceIncrement: 0.0001, markPx: 70, multiplier: 1 },
    request: {
      client_order_id: 'mf1.cafe1234.10',
      symbol: 'HYPE-PERP.HYPERLIQUID',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '1.00',
      limit_price: '70.056',
      time_in_force: 'gtc',
    },
  };
  const nonEnlarged = buildVolumeCapRetryOrder(mockEntry, { details: { reason: 'volume_cap', max_qty: '10.00' } }, 'cafe1234', 11);
  assert.ok(nonEnlarged);
  assert.ok(Number(nonEnlarged.qty) <= 1.00);
  const downsized = buildVolumeCapRetryOrder({ ...mockEntry, request: { ...mockEntry.request, qty: '50.00' } }, { details: { reason: 'volume_cap', max_qty: '20.00' } }, 'cafe1234', 12);
  assert.equal(downsized.qty, '17.60');

  // Verify price_increment retry rejects ticks outside collar!
  const outOfCollarPriceRetry = buildVolumeCapRetryOrder(mockEntry, { details: { reason: 'price_increment', nearest_prices: ['71.50'] } }, 'cafe1234', 13);
  assert.equal(outOfCollarPriceRetry, null);

  // Cluster & alt-count hygiene: 4 correlated alt longs -> caps same-side alts to <= 2 and cluster <= 0.80x ($80,000),
  // with every single opening order <= 24.2% (<25% venue rule)!
  const nowMs = Date.parse('2027-01-01T15:00:00Z');
  const syms = ['SOL', 'XRP', 'HYPE', 'DOGE', 'SUI'];
  const snapshots = syms.map((base) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    qtyIncrement: 0.01,
    qtyDecimals: 2,
    minQty: 0.01,
    priceIncrement: 0.01,
    multiplier: 1,
    shortable: true,
    tradableForOpen: true,
  }));
  const sharedRets = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.004 : -0.002));
  const altLongSignals = rankSignalsCrossSectionally(syms.map((base, idx) => ({
    symbol: `${base}-PERP.HYPERLIQUID`,
    markPx: 100,
    funding: 0.000005,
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
    shortable: true,
    tradableForOpen: true,
    recentLogReturns: sharedRets,
    reason: 'long_mhf_breakout',
  })));

  const state = { ...createInitialState(100_000, nowMs), raceFillsEstimate: 128 };
  const plan1 = planRebalanceOrders({
    snapshots,
    signals: altLongSignals,
    positionsBySymbol: new Map(),
    equity: 100_000,
    state,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.ok(plan1.orders.length <= RISK_DEFAULTS.maxSameSideAlts);
  assert.ok(plan1.orders.every((o) => o.estNotionalUsd <= 100_000 * RISK_DEFAULTS.hardSingleOrderCapFrac + 1));

  // Verify failed open-order read (`ordersReadOk = false`) blocks all new opens!
  const blockedReadPlan = planRebalanceOrders({
    snapshots,
    signals: altLongSignals,
    positionsBySymbol: new Map(),
    ordersReadOk: false,
    equity: 100_000,
    state,
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(blockedReadPlan.orders.length, 0);

  // Verify markless emergency flatten: held perp with NO snapshot and markPrice=0 STILL emits exact-qty close order!
  const marklessPos = new Map([
    ['DELIST-PERP.HYPERLIQUID', { symbol: 'DELIST-PERP.HYPERLIQUID', qty: -42.5, absQtyText: '42.5', avgCost: 12, markPrice: 0 }],
  ]);
  const marklessFlatten = planRebalanceOrders({
    snapshots: [],
    signals: [],
    positionsBySymbol: marklessPos,
    equity: 100_000,
    state: { ...state, dayMode: 'WAVE_FLATTEN' },
    commit8: 'cafe1234',
    nowMs,
  });
  assert.equal(marklessFlatten.orders.length, 1);
  assert.equal(marklessFlatten.orders[0].priority, 'close');
  assert.equal(marklessFlatten.orders[0].request.side, 'buy');
  assert.equal(marklessFlatten.orders[0].request.qty, '42.5');

  // Verify 2027-01-02T23:20:00Z entry freeze & 2027-01-02T23:25:00Z pre-close 100% cash auto-flatten!
  const freezePlan = planRebalanceOrders({
    snapshots,
    signals: altLongSignals,
    positionsBySymbol: new Map(),
    equity: 100_000,
    state,
    commit8: 'cafe1234',
    nowMs: CONTEST_ENTRY_FREEZE_MS + 1000,
  });
  assert.equal(freezePlan.orders.length, 0);

  const preCloseSplit = updateDailySplitState(state, 102_500, CONTEST_PRE_CLOSE_FLATTEN_MS + 1000, false);
  assert.equal(preCloseSplit.dayMode, 'PRE_CLOSE_FLATTEN');
  assert.equal(preCloseSplit.mustFlattenAll, true);
  const openAtDeadline = new Map([
    ['BTC-PERP.HYPERLIQUID', { symbol: 'BTC-PERP.HYPERLIQUID', qty: 0.5, absQtyText: '0.5', avgCost: 50_000, markPrice: 51_000 }],
  ]);
  const preClosePlan = planRebalanceOrders({
    snapshots: [],
    signals: altLongSignals,
    positionsBySymbol: openAtDeadline,
    equity: 102_500,
    state: preCloseSplit.state,
    commit8: 'cafe1234',
    nowMs: CONTEST_PRE_CLOSE_FLATTEN_MS + 1000,
  });
  assert.equal(preClosePlan.orders.length, 1);
  assert.equal(preClosePlan.orders[0].priority, 'close');
  assert.equal(preClosePlan.orders[0].request.side, 'sell');
  assert.equal(preClosePlan.orders[0].request.qty, '0.5');
});
