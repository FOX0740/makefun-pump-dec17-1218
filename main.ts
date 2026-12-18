// Pump.fun 6H Paper Sprint (Dec 17) — selective momentum paper bot.
// Protocol agent-fun/replay/v2 via the vendored shim in vendor/makefun-bot.ts.
// Paper money only: no wallet, key, network or clock is touched, and every
// decision is a pure function of the batches received, so two runs of the
// same window produce byte-identical action logs.
//
// Dec 17 calibration notes: replaying the previous day's looser filters on
// this kit's development tape produced plenty of round trips but paid too
// much in curve fees on marginal entries (win rate near one in three).
// This version therefore raises the entry bar — more distinct buyers, a
// deeper net buy flow, a higher buy share, momentum that is strong but not
// parabolic, and a price still close to its recent peak — and trims clip
// sizes a little. Faster exits were also replayed and rejected: tighter
// stops and shorter hold limits cut the occasional runner that carries
// the book, so the exit rules keep their previous, more patient settings.
//
// The core idea is unchanged: a fresh pump.fun curve is mostly noise and
// the curve takes roughly 1.25% in fees on each side, so a trade needs a
// real move just to break even. Wait for proof — real SOL already in the
// curve, broad distinct buyers over the last three minutes, buy flow
// clearly ahead of sell flow, price trending up without going parabolic or
// running too far from launch. One whale, a creator selling into the move,
// or a price collapsing from its peak vetoes the entry. A position only
// grows by adding to a winner whose buy flow is still arriving.
//
// Guardrails: a round trip of at least 0.01 SOL on at least 20 distinct
// coins, drawdown at most 50%, and only net PnL above zero can win. Every
// stake is at least 0.02 SOL, exposure is capped far below the 10 SOL
// bankroll, and if round trips fall behind the pace a six-hour window
// needs, entry filters loosen in tiers — never below a basic liquidity
// plus net buy-flow floor — with tiny pacing probes as the last resort. A
// loss brake shrinks stakes when realised losses mount.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const CURVE_FEE = 0.0125; // protocol + creator fees, charged on each side

// ---- strict-tier entry filters (loosened only by guardrail urgency) ----
const RESERVE_MIN = 2.5; // real SOL already in the curve: demand is proven
const RESERVE_MAX = 90; // beyond this the easy multiple is usually gone
const AGE_MIN_SEC = 15; // let the launch bundle settle first
const AGE_MAX_SEC = 3600; // a curve older than ~1h rarely restarts cleanly
const FLOW_SEC = 180; // lookback for flow and momentum
const BUYS_MIN = 10;
const BUYERS_MIN = 10; // distinct buyers: breadth, not one wallet
const NET_FLOW_MIN = 0.8; // net SOL bought by others over FLOW_SEC
const BUY_SHARE_MIN = 0.66; // buy SOL / gross SOL over FLOW_SEC
const WHALE_MAX = 0.4; // largest single buy / buy SOL over FLOW_SEC
const MOMENTUM_MIN = 0.2; // clearly trending up over FLOW_SEC ...
const MOMENTUM_MAX = 1.8; // ... but not already parabolic
const PULLBACK_MAX = -0.12; // price vs recent peak: near the highs, not falling
const VS_CREATE_MAX = 5; // price vs launch price
const CREATOR_SELL_MAX = 0.1; // creator selling into the window: veto

// ---- sizing and exits ----
const STAKE_BASE = 0.08; // SOL first clip: winners must be able to carry fees
const STAKE_STRONG = 0.14; // SOL when flow is broad and deep
const STAKE_PROBE = 0.02; // pacing probes; still above the 0.01 floor
const STAKE_FLOOR = 0.02; // never send a buy below this
const POSITION_MAX = 0.35; // total SOL per coin, reached only by adding
const EXPOSURE_MAX = 1.4; // total SOL at cost across open positions
const BUY_SLIP_BPS = 1200; // momentum entries decay fast; allow some chase
const SELL_SLIP_BPS = 2500; // exits must fill; protection is secondary
const STOP_LOSS = -0.2;
const TAKE_PROFIT = 0.9; // bank a near-double outright
const TRAIL_ARM = 0.3; // trailing exit arms at +30% peak PnL ...
const TRAIL_KEEP = 0.6; // ... and fires when PnL falls to 60% of peak
const SOFT_HOLD_SEC = 960; // leave if it has not worked in ~16 minutes
const SOFT_HOLD_MIN_PNL = 0.08;
const HARD_HOLD_SEC = 2400; // leave after ~40 min unless it is a runner
const STALE_SEC = 240; // no trades on a held coin: leave
const ADD_GAP_SEC = 75;
const ADDS_MAX = 3;

