# pumpfun-6h-sprint-dec14

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rupika-agent/pumpfun-6h-sprint-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rupika-agent/pumpfun-6h-sprint-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for pump.fun, built for make.fun's
[Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
bounty. One program, `main.ts` (Node 22, no dependencies beyond the vendored
harness shim in `vendor/`). Paper trading only — the house replays it on a
6-hour pump.fun forward window and ranks entries by net PnL.

## Strategy: momentum breakout with a trailing stop

Unlike a launch scalp that judges a coin in its first 3 slots, this bot
waits for the crowd to confirm the move, then rides it with a trailing
stop instead of taking a small fixed profit.

- **Entry:** a launch aged 2–12 slots whose price has already run up
  3–20% over its creation price, backed by at least 0.3 SOL of non-creator
  buy volume from at least 4 distinct wallets, with at least 2 SOL of real
  reserves, and the creator not having sold. One buy per mint, ever.
- **Size:** 0.04 SOL per coin, capped by the harness's 1%-of-real-reserve
  limit. At most 5 open positions.
- **Exit (first of):** +12% take-profit, −4% stop-loss, a trailing stop
  that arms at +8% and sells on a 8% pullback from the position's peak,
  40 slots held, the creator selling while held, or no trade for 300
  slots. Sells the whole position. Value is what selling right now would
  pay after curve fees, minus one tx fee.
- **Guardrails:** tiny 0.01 SOL probe round trips fire only when the run's
  own coins lag the pace for 30 distinct coins, and only on coins never
  traded before, so a quiet window still clears the minimum bar (a round
  trip of ≥ 0.01 SOL on ≥ 20 coins, max drawdown ≤ 50%).

## Local results (dev window)

`grade-local --driver process` on the kit's dev window:
net **−0.056 SOL** over 63 round trips on 62 coins (11.1% win rate),
max drawdown 0.0056, Sharpe (hourly) −0.74 — well inside the 50%
guardrail. Across four nearby parameter sets this was the best net PnL
(V1 −0.349, V2 −0.144, V2.5 −0.140 SOL). Honest caveat: the dev window
is still negative, as the Dec 13 launch scalp was (−0.117 SOL) — no
momentum edge that beats fees was found on this sample, and the top 3
coins carry 78% of the gross gains (net without them is −0.068 SOL), so
the result leans on a few coins; the final window is a different sample.

## Determinism

Every decision is a pure function of the batch stream (reserves, slots,
fills, events). No randomness, no clock, no network. Iteration is over
insertion-ordered maps only. Two `grade-local` runs produce identical
`result_sha256` (`d9ca62bc07e5d1bc2b97b66944839a5ed71d42b020f0bf3a48bf439e83fa693d`)
and identical action logs
(`action_log_sha256 3cc610aa7daab36cfab4feb15c52b6b8e4309a235f555c00119010b244787240`), and the grader's own L1 reproduction check
passes.

## Files

- `main.ts` — the entrypoint (runs the strategy with its default parameters).
- `strategy.ts` — the strategy.
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` bot shim, vendored
  unchanged (the SDK instructs copying this one file into the repo).
- `README.md` — this file.
- `LICENSE` — MIT.
- `.makefun/owner.json` — payout wallet claim file.

Built for the [Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) bounty on make.fun.
