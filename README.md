# btc-race-24h-20261130-0200

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/bg4sgp/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/bg4sgp/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

Tidepool: a trend-following cbBTC bot for the 24-hour race. Three EMAs (45/180/360) of 1-minute closes define the trend stack; a trade opens only when the stack agrees and 240-bar momentum already exceeds +80 bps, so every entry starts with a move large enough to clear the round-trip cost several times over — slow signals on purpose, since 1-minute noise churns fast systems to death at these fees. Size is volatility-scaled and capped at 75% of equity; exits are a 3% hard stop, a 3% trailing stop, an EMA cross back down, momentum turning negative, or a 1,080-bar time stop, with a drawdown guard that halves size past 6% and stops new entries past 10%. Deterministic, no network, no clock, no randomness — the protocol handling is written from scratch in main.ts.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=gxfzhvwe&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>