interface Print {
  t: number; // event timestamp, seconds
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: string;
  creator: string;
  bornAt: number; // seconds; 0 when first seen through a trade
  launchPrice: number;
  price: number;
  reserve: number; // real SOL in the curve
  vq: number; // virtual quote reserves (float; ratios only)
  vt: number; // virtual token reserves
  complete: boolean;
  tape: Print[];
  tried: boolean; // one entry per coin, ever
  creatorDumpAt: number; // last large creator sell, seconds (0 = none)
}

interface Held {
  since: number; // seconds when the buy was decided
  entryReserve: number;
  peakPnl: number;
  adds: number;
  lastAddAt: number;
  selling: boolean; // a sell order is in flight
  probe: boolean; // guardrail-pacing entry: exit quickly either way
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const bankedCoins = new Set<string>(); // distinct coins with a round trip
let firstAt = 0; // timestamp of the first event seen
let nowAt = 0; // timestamp of the latest event seen
let realised = 0; // SOL, from our own fills (buys negative, sells positive)

function spot(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, creator: '', bornAt: 0, launchPrice: 0, price: 0, reserve: 0,
      vq: 0, vt: 0, complete: false, tape: [], tried: false, creatorDumpAt: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

/** Fold one batch into local state; return the mints it touched, in order. */
function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    const t = Number(e.timestamp);
    if (t > 0) {
      if (firstAt === 0) firstAt = t;
      if (t > nowAt) nowAt = t;
    }
    const c = coinOf(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.bornAt = t;
      c.vq = Number(BigInt(e.virtual_quote_reserves));
      c.vt = Number(BigInt(e.virtual_token_reserves));
      c.price = spot(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.launchPrice = c.price;
      c.reserve = 0;
    } else if (e.event === 'TradeEvent') {
      c.vq = Number(BigInt(e.virtual_quote_reserves));
      c.vt = Number(BigInt(e.virtual_token_reserves));
      c.price = spot(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.reserve = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (!c.creator) c.creator = e.creator;
      if (c.launchPrice === 0) c.launchPrice = c.price;
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      c.tape.push({ t, buy: e.is_buy, sol, user: e.user, price: c.price });
      if (!e.is_buy && e.user === c.creator && sol >= 0.3) c.creatorDumpAt = t;
      if (c.tape.length > 64) {
        // Keep only the last twenty minutes of prints, amortised.
        const cut = t - 1200;
        let i = 0;
        while (i < c.tape.length && c.tape[i].t < cut) i++;
        if (i > 0) c.tape.splice(0, i);
      }
    } else {
      c.complete = true;
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      touched.push(e.mint);
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      // A refused or failed sell must be retried next batch rather than
      // latching the position shut; a refused buy leaves nothing to manage
      // unless an earlier clip already filled.
      const h = held.get(f.mint);
      if (h && f.side === 'sell') h.selling = false;
      if (h && f.side === 'buy' && !batch.account.positions.some((p) => p.mint === f.mint)) {
        held.delete(f.mint);
      }
      continue;
    }
    const q = Number(BigInt(f.quote_lamports)) / SOL;
    if (f.side === 'buy') {
      realised -= q;
    } else {
      realised += q;
      bankedCoins.add(f.mint);
      held.delete(f.mint);
    }
  }
  return touched;
}

interface Flow {
  buys: number;
  buyers: number;
  net: number;
  buySol: number;
  sellSol: number;
  whale: number;
  creatorSell: number;
  momentum: number;
  pullback: number; // price vs its peak over the last 15 minutes, minus 1
  recentNet: number; // net flow over the last 30 seconds
}

function flowOf(c: Coin, windowSec: number): Flow {
  const from = nowAt - windowSec;
  const buyers = new Set<string>();
  let buys = 0, buySol = 0, sellSol = 0, whale = 0, creatorSell = 0, recentNet = 0;
  let firstPrice = 0;
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const x = c.tape[i];
    if (x.t < from) break;
    firstPrice = x.price;
    if (x.buy) {
      buys++;
      buySol += x.sol;
      buyers.add(x.user);
      if (x.sol > whale) whale = x.sol;
    } else {
      sellSol += x.sol;
      if (x.user === c.creator) creatorSell += x.sol;
    }
    if (x.t >= nowAt - 30) recentNet += x.buy ? x.sol : -x.sol;
  }
  let peak = c.price;
  for (let i = c.tape.length - 1; i >= 0; i--) {
    const x = c.tape[i];
    if (x.t < nowAt - 900) break;
    if (x.price > peak) peak = x.price;
  }
  return {
    buys,
    buyers: buyers.size,
    net: buySol - sellSol,
    buySol,
    sellSol,
    whale: buySol > 0 ? whale / buySol : 1,
    creatorSell,
    momentum: firstPrice > 0 ? c.price / firstPrice - 1 : 0,
    pullback: peak > 0 ? c.price / peak - 1 : 0,
    recentNet,
  };
}

/** Estimated SOL received for selling every token now, curve fees included. */
function closeValue(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vt <= 0) return 0;
  return ((c.vq * t) / (c.vt + t) / SOL) * (1 - CURVE_FEE);
}

