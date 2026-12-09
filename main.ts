// pump-paper-bot-1209: a paper-trading bot for the pump.fun 6-hour replay sprint.
//
// Protocol: agent-fun/replay/v2. The grader runs `node /bot/main.ts`; the bot reads
// hello/batch/done JSON lines on stdin through the vendored SDK shim and answers each
// batch with buy/sell orders. Paper money only: no network, no real orders, no files
// written (stdout is the wire; diagnostics would go to stderr, and this bot stays quiet).
//
// Strategy in one paragraph: watch every bonding curve's trade tape, and only buy when
// a curve is old enough to be past the bundled-launch dump zone, liquid enough to exit,
// and showing accelerating buy pressure from several distinct wallets with the price
// rising near its short-window high. Start small, add only into strength, and leave on
// a stop loss, a trailing stop, a flow-fade, or a time limit. Tiny probe round trips
// keep the run above the guardrail of 20 coins with a 0.01 SOL round trip each.
//
// Determinism: no clock, no Math.random, no environment reads. Every decision derives
// from the batch stream and the hello seed is never needed because nothing is random.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ parameters

const SOL = 1_000_000_000; // lamports per SOL, as a float for tape maths

// Entry window and momentum thresholds.
const WINDOW_SLOTS = 40; // tape lookback for the entry signal
const MIN_AGE_SLOTS = 250; // skip the first slots after creation (launch dumps)
const MIN_BUYS = 4; // buy trades inside the window
const MIN_BUYERS = 3; // distinct buying wallets inside the window
const MIN_NET_SOL = 0.8; // net SOL inflow (buys minus sells) inside the window
const MIN_PRICE_UP = 0.04; // price must be up at least 4% across the window
const MAX_PRICE_UP = 1.2; // ...but not already up more than 120% (chasing)
const NEAR_HIGH = 0.93; // price must sit at >= 93% of the window high
const ACCEL_MIN = 0.7; // newer-half net inflow >= 0.7x the older half's
const MAX_BUYER_SHARE = 0.65; // one wallet may supply at most 65% of buy SOL

// Liquidity band on the curve's real SOL reserve.
const MIN_REAL_SOL = 3; // below this the exit is too thin to trust
const MAX_REAL_SOL = 70; // above this the curve is late; completion risk dominates

// Position sizing.
const FIRST_BUY_SOL = 0.06; // opening ticket: small, so false starts stay cheap
const ADD_BUY_SOL = 0.12; // each pyramid add, only while price confirms
const MAX_STAKE_SOL = 0.9; // most SOL committed to one coin
const MAX_MAIN_POSITIONS = 4; // momentum positions at once (5th slot is for probes)
const MAX_EXPOSURE_SOL = 4; // most SOL at cost across all positions
const ADD_STEP_UP = 0.03; // add only when price is >= 3% above the last buy's price
const MIN_ORDER_SOL = 0.02; // never send a buy smaller than this

// Exits.
const STOP_LOSS = 0.18; // sell all at -18% against cost
const TRAIL_ARM = 0.12; // trailing stop arms once value reaches cost * 1.12
const TRAIL_DROP = 0.22; // ...then sells on a 22% fall from the peak value
const TAKE_PROFIT = 1.8; // sell all at +180% rather than ride a blow-off top
const MAX_HOLD_SLOTS = 1200; // time stop
const FADE_SLOTS = 12; // flow-fade lookback
const FADE_NET_SOL = -1.2; // sell when net flow over the fade window is below this
const COOLDOWN_SLOTS = 200; // wait this long after an exit before re-entering a mint
const MAX_ENTRIES_PER_MINT = 2;

// Guardrail probes: the run must show a >= 0.01 SOL round trip on >= 20 coins.
const TARGET_COINS = 24; // aim a little past the 20-coin guardrail
const WINDOW_SECONDS = 21_600; // the scored window is 6 hours of chain data
const PROBE_SOL = 0.015; // probe ticket (above the 0.01 SOL round-trip floor)
const PROBE_MIN_REAL_SOL = 5; // probes only touch curves with real exit liquidity

