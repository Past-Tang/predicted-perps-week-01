[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)

# Aegis Sniper Perps — v3.1 Barbell Podium Attacker (`predicted-perps-week-01`)

High-efficiency sniper crypto perpetuals engine for `predicted.gg` specifically optimized for annualized **`MPPM(gamma=10)`** (365 days/year, `5 * sigma^2` variance penalty, `-100` liquidation floor).

Bound agent: **`aegis-sniper-perps`** (*Aegis Sniper Perps*), verified via deterministic resting `BTC-USD` bind receipt in [PREDICTED.json](./PREDICTED.json).

## Architecture & v3.1 Barbell Controls

- [`main.ts`](./main.ts): Offline Node 22 sandbox entrypoint that cryptographically verifies the SHA-256 / RFC 4648 base32 `mf1:` bind nonce, handle (`aegis-sniper-perps`), agent ID, `$1` `BTC-USD` resting order, and signed receipt hashes before copying `PREDICTED.json` byte-for-byte to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- [`src/hyperliquid-feeds.mjs`](./src/hyperliquid-feeds.mjs):
  - Discovers active `<BASE>-PERP.HYPERLIQUID` contracts from `GET /v1/instruments?asset_class=crypto&instrument_type=perp` (strictly excludes spot coins such as `BTC-USD`) and pins held symbols across snapshots.
  - Fetches live Hyperliquid `metaAndAssetCtxs` (`markPx`, `oraclePx`, hourly `funding`, `openInterest`, `dayNtlVlm`, `impactPxs` spread guard `<= 4.0 bps`) plus 54 `15m` candles with retry backoff for zero cold-start initialization.
- [`src/signals.mjs`](./src/signals.mjs):
  - **High-Conviction Sniper Entry Filter (`ER >= 0.32` + Aligned Fast/Slow EMAs + Spread `<= 4.0 bps`)**: Eliminates low-efficiency chop completely while holding open aligned winners down to `ER >= 0.18`.
  - **Transient `insufficient_candles` Hold-Guard (`HOLD_EXISTING`)**: Preserves open positions without churn if `candleSnapshot` briefly returns short bars or wide spread, while mark-price risk stops remain enforced.
  - **Funding-Aware Long/Short Selection**: Penalizes LONG entries when hourly funding `> +0.0025%/hr` (hard-blocking at `>= +0.010%/hr`) and boosts SHORT conviction on weak negative-momentum perps paying positive hourly funding.
- [`src/risk.mjs`](./src/risk.mjs):
  - **Conservative `MPPM(gamma=10)` Capital & Beta Caps**: `<= 0.30x` (`$30,000`) gross notional leverage, **`|longNotional - shortNotional| <= 0.20x` (`$20,000`) net directional delta**, `<= 11%` (`$11,000`) per symbol, max `3` concurrent positions, **`40m` per-symbol anti-whipsaw cooldown / flip-lock** after any close, and **`25%` relative notional deadband** (`|targetUsd - currentUsd| >= max($1,600, 0.25 * |targetUsd|)`).
  - **Collared-Limit Execution & Adaptive HTTP 422 `volume_cap` Retry**: Uses 5-sig-fig Hyperliquid-compliant collared `limit` orders on openings (`8 bps` collar) and automatically resizes on HTTP 422 `volume_cap` (`details.max_qty * 0.88`).
  - **Uncapped Dynamic High-Water-Mark Trailing Ratchet & `-0.18%` Hard Stop**:
    - Seamless `00:00:00Z` UTC split rollover (never auto-flattening healthy positions at midnight!).
    - Never halts on upward touch while an `ER >= 0.32` trend is running: once `dayPeakReturn >= +0.18%`, arms an initial `+0.08%` pullback floor; once `dayPeakReturn >= +0.32%`, trails continuously uncapped at **`dayPeakReturn - 0.12%`** (`+0.50% -> +0.38%`, `+1.00% -> +0.88%`, `+1.60% -> +1.48%`), paired with an uncapped per-position HWM trail (`>= +1.40% -> peak - 0.65%`).
    - **Sub-Par Lock Guard**: When total equity sits in `[$99,960, $100,035)` around `$100,000` par, suppresses low Tier-1 pullback locks unless `equity >= $100,035` or `dayPeakReturn >= +0.32%`.
    - Tight `-0.18%` (`-$180`) UTC daily hard stop-loss (flattens `100%` to cash until `00:00:05Z` next UTC day while triple-protecting the `mf1:` bind order).
  - **Calibrated Fill Pacing (`window_fills < 14` Only)**: Uses `$1,500–$2,200` collared-limit slices while `window_fills < 14` (`100%` `mf1.<commit8>.<seq>` tagged); once `window_fills >= 14`, disables all `PACE` probes completely.
- [`src/bot.mjs`](./src/bot.mjs): Persistent live daemon with atomic `BOT_STATE_FILE` writes, stale working-order cleanup, close-first & hedge-first execution, HTTP 422 `volume_cap` retry, `--dry-run`, and `--once`.
- [`test/perps-engine.test.mjs`](./test/perps-engine.test.mjs): Unit tests covering sniper `ER >= 0.32` & EMA alignment, funding penalties, `HOLD_EXISTING`, `0.30x` gross / `0.20x` net caps, `40m` flip-lock, `25%` deadband, 5-sig-fig collared limits, `volume_cap` retry, seamless `00:00:00Z` rollover + `00:00:05Z` post-halt unlock, and `<14` fill pacing cutoff.

## Commands

```bash
# Run unit tests
npm test

# Live market-data dry run (0 orders sent)
CT_API_KEY=<key> node src/bot.mjs --dry-run

# Live race daemon (never commit CT_API_KEY)
CT_API_KEY=<key> RACE_COMMIT8=<8hex> BOT_STATE_FILE=./ops/state.json node src/bot.mjs
```