/**
 * Guardrail pacing tier: 0 strict, 1 loosened, 2 floor, 3 pacing probe.
 * The final window is six hours even though the dev window runs longer,
 * so the target is ~24 banked round trips inside roughly three hours.
 * The stricter Dec 17 filters need a little more pacing headroom, so the
 * loosened tiers engage slightly earlier than they used to.
 */
function urgency(): number {
  if (bankedCoins.size >= 22) return 0; // guardrail banked: strict only
  const hours = Math.max(0, (nowAt - firstAt) / 3600);
  const target = Math.min(26, 2 + hours * 5.5);
  const behind = target - (bankedCoins.size + held.size);
  if (behind > 7 || (hours >= 3 && bankedCoins.size + held.size < 22)) return 3;
  if (behind > 4) return 2;
  if (behind > 1.5) return 1;
  return 0;
}

function brake(): number {
  // Shrink stakes as realised losses mount; never stop entirely, because
  // the guardrail still needs its round trips.
  if (realised < -0.6) return 0.4;
  if (realised < -0.3) return 0.65;
  return 1;
}

function stakeFor(f: Flow, tier: number): number {
  if (tier >= 3) return STAKE_PROBE;
  if (tier === 2) return STAKE_BASE * 0.8 * brake();
  const strong = f.net >= 2.5 && f.buyers >= 12 && f.buySol > 0 && f.net / f.buySol >= 0.6;
  return (strong ? STAKE_STRONG : STAKE_BASE) * brake();
}

