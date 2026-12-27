// MPPM(gamma=10) convexity, zero-liquidation leverage cap, UTC daily split protection,
// and triple-locked bind order guard for predicted-perps-week-01.

import { PERP_SYMBOL_RE } from './hyperliquid-feeds.mjs';

export const RISK_DEFAULTS = {
  maxGrossLeverage: 0.75, // v2 MPPM(10) low-variance cap: <= 0.75x gross notional
  maxNetDeltaFrac: 0.35, // beta cap: |longNotional - shortNotional| <= 0.35 * equity
  maxSinglePerpFrac: 0.16, // max 16% equity per perp
  maxOrderFrac: 0.10, // max 10% equity per single order (safely below 25% cap)
  maxConcurrentPositions: 3, // max 3 open perps at once
  minRebalanceFrac: 0.022, // 2.2% rebalance deadband on full positions
  minOrderUsd: 50,
  targetBarVol: 0.0028, // 28 bps per 15m bar reference volatility
  perPositionStopPct: 0.015, // -1.5% adverse mark move closes single perp (<= 0.24% equity impact)
  breakevenArmPct: 0.0065, // once unrealized >= +0.65%, arm profit-protect stop
  breakevenLockPct: 0.0018, // lock +0.18% gain on armed winners
  flipCooldownMs: 20 * 60 * 1000, // 20m per-symbol flip/whipsaw cooldown
  stopCooldownMs: 30 * 60 * 1000, // 30m cooldown after per-position stop
  dailyStopLossPct: -0.0035, // -0.35% UTC daily split hard stop
  profitLockTiers: [
    { peakPct: 0.0135, lockPct: 0.0098 },
    { peakPct: 0.0075, lockPct: 0.0050 },
    { peakPct: 0.0040, lockPct: 0.0024 },
    { peakPct: 0.0018, lockPct: 0.0008 },
  ],
  paceTargetFills: 12, // ensure gates.window_fills >= 10 comfortably with low variance
  paceSliceUsd: 2200, // compact $1,500-$3,000 calibrated slice
  paceMinUsd: 1500,
  paceMaxUsd: 3000,
  paceCooldownMs: 12 * 60 * 1000, // stagger pace slices across time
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
    raceFillsEstimate: 0,
    cooldowns: {}, // { symbol: unlockTimestampMs }
    flipLocks: {}, // { symbol: { closedSide, untilMs } }
    paceLastAt: {}, // { symbol: lastPaceOrderMs }
    entryPrices: {}, // { symbol: { side, avgCost, peakPnlPct, openedAtMs } }
  };
}

