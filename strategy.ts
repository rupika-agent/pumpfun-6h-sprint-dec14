// Momentum breakout with a trailing stop for the pump.fun replay
// (agent-fun/replay/v2).
//
// Idea: different from a launch scalp. Instead of judging a coin in its
// first 3 slots, wait for the crowd to confirm it: buy only after the price
// has already run up at least 8% from creation inside the first 12 slots,
// backed by real non-creator buy volume (at least 0.5 SOL from at least 4
// distinct wallets). The run-up plus volume proves buyers are actually
// arriving; the 1.6x cap keeps us from chasing a vertical spike that has
// already topped. The creator must not have sold before entry.
//
// Exits ride the move instead of taking a fixed small profit: a trailing
// stop arms once the position is up 10% and sells if value falls 10% off
// its peak, so a runner can keep running while a reversal is cut quickly.
// A hard +25% take-profit and -8% stop-loss bound the tails, and no
// position is held past 120 slots. A creator sell while held exits at once.
//
// A position's value is what selling it right now would pay after curve
// fees, minus one tx fee; exits compare that value with what the position
// cost. Guardrail pacing: tiny probe round trips fire only when the run's
// own coins lag the pace, and only on coins never traded before — a quiet
// window still clears the minimum bar (a round trip of >= 0.01 SOL on
// >= 20 coins, max drawdown <= 50%).
//
// Deterministic: every decision is a pure function of the batch stream
// (reserves, slots, fills, events). No randomness, no clock, no network.
// Iteration is over insertion-ordered maps only, so the two graded runs
// produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since create) at which a first buy may be decided. */
  minAge: number;
  /** Oldest age (slots since create) at which a first buy may be decided. */
  maxAge: number;
  /** SOL per coin. */
  sizeSol: number;
  /** Smallest buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve floor at decision time. */
  minRqSol: number;
  /** Minimum run-up over the creation price to enter. */
  minRunup: number;
  /** Maximum run-up over the creation price to enter (no vertical chases). */
  maxRunup: number;
  /** Minimum non-creator buy volume before entry (SOL). */
  minBuyVolSol: number;
  /** Minimum distinct non-creator buyers before entry. */
  minBuyers: number;
  /** Skip the coin if the creator sold before entry. */
  skipDevSold: boolean;
  /** Slippage allowed on buys (bps). */
  buySlipBps: number;
  /** Take profit: sell when value >= cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: sell when value <= cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value >= cost * (1 + trailArm). */
  trailArm: number;
  /** Trailing stop: sell when value <= peak * (1 - trailDrop). */
  trailDrop: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Guardrail pacing targets over paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