// Slippage: buys are price-sensitive, exits are not.
const BUY_SLIPPAGE_BPS = 1200;
const SELL_SLIPPAGE_BPS = 10_000;

// Curve fee estimate for valuing a position: protocol 95 bps + creator 30 bps.
const CURVE_FEE_RATE = 0.0125;

// ------------------------------------------------------------------ tape state

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number; // SOL moved by the trade (quote_amount)
  user: string;
  price: number; // curve price after the trade (virtual quote / virtual token)
}

interface Tape {
  trades: TapeTrade[];
  entries: number; // momentum entries opened on this mint
  lastExitSlot: number; // slot of the last exit decision, for the cooldown
}

interface HeldInfo {
  openedSlot: number; // first batch slot where the position was visible
  peakValueSol: number; // best estimated close value seen (SOL)
  lastBuyPrice: number; // curve price when the last buy was decided
  exiting: boolean; // a sell for this position is already in flight
}

const tapes = new Map<Pubkey, Tape>();
const heldInfo = new Map<Pubkey, HeldInfo>();
const probeMints = new Set<Pubkey>(); // mints with a probe round trip in flight
const probeSelling = new Set<Pubkey>(); // probes whose buy landed; sell on sight
const roundTripCoins = new Set<Pubkey>(); // mints with a filled buy >= 0.01 SOL
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { trades: [], entries: 0, lastExitSlot: -1_000_000_000 };
    tapes.set(mint, t);
  }
  return t;
}

/** Curve spot price in SOL per token, from virtual reserves. 0 when unknown. */
function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/**
 * Estimated SOL received for selling the whole position now: the constant-product
 * output of the token amount against virtual reserves, less the curve fee and the
 * transaction fee. Used only for exit decisions, never sent anywhere.
 */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const c = state.curves.get(mint);
  if (pos === undefined || c === undefined || pos.token_amount === 0n) return 0;
  const tokens = Number(pos.token_amount);
  const vq = Number(c.virtual_quote_reserves);
  const vt = Number(c.virtual_token_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  const net = gross * (1 - CURVE_FEE_RATE) - Number(state.txFeeLamports()) / SOL;
  return net > 0 ? net : 0;
}

/** Net SOL flow and friends over the last `slots` slots of a tape. */
function windowStats(t: Tape, now: number, slots: number) {
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let high = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let olderNet = 0;
  let newerNet = 0;
  const buyers = new Map<string, number>();
  const mid = now - slots / 2;
  for (const tr of t.trades) {
    if (tr.slot <= now - slots) continue;
    const signed = tr.buy ? tr.sol : -tr.sol;
    net += signed;
    if (tr.slot <= mid) olderNet += signed;
    else newerNet += signed;
    if (tr.buy) {
      buys += 1;
      buySol += tr.sol;
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    }
    if (firstPrice === 0) firstPrice = tr.price;
    lastPrice = tr.price;
    if (tr.price > high) high = tr.price;
  }
  let topBuyerShare = 0;
  if (buySol > 0) {
    for (const v of buyers.values()) if (v / buySol > topBuyerShare) topBuyerShare = v / buySol;
  }
  return { net, buys, buyers: buyers.size, high, firstPrice, lastPrice, olderNet, newerNet, topBuyerShare };
}

/** The momentum entry signal for one mint at slot `now`. Returns a score, 0 = no. */
function entryScore(state: BotState, mint: Pubkey, now: number): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.complete) return 0;
  if (c.created_slot === null || now - c.created_slot < MIN_AGE_SLOTS) return 0;
  const realSol = Number(c.real_quote_reserves) / SOL;
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return 0;
  const t = tapeOf(mint);
  if (t.entries >= MAX_ENTRIES_PER_MINT) return 0;
  if (now - t.lastExitSlot < COOLDOWN_SLOTS) return 0;
  const s = windowStats(t, now, WINDOW_SLOTS);
  if (s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) return 0;
  if (s.net < MIN_NET_SOL) return 0;
  if (s.firstPrice <= 0 || s.lastPrice <= 0 || s.high <= 0) return 0;
  const up = s.lastPrice / s.firstPrice - 1;
  if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) return 0;
  if (s.lastPrice < s.high * NEAR_HIGH) return 0;
  if (s.olderNet > 0 && s.newerNet < s.olderNet * ACCEL_MIN) return 0;
  if (s.topBuyerShare > MAX_BUYER_SHARE) return 0;
  // Rank by inflow weighted by the rise: strong flow into a confirming price first.
  return s.net * (1 + up);
}

