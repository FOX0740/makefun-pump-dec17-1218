// Pump.fun 6h paper sprint: conservative momentum entries, patient exits,
// and guardrail pacing so at least 30 coins get a >= 0.01 SOL round trip.
// Deterministic: no clock, no environment, no Math.random; all timing is
// measured in slots relative to the first batch of the replay window.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000; // lamports per SOL, as a plain number for sizing math
const WINDOW_SLOTS = 54_000; // six hours at roughly 0.4 seconds per slot
const TARGET_COINS = 30; // guardrail needs 20 round trips; aim above it
const MIN_ROUND_TRIP = 10_000_000n; // 0.01 SOL, the guardrail minimum buy
const FIRST_BUY = 0.08; // SOL for a standard qualifying signal
const STRONG_BUY = 0.14; // SOL when the signal is unusually broad and clean
const PER_COIN_CAP = 0.35; // SOL of cost in any single coin, add-ons included
const EXPOSURE_CAP = 1.4; // SOL of total cost across every open position
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1_500;

interface Coin {
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  trades: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastSlot: number;
}

interface Held {
  entrySlot: number;
  peakPnl: number; // best unrealised return seen since entry, as a fraction
  ladderStage: number; // take-profit rungs already taken: 0, 1 or 2
  addedOn: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const everBought = new Set<string>(); // one entry per coin keeps breadth high
const roundTripped = new Set<string>();
const boughtEnough = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let firstSlot = -1;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function trackEvents(batch: Batch): string[] {
  const touched: string[] = [];
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (price > 0 && !coins.has(event.mint)) {
        coins.set(event.mint, {
          buyers: new Set(), buySol: 0, sellSol: 0, trades: 0,
          firstPrice: price, peakPrice: price, lastPrice: price, lastSlot: event.slot,
        });
      }
      continue;
    }
    if (event.event !== 'TradeEvent') continue;
    const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
    let coin = coins.get(event.mint);
    if (coin === undefined) {
      coin = {
        buyers: new Set(), buySol: 0, sellSol: 0, trades: 0,
        firstPrice: price, peakPrice: price, lastPrice: price, lastSlot: event.slot,
      };
      coins.set(event.mint, coin);
    }
    const sol = Number(BigInt(event.quote_amount)) / SOL;
    if (event.is_buy) {
      coin.buyers.add(event.user);
      coin.buySol += sol;
    } else {
      coin.sellSol += sol;
    }
    coin.trades += 1;
    if (price > 0) {
      coin.lastPrice = price;
      if (price > coin.peakPrice) coin.peakPrice = price;
    }
    coin.lastSlot = event.slot;
    touched.push(event.mint);
  }
  return touched;
}

function trackFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && BigInt(fill.quote_lamports) >= MIN_ROUND_TRIP) {
      boughtEnough.add(fill.mint);
    }
    if (fill.side === 'sell' && boughtEnough.has(fill.mint)) {
      roundTripped.add(fill.mint);
    }
  }
}

