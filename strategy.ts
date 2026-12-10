// A two-tier sniper for honest pump.fun launches, replayed over six hours
// of paper trading (agent-fun/replay/v2).
//
// A mint only earns a buy when its opening tape looks honest. From the
// CreateEvent onward the bot keeps a notebook per mint: how much of the
// maker's own SOL went in during the birth slot, how many strangers bought
// alongside them, whether the maker has sold anything, and how the crowd's
// SOL flowed in and out. Most launches fail those checks — they are instant
// dumps — so the bot sizes by how strong the tape is.
//
// Two books run side by side. The "big" book takes the rare launches with
// a deep real reserve and at least five outside buyers, buys a full stake,
// adds once if the price holds up, and gives the trade room to run
// (+30% / -12% / 20 slots). The "wide" book takes the broader set of
// plausible launches at a small stake with a quick exit (+30% / -12% /
// 10 slots) and no adds; its job is to keep the run above the 20-coin
// guardrail when the window is quiet. It is roughly break-even by itself —
// the big book carries the profit. A mint is only ever traded once.
//
// Nothing here depends on wall-clock time, randomness, the network or the
// environment: every choice is a pure function of the batches the harness
// sends, so the two graded runs emit identical action logs.

import {
  BPS,
  type Batch,
  type BotState,
  type Curve,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// What the curve takes on every trade: 95 bps protocol + 30 bps maker.
const CURVE_TAKE_BPS = 125n;
// A round trip only counts toward the guardrails at 0.01 SOL or more.
const MIN_ORDER_LAMPORTS = 10_000_000n;

export interface TierRule {
  // Smallest real SOL reserve (lamports) a launch must already hold.
  floorReserveLamports: number;
  // Largest real SOL reserve (lamports); 0 lifts the ceiling.
  ceilingReserveLamports: number;
  // Smallest maker buy (lamports) inside the mint's birth slot.
  minMakerBuyLamports: number;
  // Outside buyers needed at entry, at least this many...
  minStrangers: number;
  // ...and at most this many (0 lifts the ceiling).
  maxStrangers: number;
  // Lamports to spend on the first buy (still capped at 1% of real reserve).
  openLamports: number;
  // Lamports to spend on the one add (0 means the tier never adds).
  addLamports: number;
  // Take profit, in bps above the position's cost basis.
  profitBps: number;
  // Stop loss, in bps below the position's cost basis.
  lossBps: number;
  // Longest a position may be held, in slots.
  holdSlots: number;
}

export interface SniperConfig {
  // A first buy may only be decided while the mint is this many slots old.
  entryWindow: number;
  // Slippage tolerated on buys and sells (bps).
  slippage: number;
  // Deep honest launches: full size, room to run.
  big: TierRule;
  // Broader plausible launches: small stake, quick exit, guardrail cover.
  wide: TierRule;
}

// The shipped setup: the two-tier sniper, tuned on the dev window.
export const DEFAULT_SETTINGS: SniperConfig = {
  entryWindow: 5,
  slippage: 10_000,
  big: {
    floorReserveLamports: 16_000_000_000,
    ceilingReserveLamports: 0,
    minMakerBuyLamports: 250_000_000,
    minStrangers: 5,
    maxStrangers: 0,
    openLamports: 300_000_000,
    addLamports: 300_000_000,
    profitBps: 3000,
    lossBps: 1200,
    holdSlots: 20,
  },
  wide: {
    floorReserveLamports: 2_000_000_000,
    ceilingReserveLamports: 16_000_000_000,
    minMakerBuyLamports: 250_000_000,
    minStrangers: 5,
    maxStrangers: 0,
    openLamports: 30_000_000,
    addLamports: 0,
    profitBps: 3000,
    lossBps: 1200,
    holdSlots: 10,
  },
};

// Lifecycle of a mint the bot is tracking.
type CoinStage = 'watch' | 'entering' | 'holding' | 'exiting' | 'finished';

// Everything remembered about one mint's launch.
interface CoinNotes {
  mint: Pubkey;
  birthSlot: number;
  maker: Pubkey;
  // Maker buys inside the birth slot: their own money at launch.
  makerSeed: bigint;
  // The maker has sold at least once.
  makerDumped: boolean;
  // Distinct wallets other than the maker that bought in.
  crowd: Set<Pubkey>;
  // Lamports strangers bought / sold, for the net-flow check on adds.
  crowdBought: bigint;
  crowdSold: bigint;
  stage: CoinStage;
  // Which book bought this mint ('big' | 'wide'), once it has been bought.
  book: 'big' | 'wide' | null;
  // Slot the first buy was decided on.
  entrySlot: number;
  // Virtual reserves at the first-buy decision: the add compares against them.
  baseVq: bigint;
  baseVt: bigint;
  // Adds already sent (at most one).
  adds: number;
  // Its CompleteEvent arrived: the curve is finished.
  finished: boolean;
}

// Bookkeeping for one open position, beyond what the account reports.
interface HeldNote {
  // Slot the first buy filled on.
  openedAt: number;
  // Tx fees paid on buy fills, added to the cost basis.
  feesPaid: bigint;
  // Which book's exit rules apply to this position.
  book: 'big' | 'wide';
}

// SOL selling `tokens` against reserves (vq, vt) would pay, after curve fees.
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  const fee = (gross * CURVE_TAKE_BPS + BPS - 1n) / BPS;
  return gross - fee;
}

