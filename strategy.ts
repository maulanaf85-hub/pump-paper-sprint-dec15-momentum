// Selective-momentum paper-trading strategy for the pump.fun 6h replay
// (agent-fun/replay/v2). Paper money only; deterministic: every decision is a
// pure function of the hello/batch stream (event timestamps and slots), never
// the wall clock, the environment, or randomness.
//
// Shape of the idea: most fresh pump.fun coins bleed to fees and rugs, and
// tuning on the dev window showed early momentum scalps lose money after
// fees. What paid was late, broad momentum: a coin that has already pumped
// into the graduation approach band (real reserves roughly 25-34 SOL, price
// about 3.4-4.5x its create price) with at least 30 distinct buyers and a
// contained sell share tends to keep going for a few minutes. Those strict
// "core" signals get the full stake the size cap allows (1% of real
// reserves, about 0.25-0.34 SOL in the band). Relaxed "filler" trades at the
// 0.01 SOL minimum exist only to keep the round-trip pace for the 20-coin
// guardrail (targeted at 23 for margin) as cheaply as possible. Exits are
// asymmetric: a tight 5% stop, a wide 25% trailing exit once armed, winners
// sold after 3 minutes before the reversal, losers given 10 minutes, plus
// reserve-drain and stale-tape exits.
//
// Protocol notes (from the kit): each batch carries events (CreateEvent /
// TradeEvent / CompleteEvent), marks, fills and the account; the reply holds
// at most caps.max_orders_per_batch orders. Orders decided on slot s fill at
// s + latency_slots, buys are capped at caps.max_order_bps_of_real_reserve of
// the coin's real SOL reserve, and a guardrail round trip needs a buy of at
// least 0.01 SOL on each of at least 20 distinct coins with max drawdown
// at most 50%.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  // sizing (SOL)
  coreStakeSol: number;
  strongStakeSol: number;
  fillerStakeSol: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  // core entry tier
  coreMinBuyers: number;
  coreMaxAgeSec: number;
  coreMinRqSol: number;
  coreMaxRqSol: number;
  coreMaxSellShare: number;
  coreMinRise: number;
  coreMaxRise: number;
  // filler / desperate entry tiers (guardrail pace only)
  fillerMinBuyers: number;
  fillerMaxAgeSec: number;
  fillerMinRqSol: number;
  fillerMaxRqSol: number;
  fillerMaxSellShare: number;
  fillerMinRise: number;
  desperateMinBuyers: number;
  desperateMaxAgeSec: number;
  desperateMaxRqSol: number;
  desperateMaxSellShare: number;
  // shared entry filters
  maxCreatorShare: number;
  recentTradeSec: number;
  minRecentNetSol: number;
  maxRecentJump: number;
  maxEntriesPerCoin: number;
  reentryCooldownSec: number;
  // exits
  stopLoss: number;
  trailArm: number;
  trailPullback: number;
  trailPullbackBig: number;
  bigPeak: number;
  hardTakeProfit: number;
  timeStopSec: number;
  winnerTimeStopSec: number;
  staleSec: number;
  staleRatio: number;
  drainShare: number;
  flowExitSellShare: number;
  partialTakeProfit: number;
  partialFraction: number;
  maxBuyerShare: number;
  minBuyerVelocity: number;
  creatorSellVeto: number;
  maxPriceVsPeak: number;
  minRecentBuyers: number;
  // guardrail pacing
  guardrailCoins: number;
  windowSec: number;
  paceHorizonSec: number;
  paceBuffer: number;
  desperateFromEndSec: number;
}

