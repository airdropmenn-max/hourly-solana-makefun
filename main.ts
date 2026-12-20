// Hourly Solana bot: buy-and-hold-plus. The prize gate is beating the equal-weight
// buy-and-hold baseline, so the bot starts near it and only deviates on strong
// signals — a defensive gate strategy captures too little of a rising window,
// while an always-invested basket pays full drawdown in a falling one.
//
//  - Bar 0 buys a 91% equal basket: near-full capture if the window rises,
//    a small cash buffer if it opens down.
//  - Every 12 bars, relative-strength rotation tilts weights toward the
//    strongest symbols (volatility-free momentum score, 24% cap) and away from
//    the weakest; a symbol whose 12h trend is broken (r12 < -2.5% and below its
//    slow EMA) is cut to zero and its weight stays in cash — per-symbol gate.
//  - A market crash (median 6h return < -1.8% with median 12h < -1.5%, or
//    median 12h < -3.5%) exits everything immediately; re-entry is slower,
//    requiring a cooldown plus a confirmed median bounce. De-risk fast,
//    re-risk slow. The sustained-move condition avoids false exits on a
//    single noisy hour inside an uptrend.
//  - An 8% trailing stop trims half of any position that rolls over.
//  - A 5.5%-of-equity rebalance band keeps churn to a few dozen trades; at
//    15 bps round-trip cost, churn is the margin killer.
//
// Parameters sit on a plateau verified across split-half dev windows, 72-hour
// bootstrap resamples of the dev returns (raw, demeaned, up-shifted), doubled
// fees, and synthetic up/down/chop/rally/crash-recover regimes — not on the
// dev window's peak. Deterministic: no clock, no randomness, no env reads.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const INIT_FRACTION = 0.91;
const EXPO = 0.98;
const CAP = 0.24;
const REBAL_EVERY = 12;
const BAND = 0.055;
const TILT_TOP = 0.09;
const TILT_MID = 0.03;
const TILT_BOTTOM = -0.03;
const BROKEN_R12 = -0.025;
const CRASH_R6 = -0.018;
const CRASH_COND_R12 = -0.015;
const CRASH_R12 = -0.035;
const REENTER_R6 = 0.008;
const REENTER_R12 = -0.005;
const COOLDOWN = 6;
const TRAIL = 0.08;
const FIRST_EVAL = 3;
const SLOW_EMA = 14;
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 10_000; // an exit must never be refused for slippage

interface SymState {
  closes: number[];
  base: number;
  emaSlow: number;
  peak: number;
}

const syms = new Map<string, SymState>();
let probed = false;
let out = false;
let lastExitBar = -999;

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

