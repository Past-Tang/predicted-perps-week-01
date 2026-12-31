// Multi-horizon Hyperliquid market-data and predicted.gg perp instrument discovery.
// Strictly zero external dependencies (Node 22+ stdlib fetch).

export const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
export const PERP_SYMBOL_RE = /^([A-Z0-9]+)-PERP\.HYPERLIQUID$/;
export const MAX_SPREAD_BPS = 4.5;
export const PACE_MAX_SPREAD_BPS = 3.0;
export const DEFAULT_CANDLE_COUNT = 196; // 49h of 15m bars -> exact 15m + 1h + 4h multi-horizon alignment
export const MAX_ACTIVE_PERPS = 18; // covers full liquid Hyperliquid perp list (BTC, ETH, SOL, HYPE, SUI, XRP, DOGE, AVAX, LINK, NEAR, UNI, AAVE, ADA, ZEC+)
const FIFTEEN_MIN_MS = 15 * 60 * 1000;

export function extractPerpBase(symbol) {
  if (typeof symbol !== 'string') return null;
  const match = PERP_SYMBOL_RE.exec(symbol.trim());
  return match ? match[1] : null;
}

export function isTradableHyperliquidPerp(inst) {
  if (!inst || typeof inst !== 'object') return false;
  if (inst.asset_class !== 'crypto') return false;
  if (inst.instrument_type !== 'perp') return false;
  if (inst.status !== 'active' || inst.tradable !== true || inst.close_only === true) return false;
  return extractPerpBase(inst.symbol) !== null;
}

export function countStepDecimals(stepText) {
  const s = String(stepText ?? '').trim();
  const dot = s.indexOf('.');
  if (dot < 0) return 0;
  return s.slice(dot + 1).replace(/0+$/, '').length;
}

export function normalizeInstrument(inst, allowHeldCloseOnly = false) {
  const base = extractPerpBase(inst?.symbol);
  const qtyIncrement = Number(inst?.qty_increment ?? 0);
  const minQty = Number(inst?.min_qty ?? 0);
  const priceIncrement = Number(inst?.price_increment ?? 0);
  if (!base || !(qtyIncrement > 0) || !(minQty > 0)) return null;
  const tradableForOpen = isTradableHyperliquidPerp(inst);
  if (!tradableForOpen && !allowHeldCloseOnly) return null;
  return {
    symbol: inst.symbol,
    base,
    qtyIncrement,
    qtyDecimals: countStepDecimals(inst.qty_increment),
    minQty,
    priceIncrement: priceIncrement > 0 ? priceIncrement : null,
    priceDecimals: countStepDecimals(inst.price_increment),
    multiplier: Number(inst.multiplier ?? 1) || 1,
    shortable: inst.shortable !== false,
    tradableForOpen,
    closeOnly: inst.close_only === true || !tradableForOpen,
  };
}

