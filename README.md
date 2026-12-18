# Pump.fun 6H Paper Sprint (Dec 17) — selective momentum bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg) ![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/FOX0740/makefun-pump-dec17-1218/rank.svg) ![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/FOX0740/makefun-pump-dec17-1218/reward.svg)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only — no real
funds, wallet, key or network is touched. It runs as `node main.ts` on
Node 22.18+ with zero dependencies; `vendor/makefun-bot.ts` is the
vendored SDK shim from the competition kit, unmodified.

## Strategy

Most fresh pump.fun curves die, and curve fees of roughly 1.25% a side
mean a trade needs a real move just to break even, so this bot is picky,
small and patient with winners. Calibrated against this kit's
development tape, where looser filters paid too much in fees on marginal
entries:

- **Entries (selective momentum).** Only coins with real SOL already in
  the curve (2.5–90 SOL), at least ten distinct buyers over the last
  three minutes, net buy flow of at least 0.8 SOL with buys at least 66%
  of gross flow, and a price trending up (+20% to +180% over three
  minutes) while staying near its recent peak and within 5x its launch
  price. One whale, a creator selling into the move, or a price falling
  away from its peak vetoes the entry. One entry per coin, ever, and no
  new entries late in the window once the guardrail is banked.
- **Sizing.** First clips are 0.08 SOL (0.14 SOL on the strongest flow).
  A position only grows by adding to a winner whose buy flow is still
  arriving, capped at 0.35 SOL per coin and 1.4 SOL total exposure
  against the 10 SOL bankroll. A loss brake shrinks stakes when realised
  losses mount.
- **Exits (mechanical).** Stop-loss at −20%, take-profit at +90%, a
  trailing give-back once peak PnL reaches +30%, flow turning against
  the position, creator dump, curve-reserve collapse, a stale tape, and
  time limits (~16 minutes if it has not worked, ~40 minutes unless it
  is a real runner) that recycle the five position slots. Faster exits
  were replayed on the dev tape and rejected — they cut the runners.
- **Guardrails.** The competition wants a round trip of at least
  0.01 SOL on at least 20 distinct coins with drawdown at most 50%, and
  only a net PnL above zero can win. Every stake is at least 0.02 SOL,
  and if completed round trips fall behind the pace a six-hour window
  needs, entry filters loosen in tiers — never below a basic liquidity
  plus net buy-flow floor — with tiny pacing probes as the last resort.

Deterministic: no clock, no randomness, insertion-ordered maps only; all
timing comes from event timestamps, so two runs of the same window
produce byte-identical action logs.

## Files

- `main.ts` — the strategy (entry point).
- `vendor/makefun-bot.ts` — vendored SDK shim from the kit, unmodified.
- `LICENSE` — MIT.

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
