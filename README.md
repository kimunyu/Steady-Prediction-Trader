# Steady-Prediction-Trader

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/kimunyu/Steady-Prediction-Trader/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/kimunyu/Steady-Prediction-Trader/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

**Steady Prediction Trader** — a conservative autonomous prediction-market
paper-trading bot for [predicted.gg](https://predicted.gg), entered in the
make.fun bounty
[Race a live prediction market bot on predicted.gg for a week](https://make.fun/bounty/predicted-predictions-week-01).
The race is scored by MPPM (gamma = 10) over UTC calendar-day splits, which
penalises large daily swings and rewards steady risk-adjusted return, so the
strategy is deliberately small and boring: hold a diversified basket of
liquid favourite contracts in small tranches, cut losers early, bank small
green days, and never let one contract decide the week.

## Run it

```sh
node --test        # unit tests, no network
node main.ts       # grader entrypoint: copies PREDICTED.json to /output
node bot.ts --once # one dry-run evaluation cycle (prints decisions, no orders)
node bot.ts        # dry-run loop, one cycle every 15 minutes
```

Node.js 22.18+ is required. There are no external dependencies; the `.ts`
files are plain JavaScript run directly by Node's type-stripping.

## Strategy

- **Universe (picked once per UTC day):** the most liquid open Polymarket
  prediction contracts on predicted.gg, favourite side only — mid price
  0.70–0.95, spread ≤ 0.03, ending at least 8 days out and never before
  2027-01-10, so nothing resolves in the middle of the race window. One
  side per event, 10–12 contracts. Prediction contracts only; any other
  asset class would be an out-of-class fill.
- **Prices:** predicted.gg serves no quotes, so prices come from
  Polymarket's public API (gamma-api for markets/volume/end dates, CLOB
  books for best bid/ask), the same source the official starter uses. A
  contract is matched to a Polymarket market by rebuilding the venue symbol
  from the market slug; if the mapping or the book cannot be found, the
  contract is skipped that cycle — prices are never guessed. Live, the
  universe is additionally intersected with the venue's own
  `GET /v1/instruments?asset_class=prediction&resolution_status=open` list,
  and only venue-confirmed tradable symbols may be ordered.
- **Entry filter:** short momentum must not be against us — the mid price
  must sit at or above the mean of the last up-to-8 fifteen-minute samples
  (flat counts as fine; no tape yet also counts, which is what lets the
  initial basket reach the ≥10 fills the race requires). Never chase a
  price above 0.95.
- **Sizing:** 3% of equity per contract, a second +2% tranche only after
  the price has moved ≥ +0.02 in our favour and is still ≤ 0.96. Caps: 5%
  of equity per contract, 36% gross, 12 positions. Contracts settle at $1
  or $0 and are paid for in full in cash — no leverage anywhere.
- **Exits and daily risk (UTC splits):** stop if the price falls ≥ 0.07
  from entry or below 0.60; take profit at 0.98 (the remaining upside is
  not worth the variance) or +0.10 above entry; flat for the day at −0.35%
  daily loss; halve at +0.5% daily gain and flat at +0.8%; halt for the
  window at −0.8% drawdown from peak. Max 4 round trips per day, 16 in
  total. No new entries after 2027-01-02T12:00Z and flat by
  2027-01-02T20:00Z, ahead of the 2027-01-02T23:47Z deadline.

## Live operation (paper trading, real orders on the venue)

The bot is **dry-run by default** and never sends an order unless every
prerequisite is present in the environment:

```sh
# 1. Bind the entry to the fresh predicted.gg agent (dry-run first; no key
#    or network needed for the dry-run plan).
MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node bind.ts
# Live bind: places the official starter's far-below-touch resting order —
# a BTC-USD limit buy, qty 0.0001 at limit_price 1, gtc — which never
# fills at that price, so it adds no fill and no out-of-class fill. It
# writes PREDICTED.json ({handle, order, receipt}); commit that file and
# freeze the code afterwards. A BTC-USD bind limit >= 1000 is refused
# unless BIND_ALLOW_HIGH_LIMIT=1 is set explicitly.
LIVE=1 BIND_CONFIRM=place-bind-order PREDICTED_API_KEY=... \
  MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node bind.ts

# 2. Run the bot against the frozen commit. COMMIT8 is the first 8 hex
#    characters of the submitted commit SHA; every race order is tagged
#    client_order_id = mf1.<commit8>.<seq>.
LIVE=1 PREDICTED_API_KEY=... COMMIT8=<commit8> STATE_PATH=/path/outside/repo/state.json \
  node bot.ts
```

Safety properties:

- The API key is read only from the environment (`PREDICTED_API_KEY`, or
  the starter's `CT_API_KEY` alias), never logged, and must never be
  committed. The venue base URL defaults to `https://api.predicted.gg`
  (override with `PREDICTED_API_URL` / `CT_API_URL`). State and JSONL logs
  live outside the repo.
- Dry-run needs no key: it builds the universe from Polymarket's public
  API alone and prints the planned orders. Note that a dry-run basket is
  therefore *not* venue-confirmed — a constructed symbol might not exist
  on predicted.gg. Live mode intersects with the venue instrument list
  before ordering anything, and a held position outside the prediction
  class halts the cycle.
- Fills are asynchronous on the venue (accepted first, filled later), so
  every accepted order is recorded as pending and blocks new orders on
  that symbol until venue positions reconcile it or it expires — a slow
  fill can never cause a double order. `seq` is persistent and monotonic,
  state is written atomically (tmp + rename) before and after every order,
  a lock file enforces one instance, and `Retry-After` is honoured on
  HTTP 429/503.
- `PREDICTED.json` in the repo root is the real bind-by-receipt file written
  by `bind.ts` (`{handle, order, receipt}`). It is intentionally absent until
  the bind is placed — a placeholder must never be committed. `main.ts`
  copies it to `/output/PREDICTED.json` for the grader (falling back to
  `./output` locally when `/output` is not writable) and warns, without
  crashing, if it is missing.

## Risks

Paper trading only — no real money moves on predicted.gg — but the bounty
score is real. Favourites at 0.70–0.95 still lose outright sometimes, and a
basket of them can drift down together on a news-heavy day; the venue fill
model can price worse than the Polymarket book mid; a contract whose
Polymarket mapping or book disappears cannot be exit-priced that cycle
(portfolio-level flat exits still sell the exact held quantity); and the
bot must stay alive for the whole race window, since a dead process means
open positions without stops (small sizing bounds that damage). Nothing
here is financial advice.

## Layout

- `main.ts` — grader entrypoint (copies `PREDICTED.json`, prints summary).
- `bot.ts` — live/dry-run trading loop (`--once` for a single cycle).
- `bind.ts` — bind-by-receipt helper (dry-run by default).
- `lib/strategy.mjs` — pure universe/sizing/risk/nonce logic.
- `lib/client.mjs` — predicted.gg + Polymarket HTTP helpers.
- `test/strategy.test.mjs` — `node:test` suite, no network.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