// ------------------------------------------------------------------ the bot

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let free = state.freeCashLamports();

    // Record block time for probe pacing (event timestamps, never the wall clock).
    for (const e of batch.events) {
      if (e.block_time !== null && e.block_time !== undefined) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        // Keep the tape bounded: only the entry and fade windows matter.
        const keepFrom = now - Math.max(WINDOW_SLOTS, FADE_SLOTS) - 10;
        while (t.trades.length > 0 && t.trades[0].slot <= keepFrom) t.trades.shift();
      }
    }

    // Track guardrail round trips from our own fills.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= LAMPORTS_PER_SOL / 100n) {
        roundTripCoins.add(f.mint);
      }
      if (f.side === 'buy' && probeMints.has(f.mint)) probeSelling.add(f.mint);
      if (f.side === 'sell') {
        probeMints.delete(f.mint);
        probeSelling.delete(f.mint);
      }
    }

    // Refresh held-position bookkeeping; drop info for positions that are gone.
    for (const mint of [...heldInfo.keys()]) {
      if (!state.positions.has(mint)) heldInfo.delete(mint);
    }
    for (const [mint] of state.positions) {
      if (!heldInfo.has(mint)) {
        heldInfo.set(mint, {
          openedSlot: now,
          peakValueSol: closeValueSol(state, mint),
          lastBuyPrice: priceOf(state, mint),
          exiting: false,
        });
      }
    }

    const pushSell = (mint: Pubkey): boolean => {
      const pos = state.positions.get(mint);
      if (pos === undefined || pos.token_amount === 0n) return false;
      if (orders.length >= maxOrders || free < txFee) return false;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      free -= txFee;
      return true;
    };

    const pushBuy = (mint: Pubkey, solAmount: number): boolean => {
      if (orders.length >= maxOrders) return false;
      const cap = state.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(solAmount * SOL));
      if (amount > cap) amount = cap;
      if (amount < BigInt(Math.floor(MIN_ORDER_SOL * SOL))) return false;
      if (free < amount + txFee) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      return true;
    };

    // ---- exits first: capital preservation beats new entries
    for (const [mint, pos] of state.positions) {
      const info = heldInfo.get(mint);
      if (info === undefined || info.exiting) continue;
      if (probeSelling.has(mint)) {
        if (pushSell(mint)) info.exiting = true;
        continue;
      }
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = closeValueSol(state, mint);
      if (valueSol > info.peakValueSol) info.peakValueSol = valueSol;
      const t = tapeOf(mint);
      const fade = windowStats(t, now, FADE_SLOTS);
      const stopHit = costSol > 0 && valueSol <= costSol * (1 - STOP_LOSS);
      const trailHit =
        costSol > 0 &&
        info.peakValueSol >= costSol * (1 + TRAIL_ARM) &&
        valueSol <= info.peakValueSol * (1 - TRAIL_DROP);
      const profitHit = costSol > 0 && valueSol >= costSol * (1 + TAKE_PROFIT);
      const fadeHit = fade.net < FADE_NET_SOL;
      const timeHit = now - info.openedSlot >= MAX_HOLD_SLOTS;
      if (stopHit || trailHit || profitHit || fadeHit || timeHit) {
        if (pushSell(mint)) {
          info.exiting = true;
          t.lastExitSlot = now;
        }
      }
    }

    // ---- pyramid adds into strength
    let exposureSol = 0;
    for (const pos of state.positions.values()) exposureSol += Number(pos.cost_lamports) / SOL;
    for (const [mint, pos] of state.positions) {
      const info = heldInfo.get(mint);
      if (info === undefined || info.exiting || probeMints.has(mint)) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol >= MAX_STAKE_SOL) continue;
      if (exposureSol >= MAX_EXPOSURE_SOL) break;
      const price = priceOf(state, mint);
      if (price <= 0 || info.lastBuyPrice <= 0) continue;
      if (price < info.lastBuyPrice * (1 + ADD_STEP_UP)) continue;
      // Never average into a position that is underwater after fees: adds are for
      // confirmed runners only, so a flat-to-down position must first recover.
      if (closeValueSol(state, mint) < costSol * 0.98) continue;
      const s = windowStats(tapeOf(mint), now, WINDOW_SLOTS);
      if (s.net <= 0) continue;
      const addSol = Math.min(ADD_BUY_SOL, MAX_STAKE_SOL - costSol, MAX_EXPOSURE_SOL - exposureSol);
      if (addSol < MIN_ORDER_SOL) continue;
      if (pushBuy(mint, addSol)) {
        info.lastBuyPrice = price;
        exposureSol += addSol;
      }
    }

    // ---- new momentum entries, best score first (mint order breaks ties)
    const committed = state.committedPositionCount();
    let mainOpen = 0;
    for (const mint of state.positions.keys()) if (!probeMints.has(mint)) mainOpen += 1;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && !probeMints.has(p.order.mint) && !state.positions.has(p.order.mint)) mainOpen += 1;
    }
    if (mainOpen < MAX_MAIN_POSITIONS && committed < state.hello.caps.max_open_positions && exposureSol < MAX_EXPOSURE_SOL) {
      const scored: { mint: Pubkey; score: number }[] = [];
      for (const mint of state.curves.keys()) {
        if (state.positions.has(mint) || probeMints.has(mint)) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        if (pendingBuy) continue;
        const score = entryScore(state, mint, now);
        if (score > 0) scored.push({ mint, score });
      }
      scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const { mint } of scored) {
        if (mainOpen >= MAX_MAIN_POSITIONS) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions) break;
        if (exposureSol + FIRST_BUY_SOL > MAX_EXPOSURE_SOL) break;
        if (pushBuy(mint, FIRST_BUY_SOL)) {
          tapeOf(mint).entries += 1;
          heldInfo.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            lastBuyPrice: priceOf(state, mint),
            exiting: false,
          });
          mainOpen += 1;
          exposureSol += FIRST_BUY_SOL;
        }
      }
    }

    // ---- guardrail probes: pace round-trip coins against elapsed block time
    if (firstBlockTime !== null && lastBlockTime !== null && probeMints.size === 0) {
      const elapsed = Math.max(0, lastBlockTime - firstBlockTime);
      const expected = (TARGET_COINS * elapsed) / WINDOW_SECONDS;
      // Pace against elapsed time, and switch to catch-up mode late in the window:
      // past 85% of the 6 hours, any shortfall under the 20-coin guardrail probes
      // immediately instead of waiting for the pace line to be crossed.
      const behind =
        roundTripCoins.size < expected - 1 ||
        (elapsed > WINDOW_SECONDS * 0.85 && roundTripCoins.size < 20);
      const slotFree = state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions;
      if (behind && slotFree) {
        // Pick the most liquid untouched curve: highest real reserve wins.
        let best: Pubkey | null = null;
        let bestReal = 0n;
        for (const [mint, c] of state.curves) {
          if (c.complete || state.positions.has(mint) || roundTripCoins.has(mint)) continue;
          if (Number(c.real_quote_reserves) / SOL < PROBE_MIN_REAL_SOL) continue;
          if (c.real_quote_reserves > bestReal) {
            bestReal = c.real_quote_reserves;
            best = mint;
          }
        }
        if (best !== null && pushBuy(best, PROBE_SOL)) probeMints.add(best);
      }
    }

    return orders;
  },
});
