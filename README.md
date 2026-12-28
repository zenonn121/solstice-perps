# Solstice Perps

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/zenonn121/solstice-perps/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/zenonn121/solstice-perps/reward.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Solstice Perps is a live Node.js 22 crypto perpetuals bot for the make.fun bounty [predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01). It trades the seven listed Hyperliquid USD perps on [predicted.gg](https://predicted.gg) and is built to maximize annualized MPPM (γ = 10) across UTC calendar-day splits.

The predicted.gg agent is bound to this entry by the signed receipt in `PREDICTED.json` (handle `solstice-perps`). API keys stay in the local environment and are never committed.

## Architecture

```
scripts/run.sh          live entrypoint → node node/bot.mjs
node/bot.mjs            24/7 loop, CLI (--dry-run, --once, --help)
node/api.mjs            predicted.gg REST client
node/http.mjs           429/503 Retry-After + exponential backoff
node/market.mjs         Hyperliquid candles/funding with quote-history fallback
node/strategy.mjs       closed-candle 4h/12h/24h momentum, hysteresis, 2-name book
node/risk.mjs           daily loss, peak drawdown, margin, hard gross cap
node/profit-lock.mjs    UTC-day trailing profit lock
node/pending.mjs        open-order guard; ignores bind orders and protective stops
node/orders.mjs         mf1 tags, 20% equity chunks, touch limits, reduce-only closes
node/stops.mjs          venue GTC protective stops sized to a ~1.5% portfolio loss
node/instruments.mjs    perp-only allowlist
node/state.mjs          persisted .solstice-state.json
main.ts                 sandbox helper: copy PREDICTED.json → /output
```

Runtime identity is read from the environment:

| Variable | Role |
| --- | --- |
| `CT_API_KEY` | predicted.gg agent key |
| `CT_AGENT_HANDLE` | default `solstice-perps` |
| `RACE_COMMIT8` | exactly 8 lowercase hex chars of the submitted commit |
| `PREDICTED_API_URL` / `CT_API_URL` | default `https://api.predicted.gg` |
| `POLL_INTERVAL_MS` | default `60000` |
| `SOLSTICE_STATE_PATH` | default `.solstice-state.json` |

## Universe and hard gates

The bot trades only:

- `BTC-PERP.HYPERLIQUID`
- `ETH-PERP.HYPERLIQUID`
- `SOL-PERP.HYPERLIQUID`
- `XRP-PERP.HYPERLIQUID`
- `HYPE-PERP.HYPERLIQUID`
- `NEAR-PERP.HYPERLIQUID`
- `ZEC-PERP.HYPERLIQUID`

Each name is verified from `/v1/instruments` as `asset_class=crypto` and `instrument_type=perp`. Spot coins such as `BTC-USD` are rejected before any order is built.

Every live order is tagged `client_order_id = mf1.<RACE_COMMIT8>.<monotonic_seq>`. The sequence is persisted in the state file. `RACE_COMMIT8` must match `/^[0-9a-f]{8}$/`.

Leverage and order caps:

- Bounty leverage cap 5.0x; strategy target gross 2.5x (3.0x when conviction is high); hard safety cap 4.0x
- Opening/adding orders are split into chunks of ≤ 20% of equity (`maxOrderFrac = 0.20`) and sent in the same tick, quantized to `qty_increment` / `min_qty`, ignoring dust below $1,000 except when fully closing a position
- Trims, closes, and emergency flattens are reduce-only: quantity is capped at the open position and the venue body sets `position_effect: "close"` (predicted.gg rejects unknown fields such as `reduce_only`)
- Symbols with accepted or partially filled strategy orders are skipped; halt/flatten cancels open perp orders first and never cancels the `BTC-USD` bind order
- Each open position keeps one resting GTC protective `stop` so a full stop-out is about a 1.5% equity loss; stops are tagged `mf1.<commit8>.<n>` and do not block trading

## Strategy

Market data comes from Hyperliquid's public `info` API (`metaAndAssetCtxs`, 15m and 1h `candleSnapshot`) for BTC, ETH, SOL, XRP, HYPE, NEAR, and ZEC. predicted.gg currently serves no `/v1/quotes` route; the client still accepts predicted quote payloads if they appear, and otherwise falls back to rolling marks stored in state.

For each perp the signal engine computes momentum on **closed** 1h candles only: 4h / 12h / 24h log returns, EMA(8) vs EMA(21) slope, and realized hourly volatility. The still-forming hour is ignored so a 60-second poll cannot flip the book.

- **Trend core:** aligned 4h + 12h + 24h momentum, normalized by realized vol
- **Exhaustion / funding fade:** a 24h move beyond ±9% combined with a closed-bar 1h reversal or crowded funding flips the name to a counter-trend fade
- **Book:** at most 2 names, long, short, or mixed, inverse-vol weighted, each name capped at 2.0x equity
- **Gross:** base 2.5x, up to 3.0x when conviction is high and vol is calm, scaled down toward a 4.5% target daily vol
- **Cadence:** entries and rotations are evaluated at most every 60 minutes; risk checks still run every tick
- **Hysteresis:** enter only above conviction 0.55; keep a held name while same-direction conviction stays ≥ 0.20; minimum hold is 2 hours unless a risk stop fires or conviction strongly reverses
- **Turnover:** an existing position is left alone unless target notional differs by more than 35% of equity, the direction flips, or the name is rotated out
- **Execution:** entries never go to market. Limits are priced from a fresh Hyperliquid L2 book immediately before submit, one tick behind the touch, and rounded away from crossing so they rest as maker. If a fresh book is missing, the entry is deferred. Unfilled entry limits are cancelled after 5 minutes and reposted at most 3 times; a failed cancel does not place a duplicate. Routine strategy exits start as passive reduce-only limits, repost up to 2 times, then finish at market. Risk exits stay market
- **Fee guard:** once today's `fees_total` increase reaches 0.20% of UTC-day opening equity, new opens are blocked and working entry limits are cancelled. Opening turnover is also capped at 4x equity per UTC day, counting only filled or still-working opens
- **Host gaps:** after more than 10 minutes between ticks the bot reconciles positions and orders from the venue and runs risk checks before any new entry

## UTC-day MPPM guards

State rolls `utcDay`, `utcDayOpenEquity`, `utcDayPeakEquity`, and `dayLockState` at 00:00:00 UTC.

- **Daily loss stop:** −1.5% from UTC-day open equity → flatten and halt new entries until the next UTC day
- **Peak drawdown stop:** −4.5% from all-time peak equity → flatten, halt until the next UTC day, then cap gross at 2.0x until equity recovers the peak
- **Profit lock (never loosens inside a UTC day):**
  - Arms at +1.2% UTC-day peak gain
  - Tier A: 35% giveback from peak gain → trim gross to 1.2x, no re-leveraging that day
  - Tier B: 55% giveback, or remaining day gain ≤ +0.35% after arming → flatten and lock the green day
  - Big-day bank: +6.0% → trim gross to 1.0x and tighten flatten giveback to 20%
- **Margin:** `equity / maintenance_requirement < 1.50` flattens; `< 2.00` or gross > 4.0x equity delevers to 2.2x

## Usage

```bash
export CT_API_KEY=...          # never commit
export CT_AGENT_HANDLE=solstice-perps
export RACE_COMMIT8=abcd1234   # first 8 hex chars of the submitted commit
export PREDICTED_API_URL=https://api.predicted.gg

./scripts/run.sh --help
./scripts/run.sh --dry-run --once
./scripts/run.sh               # 24/7 loop
```

Tests:

```bash
cd node && npm test
```

## License

MIT. See [LICENSE](LICENSE).
