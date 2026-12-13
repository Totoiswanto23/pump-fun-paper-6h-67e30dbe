# pump-fun-paper-6h-67e30dbe

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Totoiswanto23/pump-fun-paper-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Totoiswanto23/pump-fun-paper-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A selective paper-trading bot for the pump.fun 6h replay: it buys young coins only when many different wallets are pushing broad net inflow into the curve (never the same mint twice, small flat stakes), and exits fast on take-profit, stop-loss, a trailing stop, flow reversal, or a time stop, with a book-level drawdown brake that stops new entries when cash needs protecting.

## Run it

```sh
node main.ts
```

The bot speaks the house replay protocol (`agent-fun/replay/v2`) on stdin/stdout: it answers a `hello`, then one reply of orders per `batch`. To grade it locally, unpack the competition kit and run `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process` from inside the kit.

---

<sub>Entered on [make.fun](https://make.fun/?ref=r011v8ch&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