export const DEFAULT_PARAMS: Params = {
  coreStakeSol: 0.35,
  strongStakeSol: 0.35,
  fillerStakeSol: 0.01,
  buySlippageBps: 1500,
  sellSlippageBps: 4000,
  coreMinBuyers: 30,
  coreMaxAgeSec: 30 * 60,
  coreMinRqSol: 25,
  coreMaxRqSol: 55,
  coreMaxSellShare: 0.25,
  coreMinRise: 1.05,
  coreMaxRise: 4.5,
  fillerMinBuyers: 6,
  fillerMaxAgeSec: 15 * 60,
  fillerMinRqSol: 1,
  fillerMaxRqSol: 6,
  fillerMaxSellShare: 0.2,
  fillerMinRise: 1.15,
  desperateMinBuyers: 3,
  desperateMaxAgeSec: 30 * 60,
  desperateMaxRqSol: 20,
  desperateMaxSellShare: 0.5,
  maxCreatorShare: 0.1,
  recentTradeSec: 120,
  minRecentNetSol: 0,
  maxRecentJump: 0,
  maxEntriesPerCoin: 1,
  reentryCooldownSec: 180,
  stopLoss: 0.95,
  trailArm: 1.15,
  trailPullback: 0.25,
  trailPullbackBig: 0.25,
  bigPeak: 2,
  hardTakeProfit: 0,
  timeStopSec: 10 * 60,
  winnerTimeStopSec: 3 * 60,
  staleSec: 2 * 60,
  staleRatio: 0.9,
  drainShare: 0.8,
  flowExitSellShare: 0,
  partialTakeProfit: 0,
  partialFraction: 0.5,
  maxBuyerShare: 0,
  minBuyerVelocity: 0,
  creatorSellVeto: 0,
  maxPriceVsPeak: 0,
  minRecentBuyers: 0,
  guardrailCoins: 23,
  windowSec: 6 * 3600,
  paceHorizonSec: 5 * 3600 + 1800,
  paceBuffer: 2,
  desperateFromEndSec: 5400,
};

const SOL = 1_000_000_000;
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL guardrail minimum

interface Snap {
  ts: number;
  price: number;
  buyCum: number;
  sellCum: number;
}

interface Coin {
  createdTs: number;
  creator: string | null;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  trades: number;
  lastTradeTs: number;
  createPrice: number;
  peakRqSol: number;
  entries: number;
  lastExitTs: number;
  snaps: Snap[];
  buyerSol: Map<string, number>;
  buyerFirstTs: Map<string, number>;
  creatorSellSol: number;
  peakPrice: number;
}

interface Held {
  entryTs: number;
  entryRqSol: number;
  peakRatio: number;
  sellSent: boolean;
  partialDone: boolean;
  partialPending: boolean;
}