/** Updates UTC daily split boundary, peak equity, hard stop-loss, and 4-tier profit-lock ratchet. */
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
    next.utcDay = day;
    next.dayOpenEquity = equity;
    next.dayPeakEquity = equity;
    next.dayLockedFloorPct = null;
    next.dayHalted = false;
    next.dayHaltReason = null;
  }

  if (equity > next.dayPeakEquity) {
    next.dayPeakEquity = equity;
  }

  const dayReturnPct = (equity - next.dayOpenEquity) / next.dayOpenEquity;
  const peakReturnPct = (next.dayPeakEquity - next.dayOpenEquity) / next.dayOpenEquity;

  // Check highest reached profit-lock tier (ratchet only moves upward).
  for (const tier of cfg.profitLockTiers) {
    if (peakReturnPct >= tier.peakPct) {
      if (next.dayLockedFloorPct === null || tier.lockPct > next.dayLockedFloorPct) {
        next.dayLockedFloorPct = tier.lockPct;
      }
      break;
    }
  }

  if (!next.dayHalted) {
    if (dayReturnPct <= cfg.dailyStopLossPct) {
      next.dayHalted = true;
      next.dayHaltReason = `daily_stop_loss_${(dayReturnPct * 100).toFixed(2)}pct`;
    } else if (next.dayLockedFloorPct !== null && dayReturnPct <= next.dayLockedFloorPct) {
      next.dayHalted = true;
      next.dayHaltReason = `profit_lock_hit_${(dayReturnPct * 100).toFixed(2)}pct_floor_${(next.dayLockedFloorPct * 100).toFixed(2)}pct`;
    }
  }

  return {
    state: next,
    dayReturnPct,
    peakReturnPct,
    lockedFloorPct: next.dayLockedFloorPct,
    halted: next.dayHalted,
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

export function computeTargetAllocations(signals, equity, state, nowMs = Date.now(), positionsBySymbol = new Map(), cfg = RISK_DEFAULTS) {
  const targets = new Map();
  for (const sig of signals) targets.set(sig.symbol, 0);
  if (state.dayHalted || !(equity > 0)) {
    return targets;
  }

  // Partition candidates into: (a) continuing existing positions, (b) fresh conviction entries, (c) low-variance pace slices.
  const heldContinuing = [];
  const freshConviction = [];
  const paceCandidates = [];

  for (const sig of signals) {
    const pos = positionsBySymbol.get(sig.symbol);
    const currentQty = Number(pos?.qty ?? 0);
    const currentSide = Math.sign(currentQty);
    const markPx = Number(sig.markPx || pos?.markPrice || 0);
    const currentNotional = currentQty * markPx;

    // Transient missing-candles / wide-spread hold guard: preserve exact existing notional.
    if (sig.holdExisting && currentSide !== 0) {
      heldContinuing.push({ sig, desiredUsd: currentNotional, lockedHold: true });
      continue;
    }

    const cooldownUntil = Number(state.cooldowns?.[sig.symbol] ?? 0);
    if (nowMs < cooldownUntil) continue;

    // Enforce 20-minute flip lock so a closed LONG cannot immediately whipsaw into SHORT (or vice versa).
    const flipLock = state.flipLocks?.[sig.symbol];
    const desiredSide = sig.desiredSide;
    if (desiredSide !== 0 && flipLock && nowMs < Number(flipLock.untilMs ?? 0) && desiredSide !== flipLock.closedSide) {
      continue;
    }
    // Also prevent in-position single-tick side flip within 20 minutes of opening (flatten instead).
    const openedAtMs = Number(state.entryPrices?.[sig.symbol]?.openedAtMs ?? 0);
    if (currentSide !== 0 && desiredSide !== 0 && desiredSide !== currentSide && openedAtMs > 0 && nowMs - openedAtMs < cfg.flipCooldownMs) {
      continue;
    }

    if (desiredSide !== 0) {
      const volScale = Math.min(1.25, Math.max(0.40, cfg.targetBarVol / Math.max(sig.realizedVol, 0.0008)));
      const convictionScale = Math.min(1, Math.max(0.55, Math.abs(sig.score)));
      const absFrac = Math.min(cfg.maxSinglePerpFrac, cfg.maxSinglePerpFrac * volScale * convictionScale);
      const desiredUsd = desiredSide * absFrac * equity;
      if (currentSide === desiredSide) {
        heldContinuing.push({ sig, desiredUsd, lockedHold: false });
      } else {
        freshConviction.push({ sig, desiredUsd });
      }
      continue;
    }

    // Pace helper: when cumulative fills < paceTargetFills (12), allow compact $1,500-$3,000 slice on tight-spread majors.
    const fillsSoFar = Number(state.raceFillsEstimate ?? 0);
    const lastPaceAt = Number(state.paceLastAt?.[sig.symbol] ?? 0);
    if (fillsSoFar < cfg.paceTargetFills && sig.paceEligible && (currentSide !== 0 || nowMs - lastPaceAt >= cfg.paceCooldownMs)) {
      const paceSide = Math.sign(sig.score);
      if (paceSide !== 0 && !(flipLock && nowMs < Number(flipLock.untilMs ?? 0) && paceSide !== flipLock.closedSide)) {
        const sliceUsd = Math.min(cfg.paceMaxUsd, Math.max(cfg.paceMinUsd, Math.min(cfg.paceSliceUsd, equity * 0.025)));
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

/** Check per-position hard stop-loss and armed breakeven profit lock for long or short perp. */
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
  if (peakPnlPct >= cfg.breakevenArmPct && pnlPct <= cfg.breakevenLockPct) {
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

    const isPaceSlice = !state.dayHalted
      && Number(state.raceFillsEstimate ?? 0) < cfg.paceTargetFills
      && Math.abs(targetNotional) >= cfg.paceMinUsd * 0.85
      && Math.abs(targetNotional) <= cfg.paceMaxUsd * 1.05;
    const rebalanceFloorUsd = isPaceSlice
      ? cfg.paceMinUsd * 0.8
      : Math.max(cfg.minOrderUsd, equity * cfg.minRebalanceFrac);

    const isFullExit = Math.abs(targetNotional) < 1e-6 && Math.abs(currentQty) > 0;
    const isFlip = currentQty !== 0 && targetNotional !== 0 && Math.sign(currentQty) !== Math.sign(targetNotional);
    if (!isFullExit && !isFlip && Math.abs(deltaNotional) < rebalanceFloorUsd) {
      continue;
    }

    const inc = snap?.qtyIncrement ?? 0.0001;
    const dec = snap?.qtyDecimals ?? 4;
    const minQty = snap?.minQty ?? inc;

    if (isFullExit || isFlip) {
      const closeSide = currentQty > 0 ? 'sell' : 'buy';
      const closeQty = Math.abs(currentQty);
      nextFlipLocks[symbol] = { closedSide: Math.sign(currentQty), untilMs: nowMs + cfg.flipCooldownMs };
      delete nextEntryPrices[symbol];
      if (closeQty >= minQty * 0.5) {
        seq += 1;
        closeOrders.push({
          priority: 'close',
          reason: state.dayHalted ? state.dayHaltReason : stoppedSymbols.has(symbol) ? stoppedSymbols.get(symbol) : isFlip ? 'signal_flip_close' : 'signal_exit',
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
      if (!isFlip || state.dayHalted || stoppedSymbols.has(symbol)) continue;
      // After close, open capped slice on the new side.
      const openUsd = Math.min(Math.abs(targetNotional), maxOrderUsd);
      const openQty = floorToIncrement(openUsd / markPx, inc, dec);
      if (openQty >= minQty && openUsd >= cfg.minOrderUsd) {
        seq += 1;
        openOrders.push({
          priority: 'open',
          reason: 'signal_flip_open',
          request: {
            client_order_id: `mf1.${commit8}.${seq}`,
            symbol,
            asset_class: 'crypto',
            side: targetNotional > 0 ? 'buy' : 'sell',
            type: 'market',
            qty: formatQty(openQty, dec),
            time_in_force: 'gtc',
          },
          estNotionalUsd: openQty * markPx,
        });
      }
      continue;
    }

    // Same-side scale up or partial trim. If <12 fills so far, slice additions cleanly to build window_fills safely.
    const reducing = Math.abs(targetNotional) < Math.abs(currentNotional);
    const sliceCapUsd = !reducing && Number(state.raceFillsEstimate ?? 0) < cfg.paceTargetFills && sig?.paceEligible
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
    const orderEntry = {
      priority: reducing ? 'close' : 'open',
      reason: reducing ? 'risk_trim' : (isPaceSlice ? 'pace_calibrated_slice' : 'signal_scale_in'),
      request: {
        client_order_id: `mf1.${commit8}.${seq}`,
        symbol,
        asset_class: 'crypto',
        side: deltaNotional > 0 ? 'buy' : 'sell',
        type: 'market',
        qty: formatQty(qty, dec),
        time_in_force: 'gtc',
      },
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
