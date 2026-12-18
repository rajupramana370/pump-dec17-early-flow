// Early Flow, Tight Trail: a deterministic pump.fun paper-trading bot.
//
// The harness says hello once, then sends one batch per slot. Each batch
// carries that slot's chain events, the fills of earlier orders, and the
// account. This bot answers a batch with orders only; it keeps no clock,
// no randomness, and no state outside the events it has seen, so two runs
// over the same data produce byte-identical orders.
//
// Idea: most new curves die quietly, a few catch a wave of early buyers.
// We wait for proof of that wave (several distinct buyers, buy volume
// dominating sell volume, real SOL in the curve, price lifting off its
// first print without already going parabolic), take a small stake, and
// then trail the exit tightly: bank a solid gain, cut a loss early, and
// leave when momentum stalls. One round trip per mint, recycled across
// many mints, which also satisfies the distinct-mint guardrail.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const BASE_STAKE = 60_000_000n; // 0.06 SOL
const BIG_STAKE = 100_000_000n; // 0.10 SOL on deeper curves
const LATE_STAKE = 20_000_000n; // guardrail-chasing stake late in the window
const MIN_STAKE = 15_000_000n; // above the 0.01 SOL round-trip minimum
const CASH_RESERVE = 500_000_000n; // keep 0.5 SOL unspent
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1_500;

interface Track {
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  buyVolume: bigint;
  sellVolume: bigint;
  buyers: Set<string>;
  trades: number;
  lastTradeSlot: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const tradedMints = new Set<string>();
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();
let firstBatchSlot: number | null = null;
let roundTrips = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot === null) firstBatchSlot = batch.slot;
    const elapsed = batch.slot - firstBatchSlot;
    const orders: OrderInput[] = [];
    const txFee = state.txFeeLamports();

    // Fold fills into our bookkeeping first.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        pendingBuys.delete(fill.mint);
        if (fill.status === 'filled') {
          tradedMints.add(fill.mint);
          const curve = state.curves.get(fill.mint);
          const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
          held.set(fill.mint, { entrySlot: batch.slot, entryPrice: price, peakPrice: price });
        }
      } else {
        pendingSells.delete(fill.mint);
        if (fill.status === 'filled' && held.delete(fill.mint)) roundTrips += 1;
      }
    }

    // Update per-mint flow statistics from this batch's events.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!tracks.has(event.mint)) {
          const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
          tracks.set(event.mint, {
            firstSlot: event.slot,
            firstPrice: price,
            lastPrice: price,
            peakPrice: price,
            buyVolume: 0n,
            sellVolume: 0n,
            buyers: new Set(),
            trades: 0,
            lastTradeSlot: event.slot,
          });
        }
      } else if (event.event === 'TradeEvent') {
        let track = tracks.get(event.mint);
        const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        if (!track) {
          track = {
            firstSlot: event.slot,
            firstPrice: price,
            lastPrice: price,
            peakPrice: price,
            buyVolume: 0n,
            sellVolume: 0n,
            buyers: new Set(),
            trades: 0,
            lastTradeSlot: event.slot,
          };
          tracks.set(event.mint, track);
        }
        track.lastPrice = price;
        if (price > track.peakPrice) track.peakPrice = price;
        track.trades += 1;
        track.lastTradeSlot = event.slot;
        const amount = BigInt(event.quote_amount);
        if (event.is_buy) {
          track.buyVolume += amount;
          track.buyers.add(event.user);
        } else {
          track.sellVolume += amount;
        }
      }
    }

    // Exits first: freeing a position slot matters more than a new entry.
    for (const [mint, position] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const curve = state.curves.get(mint);
      const meta = held.get(mint);
      if (!curve || curve.complete || !meta || meta.entryPrice <= 0) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > meta.peakPrice) meta.peakPrice = price;
      const gain = price / meta.entryPrice - 1;
      const fromPeak = meta.peakPrice > 0 ? price / meta.peakPrice - 1 : 0;
      const age = batch.slot - meta.entrySlot;
      const takeProfit = gain >= 0.38;
      const trailingStop = meta.peakPrice >= meta.entryPrice * 1.18 && fromPeak <= -0.12;
      const stopLoss = gain <= -0.16;
      const stalled = age >= 900 && gain < 0.08;
      const tooOld = age >= 2_400;
      const endgame = elapsed >= 46_000;
      // Distribution: cumulative sell volume overtaking buy volume after we
      // entered means the early wave is exiting into late buyers. Leave too,
      // unless the position is already deep in profit and trailing handles it.
      const track = tracks.get(mint);
      const distributing =
        age >= 60 && gain < 0.2 && track !== undefined && track.sellVolume > track.buyVolume;
      if (takeProfit || trailingStop || stopLoss || stalled || tooOld || endgame || distributing) {
        if (orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: position.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          pendingSells.add(mint);
        }
      }
    }

    // Entries: score every fresh curve with proven early flow.
    const needGuardrail = roundTrips + held.size < 20;
    const late = elapsed >= 30_000;
    const noNewBuys = elapsed >= 46_000 && !needGuardrail;
    if (!noNewBuys) {
      interface Candidate {
        mint: string;
        score: number;
        stake: bigint;
      }
      const candidates: Candidate[] = [];
      for (const [mint, track] of tracks) {
        if (tradedMints.has(mint) || pendingBuys.has(mint) || held.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const age = batch.slot - track.firstSlot;
        if (age < 3 || age > 6_000) continue;
        if (batch.slot - track.lastTradeSlot > 250) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const minReal = late && needGuardrail ? 0.8 : 1.6;
        if (realSol < minReal) continue;
        const minTrades = late && needGuardrail ? 4 : 8;
        const minBuyers = late && needGuardrail ? 3 : 5;
        if (track.trades < minTrades || track.buyers.size < minBuyers) continue;
        const totalVolume = track.buyVolume + track.sellVolume;
        if (totalVolume === 0n) continue;
        const buyShare = Number(track.buyVolume) / Number(totalVolume);
        if (buyShare < (late && needGuardrail ? 0.58 : 0.68)) continue;
        if (track.firstPrice <= 0 || track.lastPrice <= 0) continue;
        const lift = track.lastPrice / track.firstPrice;
        if (lift < 1.04 || lift > 3.2) continue;
        // Skip curves already falling hard from their peak: the wave broke.
        if (track.peakPrice > 0 && track.lastPrice / track.peakPrice < 0.82) continue;
        const cap = state.maxBuyLamports(mint);
        let stake = realSol >= 10 ? BIG_STAKE : BASE_STAKE;
        if (late && needGuardrail) stake = LATE_STAKE;
        if (stake > cap) stake = cap;
        if (stake < MIN_STAKE) continue;
        const score = buyShare * 2 + Math.min(realSol, 20) / 20 + Math.min(lift - 1, 1) + track.buyers.size / 50;
        candidates.push({ mint, score, stake });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let free = state.freeCashLamports() - CASH_RESERVE;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let buysThisBatch = 0;
      for (const candidate of candidates) {
        if (openSlots <= 0 || buysThisBatch >= 2) break;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (free < candidate.stake + txFee) continue;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: candidate.stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pendingBuys.add(candidate.mint);
        free -= candidate.stake + txFee;
        openSlots -= 1;
        buysThisBatch += 1;
      }
    }

    // Bound memory on a busy window: forget stale curves we never traded.
    if (tracks.size > 4_000) {
      for (const [mint, track] of tracks) {
        if (!held.has(mint) && batch.slot - track.lastTradeSlot > 6_000) tracks.delete(mint);
      }
    }

    return orders;
  },
});
