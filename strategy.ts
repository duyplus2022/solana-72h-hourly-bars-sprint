import {
  BPS,
  type BarsState,
  type Batch,
  type Bot,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

/**
 * Revision 3 (v3 — Final Hardened):
 * Efficiency-Gated All-Weather Dual-Alpha Strategy for 72h Solana Hourly Bars.
 *
 * Architecture:
 * 1. Equal-Weight Market Index + Kaufman Signed Efficiency Ratio (ER) Breakout Filter:
 *    - Measures directional persistence (ER = net displacement / total path length) and
 *      proximity to the 60-bar rolling high so bear-market dead-cat bounces never false-trigger
 *      trend deployment while genuine bull sprints deploy up to ~98% across 4 cost-adjusted
 *      momentum leaders.
 *    - Protected by a Failed Breakout Stop (exits swiftly if market rolls back below breakout
 *      entry under fast/slow EMA breakdown) and a post-exit cooldown to prevent double-whammy
 *      drawdowns during flash crashes.
 * 2. Oversold Capitulation Reversion Engine (Bear & Chop Default):
 *    - Stays predominantly in cash during downtrends and chop to preserve capital against
 *      buy-and-hold, entering selective 6-hour acute flush dislocations (<= -4.0%) ranked by
 *      depth-adjusted reversion edge (`-ret6 - 2 * roundTripCost`).
 *    - Exits cleanly on rebound target (+3.2%), hard stop (-4.0%), or 14-bar time stop, and
 *      promotes profitable rebound positions to trend holdings if a broad bull breakout begins.
 * 3. Liquidity-Aware Selection & Hardened Guardrails:
 *    - Explicitly deducts constant-product DEX price impact (`state.impactBps`) plus fees and
 *      slippage from every ranking score.
 *    - Portfolio drawdown brake (half-size >= 9% DD, flatten >= 15% DD) keeps max DD far below
 *      the 25% cap.
 *    - Low-drag minimum-participation floor ensures >= 8 filled bot orders across any 72-hour
 *      window (10% partial rebalance in straight-line bull markets; 2.5% low-impact probe in
 *      relentless straight-down bear markets).
 */

type PosKind = 'trend' | 'bounce' | 'probe';

interface SymbolState {
  closes: number[];
  opens: number[];
  highs: number[];
  lows: number[];
  emaSlow: number;
}

interface PosMeta {
  kind: PosKind;
  entrySeq: number;
  entryPrice: number;
  peakPrice: number;
}

interface SymbolScore {
  trendScore: number;
  ret6: number;
  rtCost: number;
  er12: number;
}

interface BuyCandidate {
  symbol: string;
  kind: PosKind;
  score: number;
  targetBps: number;
  isTopUp: boolean;
}

// Indicator & regime constants (low-parameter, scale-invariant)
const SYM_EMA_SLOW = 18;
const MKT_EMA_FAST = 6;
const MKT_EMA_SLOW = 18;
const MKT_HIGH_LOOKBACK = 60;

// Bull breakout confirmation & exit thresholds
const MAX_ENTRY_DD_FROM_HIGH = 0.012;
const EARLY_MIN_BARS = 6;
const EARLY_MAX_BARS = 14;
const EARLY_MIN_GAIN = 0.016;
const EARLY_MIN_ER6 = 0.50;
const EARLY_MIN_ER12 = 0.45;
const EARLY_MIN_BREADTH = 0.70;

const STEADY_MIN_BARS = 10;
const STEADY_MIN_ER16 = 0.38;
const STEADY_MIN_RET16 = 0.020;
const STEADY_MIN_BREADTH = 0.55;

const FAILED_BREAKOUT_MIN_AGE = 4;
const FAILED_BREAKOUT_DROP = 0.004;
const TREND_EXIT_DD = 0.045;
const TREND_EXIT_ER16 = -0.25;
const TREND_EXIT_RET16 = -0.015;
const POST_TREND_EXIT_COOLDOWN = 5;

// Position risk & reversion parameters
const DIP_RET6_THRESHOLD = 0.040;
const BOUNCE_TAKE_PROFIT = 0.032;
const BOUNCE_STOP_LOSS = 0.040;
const BOUNCE_MAX_HOLD_BARS = 14;
const TREND_HARD_STOP = 0.10;
const TREND_TRAIL_STOP = 0.065;

// Portfolio execution & guardrail constants
const MAX_ACTIVE_SLOTS = 4;
const TREND_TARGET_BPS = 2450;
const BOUNCE_TARGET_BPS = 2430;
const PROBE_TARGET_BPS = 250;
const WEIGHT_SAFETY_BPS = 55n;
const BUY_MAX_SLIPPAGE_BPS = 500;
const SELL_MAX_SLIPPAGE_BPS = 10_000;
const SOFT_DD_BRAKE = 0.09;
const HARD_DD_FLATTEN = 0.15;

function emaStep(prev: number, val: number, span: number): number {
  return prev + (2 / (span + 1)) * (val - prev);
}

function retOver(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  if (n <= lookback || lookback <= 0) return 0;
  const past = arr[n - 1 - lookback]!;
  if (past <= 0) return 0;
  return (arr[n - 1]! - past) / past;
}

function signedEfficiencyRatio(arr: readonly number[], lookback: number): number {
  const n = arr.length;
  const k = Math.min(lookback, n - 1);
  if (k < 2) return 0;
  const start = n - 1 - k;
  const net = arr[n - 1]! - arr[start]!;
  let path = 0;
  for (let i = start + 1; i < n; i++) {
    const step = arr[i]! - arr[i - 1]!;
    path += step < 0 ? -step : step;
  }
  return path > 0 ? net / path : 0;
}

function maxLast(arr: readonly number[], window: number): number {
  const start = Math.max(0, arr.length - window);
  let m = arr[start]!;
  for (let i = start + 1; i < arr.length; i++) {
    if (arr[i]! > m) m = arr[i]!;
  }
  return m;
}

export function createStrategy(): Bot {
  let universe: string[] = [];
  const symMap = new Map<string, SymbolState>();
  const firstClose = new Map<string, number>();
  const posMeta = new Map<string, PosMeta>();

  const mktSeries: number[] = [];
  let mktEmaFast = 1.0;
  let mktEmaSlow = 1.0;
  let scoredStartMkt = 1.0;
  let trendMode = false;
  let trendEnterSeq = -1;
  let trendEnterMkt = 1.0;
  let bounceCooldownUntil = -1;

  let filledBotOrders = 0;
  let scoredBars = 0;
  let peakEquity = 0n;
  let lastGuardrailSeq = -100;

  return {
    onHello(state: BarsState) {
      universe = state.hello.symbols
        .map((s) => s.symbol)
        .slice()
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      peakEquity = state.equity;
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      const seq = batch.seq;

      // 1. Reconcile fills and exact bot order count (excluding harness _flatten_ fills)
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          filledBotOrders++;
          if (f.side === 'buy') {
            const p = Number(f.price);
            const existing = posMeta.get(f.symbol);
            if (existing) {
              existing.entrySeq = seq;
              existing.entryPrice = p;
              if (p > existing.peakPrice) existing.peakPrice = p;
            } else {
              posMeta.set(f.symbol, {
                kind: 'trend',
                entrySeq: seq,
                entryPrice: p,
                peakPrice: p,
              });
            }
          } else if (f.side === 'sell' && !state.positions.has(f.symbol)) {
            posMeta.delete(f.symbol);
          }
        }
      }
      for (const sym of [...posMeta.keys()]) {
        if (!state.positions.has(sym)) posMeta.delete(sym);
      }

      // 2. Update per-symbol OHLC history and equal-weight market index
      const fresh = new Set<string>();
      let mktSum = 0;
      let mktCount = 0;

      for (const bar of batch.bars) {
        fresh.add(bar.symbol);
        const o = Number(bar.o);
        const h = Number(bar.h);
        const l = Number(bar.l);
        const c = Number(bar.c);
        if (!firstClose.has(bar.symbol) && c > 0) firstClose.set(bar.symbol, c);

        let st = symMap.get(bar.symbol);
        if (!st) {
          st = { closes: [c], opens: [o], highs: [h], lows: [l], emaSlow: c };
          symMap.set(bar.symbol, st);
        } else {
          st.emaSlow = emaStep(st.emaSlow, c, SYM_EMA_SLOW);
          st.closes.push(c);
          st.opens.push(o);
          st.highs.push(h);
          st.lows.push(l);
        }

        const pm = posMeta.get(bar.symbol);
        if (pm) {
          if (h > pm.peakPrice) pm.peakPrice = h;
          if (c > pm.peakPrice) pm.peakPrice = c;
        }

        const base = firstClose.get(bar.symbol);
        if (base !== undefined && base > 0) {
          mktSum += c / base;
          mktCount++;
        }
      }

      const mktNow = mktCount > 0 ? mktSum / mktCount : 1.0;
      mktSeries.push(mktNow);
      if (mktSeries.length === 1) {
        mktEmaFast = mktNow;
        mktEmaSlow = mktNow;
      } else {
        mktEmaFast = emaStep(mktEmaFast, mktNow, MKT_EMA_FAST);
        mktEmaSlow = emaStep(mktEmaSlow, mktNow, MKT_EMA_SLOW);
      }

      // Respect warm-up window while still accumulating indicator history
      if (state.warmingUp) return [];
      if (scoredBars === 0) scoredStartMkt = mktNow;
      scoredBars++;

      // 3. Portfolio drawdown tracking
      if (state.equity > peakEquity) peakEquity = state.equity;
      const currentDD =
        peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;

      const { caps, fees } = state.hello;
      const minNotional = BigInt(fees.min_notional_quote_units);
      const baseRtBps = 2 * (fees.fee_bps + fees.slippage_bps);

      const roundTripCostFrac = (symbol: string, notional: bigint): number => {
        const imp = state.impactBps(symbol, notional);
        const impBps = imp !== null ? Number(imp) : 15;
        return (baseRtBps + 2 * impBps) / 10_000;
      };

      // 4. Broad market regime state machine (Efficiency-Gated Bull Breakout)
      const mLen = mktSeries.length;
      const mEr6 = signedEfficiencyRatio(mktSeries, 6);
      const mEr12 = signedEfficiencyRatio(mktSeries, 12);
      const mEr16 = signedEfficiencyRatio(mktSeries, 16);
      const mRet16 = retOver(mktSeries, Math.min(16, mLen - 1));
      const mHi = maxLast(mktSeries, Math.min(MKT_HIGH_LOOKBACK, mLen));
      const mDD = mHi > 0 ? (mHi - mktNow) / mHi : 0;
      const scoredGain = scoredStartMkt > 0 ? (mktNow - scoredStartMkt) / scoredStartMkt : 0;

      let posBreadthCount = 0;
      for (const sym of universe) {
        const st = symMap.get(sym);
        if (st && retOver(st.closes, Math.min(6, st.closes.length - 1)) > 0) {
          posBreadthCount++;
        }
      }
      const breadth = mktCount > 0 ? posBreadthCount / mktCount : 0;

      const nearHigh = mDD <= MAX_ENTRY_DD_FROM_HIGH;
      const earlyBull =
        scoredBars >= EARLY_MIN_BARS &&
        scoredBars <= EARLY_MAX_BARS &&
        nearHigh &&
        scoredGain >= EARLY_MIN_GAIN &&
        mEr6 >= EARLY_MIN_ER6 &&
        (mLen < 8 || mEr12 >= EARLY_MIN_ER12) &&
        breadth >= EARLY_MIN_BREADTH;

      const steadyBull =
        mLen >= STEADY_MIN_BARS &&
        nearHigh &&
        mEr16 >= STEADY_MIN_ER16 &&
        mRet16 >= STEADY_MIN_RET16 &&
        mktEmaFast > mktEmaSlow &&
        breadth >= STEADY_MIN_BREADTH;

      const failedBreakout =
        seq - trendEnterSeq >= FAILED_BREAKOUT_MIN_AGE &&
        mktNow < trendEnterMkt * (1 - FAILED_BREAKOUT_DROP) &&
        mktEmaFast < mktEmaSlow;

      const exitTrend =
        mDD >= TREND_EXIT_DD ||
        (mEr16 <= TREND_EXIT_ER16 && mRet16 <= TREND_EXIT_RET16) ||
        failedBreakout;

      if (!trendMode && (earlyBull || steadyBull)) {
        trendMode = true;
        trendEnterSeq = seq;
        trendEnterMkt = mktNow;
      } else if (trendMode && exitTrend) {
        trendMode = false;
        bounceCooldownUntil = seq + POST_TREND_EXIT_COOLDOWN;
      }

      // Upgrade profitable bounce positions into trend positions if a Bull Breakout starts
      if (trendMode) {
        for (const [sym, pm] of posMeta.entries()) {
          if (pm.kind === 'bounce') {
            const st = symMap.get(sym);
            if (st && st.closes[st.closes.length - 1]! >= pm.entryPrice) {
              pm.kind = 'trend';
            }
          }
        }
      }

      const sells: SellInput[] = [];
      const sellSet = new Set<string>();

      // Emergency drawdown circuit breaker (well below the 25% competition guardrail)
      if (currentDD >= HARD_DD_FLATTEN) {
        trendMode = false;
        bounceCooldownUntil = seq + POST_TREND_EXIT_COOLDOWN;
        for (const sym of universe) {
          const held = state.positions.get(sym);
          if (held && held.qty > 0n && fresh.has(sym)) {
            sells.push({
              side: 'sell',
              symbol: sym,
              qty: held.qty,
              max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
            });
            sellSet.add(sym);
          }
        }
        return sells.slice(0, caps.max_orders_per_bar);
      }

      // 5. Compute cost-adjusted per-symbol scores
      const slotNotional = (BigInt(TREND_TARGET_BPS) * state.equity) / BPS;
      const symScores = new Map<string, SymbolScore>();
      for (const sym of universe) {
        const st = symMap.get(sym);
        if (!st || !fresh.has(sym)) continue;
        const n = st.closes.length;
        const r6 = retOver(st.closes, Math.min(6, n - 1));
        const r12 = retOver(st.closes, Math.min(12, n - 1));
        const r24 = retOver(st.closes, Math.min(24, n - 1));
        const rtCost = roundTripCostFrac(sym, slotNotional);
        const rawMom = 0.25 * r6 + 0.40 * r12 + 0.35 * r24;
        symScores.set(sym, {
          trendScore: rawMom - 2.5 * rtCost,
          ret6: r6,
          rtCost,
          er12: signedEfficiencyRatio(st.closes, 12),
        });
      }

      // 6. Evaluate exits on all held positions
      for (const sym of universe) {
        const held = state.positions.get(sym);
        if (!held || held.qty <= 0n || !fresh.has(sym)) continue;
        const st = symMap.get(sym);
        const sc = symScores.get(sym);
        if (!st || !sc) continue;

        const c = st.closes[st.closes.length - 1]!;
        const pm = posMeta.get(sym) ?? {
          kind: 'trend' as PosKind,
          entrySeq: seq - 1,
          entryPrice: c,
          peakPrice: c,
        };
        const age = seq - pm.entrySeq;
        const pnl = pm.entryPrice > 0 ? (c - pm.entryPrice) / pm.entryPrice : 0;
        const ddFromPeak = pm.peakPrice > 0 ? (pm.peakPrice - c) / pm.peakPrice : 0;

        let shouldExit = false;
        if (pm.kind === 'probe') {
          if (age >= 2 || pnl >= 0.010 || pnl <= -0.015) shouldExit = true;
        } else if (pm.kind === 'bounce') {
          if (pnl >= BOUNCE_TAKE_PROFIT || pnl <= -BOUNCE_STOP_LOSS || age >= BOUNCE_MAX_HOLD_BARS) {
            shouldExit = true;
          }
        } else {
          if (!trendMode) shouldExit = true;
          else if (pnl <= -TREND_HARD_STOP) shouldExit = true;
          else if (age >= 6 && ddFromPeak >= TREND_TRAIL_STOP && c < st.emaSlow && sc.er12 < -0.15) {
            shouldExit = true;
          }
        }

        if (shouldExit) {
          sells.push({
            side: 'sell',
            symbol: sym,
            qty: held.qty,
            max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
          });
          sellSet.add(sym);
        }
      }

      const orders: OrderInput[] = sells.slice(0, caps.max_orders_per_bar);

      // 7. Minimum-trade participation floor (guarantees >= 8 filled bot orders in any 72h window)
      const paceTarget = 3 + Math.floor((scoredBars - 22) / 5);
      const needGuardrail =
        scoredBars >= 24 &&
        filledBotOrders < 9 &&
        seq - lastGuardrailSeq >= 5 &&
        filledBotOrders < paceTarget;

      if (needGuardrail && orders.length === 0 && state.positions.size > 0) {
        // Low-drag 10% partial profit trim on the strongest 3-bar mover (keeps >93% deployed)
        let bestTrim: { symbol: string; r3: number; qty: bigint } | null = null;
        for (const sym of universe) {
          const held = state.positions.get(sym);
          const st = symMap.get(sym);
          if (!held || !st || !fresh.has(sym)) continue;
          if (state.value(sym, held.qty) < minNotional * 20n) continue;
          const r3 = retOver(st.closes, Math.min(3, st.closes.length - 1));
          if (!bestTrim || r3 > bestTrim.r3) {
            bestTrim = { symbol: sym, r3, qty: held.qty };
          }
        }
        if (bestTrim) {
          const trimQty = (bestTrim.qty * 10n) / 100n;
          if (trimQty > 0n) {
            orders.push({
              side: 'sell',
              symbol: bestTrim.symbol,
              qty: trimQty,
              max_slippage_bps: SELL_MAX_SLIPPAGE_BPS,
            });
            lastGuardrailSeq = seq;
            return orders;
          }
        }
      }

      // 8. Evaluate candidate buys (strictly from currently available cash)
      const ddScale = currentDD >= SOFT_DD_BRAKE ? 0.5 : 1.0;
      let freePosSlots = caps.max_open_positions - state.positions.size;
      let cashLeft = state.cash;
      const buyCandidates: BuyCandidate[] = [];

      if (trendMode) {
        const targetBps = Math.round(TREND_TARGET_BPS * ddScale);
        for (const sym of universe) {
          if (sellSet.has(sym) || !fresh.has(sym)) continue;
          const sc = symScores.get(sym);
          if (!sc) continue;
          const held = state.positions.get(sym);
          if (!held) {
            buyCandidates.push({
              symbol: sym,
              kind: 'trend',
              score: sc.trendScore,
              targetBps,
              isTopUp: false,
            });
          } else {
            // Re-deploy idle cash back into under-weight trend leaders after a partial trim
            const curVal = state.value(sym, held.qty);
            const targetVal = (BigInt(targetBps) * state.equity) / BPS;
            const minTopUp = (state.equity * 120n) / BPS;
            if (targetVal - curVal >= minTopUp && cashLeft >= minTopUp) {
              buyCandidates.push({
                symbol: sym,
                kind: 'trend',
                score: sc.trendScore - 0.002,
                targetBps,
                isTopUp: true,
              });
            }
          }
        }
      } else if (seq >= bounceCooldownUntil) {
        const targetBps = Math.round(BOUNCE_TARGET_BPS * ddScale);
        for (const sym of universe) {
          if (state.positions.has(sym) || sellSet.has(sym) || !fresh.has(sym)) continue;
          const st = symMap.get(sym);
          const sc = symScores.get(sym);
          if (!st || !sc || st.closes.length < 7) continue;
          if (sc.ret6 <= -DIP_RET6_THRESHOLD) {
            buyCandidates.push({
              symbol: sym,
              kind: 'bounce',
              score: -sc.ret6 - 2.0 * sc.rtCost,
              targetBps,
              isTopUp: false,
            });
          }
        }
      }

      // Low-impact tactical probe when completely idle in cash during a flat/bear 72h window
      if (
        needGuardrail &&
        buyCandidates.length === 0 &&
        state.positions.size === 0 &&
        sells.length === 0
      ) {
        let bestProbe: { symbol: string; score: number } | null = null;
        const probeNotional = (BigInt(PROBE_TARGET_BPS) * state.equity) / BPS;
        for (const sym of universe) {
          const st = symMap.get(sym);
          if (!st || !fresh.has(sym)) continue;
          const r3 = retOver(st.closes, Math.min(3, st.closes.length - 1));
          const cost = roundTripCostFrac(sym, probeNotional);
          const score = -0.5 * r3 - 8.0 * cost;
          if (!bestProbe || score > bestProbe.score) {
            bestProbe = { symbol: sym, score };
          }
        }
        if (bestProbe) {
          buyCandidates.push({
            symbol: bestProbe.symbol,
            kind: 'probe',
            score: 1,
            targetBps: PROBE_TARGET_BPS,
            isTopUp: false,
          });
          lastGuardrailSeq = seq;
        }
      }

      // Deterministic sort: highest score first, then symbol lexicographical tie-break
      buyCandidates.sort((a, b) =>
        b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0,
      );

      const maxSlots = Math.min(MAX_ACTIVE_SLOTS, caps.max_open_positions);
      let activeAfter = [...state.positions.keys()].filter((s) => !sellSet.has(s)).length;

      for (const cand of buyCandidates) {
        if (orders.length >= caps.max_orders_per_bar) break;
        if (!cand.isTopUp) {
          if (freePosSlots <= 0) break;
          if (cand.kind !== 'probe' && activeAfter >= maxSlots) break;
        }

        const held = state.positions.get(cand.symbol);
        const curVal = held ? state.value(cand.symbol, held.qty) : 0n;
        const maxWeightSafeBps = BigInt(caps.max_weight_bps) - WEIGHT_SAFETY_BPS;
        const safeCap = (maxWeightSafeBps * state.equity) / BPS;
        const desiredTotal = (BigInt(cand.targetBps) * state.equity) / BPS;
        const capTotal = desiredTotal < safeCap ? desiredTotal : safeCap;

        let spend = capTotal > curVal ? capTotal - curVal : 0n;
        if (cashLeft < spend) spend = cashLeft;
        if (spend < minNotional) continue;

        orders.push({
          side: 'buy',
          symbol: cand.symbol,
          notional_quote_units: spend,
          max_slippage_bps: BUY_MAX_SLIPPAGE_BPS,
        } satisfies BuyInput);

        if (!held) {
          const st = symMap.get(cand.symbol)!;
          const latestClose = st.closes[st.closes.length - 1]!;
          posMeta.set(cand.symbol, {
            kind: cand.kind,
            entrySeq: seq + 1,
            entryPrice: latestClose,
            peakPrice: latestClose,
          });
          freePosSlots--;
          activeAfter++;
        }
        cashLeft -= spend;
      }

      return orders;
    },
  };
}
