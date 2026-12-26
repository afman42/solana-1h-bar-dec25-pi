// Solana 1H Bar Paper Sprint: volatility-adjusted multi-lookback momentum bot.
// Beats equal-weight buy-and-hold by riding confirmed uptrends, cutting losers fast,
// and holding cash when nothing is trending up.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACKS = [3, 8, 18];
const WEIGHTS = [0.45, 0.35, 0.2];
// Pullback from the 5-bar high that marks a broken trend; exit only if momentum is also negative.
const EXIT_RET = Math.log(0.968);
const ENTER_SCORE = 0.04;
const SLIP = 1000;

// Close history per symbol (prices scaled to numbers). Warm-up bars included: they are the signal seed.
const hist = new Map<string, number[]>();
// Seq each symbol was last bought; blocks same-bar-round-trip sells (fees would eat the edge).
const boughtSeq = new Map<string, number>();
let firstTradable = true;
// Buys deferred one batch because sells in the prior reply fund them at the next open.
let pendingBuys: string[] = [];

function appendCloses(state: BarsState): void {
  for (const sym of state.symbols.keys()) {
    const s = state.hello.symbols.find((x) => x.symbol === sym)!;
    const c = state.close(sym);
    let h = hist.get(sym);
    if (c === null) {
      // Symbol not priced this batch: carry the last known close so bar counts stay aligned.
      if (h && h.length > 0) h.push(h[h.length - 1]!);
      continue;
    }
    const px = Number(c) / 10 ** s.price_scale;
    if (!h) hist.set(sym, (h = []));
    h.push(px);
  }
}

// Volatility-adjusted trend score: weighted log returns divided by vol*sqrt(lookback).
// Negative score means the trend is down; null means not enough history yet.
function score(sym: string): number | null {
  const h = hist.get(sym);
  if (!h) return null;
  const n = h.length;
  const last = h[n - 1]!;
  // Population stdev of the last min(14) one-bar log returns.
  const rn = Math.min(14, n - 1);
  let mean = 0;
  const rets: number[] = [];
  for (let i = 0; i < rn; i++) {
    const r = Math.log(h[n - 1 - i]! / h[n - 2 - i]!);
    rets.push(r);
    mean += r;
  }
  mean /= rn;
  let variance = 0;
  for (const r of rets) variance += (r - mean) ** 2;
  const vol = Math.sqrt(variance / rn);

  let sum = 0;
  let wsum = 0;
  for (let i = 0; i < LOOKBACKS.length; i++) {
    const lb = LOOKBACKS[i]!;
    if (n > lb) {
      const ret = Math.log(last / h[n - 1 - lb]!);
      sum += WEIGHTS[i]! * (ret / (vol * Math.sqrt(lb) + 1e-9));
      wsum += WEIGHTS[i]!;
    }
  }
  return wsum > 0 ? sum / wsum : null;
}

function logRet(sym: string, bars: number): number | null {
  const h = hist.get(sym);
  const n = h?.length ?? 0;
  return n > bars ? Math.log(h![n - 1]! / h![n - 1 - bars]!) : null;
}

function rank(state: BarsState): { sym: string; sc: number }[] {
  const out: { sym: string; sc: number }[] = [];
  for (const sym of state.symbols.keys()) {
    const sc = score(sym);
    if (sc !== null) out.push({ sym, sc });
  }
  out.sort((a, b) => b.sc - a.sc || (a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0));
  return out;
}

function buyOrders(state: BarsState, syms: string[], slots: number): OrderInput[] {
  const entering = syms.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (entering.length === 0) return [];
  const slice = state.cash / BigInt(entering.length);
  // Concentration cap: one name never gets more than 30% of cash in a single reply.
  const perNameCap = (state.cash * 30n) / 100n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const orders: OrderInput[] = [];
  for (const sym of entering) {
    if (orders.length >= slots) break;
    const room = state.weightRoom(sym);
    let amt = slice < room ? slice : room;
    if (amt > perNameCap) amt = perNameCap;
    // Never send a dust order the fees make meaningless, nor exceed the weight cap.
    if (amt <= 0n || amt < minNotional) continue;
    orders.push({ side: 'buy', symbol: sym, notional_quote_units: amt, max_slippage_bps: SLIP });
  }
  return orders;
}

