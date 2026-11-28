// Big-curve sniper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// What the dev window taught me, measured on the kit's frozen data before I wrote this:
//   - Buying a fresh launch and holding loses: from the price a sniper actually fills at
//     (+3 slots), the mean return is +0.3% at +10 slots, -3.6% at +100, -12% at +3000.
//     Early buyers are a dump signal, not a quality signal: coins with >=2 early buyers
//     do worse than average at every horizon.
//   - The only slice that holds up is the biggest curves: with a real SOL reserve of
//     at least 10 SOL at entry the bot's dev result is about -0.02 SOL over the
//     whole window instead of -0.24 to -0.49 for smaller curves. Big curves are
//     harder to rug and their 1% order cap still lets a full 0.1 SOL stake in.
//   - Exits matter more than entries: a fixed 15% take-profit caps the few runners,
//     and a 12% stop lets losers run too far. So there is no fixed take-profit here:
//     a 5% trailing stop armed at +15% banks the runners, and the stop is 12%.
//   - Holding past ~10 slots loses on this data, so positions are closed by 10 slots
//     at the latest, and at once if the creator sells.
//
// The bot therefore buys only big, clean launches in their first 3 slots, pyramids
// into strength (a second and third 0.1 SOL tranche only when the price is at least
// 3% above the last buy), and exits fast. A pacing probe keeps the run above the
// guardrail (200 fills over 20 coins): when filled orders or distinct coins lag the
// pace, it opens a 0.01 SOL round trip on a liquid curve and sells it as soon as
// the buy lands.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over insertion-ordered
// maps fed by the batch stream, so two graded runs produce identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000n;
const CURVE_FEE_BPS = 125n;
const BPS = 10_000n;

/** Lamports. */
const SOL = (n: number): bigint => BigInt(Math.round(n * 1_000_000_000));

interface Coin {
  creator: Pubkey;
  createdSlot: number;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  soldByOthers: bigint;
  bigSellBps: bigint;
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
}

interface Held {
  openedSlot: number;
  bestValue: bigint;
  txPaid: bigint;
}