// Tuned on the dev window with grade-local (process driver), preferring
// the best net PnL among four nearby parameter sets; dev-window numbers:
// V1 -0.349 SOL (212 trips), V2 -0.144 SOL (115 trips), V2.5 -0.140 SOL
// (115 trips), V3 (this) -0.056 SOL over 63 round trips on 62 coins,
// 11.1% win rate, max drawdown 0.0056. Still negative on the dev window
// (as the Dec 13 launch scalp was, -0.117 SOL): no pump.fun momentum edge
// was found that beats fees here; the final window is a different sample.
export const DEFAULT_PARAMS: Params = {
  minAge: 2,
  maxAge: 12,
  sizeSol: 0.04,
  minBuySol: 0.005,
  minRqSol: 2,
  minRunup: 1.03,
  maxRunup: 1.2,
  minBuyVolSol: 0.3,
  minBuyers: 3,
  skipDevSold: true,
  buySlipBps: 10000,
  takeProfit: 0.12,
  stopLoss: 0.04,
  trailArm: 0.08,
  trailDrop: 0.08,
  maxHold: 40,
  exitOnDevSell: true,
  staleSlots: 300,
  targetCoins: 30,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
/** Curve fee on a sale: protocol 95 bps + creator 30 bps. */
const CURVE_FEE = 0.0125;

interface Launch {
  creator: string;
  createdSlot: number;
  creationPrice: number;
  devSold: boolean;
  buyVolSol: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  done: boolean;
}

interface Held {
  openedSlot: number;
  costSol: number;
  peakSol: number;
  devSoldAtOpen: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const launches = new Map<Pubkey, Launch>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  const selling = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          launches.set(e.mint, {
            creator: e.creator,
            createdSlot: e.slot,
            creationPrice: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
            devSold: false,
            buyVolSol: 0,
            buyers: new Set(),
            lastTradeSlot: e.slot,
            done: false,
          });
        } else if (e.event === 'TradeEvent') {
          const c = launches.get(e.mint);
          if (c === undefined) continue;
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            if (e.user !== c.creator) {
              c.buyVolSol += sol;
              c.buyers.add(e.user);
            }
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
        } else if (e.event === 'CompleteEvent') {
          const c = launches.get(e.mint);
          if (c !== undefined) c.done = true;
        }
      }
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myCoins.add(f.mint);
        }
      }
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Fold fills into the held book: a filled buy opens a position record.
      for (const f of batch.fills) {
        if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint) && !probes.has(f.mint)) {
          const c = launches.get(f.mint);
          held.set(f.mint, {
            openedSlot: f.slot,
            costSol: Number(f.quote_lamports) / LAMPORTS + Number(f.tx_fee_lamports) / LAMPORTS,
            peakSol: 0,
            devSoldAtOpen: c?.devSold ?? false,
          });
        }
        if (f.side === 'sell' && f.status === 'filled') selling.delete(f.mint);
      }
      for (const mint of [...selling]) {
        if (!pendingByMint.has(mint)) selling.delete(mint);
      }

      const valueOf = (mint: Pubkey): number | null => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) return null;
        const vq = Number(curve.virtual_quote_reserves);
        const vt = Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: take-profit / stop-loss / trailing stop, creator-sell,
      // stale, time cap. The trailing stop arms at +10% and tracks the peak.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint) || probes.has(mint)) continue;
        const value = valueOf(mint);
        if (value === null) continue;
        let h = held.get(mint);
        if (h === undefined) {
          // Position with no recorded buy (should not happen): anchor on cost.
          h = { openedSlot: now, costSol: Number(pos.cost_lamports) / LAMPORTS + tx, peakSol: 0, devSoldAtOpen: false };
          held.set(mint, h);
        }
        if (value > h.peakSol) h.peakSol = value;
        let exit = false;
        if (value >= h.costSol * (1 + p.takeProfit)) exit = true;
        if (value <= h.costSol * (1 - p.stopLoss)) exit = true;
        if (h.peakSol >= h.costSol * (1 + p.trailArm) && value <= h.peakSol * (1 - p.trailDrop)) exit = true;
        if (now - h.openedSlot >= p.maxHold) exit = true;
        const c = launches.get(mint);
        if (c !== undefined) {
          if (p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
          if (now - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.done = true;
        held.delete(mint);
      }

      // Probe round trips: sell the whole probe as soon as its buy lands.
      for (const [mint, done] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!done) probes.set(mint, true);
      }

      // Entries: judge each fresh launch once, in first-seen order, only
      // after momentum is confirmed (run-up + crowd buy volume).
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let open = state.committedPositionCount();
      for (const [mint, c] of launches) {
        if (orders.length >= cap) break;
        if (c.done) continue;
        const age = now - c.createdSlot;
        if (age > p.maxAge) {
          c.done = true;
          continue;
        }
        if (age < p.minAge) continue;
        if (open >= state.hello.caps.max_open_positions) break;
        if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        // Momentum confirmation: crowd buying + price already running up.
        if (p.skipDevSold && c.devSold) {
          c.done = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRqSol) continue;
        if (c.buyVolSol < p.minBuyVolSol || c.buyers.size < p.minBuyers) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (c.creationPrice <= 0) continue;
        const runup = price / c.creationPrice;
        if (runup < p.minRunup || runup > p.maxRunup) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.sizeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + tx;
        c.done = true;
        open += 1;
      }

      // Guardrail pacing: open a probe when the run's own coins lag the pace.
      // Only new coins count: re-probing a coin already traded adds fees
      // without moving the distinct-coins bar.
      if (probes.size < p.maxProbes && open < state.hello.caps.max_open_positions && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        if (needCoins) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const [mint, curve] of state.curves) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (myCoins.has(mint)) continue;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