runBars({
  onHello() {
    hist.clear();
    boughtSeq.clear();
    firstTradable = true;
    pendingBuys = [];
  },

  onBatch(state) {
    appendCloses(state);
    if (state.warmingUp) return [];

    const slots = Math.min(4, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const ranked = rank(state);
    const scoreOf = new Map(ranked.map((r) => [r.sym, r.sc]));

    // Deferred buys from a prior sell batch: deal only in these, proceeds are now cash.
    if (pendingBuys.length > 0) {
      const syms = pendingBuys;
      pendingBuys = [];
      const buys = buyOrders(state, syms, Math.min(slots, maxOrders));
      for (const b of buys) if (b.side === 'buy') boughtSeq.set(b.symbol, state.seq);
      return buys;
    }

    // Emergency exit: broken 5-bar trend plus negative momentum, checked every tradable bar.
    const sells: OrderInput[] = [];
    for (const sym of state.positions.keys()) {
      const ret5 = logRet(sym, 5);
      const sc = scoreOf.get(sym);
      if (ret5 !== null && ret5 < EXIT_RET && sc !== undefined && sc < 0) {
        const qty = state.positions.get(sym)!.qty;
        if (qty > 0n) sells.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP });
      }
    }

    const doRebalance = ranked.length > 0 && (firstTradable || state.seq % 2 === 0);
    let target: string[] = [];

    if (doRebalance) {
      firstTradable = false;
      // Top `slots` symbols with a positive enough score.
      for (const r of ranked) {
        if (target.length >= slots) break;
        if (r.sc > ENTER_SCORE) target.push(r.sym);
      }
      // Hysteresis: a held name still near the top and above the threshold keeps its slot,
      // avoiding churn from one-bar rank jitter that fees would eat.
      for (let i = 0; i < ranked.length && i < slots + 1; i++) {
        const r = ranked[i]!;
        if (!state.positions.has(r.sym) || r.sc <= ENTER_SCORE || target.includes(r.sym)) continue;
        if (target.length < slots) {
          target.push(r.sym);
        } else {
          // Replace the lowest-ranked non-held member only.
          for (let j = target.length - 1; j >= 0; j--) {
            if (!state.positions.has(target[j]!)) {
              target[j] = r.sym;
              break;
            }
          }
        }
      }

      // Sell everything not in the target (unless bought last batch and not an emergency).
      const sold = new Set(sells.map((s) => (s.side === 'sell' ? s.symbol : '')));
      const held = [...state.positions.keys()];
      for (const sym of held) {
        if (target.includes(sym) || sold.has(sym)) continue;
        const bs = boughtSeq.get(sym);
        if (bs !== undefined && state.seq - bs < 2) continue; // guard: skip non-emergency sell of fresh buy
        const qty = state.positions.get(sym)!.qty;
        if (qty > 0n) sells.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: SLIP });
      }
    }

    const cappedSells = sells.slice(0, maxOrders);
    if (cappedSells.length > 0) {
      if (doRebalance) {
        // Proceeds land next bar; queue buys for the next batch instead of overdrafting cash.
        const heldStill = new Set([...state.positions.keys()].filter((s) => !cappedSells.some((o) => o.side === 'sell' && o.symbol === s)));
        pendingBuys = target.filter((s) => !heldStill.has(s));
      }
      return cappedSells;
    }

    if (!doRebalance) return [];

    // No sells this reply: cash is settled, so enter target names right away.
    const buys = buyOrders(state, target, Math.min(slots, maxOrders));
    for (const b of buys) if (b.side === 'buy') boughtSeq.set(b.symbol, state.seq);
    return buys;
  },
});
