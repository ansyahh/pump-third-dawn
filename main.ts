// Third Dawn: a deterministic paper-trading bot for the pump.fun 6h replay.
//
// Idea: most new bonding curves die quietly, and the first vertical candle is
// usually one wallet painting the tape. The trades worth taking are the
// *confirmed* bursts: a coin that already attracted several distinct buyers,
// pulled back or went sideways, and then starts printing fresh buy flow again
// while its real SOL reserve is deep enough that our order is a rounding
// error. We buy small, bank a modest pop quickly, trail the rest of the move,
// and cut anything that stalls. Capital preservation first: with 10 SOL of
// paper money and a hard 5-position cap, survival plus a steady drip of small
// wins beats one heroic bag.
//
// Protocol words the harness uses, for the record: the hello message opens
// the run, each batch carries that slot's events, and every order we return
// fills a couple of slots later. Nothing here reads the clock or randomness,
// so two executions produce identical orders.

import { runBot } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 10; // real reserve needed before a coin is tradeable
const MIN_TRADES = 50; // tape must have some history
const MIN_BUYERS = 18; // distinct buyers seen so far
const MAX_AGE_SLOTS = 22_500; // ignore stale curves (~2.5h at 0.4s/slot)
const FLOW_WINDOW = 750; // slots of recent flow we score (~5 min)
const MIN_NET_FLOW_SOL = 5; // net buy flow inside the window
const MIN_BUY_SHARE = 0.75; // buys must dominate recent volume
const MIN_LIFT = 0.1; // price must be up at least this from its recent low
const MAX_LIFT = 0.9; // ...but not already vertical (chasing tops loses)
const MAX_FROM_PEAK_DROP = 0.45; // skip coins that already round-tripped hard

// ---- sizing / exits ------------------------------------------------------
const ORDER_SOL = 0.1; // base ticket; capped by the 1%-of-reserve rule
const TAKE_PROFIT = 0.22; // bank the whole position at +22%
const TRAIL_ARM = 0.1; // once +10%, trail...
const TRAIL_GIVEBACK = 0.07; // ...and sell if it gives back 7 points
const STOP_LOSS = -0.13; // hard cut
const MAX_HOLD_SLOTS = 3_000; // ~20 minutes, then move on
const STALL_SLOTS = 1_100; // no progress for ~7 min and not green: leave
const COOLDOWN_SLOTS = 1_500; // per-coin rest after an exit
const MAX_TRIPS_PER_COIN = 2; // prefer breadth (guardrail wants 20+ coins)
const SLIPPAGE_BPS = 900;

interface Tape {
  firstSlot: number;
  trades: number;
  buyers: Set<string>;
  peak: number;
  low: number;
  recent: { slot: number; price: number; signedSol: number }[];
  trips: number;
  cooldownUntil: number;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  best: number;
  lastProgressSlot: number;
  selling: boolean;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const pendingBuys = new Set<string>();
let orderSeq = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale before dividing so tiny ratios keep precision in a double.
  return Number((virtualQuote * 1_000_000_000n) / virtualToken) / 1e9;
}

function tapeFor(mint: string, slot: number): Tape {
  let tape = tapes.get(mint);
  if (!tape) {
    tape = {
      firstSlot: slot,
      trades: 0,
      buyers: new Set(),
      peak: 0,
      low: Number.POSITIVE_INFINITY,
      recent: [],
      trips: 0,
      cooldownUntil: 0,
    };
    tapes.set(mint, tape);
  }
  return tape;
}

function prune(tape: Tape, slot: number): void {
  const cutoff = slot - FLOW_WINDOW;
  while (tape.recent.length > 0 && tape.recent[0].slot < cutoff) {
    tape.recent.shift();
  }
}

