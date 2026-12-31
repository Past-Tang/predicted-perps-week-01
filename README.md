[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)

# Aegis Sniper Perps — v5.0 Multi-Wave Ratcheted-Floor Engine (`predicted-perps-week-01`)

Multi-horizon (`15m + 1h + 4h`) crypto perpetuals engine for `predicted.gg` featuring **multi-wave ratcheted-floor compounding**, **confirmed-cash state transitions**, **correlation cluster hygiene**, and **hard pre-close `100%` cash protection** for annualized **`MPPM(gamma=10)`**.

Bound agent: **`aegis-sniper-perps`** (*Aegis Sniper Perps*), verified via deterministic resting `BTC-USD` bind receipt in [PREDICTED.json](./PREDICTED.json).

## Architecture & v5.0 Multi-Wave Controls

- [`main.ts`](./main.ts): Offline Node 22 sandbox entrypoint that cryptographically verifies the SHA-256 / RFC 4648 base32 `mf1:` bind nonce, handle (`aegis-sniper-perps`), agent ID, `$1` `BTC-USD` resting order, and signed receipt hashes before copying `PREDICTED.json` byte-for-byte to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- [`src/hyperliquid-feeds.mjs`](./src/hyperliquid-feeds.mjs):
  - Discovers up to `18` active `<BASE>-PERP.HYPERLIQUID` contracts (`BTC, ETH, SOL, HYPE, SUI, XRP, DOGE, AVAX, LINK, NEAR, UNI, AAVE, ADA, ZEC`, etc.) while retaining held `close_only` or filtered positions for exit planning.
  - Deduplicates and timestamps completed `15m` Hyperliquid candles (`196` bars / `49h`) plus `metaAndAssetCtxs` (`impactPxs` spread `<= 4.5 bps`, L2 skew, hourly `funding`, `shortable`).
- [`src/signals.mjs`](./src/signals.mjs):
  - **Completed-Bar Multi-Horizon Breakout Filter (`15m + 1h + 4h`)**: Evaluates `EMA12/36` (`15m`), `EMA6/18` (`1h`), `EMA3/7` (`4h`), 20-bar range breakout, and Kaufman Efficiency (`ER >= 0.36` on Wave 1; **`ER >= 0.42`** on post-bank Waves `2..4`) without mutating historical closes.
  - **Symmetric Funding, `shortable` & `HOLD_EXISTING` Guards**: Preserves open positions on transient candle gaps while enforcing mark-price risk stops and cap trims.
- [`src/risk.mjs`](./src/risk.mjs):
  - **Multi-Wave Ratcheted-Floor State Machine (`ACTIVE_WAVE -> WAVE_FLATTEN -> WAVE_COOLDOWN -> ACTIVE_WAVE` vs `HARD_DAILY_LOCK`)**:
    - Separates banking a profitable wave (`>= +1.60%` peak w/ `0.40%` pullback or `>= +3.00%` peak w/ `0.55%` pullback) from hard adverse halts (`-1.15%` Wave-1 floor).
    - **Confirmed-Cash Invariant**: Never marks a wave banked or starts the `25m` wave cooldown until `positions === 0`, `nonBindOpenOrders === 0`, and open-order reads succeed; then raises **`ratchetedDailyFloorPct = max(floor, realizedDayReturnPct - 0.42%)`** (so a `+1.25%` banked wave locks a `+0.83%` hard daily floor that can never turn negative) and sizes subsequent waves strictly to `riskBudgetAboveFloor` (`<= 3.2x` hard ceiling).
  - **Correlation Cluster Hygiene & `<= 24.2%` Single-Order Cap**: Caps directional net delta (`<= 1.05x`), BTC-beta-weighted net (`<= 1.15x`), pairwise-correlated (`rho >= 0.70`) same-side clusters (`<= 0.80x`), and same-side alts (`<= 2`), valuing every opening child at `max(markPx, limitPx) * multiplier <= 0.22x` (`<= 0.242x` hard ceiling under `predicted.gg`'s `25%` rule).
  - **Exact LCM Tick-Lattice Collars, Markless Flatten & `23:25Z` Contest-End Guard**: Formats exact inside-collar `<= 5`-sig-fig limit prices (including fractional `0.025` / `0.0025` ticks), flattens held inventory even without live mark metadata, freezes entries at **`2027-01-02T23:20:00Z`**, and auto-flattens `100%` to cash at **`2027-01-02T23:25:00Z`** (`23m` before `23:48Z` contest close).
- [`src/bot.mjs`](./src/bot.mjs): Persistent daemon with pre-POST sequence journaling, `.bak` fail-closed state recovery, legacy `v4 -> v5` hot-swap migration, non-enlarging `volume_cap` (`0.88x`) retries, `--dry-run`, and `--once`.
- [`test/perps-engine.test.mjs`](./test/perps-engine.test.mjs): Unit tests covering multi-wave ratcheted-floor banking, confirmed-cash gating, `v4 -> v5` hot-swap state migration, `15m+1h+4h` breakouts, fractional tick-lattice collars, non-enlarging `volume_cap` retries, correlation cluster hygiene, `<= 24.2%` single-order valuation, markless emergency flatten, and `2027-01-02T23:25:00Z` pre-close auto-flatten.

## Commands

```bash
# Run unit tests
npm test

# Live market-data dry run (0 orders sent)
CT_API_KEY=<key> node src/bot.mjs --dry-run

# Live race daemon (never commit CT_API_KEY)
CT_API_KEY=<key> RACE_COMMIT8=<8hex> BOT_STATE_FILE=./ops/state.json node src/bot.mjs
```
