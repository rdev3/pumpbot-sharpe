# Pump.fun Sharpe Sprint: Big-Curve Sniper

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rdev3/pumpbot-sharpe/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/rdev3/pumpbot-sharpe/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A Solana trading bot for the make.fun Pump.fun Sharpe Sprint. It trades paper money on a replay of pump.fun bonding-curve data, ranked on hourly Sharpe ratio, with a net PnL above zero required to take a prize.

## Strategy

A big-curve sniper, tuned for a clean hourly return stream rather than a single big win:

- Buys only big, clean launches in their first 3 slots: real SOL reserve of at least 10 SOL, creator's own buy at most 2.5 SOL, creator has not sold, and 2 to 3 distinct non-creator buyers.
- Pyramids into strength: a second and third 0.1 SOL tranche only when the price is at least 3% above the last buy.
- Exits fast: no fixed take-profit, a 5% trailing stop armed at +15%, a 12% stop loss, a 10-slot time limit, and an immediate exit if the creator sells.
- Pacing probes are kept to the minimum the guardrail needs (210 fills over 21 coins), because each probe is a small steady loss that drags the hourly mean down. They open a 0.01 SOL round trip on a liquid curve only when fills or coins lag the pace.

Dev-window grade (kit's own grader): net -0.016 SOL, hourly Sharpe -0.026, 240 fills, 117 coins, max drawdown 0.9%.

## Run

The grader runs `node /bot/main.ts`. `strategy.ts` holds the bot; `vendor/makefun-bot.ts` is the kit's SDK shim, vendored byte for byte.

## Entry

This is an entry for https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532
