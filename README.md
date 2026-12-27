[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)

# Aegis Basis Quant — v2 (`predicted-perps-week-01`)

Low-variance, beta-capped live crypto perpetuals engine for `predicted.gg` specifically optimized for annualized **`MPPM(gamma=10)`** (365 days/year, `5 * sigma^2` variance penalty, `-100` liquidation floor).

Bound agent: **`aegis-basis-quant`** (*Aegis Basis Quant*), verified via deterministic resting `BTC-USD` bind receipt in [PREDICTED.json](./PREDICTED.json).

## Architecture & v2 Low-Variance Controls

- [`main.ts`](./main.ts): Offline Node 22 sandbox entrypoint that validates handle, agent ID, `$1` `BTC-USD` resting bind nonce (`^mf1:[a-z2-7]{40}$`), and signed receipt hashes before copying `PREDICTED.json` byte-for-byte to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- [`src/hyperliquid-feeds.mjs`](./src/hyperliquid-feeds.mjs):
  - Discovers active `<BASE>-PERP.HYPERLIQUID` contracts from `GET /v1/instruments?asset_class=crypto&instrument_type=perp` (strictly excludes spot coins such as `BTC-USD`) and pins held symbols across snapshots.
  - Fetches live Hyperliquid `metaAndAssetCtxs` (`markPx`, `oraclePx`, hourly `funding`, `openInterest`, `dayNtlVlm`, `impactPxs` spread guard `<= 6 bps`) plus 54 `15m` candles with retry backoff for zero cold-start initialization.
- [`src/signals.mjs`](./src/signals.mjs):
  - **Transient `insufficient_candles` Hold-Guard (`HOLD_EXISTING`)**: Preserves open positions without churn if `candleSnapshot` briefly returns short bars or wide spread, while mark-price risk stops stay active.
  - **Cross-Sectional Relative Momentum & Funding Carry**: Combines Kaufman 16-bar trend efficiency (`>= 0.18`), volatility-normalized `15m` EMA12/EMA36 spread, 3-bar impulse, breakout z-score, mark-vs-oracle basis tilt, RSI(14) extension guards, and cross-sectional beta centering (`|score| >= 0.45` entry, `0.15` hold deadband) to pair strongest relative LONG against weakest positive-funding SHORT.
- [`src/risk.mjs`](./src/risk.mjs):
  - **Beta-Capped Portfolio Limits**: `<= 0.75x` gross notional leverage, **`|longNotional - shortNotional| <= 0.35 * equity` net directional delta**, `<= 16%` equity per perp, `<= 10%` equity per order, max `3` concurrent positions, and `20`-minute per-symbol flip cooldowns.
  - **Per-Position Stop-Loss & Early Breakeven Lock**: `-1.5%` adverse mark hard stop (30m cooldown); winning positions reaching `+0.65%` arm a `+0.18%` breakeven profit lock.
  - **Early `MPPM(gamma=10)` UTC Daily Split Protection (`00:00 UTC`)**:
    - Tight `-0.35%` UTC daily hard stop-loss from `dayOpenEquity` (flattens to cash until next UTC day).
    - Early 4-tier profit-lock ratchet so green splits never turn red: `+0.18% -> lock +0.08%`, `+0.40% -> lock +0.24%`, `+0.75% -> lock +0.50%`, `+1.35% -> lock +0.98%`.
  - **Low-Variance `min_fills >= 10` Pace Helper**: Tracks cumulative `raceFillsEstimate` (synced with `/v1/fills`); while `< 12` fills, permits compact `$1,500–$3,000` calibrated slices on ultra-tight (`<= 3 bps`) `BTC-PERP` / `ETH-PERP` / `SOL-PERP` signals.
  - **Triple-Locked Bind Order Protection**: Never cancels or modifies any `mf1:` bind order or `BTC-USD` spot symbol; tags 100% of race orders `mf1.<commit8>.<seq>`.
- [`src/bot.mjs`](./src/bot.mjs): Persistent live daemon with atomic `BOT_STATE_FILE` writes, close-first & hedge-first rebalancing, exponential backoff, `--dry-run`, and `--once`.
- [`test/perps-engine.test.mjs`](./test/perps-engine.test.mjs): Unit tests covering instrument filtering, `HOLD_EXISTING` candle guard, beta/gross/net-delta caps, 20m flip cooldown, early UTC split ratchet, `-0.35%` daily stop, pace slices, and close-first tagged execution.

## Commands

```bash
# Run unit tests
npm test

# Live market-data dry run (0 orders sent)
CT_API_KEY=<key> node src/bot.mjs --dry-run

# Live race daemon (never commit CT_API_KEY)
CT_API_KEY=<key> RACE_COMMIT8=<8hex> BOT_STATE_FILE=./ops/state.json node src/bot.mjs
```
