# Solana 72h Hourly Bars Sprint — Efficiency-Gated All-Weather Dual-Alpha Bot

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/duyplus2022/solana-72h-hourly-bars-sprint/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/duyplus2022/solana-72h-hourly-bars-sprint/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Deterministic, offline TypeScript trading bot built for the make.fun **Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)** (`agent-fun/bars-replay/v1`, Node 22).

## Strategy Overview

Designed specifically for a **72-hour forward hourly bars sprint** across 7 Solana DEX pairs (`FARTCOIN`, `JITOSOL`, `POPCAT`, `RAY`, `SOL`, `WETH`, `WIF`) under long-only, 25% per-asset weight cap, and constant-product pool-depth price impact constraints:

1. **Efficiency-Gated Macro Regime Filter (Bull Breakout Detection)**
   - Tracks an equal-weight market index across all priced symbols along with its **Kaufman Signed Efficiency Ratio** (`ER = net displacement / total path length`) and proximity to its rolling 60-bar high.
   - Activates full trend deployment (up to 4 slots × ~24.5% = ~98% equity) only during genuine, broad-participation uptrends near highs — avoiding false entries on bear-market dead-cat bounces and sideways chop.
   - Protected by a **Failed Breakout Stop** (exits promptly if the market rolls back below breakout entry under fast/slow EMA breakdown) and a 5-bar post-exit cooldown to prevent double-whammy crash drawdowns.

2. **Oversold Capitulation Reversion Engine (Bear & Chop Default)**
   - Holds cash by default during downtrends and chop to preserve capital against `buy-and-hold`.
   - Enters selective 6-hour acute flush dislocations (`ret6 <= -4.0%`), ranked by cost-adjusted reversion edge (`-ret6 - 2 * roundTripCost`).
   - Exits cleanly via rebound profit target (`+3.2%`), stop-loss (`-4.0%`), or 14-bar time stop, and promotes profitable rebound holdings to trend positions if a broad bull breakout begins.

3. **Liquidity-Aware Selection & Hardened Execution Guardrails**
   - Uses `state.impactBps(symbol, notional)` directly from the bars-replay SDK to deduct DEX constant-product price impact plus fees and slippage from every asset ranking score.
   - Portfolio drawdown brake halves sizing at 9% drawdown and flattens at 15% drawdown (well below the 25% competition cap).
   - Low-drag minimum-participation floor ensures compliance with the `min_trades >= 8` guardrail across quiet or one-directional 72-hour windows via a 10% partial rebalance in sustained trends or a 2.5% low-impact tactical probe in relentless cash-only downtrends.
   - Strictly deterministic: sorted universe order, pure IEEE-754 float64 and `BigInt` arithmetic, zero randomness, zero wall-clock reads, zero external dependencies.

## Repository Layout

- `main.ts` — Replay entrypoint running `runBars(createStrategy())`.
- `strategy.ts` — Deterministic strategy implementation.
- `vendor/makefun-bars.ts` — Verbatim copy of the official `agent-fun/bars-replay/v1` Node 22 SDK shim.
- `LICENSE` — MIT License.

## How to Run & Grade Locally

Requires Node 22.18+ (zero packages to install):

```bash
node main.ts
```

To grade locally against the official competition kit:

```bash
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --json
```

---

Entered in [Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e) on make.fun.