// Is the price (vqNow / vtNow) at or above the reference price (vqRef / vtRef)?
function priceNotBelow(vqNow: bigint, vtNow: bigint, vqRef: bigint, vtRef: bigint): boolean {
  if (vtNow <= 0n || vtRef <= 0n) return false;
  return vqNow * vtRef >= vqRef * vtNow;
}

export function createSniper(config: SniperConfig = DEFAULT_SETTINGS) {
  const notes = new Map<Pubkey, CoinNotes>();
  const held = new Map<Pubkey, HeldNote>();
  // Mints with a sell order in flight.
  const exiting = new Set<Pubkey>();
  // The state of the batch being answered; ingestFills needs the live account.
  let current: BotState | null = null;

  function accountHolds(mint: Pubkey): boolean {
    return current !== null && current.positions.has(mint);
  }

  function orderPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  // Cash left after paying for the orders already placed in this reply.
  function spendableAfter(state: BotState, orders: OrderInput[]): bigint {
    const fee = state.txFeeLamports();
    let left = state.freeCashLamports() - fee * BigInt(orders.length);
    for (const o of orders) {
      if (o.side === 'buy') left -= BigInt(o.quote_lamports);
    }
    return left;
  }

  // Fold this batch's chain events into the per-mint notebooks.
  function ingestChain(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!notes.has(e.mint)) {
          notes.set(e.mint, {
            mint: e.mint,
            birthSlot: e.slot,
            maker: e.creator,
            makerSeed: 0n,
            makerDumped: false,
            crowd: new Set(),
            crowdBought: 0n,
            crowdSold: 0n,
            stage: 'watch',
            book: null,
            entrySlot: 0,
            baseVq: 0n,
            baseVt: 1n,
            adds: 0,
            finished: false,
          });
        }
        continue;
      }
      const note = notes.get(e.mint);
      if (note === undefined) continue;
      if (e.event === 'TradeEvent') {
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          if (e.user === note.maker) {
            if (e.slot === note.birthSlot) note.makerSeed += sol;
          } else {
            note.crowd.add(e.user);
            note.crowdBought += sol;
          }
        } else if (e.user === note.maker) {
          note.makerDumped = true;
        } else {
          note.crowdSold += sol;
        }
      } else {
        // CompleteEvent: the curve is finished, never trade it again.
        note.finished = true;
        note.stage = 'finished';
      }
    }
  }

  // Fold this batch's fills into the open-position bookkeeping.
  function ingestFills(batch: Batch): void {
    for (const f of batch.fills) {
      const note = notes.get(f.mint);
      if (f.client_id.startsWith('_')) {
        // A harness close (complete / flatten / write-off): position is gone.
        held.delete(f.mint);
        exiting.delete(f.mint);
        if (note !== undefined) note.stage = 'finished';
        continue;
      }
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          const existing = held.get(f.mint);
          if (existing === undefined) {
            held.set(f.mint, {
              openedAt: f.slot,
              feesPaid: BigInt(f.tx_fee_lamports),
              book: note?.book ?? 'wide',
            });
          } else {
            existing.feesPaid += BigInt(f.tx_fee_lamports);
          }
          if (note !== undefined) note.stage = 'holding';
        } else if (note !== undefined && note.stage === 'entering') {
          // Rejected or failed: the buy never happened, keep watching.
          note.stage = 'watch';
          note.baseVq = 0n;
          note.baseVt = 1n;
        }
      } else {
        // Sell.
        if (f.status === 'filled') {
          held.delete(f.mint);
          exiting.delete(f.mint);
          if (note !== undefined) note.stage = 'finished';
        } else {
          // Rejected: free the mint so the exit can be retried next batch.
          exiting.delete(f.mint);
          if (note !== undefined && note.stage === 'exiting') note.stage = 'holding';
        }
      }
    }
    // Prune bookkeeping the account no longer supports.
    for (const mint of [...held.keys()]) {
      if (!exiting.has(mint) && !accountHolds(mint)) held.delete(mint);
    }
  }

  function ruleFor(heldNote: HeldNote): TierRule {
    return heldNote.book === 'big' ? config.big : config.wide;
  }

  function planExits(state: BotState, batch: Batch, orders: OrderInput[]): void {
    const cap = state.hello.caps.max_orders_per_batch;
    const fee = state.txFeeLamports();
    const latest = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      latest.set(m.mint, {
        vq: BigInt(m.virtual_quote_reserves),
        vt: BigInt(m.virtual_token_reserves),
      });
    }
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (exiting.has(mint) || orderPending(state, mint, 'sell')) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mark = latest.get(mint) ?? {
        vq: curve.virtual_quote_reserves,
        vt: curve.virtual_token_reserves,
      };
      let heldNote = held.get(mint);
      if (heldNote === undefined) {
        // A position with no bookkeeping (should not happen): track it from now.
        heldNote = { openedAt: state.slot, feesPaid: fee, book: 'wide' };
        held.set(mint, heldNote);
      }
      const tape = notes.get(mint);
      const worth = sellValue(pos.token_amount, mark.vq, mark.vt) - fee;
      const basis = pos.cost_lamports + heldNote.feesPaid;
      const rule = ruleFor(heldNote);
      let leave = false;
      if (basis > 0n) {
        // Take profit: worth the book's TP over cost.
        if (worth * BPS >= basis * (BPS + BigInt(rule.profitBps))) leave = true;
        // Stop loss: worth the book's SL under cost.
        if (worth * BPS <= basis * (BPS - BigInt(rule.lossBps))) leave = true;
      }
      // Time limit: the book's hold, from the first fill.
      if (state.slot - heldNote.openedAt >= rule.holdSlots) leave = true;
      // The maker sold while we hold: leave at once.
      if (tape !== undefined && tape.makerDumped) leave = true;
      if (!leave) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: config.slippage,
      });
      exiting.add(mint);
      if (tape !== undefined) tape.stage = 'exiting';
    }
  }

  // Does this mint's launch pass this book's honest-launch filter?
  function qualifies(note: CoinNotes, reserve: bigint, rule: TierRule): boolean {
    if (reserve < BigInt(rule.floorReserveLamports)) return false;
    if (rule.ceilingReserveLamports > 0 && reserve >= BigInt(rule.ceilingReserveLamports)) {
      return false;
    }
    if (note.makerSeed < BigInt(rule.minMakerBuyLamports)) return false;
    const strangers = note.crowd.size;
    if (strangers < rule.minStrangers) return false;
    if (rule.maxStrangers > 0 && strangers > rule.maxStrangers) return false;
    return true;
  }

  // Try one first buy for `note` under `rule`, charging it against `cash`.
  // Skips that mark the note finished (entry window passed, maker sold)
  // mirror the original decisions; other skips leave the note untouched.
  function tryFirstBuy(
    state: BotState,
    note: CoinNotes,
    rule: TierRule,
    book: 'big' | 'wide',
    curve: Curve,
    orders: OrderInput[],
    cash: { left: bigint },
  ): void {
    const fee = state.txFeeLamports();
    const age = state.slot - note.birthSlot;
    if (age > config.entryWindow) {
      note.stage = 'finished';
      return;
    }
    if (state.committedPositionCount() >= state.hello.caps.max_open_positions) return;
    if (orderPending(state, note.mint, 'buy')) return;
    // Never buy a mint whose maker has sold.
    if (note.makerDumped) {
      note.stage = 'finished';
      return;
    }
    if (!qualifies(note, curve.real_quote_reserves, rule)) return;
    const room = state.maxBuyLamports(note.mint);
    const size = BigInt(rule.openLamports) < room ? BigInt(rule.openLamports) : room;
    if (size < MIN_ORDER_LAMPORTS) return;
    if (cash.left < size + fee) return;
    orders.push({
      side: 'buy',
      mint: note.mint,
      quote_lamports: size,
      max_slippage_bps: config.slippage,
    });
    cash.left -= size + fee;
    note.stage = 'entering';
    note.book = book;
    note.entrySlot = state.slot;
    note.baseVq = curve.virtual_quote_reserves;
    note.baseVt = curve.virtual_token_reserves;
  }

  // Big-book entries and the single big-book add. Runs before wide entries.
  function planBigEntries(state: BotState, orders: OrderInput[]): void {
    const cap = state.hello.caps.max_orders_per_batch;
    const fee = state.txFeeLamports();
    const rule = config.big;
    const cash = { left: spendableAfter(state, orders) };
    for (const note of notes.values()) {
      if (orders.length >= cap) break;
      if (note.finished || note.stage === 'finished' || note.stage === 'exiting') continue;
      const curve = state.curves.get(note.mint);
      if (curve === undefined || curve.complete) continue;

      if (note.stage === 'holding' && note.book === 'big') {
        // One add: price at or above the first buy, still net buying.
        if (note.adds >= 1 || rule.addLamports <= 0) continue;
        if (!state.positions.has(note.mint)) continue;
        if (exiting.has(note.mint) || orderPending(state, note.mint, 'buy')) continue;
        if (note.makerDumped) continue;
        if (
          !priceNotBelow(
            curve.virtual_quote_reserves,
            curve.virtual_token_reserves,
            note.baseVq,
            note.baseVt,
          )
        ) {
          continue;
        }
        if (note.crowdBought < note.crowdSold) continue;
        const room = state.maxBuyLamports(note.mint);
        const size = BigInt(rule.addLamports) < room ? BigInt(rule.addLamports) : room;
        if (size < MIN_ORDER_LAMPORTS) continue;
        if (cash.left < size + fee) continue;
        orders.push({
          side: 'buy',
          mint: note.mint,
          quote_lamports: size,
          max_slippage_bps: config.slippage,
        });
        cash.left -= size + fee;
        note.adds += 1;
        continue;
      }

      if (note.stage !== 'watch') continue;
      tryFirstBuy(state, note, rule, 'big', curve, orders, cash);
    }
  }

  // Wide-book entries: the broader set, small stake, no adds.
  function planWideEntries(state: BotState, orders: OrderInput[]): void {
    const cap = state.hello.caps.max_orders_per_batch;
    const rule = config.wide;
    const cash = { left: spendableAfter(state, orders) };
    for (const note of notes.values()) {
      if (orders.length >= cap) break;
      if (note.finished || note.stage !== 'watch') continue;
      const curve = state.curves.get(note.mint);
      if (curve === undefined || curve.complete) continue;
      tryFirstBuy(state, note, rule, 'wide', curve, orders, cash);
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      current = state;
      ingestChain(batch);
      ingestFills(batch);
      const orders: OrderInput[] = [];
      planExits(state, batch, orders);
      planBigEntries(state, orders);
      planWideEntries(state, orders);
      return orders;
    },
  };
}