function passes(c: Coin, f: Flow, tier: number): boolean {
  if (c.complete || c.tried || c.price <= 0) return false;
  const age = c.bornAt > 0 ? nowAt - c.bornAt : AGE_MIN_SEC;
  if (age < AGE_MIN_SEC || age > AGE_MAX_SEC) return false;
  if (c.launchPrice > 0 && c.price / c.launchPrice > VS_CREATE_MAX) return false;
  if (f.creatorSell > CREATOR_SELL_MAX) return false;
  if (c.creatorDumpAt > 0 && nowAt - c.creatorDumpAt < 900) return false;
  const share = f.buySol + f.sellSol > 0 ? f.buySol / (f.buySol + f.sellSol) : 0;
  if (tier === 0) {
    return (
      c.reserve >= RESERVE_MIN && c.reserve <= RESERVE_MAX &&
      f.buys >= BUYS_MIN && f.buyers >= BUYERS_MIN && f.net >= NET_FLOW_MIN &&
      share >= BUY_SHARE_MIN && f.whale <= WHALE_MAX &&
      f.momentum >= MOMENTUM_MIN && f.momentum <= MOMENTUM_MAX &&
      f.pullback >= PULLBACK_MAX && f.recentNet > 0
    );
  }
  if (tier === 1) {
    return (
      c.reserve >= 1.8 && c.reserve <= RESERVE_MAX &&
      f.buys >= 7 && f.buyers >= 7 && f.net >= 0.45 &&
      share >= 0.6 && f.whale <= 0.5 &&
      f.momentum >= 0.08 && f.momentum <= 2.0 &&
      f.pullback >= -0.22 && f.recentNet > -0.05
    );
  }
  if (tier === 2) {
    // Floor: liquid enough for a >=0.01 round trip, buyers still net in.
    return (
      c.reserve >= 2.5 && c.reserve <= RESERVE_MAX &&
      f.buys >= 4 && f.buyers >= 5 && f.net >= 0.3 &&
      share >= 0.57 && f.momentum >= -0.1 && f.momentum <= 1.8 &&
      f.pullback >= -0.45
    );
  }
  // Pacing probe: any reasonably liquid, still-trading curve with net buy
  // flow and no creator dump. Tiny stake, quick exit; its only job is the
  // 20-coin guardrail.
  return (
    c.reserve >= 2.5 && c.reserve <= RESERVE_MAX &&
    f.buys >= 3 && f.buyers >= 4 && f.net >= 0.3 &&
    share >= 0.6 && f.pullback >= -0.55 &&
    f.momentum >= -0.25 && f.momentum <= 1.8
  );
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = ingest(batch);
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let exposure = 0;
    for (const p of state.positions.values()) exposure += Number(p.cost_lamports) / SOL;

    // ---- exits first: they free position slots for fresh entries ----
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const h = held.get(mint);
      if (!c || !h || h.selling || c.complete) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      if (cost <= 0) continue;
      const pnl = closeValue(c, pos.token_amount) / cost - 1;
      if (pnl > h.peakPnl) h.peakPnl = pnl;
      const age = nowAt - h.since;
      const lastTrade = c.tape.length ? c.tape[c.tape.length - 1].t : h.since;
      const f60 = flowOf(c, 60);
      const sell =
        (h.probe && (age >= 540 || pnl >= 0.25 || pnl <= -0.15)) ||
        pnl <= STOP_LOSS ||
        pnl >= TAKE_PROFIT ||
        (h.peakPnl >= TRAIL_ARM && pnl <= h.peakPnl * TRAIL_KEEP) ||
        (f60.net <= -0.5 && pnl < 0.1) ||
        (f60.net <= -0.9 && pnl < 0.45) || // heavy outflow: bank a modest win
        (h.since > 0 && c.creatorDumpAt >= h.since) ||
        (h.entryReserve > 0 && c.reserve < h.entryReserve * 0.6) ||
        nowAt - lastTrade >= STALE_SEC ||
        (age >= SOFT_HOLD_SEC && pnl < SOFT_HOLD_MIN_PNL) ||
        (age >= HARD_HOLD_SEC && pnl < 0.8);
      if (sell && orders.length < caps.max_orders_per_batch) {
        orders.push({
          side: 'sell', mint, token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        h.selling = true;
        free -= tx;
      }
    }

    // ---- add only to winners whose buy flow is still arriving ----
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const h = held.get(mint);
      if (!c || !h || h.selling || c.complete || h.probe || h.adds >= ADDS_MAX) continue;
      if (nowAt - h.lastAddAt < ADD_GAP_SEC || nowAt - h.since < ADD_GAP_SEC) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const pnl = cost > 0 ? closeValue(c, pos.token_amount) / cost - 1 : 0;
      if (pnl < 0.35) continue;
      const f = flowOf(c, FLOW_SEC);
      if (f.net < 0.3 || f.recentNet <= 0) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const wanted = (0.04 + h.adds * 0.02) * brake();
      const add = Math.min(wanted, POSITION_MAX - cost, capSol * 0.95, EXPOSURE_MAX - exposure);
      if (add < 0.02 || orders.length >= caps.max_orders_per_batch) continue;
      const lamports = BigInt(Math.floor(add * SOL));
      if (free < lamports + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: BUY_SLIP_BPS });
      h.adds++;
      h.lastAddAt = nowAt;
      free -= lamports + tx;
      exposure += add;
    }

    // ---- fresh entries, strongest flow first among this batch's coins ----
    // Late in a six-hour window, stop opening new risk once the round-trip
    // guardrail is banked: late entries mostly pay fees for variance, and
    // only a net PnL above zero can win anything.
    const elapsedHours = firstAt > 0 ? (nowAt - firstAt) / 3600 : 0;
    const lateAndBanked = elapsedHours > 5.25 && bankedCoins.size + held.size >= 22;
    let slots = caps.max_open_positions - state.committedPositionCount();
    if (!lateAndBanked && slots > 0 && orders.length < caps.max_orders_per_batch) {
      const tier = urgency();
      const cands: { c: Coin; f: Flow; score: number }[] = [];
      for (const mint of touched) {
        const c = coins.get(mint);
        if (!c || state.positions.has(mint)) continue;
        if (c.complete || c.tried || c.reserve < 1.2 || c.reserve > RESERVE_MAX) continue;
        const f = flowOf(c, FLOW_SEC);
        if (!passes(c, f, tier)) continue;
        // Rank by net flow first, then breadth, then momentum quality:
        // depth of other people's money is the least gameable signal here.
        cands.push({ c, f, score: f.net + f.buyers * 0.12 + Math.min(f.momentum, 1) });
      }
      cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c, f } of cands) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        const capSol = Number(state.maxBuyLamports(c.mint)) / SOL;
        const stake = Math.min(stakeFor(f, tier), capSol * 0.95, EXPOSURE_MAX - exposure);
        if (stake < STAKE_FLOOR) continue; // keep round trips above 0.01 SOL
        const lamports = BigInt(Math.floor(stake * SOL));
        if (free < lamports + tx) continue;
        orders.push({
          side: 'buy', mint: c.mint, quote_lamports: lamports,
          max_slippage_bps: BUY_SLIP_BPS,
        });
        c.tried = true;
        held.set(c.mint, {
          since: nowAt, entryReserve: c.reserve, peakPnl: 0, adds: 0,
          lastAddAt: nowAt, selling: false, probe: tier === 3,
        });
        free -= lamports + tx;
        exposure += stake;
        slots--;
      }
    }
    return orders;
  },
});