function positionValue(state: BotState, mint: string): bigint {
  const position = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (position === undefined || curve === undefined || curve.virtual_token_reserves === 0n) return 0n;
  return (position.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

function openExposureSol(state: BotState): number {
  let total = 0;
  for (const position of state.positions.values()) total += Number(position.cost_lamports) / SOL;
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') total += Number(BigInt(pending.order.quote_lamports)) / SOL;
  }
  return total;
}

interface Signal {
  mint: string;
  score: number;
  strong: boolean;
}

// tier 0 is the strict rule set; higher tiers relax it for guardrail pacing.
function evaluate(state: BotState, mint: string, tier: number): Signal | null {
  const coin = coins.get(mint);
  const curve = state.curves.get(mint);
  if (coin === undefined || curve === undefined || curve.complete) return null;
  const reserveSol = Number(curve.real_quote_reserves) / SOL;
  const gross = coin.buySol + coin.sellSol;
  if (gross <= 0 || coin.firstPrice <= 0 || coin.lastPrice <= 0) return null;
  const netBuy = coin.buySol - coin.sellSol;
  const buyShare = coin.buySol / gross;
  const momentum = coin.lastPrice / coin.firstPrice - 1;
  const drawdown = coin.peakPrice > 0 ? 1 - coin.lastPrice / coin.peakPrice : 1;

  const minBuyers = [10, 8, 6, 4][tier]!;
  const minNet = [0.8, 0.55, 0.35, 0.15][tier]!;
  const minShare = [0.66, 0.62, 0.58, 0.54][tier]!;
  const minMomentum = [0.2, 0.12, 0.05, 0.0][tier]!;
  const maxMomentum = [1.8, 2.2, 2.8, 4.0][tier]!;
  const maxDrawdown = [0.12, 0.16, 0.22, 0.3][tier]!;
  const minReserve = [2.5, 2.0, 1.5, 1.1][tier]!;
  const maxReserve = [90, 110, 140, 200][tier]!;

  if (coin.buyers.size < minBuyers) return null;
  if (netBuy < minNet) return null;
  if (buyShare < minShare) return null;
  if (momentum < minMomentum || momentum > maxMomentum) return null;
  if (drawdown > maxDrawdown) return null;
  if (reserveSol < minReserve || reserveSol > maxReserve) return null;

  const strong =
    coin.buyers.size >= 18 && netBuy >= 1.6 && buyShare >= 0.75 &&
    momentum >= 0.4 && momentum <= 1.2 && drawdown <= 0.06;
  const score =
    Math.min(coin.buyers.size, 40) + netBuy * 4 + buyShare * 20 -
    Math.abs(momentum - 0.7) * 8 - drawdown * 30;
  return { mint, score, strong };
}

function pacingTier(progress: number): number {
  const inPipeline = roundTripped.size + held.size;
  const expected = TARGET_COINS * progress;
  if (inPipeline >= expected) return 0;
  if (progress > 0.8 && inPipeline < TARGET_COINS * 0.75) return 3;
  if (progress > 0.6 && inPipeline < expected - 4) return 2;
  if (progress > 0.35 && inPipeline < expected - 3) return 1;
  return 0;
}

function exitOrders(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell') pendingSell.add(pending.order.mint);
  }
  for (const [mint, position] of state.positions) {
    const meta = held.get(mint) ?? { entrySlot: state.slot, peakPnl: 0, ladderStage: 0, addedOn: false };
    held.set(mint, meta);
    if (pendingSell.has(mint)) continue;
    const cost = Number(position.cost_lamports);
    if (cost <= 0) continue;
    const pnl = Number(positionValue(state, mint)) / cost - 1;
    if (pnl > meta.peakPnl) meta.peakPnl = pnl;
    const age = state.slot - meta.entrySlot;
    const coin = coins.get(mint);
    const coinDrawdown = coin !== undefined && coin.peakPrice > 0
      ? 1 - coin.lastPrice / coin.peakPrice
      : 0;

    let sellFraction = 0;
    if (pnl <= -0.35) sellFraction = 1; // hard stop: the move is broken
    else if (meta.peakPnl >= 0.35 && pnl <= meta.peakPnl - 0.28) sellFraction = 1; // trailing stop
    else if (coinDrawdown > 0.32 && pnl < 0) sellFraction = 1; // momentum collapsed
    else if (pnl >= 3.0) sellFraction = 1; // bank a quadruple outright
    else if (pnl >= 1.5 && meta.ladderStage < 2) { sellFraction = 0.4; meta.ladderStage = 2; }
    else if (pnl >= 0.6 && meta.ladderStage < 1) { sellFraction = 0.4; meta.ladderStage = 1; }
    else if (age > 9_000) sellFraction = 1; // time stop: roughly one hour
    else if (age > 4_500 && pnl < 0.1) sellFraction = 1; // dead money after ~30 min

    if (sellFraction <= 0) continue;
    const tokens = sellFraction >= 1
      ? position.token_amount
      : (position.token_amount * 2n) / 5n;
    if (tokens <= 0n) continue;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
    if (sellFraction >= 1) held.delete(mint);
  }
  // Drop bookkeeping for positions the harness already closed for us, but
  // keep entries whose buy is still in flight: they count for pacing and
  // their entry slot anchors the time stop once the fill lands.
  const pendingBuy = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') pendingBuy.add(pending.order.mint);
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !pendingBuy.has(mint)) held.delete(mint);
  }
  return orders;
}