await runBars({
  onBatch(state) {
    const bar = state.seq - state.warmupBars;
    const universe = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of universe) {
      const raw = state.close(symbol);
      if (raw === null) continue;
      let st = syms.get(symbol);
      if (!st) {
        st = { closes: [], base: Number(raw), emaSlow: 1, peak: 0 };
        syms.set(symbol, st);
      }
      const px = Number(raw) / st.base;
      st.closes.push(px);
      const a = 2 / (SLOW_EMA + 1);
      st.emaSlow = st.closes.length === 1 ? px : a * px + (1 - a) * st.emaSlow;
      const held = state.positions.get(symbol);
      if (held && held.qty > 0n) st.peak = Math.max(st.peak, px);
    }
    if (state.warmingUp) return [];

    const equityUsd = Number(state.equity) / 1e6;
    const cashUsd = Number(state.cash) / 1e6;
    if (equityUsd <= 0) return [];

    const heldUsd = (symbol: string): number => {
      const held = state.positions.get(symbol);
      return held ? Number(state.value(symbol, held.qty)) / 1e6 : 0;
    };
    const sellFrac = (symbol: string, frac: number): OrderInput | null => {
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n) return null;
      const qty = frac >= 0.999
        ? held.qty
        : (held.qty * BigInt(Math.floor(frac * 1e6))) / 1_000_000n;
      return qty > 0n
        ? { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS }
        : null;
    };

    if (!probed) {
      probed = true;
      const priced = universe.filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      const each = (INIT_FRACTION * equityUsd) / priced.length;
      return priced.map((symbol): OrderInput => ({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(each * 1e6)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      }));
    }
    if (bar < FIRST_EVAL) return [];

    interface Sig { r6: number; r12: number; close: number; score: number }
    const sig = new Map<string, Sig>();
    for (const symbol of universe) {
      const st = syms.get(symbol);
      if (!st || st.closes.length < 2) continue;
      const c = st.closes;
      const ret = (m: number) => c[c.length - 1]! / c[c.length - 1 - Math.min(m, c.length - 1)]! - 1;
      sig.set(symbol, {
        r6: ret(6),
        r12: ret(12),
        close: c[c.length - 1]!,
        score: ret(6) + 0.7 * ret(12) + 0.4 * ret(24),
      });
    }
    if (sig.size === 0) return [];
    const medR6 = median([...sig.values()].map((s) => s.r6));
    const medR12 = median([...sig.values()].map((s) => s.r12));

    // Crash exit: fast, everything, only on a sustained move.
    if (!out && ((medR6 < CRASH_R6 && medR12 < CRASH_COND_R12) || medR12 < CRASH_R12)) {
      out = true;
      lastExitBar = bar;
      const orders: OrderInput[] = [];
      for (const symbol of universe) {
        const o = sellFrac(symbol, 1);
        if (o) orders.push(o);
        syms.get(symbol)!.peak = 0;
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    if (out) {
      if (bar - lastExitBar >= COOLDOWN && medR6 > REENTER_R6 && medR12 > REENTER_R12) {
        out = false; // fall through to rotation targets, which re-buy the basket
      } else {
        return [];
      }
    }

    // Trailing-stop trims are immediate; rotation is scheduled.
    const trims: OrderInput[] = [];
    for (const symbol of universe) {
      const st = syms.get(symbol);
      const s = sig.get(symbol);
      if (!st || !s) continue;
      if (heldUsd(symbol) > 0 && st.peak > 0 && s.close < st.peak * (1 - TRAIL) && s.r6 < 0) {
        const o = sellFrac(symbol, 0.5);
        if (o) trims.push(o);
        st.peak = s.close;
      }
    }
    if (bar % REBAL_EVERY !== 0) return trims;

    // Rotation targets: rank tilt, broken symbols gated to zero (cash).
    const ranked = universe
      .filter((s) => sig.has(s))
      .sort((a, b) => sig.get(b)!.score - sig.get(a)!.score);
    const base = EXPO / universe.length;
    const target = new Map<string, number>();
    ranked.forEach((symbol, i) => {
      let w = base + (i < 2 ? TILT_TOP : i < 4 ? TILT_MID : i >= 5 ? TILT_BOTTOM : 0);
      const s = sig.get(symbol)!;
      if (s.r12 < BROKEN_R12 && s.close < syms.get(symbol)!.emaSlow) w = 0;
      target.set(symbol, Math.max(0, Math.min(CAP, w)));
    });
    const tot = [...target.values()].reduce((a, b) => a + b, 0);
    if (tot > EXPO) for (const s of ranked) target.set(s, (target.get(s)! * EXPO) / tot);

    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    let buyBudget = cashUsd;
    for (const symbol of universe) {
      const cur = heldUsd(symbol) / equityUsd;
      const diff = (target.get(symbol) ?? 0) - cur;
      if (Math.abs(diff) <= BAND) continue;
      if (diff < 0) {
        const o = sellFrac(symbol, Math.min(1, -diff / Math.max(cur, 1e-9)));
        if (o) sells.push(o);
      } else {
        const roomUsd = Number(state.weightRoom(symbol)) / 1e6;
        const spend = Math.min(diff * equityUsd, roomUsd, buyBudget);
        if (spend >= 1) {
          buys.push({
            side: 'buy',
            symbol,
            notional_quote_units: BigInt(Math.floor(spend * 1e6)),
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          buyBudget -= spend;
        }
      }
    }
    return [...sells, ...trims, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  },
});
