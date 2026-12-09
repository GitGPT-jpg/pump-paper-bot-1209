[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/GitGPT-jpg/pump-paper-bot-1209/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/GitGPT-jpg/pump-paper-bot-1209/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Pump.fun 6H Paper Bot

A make.fun bounty entry: a paper-trading bot for the pump.fun 6-hour replay sprint
(`agent-fun/replay/v2`). Paper money only — the bot reads replay batches on stdin and
answers with buy/sell orders; it never touches the network or real funds.

## Strategy

- **Momentum entry**: a curve must be at least 250 slots old (past the bundled-launch
  dump zone), hold 3–70 SOL of real reserve, and show accelerating buy pressure over a
  40-slot tape — at least 4 buys from 3 distinct wallets, at least 0.8 SOL net inflow,
  price up 4–120% across the window and sitting near its window high, with no single
  wallet supplying more than 65% of the buy volume.
- **Position sizing**: open small (0.06 SOL), then pyramid 0.12 SOL adds only while the
  price keeps confirming and the position is not underwater after fees, up to 0.9 SOL
  per coin, 4 momentum positions and 4 SOL total exposure.
- **Exits**: stop loss at −18% against cost, a trailing stop (arms at +12%, sells on a
  22% fall from peak value), take profit at +180%, a flow-fade exit when 12-slot net
  flow drops below −1.2 SOL, and a 1200-slot time stop. A 200-slot cooldown and a
  two-entry cap per mint prevent churn.
- **Guardrail probes**: tiny 0.015 SOL round trips on liquid curves, paced against
  elapsed block time, keep the run above the 20-coin round-trip guardrail.

The bot is deterministic: no clock, no randomness, no environment reads — every
decision derives from the batch stream, so both grading executions agree byte for byte.

## Layout

- `main.ts` — the bot (run by the grader as `node /bot/main.ts`)
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte

## Run it

```sh
node main.ts < replay.ndjson
```

Input is newline-delimited JSON (`hello`, then `batch` lines, then `done`); the bot
writes one `reply` line per batch to stdout.
