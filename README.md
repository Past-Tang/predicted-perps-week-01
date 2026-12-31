[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun rank](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)
[![make.fun reward](https://make.fun/badge/predicted-perps-week-01/Past-Tang/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?ref=e6t2yqk1)

# Aegis Sniper Perps — v4.0 High-Conviction Scale-Up (`predicted-perps-week-01`)

Multi-horizon (`15m + 1h + 4h`) high-conviction crypto perpetuals engine for `predicted.gg` calibrated for annualized **`MPPM(gamma=10) >= 4.0+`** contention (`1.25x–1.72x` gross conviction within `2.0x` buying power, zero-liquidation margin buffer).

Bound agent: **`aegis-sniper-perps`** (*Aegis Sniper Perps*), verified via deterministic resting `BTC-USD` bind receipt in [PREDICTED.json](./PREDICTED.json).

## Architecture & v4.0 High-Conviction Controls

- [`main.ts`](./main.ts): Offline Node 22 sandbox entrypoint that cryptographically verifies the SHA-256 / RFC 4648 base32 `mf1:` bind nonce, handle (`aegis-sniper-perps`), agent ID, `$1` `BTC-USD` resting order, and signed receipt hashes before copying `PREDICTED.json` byte-for-byte to `MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- [`src/hyperliquid-feeds.mjs`](./src/hyperliquid-feeds.mjs):
  - Discovers up to `16` active liquid `<BASE>-PERP.HYPERLIQUID` contracts (`BTC, ETH, SOL, XRP, DOGE, HYPE, SUI, AVAX, LINK, AAVE, NEAR, UNI`, etc.) from `GET /v1/instruments?asset_class=crypto&instrument_type=perp` and pins held symbols across snapshots.
  - Fetches live Hyperliquid `metaAndAssetCtxs` (`markPx`, `oraclePx`, hourly `funding`, `impactPxs` spread guard `<= 4.5 bps` & L2 impact-orderbook skew) plus `196` `15m` candles (`49h`) for instant zero-lag `15m + 1h + 4h` aggregation.
- [`src/signals.mjs`](./src/signals.mjs):
  - **Multi-Horizon Anti-Whipsaw Breakout Filter (`15m + 1h + 4h` + `ER >= 0.36` + Spread `<= 4.5 bps`)**: Eliminates chop and counter-trend whipsaws while holding open aligned runners down to `ER >= 0.18` (and letting profitable `>= +0.80%` runners ride under trailing stops).
  - **Transient `insufficient_candles` Hold-Guard (`HOLD_EXISTING`)**: Preserves open positions without churn if `candleSnapshot` briefly returns short bars or wide spread, while mark-price risk stops remain enforced.
  - **Orderbook & Funding Alignment**: Aligns L2 impact-price skew and hourly funding carry (penalizes LONG `> +0.0030%/hr`, blocks `>= +0.0080%/hr`, boosts SHORT conviction on negative-momentum perps paying positive funding).
- [`src/risk.mjs`](./src/risk.mjs):
  - **High-Conviction Leader Sizing (`0.40x–0.55x` per Leader, `1.25x–1.72x` Gross Within `2.0x` Buying Power)**: Concentrates capital into up to `4` concurrent multi-horizon leaders via `<= 22%` equity tranches (obeying `predicted.gg`'s `25%` per-order rule, pyramiding into confirmed winners, and maintaining a `>= 12%` buying-power headroom buffer so `liquidations === 0`).
  - **Collared-Limit Execution & Adaptive HTTP 422 `volume_cap` Retry**: Uses 5-sig-fig Hyperliquid-compliant collared `limit` orders (`10 bps` collar) and automatically downsizes on HTTP 422 `volume_cap` (`details.max_qty * 0.88`).
  - **High-Scale Uncapped Daily Trailing Ratchet & Disciplined Stops**:
    - Seamless `00:00:00Z` UTC split rollover (no `+0.08%` micro-halt!).
    - Arms `+1.10%` (`+$1,100`) initial daily profit floor ONLY once `dayPeakReturn >= +1.80%` (`+$1,800`) and total `equity >= $101,500`; above `+2.20%`, trails continuously uncapped at **`dayPeakReturn - 0.60%`**.
    - Winning runners (`>= +1.80%` underlying move) trail uncapped at **`peakMove - 0.70%`**, paired with a tight **`-0.75%`** per-perp price stop, **`-1.20%`** hard daily split stop, and **`45m`** anti-whipsaw flip cooldown.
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