function entryOrders(state: BotState, touched: string[], progress: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (progress > 0.95 && roundTripped.size + held.size >= 20) return orders;
  const tier = pacingTier(progress);
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  let exposure = openExposureSol(state);
  let freeCash = Number(state.freeCashLamports()) / SOL;

  const candidates: Signal[] = [];
  for (const mint of new Set(touched)) {
    if (everBought.has(mint) || state.positions.has(mint)) continue;
    const signal = evaluate(state, mint, tier);
    if (signal !== null) candidates.push(signal);
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const candidate of candidates) {
    if (committed >= maxPositions) break;
    if (orders.length >= 4) break; // a few fresh entries per batch is plenty
    let sizeSol = candidate.strong ? STRONG_BUY : FIRST_BUY;
    if (tier >= 3) sizeSol = Math.min(sizeSol, 0.04); // pacing buys stay small
    else if (tier >= 1) sizeSol = Math.min(sizeSol, 0.06);
    sizeSol = Math.min(sizeSol, PER_COIN_CAP, EXPOSURE_CAP - exposure, freeCash - 0.01);
    const capSol = Number(state.maxBuyLamports(candidate.mint)) / SOL;
    sizeSol = Math.min(sizeSol, capSol * 0.95);
    if (sizeSol < 0.011) continue; // must clear the 0.01 SOL round-trip bar
    const lamports = BigInt(Math.floor(sizeSol * SOL));
    orders.push({
      side: 'buy', mint: candidate.mint,
      quote_lamports: lamports, max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    everBought.add(candidate.mint);
    held.set(candidate.mint, { entrySlot: state.slot, peakPnl: 0, ladderStage: 0, addedOn: false });
    committed += 1;
    exposure += sizeSol;
    freeCash -= sizeSol;
  }
  return orders;
}

function addOnOrders(state: BotState, progress: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (progress > 0.8) return orders;
  let exposure = openExposureSol(state);
  for (const [mint, position] of state.positions) {
    const meta = held.get(mint);
    if (meta === undefined || meta.addedOn) continue;
    const costSol = Number(position.cost_lamports) / SOL;
    if (costSol >= PER_COIN_CAP - 0.02) continue;
    const pnl = Number(positionValue(state, mint)) / Math.max(1, Number(position.cost_lamports)) - 1;
    if (pnl < 0.15 || pnl > 0.9) continue; // only press a winner that is not parabolic
    if (evaluate(state, mint, 0) === null) continue; // signal must still be strict-clean
    let sizeSol = Math.min(0.07, PER_COIN_CAP - costSol, EXPOSURE_CAP - exposure);
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    sizeSol = Math.min(sizeSol, capSol * 0.95);
    if (sizeSol < 0.02) continue;
    orders.push({
      side: 'buy', mint,
      quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    meta.addedOn = true;
    exposure += sizeSol;
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = state.slot;
    const touched = trackEvents(batch);
    trackFills(batch);
    const progress = Math.min(1, Math.max(0, (state.slot - firstSlot) / WINDOW_SLOTS));
    // Bound memory on a busy window: forget stale coins we never bought.
    if (coins.size > 4_000) {
      for (const [mint, coin] of coins) {
        if (coins.size <= 3_000) break;
        if (!held.has(mint) && state.slot - coin.lastSlot > 7_500) coins.delete(mint);
      }
    }
    const exits = exitOrders(state);
    const room = state.hello.caps.max_orders_per_batch - exits.length;
    if (room <= 0) return exits;
    const entries = entryOrders(state, touched, progress);
    const addOns = addOnOrders(state, progress);
    return [...exits, ...entries, ...addOns].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
