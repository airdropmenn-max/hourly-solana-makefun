# Hourly Solana Trading Bot

[![make.fun](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/airdropmenn-max/hourly-solana-makefun/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/airdropmenn-max/hourly-solana-makefun/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b)

An hourly paper-trading bot for the [make.fun bounty](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b):
seven Solana assets, $10,000 of paper money, three future UTC days of hourly bars,
scored on net PnL against a buy-and-hold baseline.

## Strategy

- **Buy-and-hold-plus.** Bar 0 buys a 91% equal basket — near the baseline, so
  a rising window is captured almost in full — and the bot only deviates on
  strong signals. A defensive gate strategy was tested first and captured too
  little of rising windows to beat the baseline there.
- **Relative-strength rotation.** Every 12 bars, weights tilt toward the
  strongest symbols by momentum score (24% cap) and away from the weakest.
  A symbol whose 12h trend is broken (down over 12h and below its slow EMA)
  is gated to zero; its weight stays in cash.
- **Crash exit, slow re-entry.** A sustained market-wide drop (median 6h and
  12h returns) exits everything at once; re-entry waits for a cooldown plus a
  confirmed median bounce. De-risk fast, re-risk slow. A 8% trailing stop
  trims half of any position that rolls over.
- **Low churn.** A 5.5%-of-equity rebalance band keeps trading to a few dozen
  orders; at 15 bps round-trip cost, churn is the margin killer.

Parameters were chosen for a robust plateau across split-half dev windows,
72-hour bootstrap resamples, doubled fees, and synthetic up/down/chop regimes —
not for the dev window's peak.

## Layout

- `main.ts` — the bot (Node 22, runs as-is).
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim, vendored.
- `LICENSE` — MIT.