function flowScore(tape: Tape): { net: number; buyShare: number; low: number } {
  let net = 0;
  let buyVol = 0;
  let totalVol = 0;
  let low = Number.POSITIVE_INFINITY;
  for (const tick of tape.recent) {
    net += tick.signedSol;
    totalVol += Math.abs(tick.signedSol);
    if (tick.signedSol > 0) buyVol += tick.signedSol;
    if (tick.price > 0 && tick.price < low) low = tick.price;
  }
  return { net, buyShare: totalVol > 0 ? buyVol / totalVol : 0, low };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const orders: {
      side: 'buy' | 'sell';
      mint: string;
      quote_lamports?: bigint;
      token_amount?: bigint;
      max_slippage_bps: number;
      client_id: string;
    }[] = [];

    // Learn from fills first: a filled buy starts the holding clock, a
    // filled sell frees the slot and starts the coin's cooldown.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        pendingBuys.delete(fill.mint);
        const h = held.get(fill.mint);
        if (h && fill.side === 'sell') h.selling = false;
        continue;
      }
      if (fill.side === 'buy') {
        pendingBuys.delete(fill.mint);
        const curve = state.curves.get(fill.mint);
        const px = curve
          ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves)
          : 0;
        held.set(fill.mint, {
          entrySlot: slot,
          entryPrice: px,
          best: 0,
          lastProgressSlot: slot,
          selling: false,
        });
      } else {
        held.delete(fill.mint);
        const tape = tapeFor(fill.mint, slot);
        tape.trips += 1;
        tape.cooldownUntil = slot + COOLDOWN_SLOTS;
      }
    }

    // Fold this slot's events into the per-coin tape.
    const touched = new Set<string>();
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        tapeFor(event.mint, slot);
        continue;
      }
      if (event.event !== 'TradeEvent') continue;
      const tape = tapeFor(event.mint, slot);
      const px = priceOf(
        BigInt(event.virtual_quote_reserves),
        BigInt(event.virtual_token_reserves),
      );
      const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
      tape.trades += 1;
      if (event.is_buy) tape.buyers.add(event.user);
      if (px > tape.peak) tape.peak = px;
      if (px > 0 && px < tape.low) tape.low = px;
      tape.recent.push({ slot, price: px, signedSol: event.is_buy ? sol : -sol });
      prune(tape, slot);
      touched.add(event.mint);
    }

    // Exits before entries: freed capital and position slots count now.
    for (const [mint, position] of state.positions) {
      const h = held.get(mint);
      if (!h || h.selling || h.entryPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (px <= 0) continue;
      const gain = px / h.entryPrice - 1;
      if (gain > h.best + 0.01) {
        h.best = gain;
        h.lastProgressSlot = slot;
      }
      const heldSlots = slot - h.entrySlot;
      const trailingOut = h.best >= TRAIL_ARM && gain <= h.best - TRAIL_GIVEBACK;
      const stalled =
        slot - h.lastProgressSlot >= STALL_SLOTS && gain < 0.03 && heldSlots > STALL_SLOTS;
      if (
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        trailingOut ||
        stalled ||
        heldSlots >= MAX_HOLD_SLOTS
      ) {
        h.selling = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: `td-s${++orderSeq}`,
        });
      }
    }

    // Entries: rank this slot's active coins by confirmed-flow quality and
    // take the best while position slots remain.
    const openCount = state.positions.size + pendingBuys.size;
    let room = state.hello.caps.max_open_positions - openCount;
    if (room > 0) {
      const candidates: { mint: string; score: number; sizeSol: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
        const curve = state.curves.get(mint);
        const tape = tapes.get(mint);
        if (!curve || !tape || curve.complete) continue;
        if (tape.trips >= MAX_TRIPS_PER_COIN || slot < tape.cooldownUntil) continue;
        if (slot - tape.firstSlot > MAX_AGE_SLOTS) continue;
        if (tape.trades < MIN_TRADES || tape.buyers.size < MIN_BUYERS) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < MIN_REAL_SOL) continue;
        const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (px <= 0 || tape.peak <= 0) continue;
        if (px < tape.peak * (1 - MAX_FROM_PEAK_DROP)) continue;
        const flow = flowScore(tape);
        if (flow.net < MIN_NET_FLOW_SOL || flow.buyShare < MIN_BUY_SHARE) continue;
        if (!Number.isFinite(flow.low) || flow.low <= 0) continue;
        const lift = px / flow.low - 1;
        if (lift < MIN_LIFT || lift > MAX_LIFT) continue;
        const score =
          flow.net * flow.buyShare * Math.min(tape.buyers.size, 40) *
          (1 - Math.min(lift, 1) * 0.35);
        const sizeSol = Math.min(ORDER_SOL, realSol * 0.009);
        if (sizeSol < 0.012) continue;
        candidates.push({ mint, score, sizeSol });
      }
      candidates.sort((a, b) => b.score - a.score);
      const cashSol = Number(state.cash) / LAMPORTS;
      for (const cand of candidates) {
        if (room <= 0) break;
        if (cand.sizeSol > cashSol * 0.5) continue;
        pendingBuys.add(cand.mint);
        room -= 1;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: BigInt(Math.floor(cand.sizeSol * LAMPORTS)),
          max_slippage_bps: SLIPPAGE_BPS,
          client_id: `td-b${++orderSeq}`,
        });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
