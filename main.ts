// Sharpest-6h paper bot: selective broad-flow momentum on pump.fun replay.
//
// Idea, in plain terms: most fresh pump.fun coins die, and the curve fee
// (about 1.25% each way) plus a priority fee per order punishes churn.
// So this bot trades rarely and small. It only buys a coin that many
// different wallets are already pushing up together -- broad net inflow,
// a high buy share, no single whale dominating -- while the curve is
// still young and far from completion. It never buys the same mint twice,
// never holds more than the house cap of open positions, and it leaves
// on a take-profit, a stop-loss, a trailing stop off the peak mark, a
// flow reversal, or a plain time stop, whichever comes first. Guardrail
// pace matters too: the house wants round trips on at least 20 mints, so
// a slightly weaker "probe" signal is accepted at a smaller stake while
// the round-trip count is still short of that bar, and entries stop
// entirely once the book is down enough that protecting cash wins.
//
// Protocol terms used below, as the house template names them: the bot
// answers a hello, then one reply of orders per batch; each batch carries
// events, marks and fills; an order decided on a slot fills after the
// latency in slots. All amounts the strategy reasons about are SOL as
// plain numbers; only the order itself is converted to lamports.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (kept deliberately plain; tuned on dev + stress, not fitted) ----
const P = {
  // entry window
  minAgeSec: 15,
  maxAgeSec: 600,
  minRealSol: 1.2,
  maxRealSol: 28,
  // recent-flow window and what counts as broad momentum
  flowWindowSec: 90,
  // graduation sleeve: a curve already most of the way to completion
  // with broad inflow still arriving tends to finish the climb; the
  // house closes the position when the curve completes.
  gradMinRealSol: 55,
  gradMaxRealSol: 80,
  gradMinNetFlowSol: 1.0,
  gradMinBuyers: 5,
  gradStakeSol: 0.15,
  minNetFlowSol: 0.6,
  minBuyVolSol: 1.0,
  minBuyShare: 0.7,
  maxCreatorShare: 0.15, // creator's own buys vs real reserve: skin, not a dump setup
  minBuyers: 4,
  minRecentTrades: 7,
  maxWhaleShare: 0.55,
  minPriceLift: 0.04, // price vs ~2 minutes ago
  maxPriceLift: 1.6, // already parabolic: let it go
  // sizing
  baseStakeSol: 0.1,
  probeStakeSol: 0.05,
  maxStakeSol: 0.16,
  minStakeSol: 0.02,
  guardrailMints: 26, // aim a little past the house bar of 20
  // exits
  takeProfit: 0.12,
  stopLoss: -0.09,
  trailArm: 0.05, // trailing stop arms once up this much
  trailGiveBack: 0.05, // ...and exits this far below the peak mark
  maxHoldSec: 300,
  staleSec: 120, // no trade on the coin for this long while held: leave
  // book-level brake
  brakeEquitySol: 9.25, // below this, only guardrail probes, smaller
  hardStopEquitySol: 8.6, // below this, no new entries at all
  buySlippageBps: 600,
  sellSlippageBps: 1200,
};

interface FlowTick {
  t: number; // event timestamp, seconds
  sol: number; // signed: buy positive, sell negative
  user: string;
}

interface Coin {
  mint: string;
  createdAt: number | null; // seconds, null if first seen mid-life
  firstSeenAt: number;
  lastTradeAt: number;
  flow: FlowTick[];
  marks: { t: number; price: number }[];
  peakRealSol: number;
  creator: string | null;
  creatorBuySol: number;
  traded: boolean;
  complete: boolean;
}

interface Held {
  mint: string;
  entryPrice: number;
  peakPrice: number;
  openedAt: number;
  stakeSol: number;
  selling: boolean;
  graduation: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuy = new Map<string, { price: number; stakeSol: number; at: number; graduation: boolean }>();
let roundTrips = 0;
let nowSec = 0;
let firstBatchSec = 0; // first event time seen: the window's rough start

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdAt: null,
      firstSeenAt: t,
      lastTradeAt: t,
      flow: [],
      marks: [],
      peakRealSol: 0,
      creator: null,
      creatorBuySol: 0,
      traded: false,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

// Curve price in SOL per token, scaled up so the number stays readable.
// Only ratios of prices are ever used, so the scale does not matter.
function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return (Number(virtualQuote) / Number(virtualToken)) * 1e6;
}

function prune(c: Coin): void {
  const flowCut = nowSec - P.flowWindowSec - 30;
  while (c.flow.length > 0 && c.flow[0].t < flowCut) c.flow.shift();
  const markCut = nowSec - 300;
  while (c.marks.length > 2 && c.marks[0].t < markCut) c.marks.shift();
}

interface FlowStats {
  net: number;
  buyVol: number;
  sellVol: number;
  buyers: number;
  trades: number;
  whaleShare: number;
}

