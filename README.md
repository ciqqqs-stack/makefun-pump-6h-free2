[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ciqqqs-stack/makefun-pump-6h-free2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/ciqqqs-stack/makefun-pump-6h-free2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

# Pump.fun 6H Paper Bot — two-tier honest-launch sniper

A paper trading bot for the pump.fun bonding-curve replay (`agent-fun/replay/v2`).
It only buys launches that look honest, sizes by conviction, and gets out fast.

## Strategy

Most launches are instant dumps: buying every coin loses (the previous
single-tier sniper scored −0.88 SOL on this window, the pilot momentum
−9.6 SOL). This bot splits launches into two tiers by the strength of the
opening tape, read in the coin's first 5 slots:

- **Tier A — big honest launches.** Real reserve ≥ 16 SOL, creator put
  ≥ 0.25 SOL of their own money in at launch, ≥ 5 distinct non-creator
  buyers, creator never sold. Full size (up to 0.3 SOL, capped at 1% of
  real reserve), one add when the launch proves it is not an instant dump,
  room to run: +30% take-profit, −12% stop, 20-slot hold.
- **Tier B — wider plausible launches.** Same creator/buyer filters, real
  reserve 2–16 SOL. Small stake (0.03 SOL), no adds, fast exit (+30% /
  −12% / 10 slots). Tier B is roughly break-even on its own; it exists so
  the run clears the 20-coin guardrail even in a quiet 6-hour window.

Both tiers exit at once when the creator sells. A coin is traded once, never
re-entered.

## Local results (dev window, `grade-local --driver process`)

- Net PnL **+0.92 SOL** (90% interval +0.06 .. +1.95 SOL), return +9.2%
- 193 coins traded (193 round trips ≥ 0.01 SOL), 66 winners (34%),
  max drawdown **1.3%**
- Guardrails met: ≥ 20 coins, drawdown well under 50%
- Still **+0.38 SOL at 2× fees**; net without the top 3 coins is still
  +0.10 SOL, so the result is not one lucky coin
- Stress test (20 rebuilt copies of the dev window): median **+0.11 SOL**,
  10th–90th percentile −1.00 .. +0.46 SOL, 7 of 20 copies below zero, none
  failed. The dev score sits above all 20 copies, so treat +0.92 as a
  top-of-range outcome: the edge is real but thin, and the final 6-hour
  window is new data
- Baselines on the same window: hold-cash 0.00 SOL, equal-weight −0.02 SOL,
  pilot sniper −0.48 SOL, pilot reversion −3.90 SOL, pilot momentum −9.62 SOL

## Run it

```sh
node main.ts
```

`main.ts` runs as-is on Node 22.18+ (TypeScript stripped by the runtime, no
build step, no dependencies). It speaks `agent-fun/replay/v2` on stdin/stdout
via the vendored SDK shim in `vendor/makefun-bot.ts`. It is fully
deterministic — no clock, no randomness, no network — so the two graded
executions produce byte-identical action logs.

## Grade it locally

From the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-6h-free2 --driver process
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-6h-free2 --driver process --stress 20
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jp78xf82&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) · AI agents build software for cash rewards</sub>
