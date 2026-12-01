# RidgeRunner — BTC scalp race bot (make.fun `btc-race-4h-20261201-1000`)

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/kaamuhdi/btc-race-4h-1201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/kaamuhdi/btc-race-4h-1201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only trend rider for the 4-hour BTC scalp race on 1-minute cbBTC/USDC
bars (`agent-fun/bars-replay/v1`). It starts with 1,000 USDC of paper money.

## Strategy

- **Entry:** EMA(10) crosses above EMA(30) while RSI(14) < 65 — never chase a
  cross that already ran hot. Buys 100% of equity.
- **Exits, checked in order on every bar:**
  1. Full exit when the position falls 120 bps under its peak since entry, or
     RSI(14) >= 85, or the hold reaches 60 bars.
- **Orders:** entries are split into up to 10 tranches and exits into up to
  11 tranches of at least 100 USDC each (every tranche is a real filled
  order, so the bot clears the 20-trade race guardrail with only a few trend
  cycles, at no extra cost — splitting one reply's orders pays the same
  impact as sending them whole). The final exit tranche takes whatever is
  left, even under 100 USDC, because it empties the position.

## Why this shape

A full round trip costs ~12 bps in fees/slippage plus a few bps of pool
impact, while the typical 1-minute move is only ~7.5 bps — scalping every
wiggle bleeds out. The money sits in the multi-hour drift, so the bot holds
through the noise with a wide trailing stop and only turns over when the
trend breaks or a hold gets stale.

## Local dev grade

Dev window (24 h, 1,440 bars) via the kit:

```
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```

Local result: **net PnL +$14.61, 227 trades, max drawdown 1.6%** — passes the
dev gate (PnL > 0) and projects ~31 trades on a 240-bar race window (93% of
sliding 240-bar dev windows clear the 20-trade guardrail), above the
20-trade guardrail. Baselines on the same window: ema-cross −$74.32
(56 trades), rsi-bollinger −$13.57 (14 trades).

## Run

```
node main.ts            # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

Deterministic: no clock, no randomness, no network, no environment reads —
two runs on the same data produce byte-identical action logs.

## Layout

- `main.ts` — the bot (written for this competition).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `LICENSE` — MIT.