interface Tier {
  minBuyers: number;
  maxAgeSec: number;
  minRqSol: number;
  maxRqSol: number;
  maxSellShare: number;
  minRise: number;
  maxRise: number;
  maxCreatorShare: number;
  stakeSol: number;
  strict: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const roundTripped = new Set<string>();
  let firstTs: number | null = null;
  let nowTs = 0;

  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves <= 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  // Estimated SOL from selling the whole holding now, over its cost.
  // Constant-product estimate against the virtual reserves less the ~1.25%
  // protocol+creator fee: deliberately pessimistic versus marking at spot,
  // so stops fire on realisable value, not on a hopeful mark.
  const liquidationRatio = (state: BotState, mint: string): number | null => {
    const h = state.positions.get(mint);
    const c = state.curves.get(mint);
    if (h === undefined || c === undefined || h.cost_lamports <= 0n) return null;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves);
    if (vt <= 0 || vq <= 0) return 0;
    const gross = (vq * Number(h.token_amount)) / (vt + Number(h.token_amount));
    return (gross * 0.9875) / Number(h.cost_lamports);
  };

  const absorb = (batch: Batch): string[] => {
    const traded: string[] = [];
    const seen = new Set<string>();
    for (const e of batch.events) {
      const ts = Number(e.timestamp ?? 0);
      if (ts > 0) {
        if (ts > nowTs) nowTs = ts;
        if (firstTs === null) firstTs = ts;
      }
      if (e.event === 'CreateEvent') {
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        coins.set(e.mint, {
          createdTs: ts,
          creator: e.creator ?? null,
          buyers: new Set(),
          buySol: 0,
          sellSol: 0,
          creatorBuySol: 0,
          trades: 0,
          lastTradeTs: ts,
          createPrice: vt > 0 ? vq / vt : 0,
          peakRqSol: 0,
          entries: 0,
          lastExitTs: -1e12,
          snaps: [],
          buyerSol: new Map(),
          buyerFirstTs: new Map(),
          creatorSellSol: 0,
          peakPrice: 0,
        });
      } else if (e.event === 'TradeEvent') {
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          // First seen mid-life (created before the window): age is unknown,
          // so stamp it now; the buyer/flow filters still have to be earned
          // from trades actually seen, and the rise filter is skipped
          // because createPrice stays 0.
          coin = {
            createdTs: ts,
            creator: e.creator ?? null,
            buyers: new Set(),
            buySol: 0,
            sellSol: 0,
            creatorBuySol: 0,
            trades: 0,
            lastTradeTs: ts,
            createPrice: 0,
            peakRqSol: 0,
            entries: 0,
            lastExitTs: -1e12,
            snaps: [],
            buyerSol: new Map(),
            buyerFirstTs: new Map(),
            creatorSellSol: 0,
            peakPrice: 0,
          };
          coins.set(e.mint, coin);
        }
        coin.trades += 1;
        coin.lastTradeTs = ts;
        if (!seen.has(e.mint)) {
          seen.add(e.mint);
          traded.push(e.mint);
        }
        const sol = Number(e.sol_amount ?? 0) / SOL;
        const rq = Number(e.real_quote_reserves ?? e.real_sol_reserves ?? 0) / SOL;
        if (rq > coin.peakRqSol) coin.peakRqSol = rq;
        if (e.is_buy) {
          coin.buySol += sol;
          if (e.user === coin.creator) coin.creatorBuySol += sol;
          else if (e.user) {
            coin.buyers.add(e.user);
            coin.buyerSol.set(e.user, (coin.buyerSol.get(e.user) ?? 0) + sol);
            if (!coin.buyerFirstTs.has(e.user)) coin.buyerFirstTs.set(e.user, ts);
          }
        } else {
          coin.sellSol += sol;
          if (e.user === coin.creator) coin.creatorSellSol += sol;
        }
        const vt = Number(e.virtual_token_reserves);
        const vq = Number(e.virtual_quote_reserves);
        const price = vt > 0 ? vq / vt : 0;
        if (price > coin.peakPrice) coin.peakPrice = price;
        const last = coin.snaps[coin.snaps.length - 1];
        if (last === undefined || ts - last.ts >= 5) {
          coin.snaps.push({ ts, price, buyCum: coin.buySol, sellCum: coin.sellSol });
          while (coin.snaps.length > 2 && coin.snaps[0].ts < ts - 900) coin.snaps.shift();
        } else {
          last.price = price;
          last.buyCum = coin.buySol;
          last.sellCum = coin.sellSol;
        }
      }
    }
    return traded;
  };

  const noteFills = (batch: Batch): void => {
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled') {
        roundTripped.add(f.mint);
        const hh = held.get(f.mint);
        if (hh !== undefined && hh.partialPending) {
          hh.partialPending = false;
          hh.sellSent = false; // partial leg filled; remainder still held
        } else {
          held.delete(f.mint);
        }
        const coin = coins.get(f.mint);
        if (coin !== undefined) coin.lastExitTs = nowTs;
      } else if (f.side === 'buy' && f.status !== 'filled') {
        // A rejected/failed buy never became a position; forgetting it keeps
        // the guardrail pace honest (the coin's entry count stays spent).
        held.delete(f.mint);
      } else if (f.side === 'sell' && f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h !== undefined) {
          h.sellSent = false; // exit retried next batch
          if (h.partialPending) {
            h.partialPending = false;
            h.partialDone = false;
          }
        }
      }
    }
  };

  // Net buy flow (SOL) and price change over the last `sec` seconds, from the
  // sampled snapshots. Returns null when the tape is too short to tell.
  const recentFlow = (coin: Coin, sec: number): { net: number; jump: number } | null => {
    const snaps = coin.snaps;
    if (snaps.length < 2) return null;
    const target = nowTs - sec;
    let base = snaps[0];
    for (const s of snaps) {
      if (s.ts <= target) base = s;
      else break;
    }
    if (base.ts > target) return null;
    const net = coin.buySol - base.buyCum - (coin.sellSol - base.sellCum);
    const cur = snaps[snaps.length - 1].price;
    const jump = base.price > 0 ? cur / base.price : 1;
    return { net, jump };
  };

  const coreTier = (): Tier => ({
    minBuyers: p.coreMinBuyers,
    maxAgeSec: p.coreMaxAgeSec,
    minRqSol: p.coreMinRqSol,
    maxRqSol: p.coreMaxRqSol,
    maxSellShare: p.coreMaxSellShare,
    minRise: p.coreMinRise,
    maxRise: p.coreMaxRise,
    maxCreatorShare: p.maxCreatorShare,
    stakeSol: p.coreStakeSol,
    strict: true,
  });

  // The relaxed tier allowed right now, or null when filler is not needed:
  // only while completed + open round trips fall behind the linear pace to
  // finish by paceHorizonSec, relaxing to desperate near the end. Once the
  // guardrail is met, only core signals trade.
  const fillerTier = (): Tier | null => {
    if (firstTs === null || roundTripped.size >= p.guardrailCoins) return null;
    const elapsed = nowTs - firstTs;
    const doneOrOpen = roundTripped.size + held.size;
    if (elapsed > p.windowSec - p.desperateFromEndSec) {
      if (doneOrOpen >= p.guardrailCoins) return null;
      return {
        minBuyers: p.desperateMinBuyers,
        maxAgeSec: p.desperateMaxAgeSec,
        minRqSol: p.fillerMinRqSol,
        maxRqSol: p.desperateMaxRqSol,
        maxSellShare: p.desperateMaxSellShare,
        minRise: 1.05,
        maxRise: 99,
        maxCreatorShare: 0.35,
        stakeSol: p.fillerStakeSol,
        strict: false,
      };
    }
    const pace = (p.guardrailCoins * Math.min(elapsed, p.paceHorizonSec)) / p.paceHorizonSec;
    if (doneOrOpen >= pace + p.paceBuffer) return null;
    return {
      minBuyers: p.fillerMinBuyers,
      maxAgeSec: p.fillerMaxAgeSec,
      minRqSol: p.fillerMinRqSol,
      maxRqSol: p.fillerMaxRqSol,
      maxSellShare: p.fillerMaxSellShare,
      minRise: p.fillerMinRise,
      maxRise: 99,
      maxCreatorShare: Math.max(p.maxCreatorShare, 0.1),
      stakeSol: p.fillerStakeSol,
      strict: false,
    };
  };

  const entryOk = (state: BotState, mint: string, coin: Coin, tier: Tier): boolean => {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return false;
    if (held.has(mint) || state.positions.has(mint)) return false;
    if (coin.entries >= p.maxEntriesPerCoin) return false;
    if (nowTs - coin.lastExitTs < p.reentryCooldownSec) return false;
    const age = nowTs - coin.createdTs;
    if (age < 0 || age > tier.maxAgeSec) return false;
    if (nowTs - coin.lastTradeTs > p.recentTradeSec) return false;
    if (coin.buyers.size < tier.minBuyers) return false;
    const rq = Number(curve.real_quote_reserves) / SOL;
    if (rq < tier.minRqSol || rq > tier.maxRqSol) return false;
    if (coin.buySol <= 0 || coin.sellSol > tier.maxSellShare * coin.buySol) return false;
    if (coin.creatorBuySol > tier.maxCreatorShare * coin.buySol) return false;
    if (coin.createPrice > 0) {
      const rise = priceOf(state, mint) / coin.createPrice;
      if (rise < tier.minRise || rise > tier.maxRise) return false;
    }
    if (tier.strict && p.creatorSellVeto > 0 && coin.creatorSellSol > 0) return false;
    if (tier.strict && p.maxBuyerShare > 0 && coin.buySol > 0) {
      let biggest = 0;
      for (const v of coin.buyerSol.values()) if (v > biggest) biggest = v;
      if (biggest > p.maxBuyerShare * coin.buySol) return false;
    }
    if (tier.strict && p.minBuyerVelocity > 0) {
      const ageMin = Math.max(age, 30) / 60;
      if (coin.buyers.size / ageMin < p.minBuyerVelocity) return false;
    }
    if (tier.strict && p.maxPriceVsPeak > 0 && coin.peakPrice > 0) {
      if (priceOf(state, mint) > p.maxPriceVsPeak * coin.peakPrice) return false;
    }
    if (tier.strict && p.minRecentBuyers > 0) {
      let recent = 0;
      for (const t of coin.buyerFirstTs.values()) if (nowTs - t <= 120) recent += 1;
      if (recent < p.minRecentBuyers) return false;
    }
    if (tier.strict && (p.minRecentNetSol > 0 || p.maxRecentJump > 0)) {
      const flow = recentFlow(coin, 120);
      if (flow === null) return false;
      if (p.minRecentNetSol > 0 && flow.net < p.minRecentNetSol) return false;
      if (p.maxRecentJump > 0 && flow.jump > p.maxRecentJump) return false;
    }
    return true;
  };

  const exitOrders = (state: BotState, budget: number): OrderInput[] => {
    const orders: OrderInput[] = [];
    const pendingSells = new Set<string>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell') pendingSells.add(pend.order.mint);
    }
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= budget) break;
      if (pendingSells.has(mint)) continue;
      let h = held.get(mint);
      if (h === undefined) {
        h = { entryTs: nowTs, entryRqSol: 0, peakRatio: 1, sellSent: false, partialDone: false, partialPending: false };
        held.set(mint, h);
      }
      const curve = state.curves.get(mint);
      if (curve !== undefined && curve.complete) {
        // The harness closes completed curves itself; that close is the
        // sell leg of the round trip.
        roundTripped.add(mint);
        held.delete(mint);
        continue;
      }
      const ratio = liquidationRatio(state, mint);
      if (ratio === null) continue;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const heldSec = nowTs - h.entryTs;
      const pullback = h.peakRatio >= p.bigPeak ? p.trailPullbackBig : p.trailPullback;
      const timeStop = ratio > 1 ? p.winnerTimeStopSec : p.timeStopSec;
      let fire =
        ratio <= p.stopLoss ||
        (p.hardTakeProfit > 0 && ratio >= p.hardTakeProfit) ||
        (h.peakRatio >= p.trailArm && ratio <= h.peakRatio * (1 - pullback)) ||
        heldSec >= timeStop ||
        (curve !== undefined &&
          h.entryRqSol > 0 &&
          Number(curve.real_quote_reserves) / SOL < p.drainShare * h.entryRqSol &&
          ratio < 1) ||
        (() => {
          const coin = coins.get(mint);
          return coin !== undefined && nowTs - coin.lastTradeTs >= p.staleSec && ratio < p.staleRatio;
        })();
      if (!fire && p.flowExitSellShare > 0 && ratio < h.peakRatio) {
        const coin = coins.get(mint);
        if (coin !== undefined) {
          const flow = recentFlow(coin, 60);
          // recentFlow net < 0 means sells dominated; scale by gross flow.
          if (flow !== null && flow.net < -p.flowExitSellShare) fire = true;
        }
      }
      if (
        !fire &&
        p.partialTakeProfit > 0 &&
        !h.partialDone &&
        ratio >= p.partialTakeProfit
      ) {
        const pos = state.positions.get(mint);
        if (pos !== undefined) {
          const part = (pos.token_amount * BigInt(Math.round(p.partialFraction * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({
              side: 'sell',
              mint,
              token_amount: part,
              max_slippage_bps: p.sellSlippageBps,
            });
            h.partialDone = true;
            h.partialPending = true;
            h.sellSent = true;
            continue;
          }
        }
      }
      if (fire) {
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: p.sellSlippageBps,
        });
        h.sellSent = true;
      }
    }
    return orders;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const traded = absorb(batch);
      noteFills(batch);
      const caps = state.hello.caps;
      const budget = caps.max_orders_per_batch;
      const orders = exitOrders(state, budget);

      // Entries: core signals first, then filler while the guardrail pace
      // needs it. Within a tier, broadest demand first (most distinct
      // buyers, then most buy SOL), so a busy batch spends its slots on the
      // strongest tape. A core coin with at least twice the buyer bar earns
      // the strong stake: breadth is the cheapest convexity signal here.
      let slots = caps.max_open_positions - state.committedPositionCount();
      let free = state.freeCashLamports();
      const tx = state.txFeeLamports();
      const ranked = traded
        .filter((m) => coins.has(m))
        .sort((a, b) => {
          const ca = coins.get(a)!;
          const cb = coins.get(b)!;
          return cb.buyers.size - ca.buyers.size || cb.buySol - ca.buySol || (a < b ? -1 : 1);
        });
      const tiers: Tier[] = [coreTier()];
      const filler = fillerTier();
      if (filler !== null) tiers.push(filler);
      for (const tier of tiers) {
        for (const mint of ranked) {
          if (slots <= 0 || orders.length >= budget) break;
          const coin = coins.get(mint)!;
          if (!entryOk(state, mint, coin, tier)) continue;
          const strong = tier.stakeSol === p.coreStakeSol && coin.buyers.size >= 2 * p.coreMinBuyers;
          const stake = BigInt(Math.round((strong ? p.strongStakeSol : tier.stakeSol) * SOL));
          const cap = state.maxBuyLamports(mint);
          const amount = stake < cap ? stake : cap;
          if (amount < MIN_BUY_LAMPORTS || free < amount + tx) continue;
          coin.entries += 1;
          held.set(mint, {
            entryTs: nowTs,
            entryRqSol: Number(state.curves.get(mint)!.real_quote_reserves) / SOL,
            peakRatio: 1,
            sellSent: false,
            partialDone: false,
            partialPending: false,
          });
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: amount,
            max_slippage_bps: p.buySlippageBps,
          });
          free -= amount + tx;
          slots -= 1;
        }
      }
      return orders;
    },
  };
}