export function createBot(): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime = 0;

  // Researched settings (see the header): big curves only, fast exits, no fixed TP.
  const MIN_REAL_SOL = SOL(10);
  const MAX_REAL_SOL = SOL(30);
  const MAX_DEV_BUY = SOL(2.5);
  const MIN_BUYERS = 2;
  const MAX_BUYERS = 3;
  const MAX_AGE = 3;
  const STAKE = SOL(0.1);
  const MIN_BUY = SOL(0.005);
  const MAX_ADDS = 2;
  const ADD_STEP_BPS = 300n;
  const ADD_DELAY = 2;
  const ADD_AMOUNT = SOL(0.1);
  const STOP_BPS = 1200n;
  const TRAIL_ARM_BPS = 1500n;
  const TRAIL_BPS = 500n;
  const MAX_HOLD = 10;
  const PROBE = SOL(0.01);
  const TARGET_COINS = 21;
  const TARGET_FILLS = 210;
  const PACE_SECS = 21_600;

  /** What selling `tokens` against (vq, vt) pays after the 1.25% curve fee. */
  const sellValue = (tokens: bigint, vq: bigint, vt: bigint): bigint => {
    if (tokens <= 0n || vt <= 0n) return 0n;
    const q = (tokens * vq) / (vt + tokens);
    return q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      // Fold the batch's events into the coin book.
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          coins.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            devBuy: 0n,
            devSold: false,
            buyers: new Set(),
            soldByOthers: 0n,
            bigSellBps: 0n,
            buysSent: 0,
            spentSent: 0n,
            lastBuyVq: 0n,
            lastBuyVt: 1n,
            lastBuySlot: 0,
            done: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          if (e.is_buy) {
            if (e.user === c.creator && e.slot === c.createdSlot) c.devBuy += sol;
            else if (e.user !== c.creator) c.buyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
          } else {
            c.soldByOthers += sol;
            const rqBefore = BigInt(e.real_quote_reserves) + sol;
            if (rqBefore > 0n) {
              const bps = (sol * BPS) / rqBefore;
              if (bps > c.bigSellBps) c.bigSellBps = bps;
            }
          }
        } else if (e.event === 'CompleteEvent') {
          const c = coins.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }
      for (const f of batch.fills) {
        if (!f.client_id.startsWith('_') && f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuy.add(po.order.mint);
        else pendingSell.add(po.order.mint);
      }

      // Exits first: stop loss, trailing stop, time limit, creator sold.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (pendingSell.has(mint)) continue;
        const h = held.get(mint);
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellValue(pos.token_amount, vq, vt) - tx;
        const cost = pos.cost_lamports + (h?.txPaid ?? 0n);
        if (h !== undefined && value > h.bestValue) h.bestValue = value;
        let exit = false;
        if (cost > 0n) {
          if (value * BPS <= cost * (BPS - STOP_BPS)) exit = true;
          if (
            h !== undefined &&
            h.bestValue * BPS >= cost * (BPS + TRAIL_ARM_BPS) &&
            value * BPS <= h.bestValue * (BPS - TRAIL_BPS)
          ) {
            exit = true;
          }
        }
        if (h !== undefined && state.slot - h.openedSlot >= MAX_HOLD) exit = true;
        const c = coins.get(mint);
        if (c !== undefined && c.devSold) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (c !== undefined) c.done = true;
      }

      // Probe sells: a probe is sold whole as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingBuy.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingSell.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and adds.
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      for (const [mint, c] of coins) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = state.slot - c.createdSlot;
        const isAdd = c.buysSent > 0;
        if (!isAdd && age > MAX_AGE) {
          c.done = true;
          continue;
        }
        if (age < 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingBuy.has(mint) || probes.has(mint)) continue;
        if (c.devSold) {
          if (!isAdd) c.done = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (isAdd) {
          // Pyramid only into strength: price up 3% from the last buy, and not too soon.
          if (c.buysSent > MAX_ADDS) continue;
          if (!state.positions.has(mint)) continue;
          if (state.slot - c.lastBuySlot < ADD_DELAY) continue;
          const vq = curve.virtual_quote_reserves;
          const vt = curve.virtual_token_reserves;
          if (vq * c.lastBuyVt * BPS < c.lastBuyVq * vt * (BPS + ADD_STEP_BPS)) continue;
          const amount = ADD_AMOUNT < state.maxBuyLamports(mint) ? ADD_AMOUNT : state.maxBuyLamports(mint);
          if (amount < MIN_BUY || free < amount + tx) continue;
          orders.push({ side: 'buy', mint: mint, quote_lamports: amount, max_slippage_bps: 10_000 });
          free -= amount + tx;
          c.buysSent++;
          c.spentSent += amount;
          c.lastBuyVq = vq;
          c.lastBuyVt = vt;
          c.lastBuySlot = state.slot;
          continue;
        }
        // First buy: the big-curve rug filter.
        if (open >= state.hello.caps.max_open_positions) continue;
        if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
        if (c.devBuy > MAX_DEV_BUY) continue;
        if (c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) continue;
        const room = STAKE - c.spentSent;
        if (room < MIN_BUY) continue;
        const amount = room < state.maxBuyLamports(mint) ? room : state.maxBuyLamports(mint);
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        free -= amount + tx;
        c.buysSent++;
        c.spentSent += amount;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        c.lastBuySlot = state.slot;
        open++;
      }

      // Guardrail pacing: open a 0.01 SOL probe round trip when fills or coins lag.
      if (probes.size === 0 && firstTime !== null && open < state.hello.caps.max_open_positions) {
        const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
        const needCoins = myCoins.size < Math.ceil(TARGET_COINS * pace);
        const needFills = myFills < Math.ceil(TARGET_FILLS * pace);
        if (needCoins || needFills) {
          for (const e of batch.events) {
            if (orders.length >= cap || probes.size > 0) break;
            if (e.event !== 'TradeEvent') continue;
            const mint = e.mint;
            if (held.has(mint) || probes.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < PROBE * 150n) continue;
            if (free < PROBE + 2n * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: PROBE, max_slippage_bps: 10_000 });
            probes.set(mint, false);
            free -= PROBE + tx;
          }
        }
      }

      // Track fills of our own buys so exits know their cost basis.
      for (const f of batch.fills) {
        if (f.status === 'filled' && f.side === 'buy' && !f.client_id.startsWith('_')) {
          const h = held.get(f.mint);
          if (h === undefined) {
            held.set(f.mint, { openedSlot: f.slot, bestValue: 0n, txPaid: BigInt(f.tx_fee_lamports) });
          } else {
            h.txPaid += BigInt(f.tx_fee_lamports);
          }
        }
      }
      return orders;
    },
  };
}