export async function fetchJsonWithTimeout(url, init = {}, timeoutMs = 15_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let bodyJson = null;
    try {
      bodyJson = JSON.parse(text);
    } catch {
      bodyJson = null;
    }
    const err = new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 280)}`);
    err.status = res.status;
    err.bodyJson = bodyJson;
    throw err;
  }
  return text ? JSON.parse(text) : {};
}

export async function discoverActivePerps(baseUrl, apiKey, symbolFilter = null, heldSymbols = null) {
  const instruments = [];
  let cursor = '';
  for (let pageIdx = 0; pageIdx < 10; pageIdx += 1) {
    const query = new URLSearchParams({
      asset_class: 'crypto',
      instrument_type: 'perp',
      limit: '200',
    });
    if (cursor) query.set('cursor', cursor);
    const url = `${baseUrl.replace(/\/+$/, '')}/v1/instruments?${query.toString()}`;
    const page = await fetchJsonWithTimeout(url, {
      headers: { authorization: `Bearer ${apiKey}` },
    }, 20_000);
    for (const item of page.items ?? []) {
      const isHeld = Boolean(heldSymbols?.has(item?.symbol));
      if (!isHeld) {
        if (!isTradableHyperliquidPerp(item)) continue;
        if (symbolFilter && symbolFilter.size > 0 && !symbolFilter.has(item.symbol)) continue;
      }
      const norm = normalizeInstrument(item, isHeld);
      if (norm) instruments.push(norm);
    }
    if (!page.next_cursor) break;
    cursor = String(page.next_cursor);
  }
  return instruments;
}

export function computeSpreadBps(impactPxs, midPx) {
  if (!Array.isArray(impactPxs) || impactPxs.length < 2) return null;
  const bid = Number(impactPxs[0]);
  const ask = Number(impactPxs[1]);
  const ref = midPx > 0 ? midPx : (bid + ask) / 2;
  if (!(bid > 0) || !(ask >= bid) || !(ref > 0)) return null;
  return ((ask - bid) / ref) * 10_000;
}

export function computeBookSkewBps(impactPxs, midPx) {
  if (!Array.isArray(impactPxs) || impactPxs.length < 2 || !(midPx > 0)) return 0;
  const bid = Number(impactPxs[0]);
  const ask = Number(impactPxs[1]);
  if (!(bid > 0) || !(ask >= bid)) return 0;
  return (((bid + ask) / 2 - midPx) / midPx) * 10_000;
}

export function parseMetaAndAssetCtxs(payload, instruments, maxPerps = MAX_ACTIVE_PERPS, heldSymbols = null) {
  if (!Array.isArray(payload) || payload.length < 2) {
    throw new Error('Unexpected Hyperliquid metaAndAssetCtxs payload');
  }
  const universe = payload[0]?.universe ?? [];
  const ctxs = payload[1] ?? [];
  const byBase = new Map(instruments.map((inst) => [inst.base, inst]));
  const snapshots = [];

  for (let i = 0; i < Math.min(universe.length, ctxs.length); i += 1) {
    const base = String(universe[i]?.name ?? '');
    const inst = byBase.get(base);
    if (!inst) continue;
    const ctx = ctxs[i] ?? {};
    const markPx = Number(ctx.markPx);
    const oraclePx = Number(ctx.oraclePx ?? markPx);
    const midPx = Number(ctx.midPx ?? markPx);
    const funding = Number(ctx.funding ?? 0);
    const openInterest = Number(ctx.openInterest ?? 0);
    const dayNtlVlm = Number(ctx.dayNtlVlm ?? 0);
    if (!(markPx > 0) || !Number.isFinite(funding)) continue;
    const spreadBps = computeSpreadBps(ctx.impactPxs, midPx);
    const spreadOk = spreadBps === null || spreadBps <= MAX_SPREAD_BPS;
    const basisBps = oraclePx > 0 ? ((markPx - oraclePx) / oraclePx) * 10_000 : 0;
    const bookSkewBps = computeBookSkewBps(ctx.impactPxs, midPx);

    snapshots.push({
      ...inst,
      markPx,
      oraclePx,
      midPx,
      funding,
      openInterest,
      dayNtlVlm,
      spreadBps,
      spreadOk,
      basisBps,
      bookSkewBps,
      maxLeverage: Number(universe[i]?.maxLeverage ?? 5) || 5,
    });
  }

  snapshots.sort((a, b) => {
    const aHeld = heldSymbols?.has(a.symbol) ? 1 : 0;
    const bHeld = heldSymbols?.has(b.symbol) ? 1 : 0;
    if (aHeld !== bHeld) return bHeld - aHeld;
    return b.dayNtlVlm - a.dayNtlVlm;
  });
  return snapshots.slice(0, Math.max(maxPerps, heldSymbols?.size ?? 0));
}

export async function fetchHyperliquidMarketCtxs(instruments, maxPerps = MAX_ACTIVE_PERPS, heldSymbols = null) {
  const payload = await fetchJsonWithTimeout(HYPERLIQUID_INFO_URL, {
    method: 'POST',
    body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
  }, 15_000);
  return parseMetaAndAssetCtxs(payload, instruments, maxPerps, heldSymbols);
}

export async function fetchCandles15m(base, count = DEFAULT_CANDLE_COUNT, nowMs = Date.now()) {
  const startTime = nowMs - (count + 4) * 15 * 60 * 1000;
  let rows = null;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      rows = await fetchJsonWithTimeout(HYPERLIQUID_INFO_URL, {
        method: 'POST',
        body: JSON.stringify({
          type: 'candleSnapshot',
          req: { coin: base, interval: '15m', startTime, endTime: nowMs },
        }),
      }, 15_000);
      if (Array.isArray(rows) && rows.length >= 36) break;
    } catch (err) {
      lastErr = err;
    }
    if (attempt === 0) {
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  if (!Array.isArray(rows)) {
    if (lastErr) throw lastErr;
    return [];
  }
  const dedupByOpen = new Map();
  for (const r of rows) {
    const t = Number(r?.t);
    const closeTime = Number(r?.T ?? (t + FIFTEEN_MIN_MS - 1));
    const o = Number(r?.o);
    const h = Number(r?.h);
    const l = Number(r?.l);
    const c = Number(r?.c);
    const v = Number(r?.v ?? 0);
    if (!Number.isFinite(t) || !(c > 0) || !(h > 0) || !(l > 0) || !(h >= l)) continue;
    dedupByOpen.set(t, {
      t,
      T: closeTime,
      o: o > 0 ? o : c,
      h,
      l,
      c,
      v: Number.isFinite(v) ? v : 0,
      closed: closeTime < nowMs,
    });
  }
  return [...dedupByOpen.values()]
    .sort((a, b) => a.t - b.t)
    .slice(-count);
}

export async function fetchMarketSnapshots(baseUrl, apiKey, symbolFilter = null, maxPerps = MAX_ACTIVE_PERPS, heldSymbols = null) {
  const instruments = await discoverActivePerps(baseUrl, apiKey, symbolFilter, heldSymbols);
  if (instruments.length === 0) return [];
  const ctxs = await fetchHyperliquidMarketCtxs(instruments, maxPerps, heldSymbols);
  const candleResults = await Promise.allSettled(
    ctxs.map((snap) => fetchCandles15m(snap.base, DEFAULT_CANDLE_COUNT)),
  );
  return ctxs.map((snap, idx) => {
    const res = candleResults[idx];
    const candles = res.status === 'fulfilled' ? res.value : [];
    return {
      ...snap,
      candles,
      candleError: res.status === 'rejected' ? res.reason?.message ?? 'candle fetch failed' : null,
    };
  });
}
