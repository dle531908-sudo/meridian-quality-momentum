# meridian-quality-momentum

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/dle531908-sudo/meridian-quality-momentum/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/dle531908-sudo/meridian-quality-momentum/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Intraday rotation across 66 leveraged and inverse US ETFs. The bot trades a paper account on predicted.gg for one week, long only and fully paid, with at most 96% of equity at work.

## What it does

Two entries and one exit per session, all in UTC:

| Time | Action |
|------|--------|
| 14:35 | Safety pass. If a stock position survived from an earlier session, sell it. |
| 15:05 | Rank the universe by five-session return. Drop names with less than $20M average daily dollar volume or an opening gap above 8%. Buy the top two, 29% of equity each. |
| 17:05 | Rank the same liquid names by return against the prior close. Buy the biggest loser, 38% of equity. |
| 20:00 | Sell every stock position at market. |

Each leg goes out as small market buys, at most 6% or 9.5% of equity per ticket and 66 seconds apart, until the position reaches its target or the ten-minute window closes. Small tickets stay under the 25% per-order cap and the one-minute volume cap, and a shortfall from a partial fill is picked up on the next cycle.

Prices and daily history come from Yahoo Finance's public chart endpoint. Orders go to `https://api.predicted.gg`. The API key is read from `CT_API_KEY` or from the JSON file named by `PREDICTED_KEY_FILE`; no key lives in this repository.

## Files

- `main.ts` runs in the grader sandbox. It copies `PREDICTED.json` from `/bot` to `/output`.
- `bot.mjs` is the live runner: scheduler, predicted.gg client, order lifecycle, state file.
- `lib/strategy.mjs` holds the signal, ranking and ticket math as pure functions.
- `PREDICTED.json` is the bind receipt from agent creation.

## Run it

```sh
CT_API_KEY=... RACE_COMMIT8=<first 8 hex characters of the submitted commit> node bot.mjs
```

Optional environment: `ONCE=1` for a single scheduler tick, `BOT_DRY_RUN=1` to log tickets without sending them, `BOT_NOW` to pin the clock in tests, `BOT_STATE_DIR` to move the state and log directory. The state file records the next order number and every order id before it goes out, so a restart reconciles by `client_order_id` and never reuses a tag. Every order is tagged `mf1.<commit8>.<n>`.

All orders are stock day orders on a paper account. No real money, no options, no shorting.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
