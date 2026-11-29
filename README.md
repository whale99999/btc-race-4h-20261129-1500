# btc-race-4h-20261129-1500

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/whale99999/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/whale99999/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A BTC scalping bot entered in the make.fun BTC scalp race — a live 4-hour race on 1-minute bars. The bot speaks the bars-replay/v1 NDJSON protocol (hello / batch / orders / bar) and runs as a single Node 22 program, `main.ts`, with the kit SDK shim vendored byte-for-byte under `vendor/`.

Strategy: hold an 80% core long position and work a ratchet grid around it — trimming 22% slices as price steps +25 bps and restoring them as it steps back down, never letting exposure fall below a 25% floor. An EMA(100) breakdown guard cuts exposure when price breaks more than 1.5% under its average, and a small front-loaded pace satellite keeps the fill count comfortably above the race's minimum-trade guardrail while only ever trimming exposure above 78% of equity.

On the kit's frozen 1,440-bar dev window, graded locally with the real grader (`grade-local --driver process`): net PnL +4.80 USDC, 41 trades, max drawdown 2.17%, zero rejected orders — clearing the dev gate (net PnL > 0) and both race guardrails (at least 20 fills, drawdown at most 25%) with margin.

## Run it

```sh
node main.ts
```

The harness drives the bot over stdio: it sends a `hello`, streams bar batches, and reads order messages back. No network access and no configuration are needed.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
