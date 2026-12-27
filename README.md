[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)

# Aegis Perp Basis (`predicted-perps-week-01`)

Risk-managed live crypto perpetuals trading engine for `predicted.gg` optimized for annualized **`MPPM(gamma=10)`** (365 days/year, steep variance penalty, `-100` liquidation floor).

Bound agent: **`aegis-perp-basis`** (*Aegis Perp Basis*), verified via deterministic resting `BTC-USD` bind receipt in [PREDICTED.json](./PREDICTED.json).

## Architecture

- [`main.ts`](./main.ts): Offline Node 22 sandbox entrypoint that verifies and copies `PREDICTED.json` byte-for-byte to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- [`src/hyperliquid-feeds.mjs`](./src/hyperliquid-feeds.mjs):
  - Discovers active `<BASE>-PERP.HYPERLIQUID` contracts from `GET /v1/instruments?asset_class=crypto&instrument_type=perp` (strictly excludes spot coins such as `BTC-USD`).
  - Fetches live Hyperliquid `metaAndAssetCtxs` (`markPx`, `oraclePx`, hourly `funding`, `openInterest`, `dayNtlVlm`, `impactPxs` spread guard `<= 10 bps`) plus last 48 `15m` candles via `candleSnapshot` for zero cold-start initialization.
- [`src/signals.mjs`](./src/signals.mjs):
  - Symmetric Long/Short scoring combining volatility-normalized `15m` EMA12/EMA36 trend, 3-bar impulse, 20-bar breakout z-score, mark-vs-oracle basis mean-reversion tilt, RSI(14) extension guards, and hourly funding-carry alignment.
  - Favors shorts when hourly funding is elevated (`>= +0.015%/hr`) and momentum rolls over; blocks chasing late longs paying extreme positive funding.
- [`src/risk.mjs`](./src/risk.mjs):
  - **Zero-Liquidation Leverage Cap**: `<= 1.35x` gross notional vs `5x` exchange cap (enforced both on targets and sequentially across planned opens).
  - **Single-Perp & Single-Order Caps**: `<= 22%` equity per perp, `<= 12%` equity per order (well below `25%` limit), volatility-parity scaled.
  - **Per-Position Stop-Loss & Trailing Breakeven Lock**: `-2.5%` adverse mark hard stop with 30-minute cooldown; winning positions reaching `+1.40%` arm a `+0.25%` breakeven profit lock.
  - **UTC Daily Split Protection (`00:00 UTC`)**:
    - Hard daily stop-loss at `-0.75%` from `dayOpenEquity` (flattens to cash until next UTC day).
    - 4-tier profit-lock ratchet: `+0.85% -> lock +0.45%`, `+1.65% -> lock +1.05%`, `+2.80% -> lock +1.95%`, `+4.20% -> lock +3.10%`.
  - **Triple-Locked Bind Order Protection**: Never cancels or modifies any `mf1:` bind order or `BTC-USD` spot symbol; tags 100% of race orders `mf1.<commit8>.<seq>`.
- [`src/bot.mjs`](./src/bot.mjs): Persistent live daemon with atomic `BOT_STATE_FILE` writes, close-first rebalancing, exponential backoff, `--dry-run`, and `--once`.
- [`test/perps-engine.test.mjs`](./test/perps-engine.test.mjs): Unit tests covering instrument filtering, spread/volume sorting, increment rounding, symmetric signal + funding carry, UTC split ratchet, stop-loss, and close-first tagged execution.

## Commands

```bash
# Run unit tests
npm test

# Live market-data dry run (0 orders sent)
CT_API_KEY=<key> node src/bot.mjs --dry-run

# Live race daemon (never commit CT_API_KEY)
CT_API_KEY=<key> RACE_COMMIT8=<8hex> BOT_STATE_FILE=./ops/state.json node src/bot.mjs
```
