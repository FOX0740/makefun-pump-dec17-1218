# Pump.fun 6H Paper Sprint Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg) ![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/FOX0740/makefun-pump-dec17-1218/rank.svg) ![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/FOX0740/makefun-pump-dec17-1218/reward.svg)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template: 10 SOL of paper money over a six-hour Pump.fun bonding-curve replay, ranked by net PnL. No real funds are traded.

## Strategy

Conservative momentum. A coin is bought only when at least 10 distinct
buyers have pushed net buying to 0.8 SOL or more, buys are at least 66%
of gross flow, price is up 20% to 180% from first sight, the drawdown
from its peak is at most 12%, and real reserves sit between 2.5 and
90 SOL. The first position is 0.08 SOL, or 0.14 SOL for an unusually
broad and clean signal, capped at 0.35 SOL per coin and 1.4 SOL of
total exposure. A winner that is still strict-clean may get one add-on.

Exits are patient: a take-profit ladder banks 40% at +60% and again at
+150%, a trailing stop protects gains above +35%, a hard stop cuts at
-35%, and time stops close dead money after roughly 30 to 60 minutes.
Guardrail pacing tracks round trips of at least 0.01 SOL against the
window's progress and relaxes entry thresholds in layers late in the
window if the bot is behind pace for 30 distinct coins, with pacing
buys kept small so breadth never costs much PnL.

## Run

Requires Node 22.18 or later; TypeScript runs as-is, nothing to install.

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout
```

With the competition kit downloaded, grade it locally:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree .
```

MIT licensed; see `LICENSE`. The shim in `vendor/` is make.fun's SDK.

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