function flowStats(c: Coin): FlowStats {
  const cut = nowSec - P.flowWindowSec;
  let net = 0;
  let buyVol = 0;
  let sellVol = 0;
  let trades = 0;
  let biggestBuy = 0;
  const buyers = new Set<string>();
  for (const f of c.flow) {
    if (f.t < cut) continue;
    trades += 1;
    net += f.sol;
    if (f.sol > 0) {
      buyVol += f.sol;
      buyers.add(f.user);
      if (f.sol > biggestBuy) biggestBuy = f.sol;
    } else {
      sellVol += -f.sol;
    }
  }
  return {
    net,
    buyVol,
    sellVol,
    buyers: buyers.size,
    trades,
    whaleShare: buyVol > 0 ? biggestBuy / buyVol : 1,
  };
}

// Price lift versus the mark closest to `agoSec` in the past.
function priceLift(c: Coin, price: number, agoSec: number): number | null {
  const target = nowSec - agoSec;
  let best: { t: number; price: number } | null = null;
  for (const m of c.marks) {
    if (m.t <= target && (best === null || m.t > best.t)) best = m;
  }
  if (!best || best.price <= 0) return null;
  return price / best.price - 1;
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Learn from this batch's events first: the orders below decide on
    // the same information the house replay just delivered.
    for (const e of batch.events) {
      const t = Number(e.timestamp);
      if (t > nowSec) nowSec = t;
      if (firstBatchSec === 0) firstBatchSec = t;
      const c = coinFor(e.mint, t);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdAt = t;
        c.creator = e.creator;
      } else if (e.event === 'CompleteEvent') {
        c.complete = true;
      } else {
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        c.flow.push({ t, sol: e.is_buy ? sol : -sol, user: e.user });
        if (e.is_buy && c.creator !== null && e.user === c.creator) c.creatorBuySol += sol;
        if (c.creator === null) c.creator = e.creator;
        c.lastTradeAt = t;
        const real = Number(BigInt(e.real_quote_reserves)) / 1e9;
        if (real > c.peakRealSol) c.peakRealSol = real;
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const last = c.marks[c.marks.length - 1];
        if (!last || t - last.t >= 5) c.marks.push({ t, price });
        else last.price = price;
      }
      prune(c);
    }

    // Reconcile fills: a filled buy becomes a held position, a filled
    // sell closes one and counts toward the round-trip guardrail.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') pendingBuy.delete(f.mint);
        const h = held.get(f.mint);
        if (h && f.side === 'sell') h.selling = false;
        continue;
      }
      if (f.side === 'buy') {
        const p = pendingBuy.get(f.mint);
        pendingBuy.delete(f.mint);
        const curve = state.curves.get(f.mint);
        const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : (p?.price ?? 0);
        held.set(f.mint, {
          mint: f.mint,
          entryPrice: price,
          peakPrice: price,
          openedAt: nowSec,
          stakeSol: p?.stakeSol ?? Number(BigInt(f.quote_lamports)) / 1e9,
          selling: false,
          graduation: p?.graduation ?? false,
        });
      } else {
        if (held.delete(f.mint)) roundTrips += 1;
      }
    }
    // Positions the harness closed itself (completion / flatten) simply
    // vanish from the account; drop our mirror of them too.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !held.get(mint)?.selling) {
        held.delete(mint);
        roundTrips += 1;
      }
    }

    const txSol = Number(state.txFeeLamports()) / 1e9;
    let freeSol = Number(state.freeCashLamports()) / 1e9;

    // Mark the book: cash plus held tokens at curve price, haircut for
    // the sell fee. This only drives the drawdown brake.
    let equitySol = Number(state.cash) / 1e9;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equitySol += (Number(pos.token_amount) * price) / 1e6 / 1e9 * 0.985;
    }

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, h] of held) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (h.selling) continue;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!pos || !curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price > h.peakPrice) h.peakPrice = price;
      const ret = h.entryPrice > 0 ? price / h.entryPrice - 1 : 0;
      const peakRet = h.entryPrice > 0 ? h.peakPrice / h.entryPrice - 1 : 0;
      const age = nowSec - h.openedAt;
      const stats = c ? flowStats(c) : null;
      const flowTurned = stats !== null && age > 60 && stats.net < -0.35 && stats.sellVol > stats.buyVol;
      const stale = c !== undefined && nowSec - c.lastTradeAt > P.staleSec && age > P.staleSec;
      const shouldSell =
        ret >= P.takeProfit ||
        ret <= P.stopLoss ||
        (peakRet >= P.trailArm && price <= h.peakPrice * (1 - P.trailGiveBack)) ||
        age >= P.maxHoldSec ||
        flowTurned ||
        stale;
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: P.sellSlippageBps,
        });
        h.selling = true;
        freeSol -= txSol;
      }
    }

    // ---- entries ----
    if (equitySol <= P.hardStopEquitySol) return orders;
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    // A sell sent above frees its slot only once filled, so slots stay
    // as the house counts them this batch.
    const bookedMints = roundTrips + held.size + pendingBuy.size;
    const needGuardrail = bookedMints < P.guardrailMints;
    // The final window is 6 hours: the guardrail pace is judged against
    // that clock, not the longer dev window. Falling behind the pace
    // that reaches the bar by hour five loosens the probe signal below;
    // being on pace keeps the bot picky.
    const elapsedSec = firstBatchSec > 0 ? nowSec - firstBatchSec : 0;
    const paceTarget = P.guardrailMints * Math.min(elapsedSec / (4.5 * 3600), 1);
    const behindPace = needGuardrail && bookedMints < paceTarget;

    interface Candidate {
      mint: string;
      score: number;
      stakeSol: number;
      price: number;
      graduation: boolean;
    }
    const candidates: Candidate[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || c.complete || curve.complete || c.traded) continue;
      if (held.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
      const bornAt = c.createdAt ?? c.firstSeenAt;
      const age = nowSec - bornAt;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      const gradRange = realSol >= P.gradMinRealSol && realSol <= P.gradMaxRealSol;
      const maxAge = behindPace ? 1800 : P.maxAgeSec;
      if (!gradRange && c.createdAt !== null && (age < P.minAgeSec || age > maxAge)) continue;
      if (!gradRange && c.createdAt === null && age > maxAge) continue;
      const minReal = behindPace ? 0.8 : P.minRealSol;
      const maxReal = behindPace ? 45 : P.maxRealSol;
      if (!gradRange && (realSol < minReal || realSol > maxReal)) continue;
      const stats = flowStats(c);
      const creatorShare = c.creatorBuySol / Math.max(realSol, 0.01);
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const lift = priceLift(c, price, 120);
      const strong =
        stats.net >= P.minNetFlowSol &&
        stats.buyVol >= P.minBuyVolSol &&
        stats.buyVol / Math.max(stats.buyVol + stats.sellVol, 1e-9) >= P.minBuyShare &&
        stats.buyers >= P.minBuyers &&
        stats.trades >= P.minRecentTrades &&
        stats.whaleShare <= P.maxWhaleShare &&
        creatorShare <= P.maxCreatorShare &&
        lift !== null &&
        lift >= P.minPriceLift &&
        lift <= P.maxPriceLift;
      // Probe: same shape at lower thresholds, only while the
      // round-trip guardrail is unmet. Behind the 6h pace it loosens
      // further -- a missed guardrail ranks below every bot that met
      // it, which costs more than a few small probe stakes.
      const probe =
        needGuardrail &&
        stats.net >= (behindPace ? 0.22 : P.minNetFlowSol * 0.6) &&
        stats.buyVol >= (behindPace ? 0.45 : P.minBuyVolSol * 0.65) &&
        stats.buyVol / Math.max(stats.buyVol + stats.sellVol, 1e-9) >= (behindPace ? 0.6 : 0.66) &&
        stats.buyers >= (behindPace ? 3 : 4) &&
        stats.trades >= (behindPace ? 5 : 7) &&
        stats.whaleShare <= 0.7 &&
        creatorShare <= 0.35 &&
        (lift === null ? behindPace : lift >= (behindPace ? -0.08 : 0.0) && lift <= P.maxPriceLift);
      const graduation =
        gradRange &&
        stats.net >= P.gradMinNetFlowSol &&
        stats.buyers >= P.gradMinBuyers &&
        stats.buyVol / Math.max(stats.buyVol + stats.sellVol, 1e-9) >= 0.6 &&
        creatorShare <= 0.35;
      if (!strong && !probe && !graduation) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / 1e9;
      let stake = graduation ? P.gradStakeSol : strong ? P.baseStakeSol : P.probeStakeSol;
      if (equitySol <= P.brakeEquitySol) stake *= 0.6;
      stake = Math.min(stake, graduation ? P.gradStakeSol : P.maxStakeSol, capSol);
      if (stake < P.minStakeSol) continue;
      // Prefer clean flow over crowded flow: breadth past a point is
      // late, not strong, so buyers do not raise the score. Graduation
      // candidates outrank the rest: their window closes at completion.
      const score = (graduation ? 100 : 0) + stats.net - stats.sellVol + (lift ?? 0);
      candidates.push({ mint, score, stakeSol: stake, price, graduation });
    }
    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      if (freeSol < cand.stakeSol + txSol + 0.5) break; // keep a cash cushion
      const c = coins.get(cand.mint);
      if (!c) continue;
      c.traded = true;
      pendingBuy.set(cand.mint, { price: cand.price, stakeSol: cand.stakeSol, at: nowSec, graduation: cand.graduation });
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(cand.stakeSol * 1e9)),
        max_slippage_bps: P.buySlippageBps,
      });
      freeSol -= cand.stakeSol + txSol;
      slots -= 1;
    }

    return orders;
  },
});
