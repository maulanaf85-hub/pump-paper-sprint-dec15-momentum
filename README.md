# Pump.fun 6H Paper Sprint — Selective Momentum Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/maulanaf85-hub/pump-paper-sprint-dec15-momentum/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/maulanaf85-hub/pump-paper-sprint-dec15-momentum/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL of paper money, a 6-hour pump.fun bonding-curve
replay, ranked by net PnL. No real funds are traded.

## Strategy

Most fresh pump.fun coins bleed to fees and rugs, so the bot is built to lose
as little as possible while keeping convex upside:

- **Core signals** — late, broad momentum in the graduation approach band:
  real reserves of roughly 25–34 SOL (price about 3.4–4.5× the create price),
  at least 30 distinct buyers, sell share at most 25% of buy volume, creator
  share at most 10%, coin at most 30 minutes old. Core trades take the full
  stake the 1%-of-reserves size cap allows (about 0.25–0.34 SOL in the band).
  Early momentum scalps were tested extensively and lost money after fees;
  this band is what paid.
- **Filler trades** — relaxed signals at the 0.01 SOL guardrail minimum,
  taken only while completed + open round trips fall behind the pace needed
  to reach 23 distinct round-tripped coins (guardrail: 20) inside the
  window. The tier relaxes further in the last stretch if the pace is still
  behind.
- **Asymmetric exits** — a tight 5% stop loss on liquidation value, a wide
  25% trailing exit once armed at +15%, winners sold after 3 minutes before
  the reversal, losers given 10 minutes, plus reserve-drain and stale-tape
  exits.

Every decision is a pure function of the hello/batch stream (event
timestamps and slots): no wall clock, no environment, no randomness, so two
executions produce byte-identical order logs.

## Layout

- `main.ts` — entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## Tuning

Parameters were tuned on the kit's published dev window, sliced into seven
overlapping fresh 6-hour windows (only coins created inside a slice are
delivered, mimicking the final phase) plus the full 24-hour run, and checked
with the kit's `grade-local`. A second set of slices offset by 1.5 hours was
used as a holdout check against overfitting one window.

Local results for the shipped parameters (kit sim engine, dev data):

- 6-hour slices: median net **+0.40 SOL**, mean +0.49 SOL, 5 of 7 slices
  positive, worst slice −0.02 SOL, 22–25 round-tripped coins per slice,
  win rate about 18%, max drawdown about 4%.
- Offset holdout slices: median +0.29 SOL, mean +0.49 SOL, 6 of 7 positive.
- Full 24-hour dev window (kit sim): net about **+1.75 SOL** over 34 coins.
- Kit `grade-local` on the dev window: net **+1.12 SOL**, 33 round trips
  over 33 coins, win rate 18%, max drawdown 4.5%, guardrails met. Its
  block-surrogate stress copies (which shuffle the tape into blocks, breaking
  individual coin trajectories) mostly lose money — median −0.24 SOL over
  20 copies — underlining that the result depends on a few coins completing
  the band run, as the contiguous slices above also show.

Most of the profit comes from a few core coins per window, so a final window
with no coin reaching the band would leave roughly the filler bleed
(about −0.02 SOL) with the guardrail still met.

## License

MIT — see `LICENSE`.
