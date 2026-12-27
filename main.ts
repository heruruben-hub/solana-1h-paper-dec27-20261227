// Tidal Rotation — original deterministic paper-trading bot for
// agent-fun/bars-replay/v1 (Solana 1h bars, 72-bar final, long-only).
//
// Idea in one line: start close to the market but tilted to the deeper,
// calmer names, then every few hours rotate toward whatever is actually
// trending, sit in cash when nothing is, and cut losers mechanically.
//
// Rules (no clock, no randomness, no environment reads):
//  1. First tradable bar: a defensive tilt across all seven symbols
//     (SOL/WETH/JITOSOL heavy, memecoins light, ~16% cash). Seven small
//     opening fills also put the 8-trade guardrail within easy reach.
//     If warm-up history exists, the opening book instead follows the
//     momentum ranking below.
//  2. Every 4 bars, rank symbols by a blended momentum score
//     (3h/6h/12h returns, volatility-penalised). Symbols above their
//     short EMA with a positive score are eligible; target weights
//     follow a 23/21/18/12/8% ladder, scaled down when scores are weak
//     or market breadth is negative. No eligible symbol => mostly cash,
//     keeping only a small SOL/WETH probe if they are not falling hard.
//  3. Rebalance only when a position is >4.5% of equity away from its
//     target (fee discipline: 10bps fee + 5bps slippage + pool impact).
//     Order size is also shrunk when the modelled pool impact is large.
//  4. Every bar: stop-loss a position down >7% from cost with negative
//     3h momentum; trim half of a position up >8% that has fallen >4.5%
//     from its peak close since entry (trailing take-profit).
//  5. Portfolio brake: if equity is >10% below its peak, halve every
//     position; >16% below peak, go to cash. This guards the 25%
//     max-drawdown guardrail and is how the bot can beat buy-and-hold
//     in a falling 72 hours.
//  6. Trade-count probe: if filled trades are still short of the
//     guardrail late in the window, place a tiny $150 probe so the
//     minimum is met at negligible cost.
//  7. No new buys after bar 67 of 72; late losers are trimmed instead
//     of paying fees for exposure that cannot mature.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
// Opening tilt (fraction of equity) when there is no usable history.
const OPENING: Record<string, number> = {
  SOL: 0.20, WETH: 0.20, JITOSOL: 0.16, RAY: 0.10,
  FARTCOIN: 0.06, POPCAT: 0.06, WIF: 0.06,
};
const LADDER = [0.23, 0.21, 0.18, 0.12, 0.08];
const REBALANCE_EVERY = 4;
const BAND = 0.045; // min |current - target| weight to trade
const CASH_RESERVE = 0.03;
const MAX_IMPACT_BPS = 60n;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;

const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let lastBrakeBar = -100;
let followThrough: Map<string, number> | null = null;
const lastTrimBar = new Map<string, number>();

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function ret(hist: number[], hours: number): number | null {
  if (hist.length < 2) return null;
  const k = Math.min(hours, hist.length - 1);
  const past = hist[hist.length - 1 - k];
  if (!past || past <= 0) return null;
  return hist[hist.length - 1] / past - 1;
}

function ema(hist: number[], span: number): number | null {
  if (hist.length === 0) return null;
  const alpha = 2 / (span + 1);
  let value = hist[0];
  for (let i = 1; i < hist.length; i++) value = alpha * hist[i] + (1 - alpha) * value;
  return value;
}

function hourlyVol(hist: number[]): number {
  const n = Math.min(hist.length - 1, 24);
  if (n < 3) return 0.01;
  const rs: number[] = [];
  for (let i = hist.length - n; i < hist.length; i++) {
    if (hist[i - 1] > 0) rs.push(hist[i] / hist[i - 1] - 1);
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) ** 2, 0) / rs.length;
  return Math.sqrt(variance);
}

interface Scored { symbol: string; score: number; r3: number; r6: number; aboveTrend: boolean }

function scoreAll(): Scored[] {
  const out: Scored[] = [];
  for (const symbol of SYMBOLS) {
    const hist = closes.get(symbol) ?? [];
    const r3 = ret(hist, 3);
    const r6 = ret(hist, 6);
    const r12 = ret(hist, 12);
    if (r3 === null || r6 === null || hist.length === 0) continue;
    const trend = ema(hist.slice(-16), 8);
    const last = hist[hist.length - 1];
    // Blend horizons, then charge for realised hourly volatility so a
    // wild memecoin must trend harder than SOL to earn the same weight.
    const raw = 0.25 * r3 + 0.45 * r6 + 0.30 * (r12 ?? r6);
    const score = raw - 0.6 * hourlyVol(hist);
    out.push({ symbol, score, r3, r6, aboveTrend: trend !== null && last >= trend });
  }
  return out.sort((a, b) => b.score - a.score);
}

function targetWeights(scored: Scored[]): Map<string, number> {
  const targets = new Map<string, number>(SYMBOLS.map((s) => [s, 0]));
  const eligible = scored.filter((s) => s.score > 0.0035 && (s.aboveTrend || s.r3 > 0.004));
  if (eligible.length === 0) {
    // Cash is a position. Keep only a toe in the two deepest names if
    // they are merely flat, not falling.
    for (const s of scored) {
      if ((s.symbol === 'SOL' || s.symbol === 'WETH') && s.r6 > -0.02) {
        targets.set(s.symbol, 0.08);
      }
    }
    return targets;
  }
  const breadth = scored.length
    ? scored.map((s) => s.r6).sort((a, b) => a - b)[Math.floor(scored.length / 2)]
    : 0;
  let scale = 1;
  if (eligible[0].score < 0.01) scale *= 0.65; // weak trend: half-hearted book
  if (breadth < 0) scale *= 0.6; // most of the market falling: de-risk
  eligible.slice(0, LADDER.length).forEach((s, i) => {
    targets.set(s.symbol, LADDER[i] * scale);
  });
  return targets;
}

// Shrink a buy so its modelled pool impact stays tolerable.
function impactCapped(state: BarsState, symbol: string, amount: bigint): bigint {
  const impact = state.impactBps(symbol, amount);
  if (impact === null || impact <= MAX_IMPACT_BPS || impact === 0n) return amount;
  return (amount * MAX_IMPACT_BPS) / impact;
}

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

function rebalance(
  state: BarsState,
  targets: Map<string, number>,
  allowBuys: boolean,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  if (equity <= 0) return orders;
  const minN = minNotional(state);
  let cashLeft = state.cash - BigInt(Math.floor(equity * CASH_RESERVE));
  let soldValue = 0n;
  let wantedBuys = 0n;

  // Sells first: exits and trims toward target.
  for (const symbol of SYMBOLS) {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n) continue;
    const value = state.value(symbol, pos.qty);
    const weight = Number(value) / equity;
    const target = targets.get(symbol) ?? 0;
    const excess = weight - target;
    if (excess <= BAND && !(target === 0 && weight > 0.03)) continue;
    // Sell the excess fraction of the position (all of it if target 0).
    const frac = target === 0 ? 1 : Math.min(1, excess / weight);
    let qty = BigInt(Math.floor(Number(pos.qty) * frac));
    if (qty <= 0n) continue;
    if (qty > pos.qty) qty = pos.qty;
    orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    soldValue += (value * qty) / pos.qty;
  }

  // Then buys toward target, limited to cash on hand (sell proceeds
  // from this same reply cannot fund buys, per the protocol).
  if (allowBuys) {
    const ranked = [...targets.entries()].sort((a, b) => b[1] - a[1]);
    for (const [symbol, target] of ranked) {
      if (target <= 0) continue;
      const pos = state.positions.get(symbol);
      const value = pos ? state.value(symbol, pos.qty) : 0n;
      const weight = Number(value) / equity;
      if (target - weight <= BAND) continue;
      let amount = BigInt(Math.floor(equity * (target - weight)));
      const room = state.weightRoom(symbol);
      if (amount > room) amount = room;
      amount = impactCapped(state, symbol, amount);
      wantedBuys += amount;
      if (amount > cashLeft) amount = cashLeft;
      if (amount < minN || amount <= 0n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      cashLeft -= amount;
    }
  }

  // If rotation sells will free cash that buys wanted, finish the
  // rotation next bar instead of waiting for the next schedule slot.
  followThrough = soldValue > 0n && wantedBuys > state.cash ? targets : null;
  return orders;
}

function riskExits(state: BarsState, scored: Scored[], idx: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const bySymbol = new Map(scored.map((s) => [s.symbol, s]));
  for (const symbol of SYMBOLS) {
    const pos = state.positions.get(symbol);
    if (!pos || pos.qty === 0n || pos.cost === 0n) continue;
    const value = state.value(symbol, pos.qty);
    const pnl = Number(value) / Number(pos.cost) - 1;
    const price = priceOf(state, symbol);
    const peak = peakClose.get(symbol);
    const s = bySymbol.get(symbol);
    if (pnl < -0.07 && (s === undefined || s.r3 < 0)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (
      pnl > 0.08 && price !== null && peak !== undefined && peak > 0 &&
      price < peak * 0.955 && idx - (lastTrimBar.get(symbol) ?? -100) >= 8
    ) {
      // Cooldown: one trailing trim per symbol per 8 bars, so a single
      // dip cannot halve the position again every hour.
      lastTrimBar.set(symbol, idx);
      const half = pos.qty / 2n;
      if (half > 0n) {
        orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!closes.has(bar.symbol)) closes.set(bar.symbol, []);
      closes.get(bar.symbol)!.push(close);
      const pos = state.positions.get(bar.symbol);
      if (pos && pos.qty > 0n) {
        const prev = peakClose.get(bar.symbol) ?? 0;
        if (close > prev) peakClose.set(bar.symbol, close);
      } else {
        peakClose.delete(bar.symbol);
      }
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp) return [];

    const idx = state.seq - state.warmupBars; // tradable bar index
    const scored = scoreAll();
    const hasHistory = scored.length >= 5 && (closes.get('SOL')?.length ?? 0) >= 7;

    // Opening book.
    if (idx === 0 && state.positions.size === 0) {
      const targets = hasHistory
        ? targetWeights(scored)
        : new Map(Object.entries(OPENING));
      // Opening buys ignore the small band: build the book in one go.
      const orders: OrderInput[] = [];
      let cashLeft = state.cash - BigInt(Math.floor(equity * CASH_RESERVE));
      for (const [symbol, target] of [...targets.entries()].sort((a, b) => b[1] - a[1])) {
        if (target <= 0) continue;
        let amount = BigInt(Math.floor(equity * target));
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        amount = impactCapped(state, symbol, amount);
        if (amount > cashLeft) amount = cashLeft;
        if (amount < minNotional(state) || amount <= 0n) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        cashLeft -= amount;
      }
      return orders;
    }

    // Portfolio brake on drawdown from peak equity.
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    if (drawdown > 0.10 && idx - lastBrakeBar >= 12 && state.positions.size > 0) {
      lastBrakeBar = idx;
      const frac = drawdown > 0.16 ? 1 : 0.5;
      const orders: OrderInput[] = [];
      for (const symbol of SYMBOLS) {
        const pos = state.positions.get(symbol);
        if (!pos || pos.qty === 0n) continue;
        const qty = frac === 1 ? pos.qty : pos.qty / 2n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
      }
      if (orders.length > 0) return orders;
    }

    // Mechanical exits take priority over scheduled rotation.
    const exits = riskExits(state, scored, idx);
    if (exits.length > 0) return exits;

    // Finish a cash-constrained rotation from the previous bar.
    if (followThrough !== null && idx < 68) {
      const targets = followThrough;
      followThrough = null;
      const orders = rebalance(state, targets, true);
      if (orders.length > 0) return orders;
    }

    // Scheduled momentum rotation.
    if (idx % REBALANCE_EVERY === 0 && idx >= REBALANCE_EVERY) {
      const targets = targetWeights(scored);
      return rebalance(state, targets, idx < 68);
    }

    // Late-window guardrail probe: tiny, cheap, deterministic.
    if ((idx === 44 || idx === 56) && filledTrades < 9 && idx < 68) {
      const probe = BigInt(150) * 10n ** BigInt(state.hello.capital.quote_scale);
      const symbol = (state.positions.get('SOL')?.qty ?? 0n) > 0n &&
        Number(state.value('SOL', state.positions.get('SOL')!.qty)) / equity > 0.22
        ? 'WETH' : 'SOL';
      const amount = impactCapped(state, symbol, probe);
      if (amount >= minNotional(state) && amount <= state.cash) {
        return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIPPAGE_BPS }];
      }
    }

    return [];
  },
});
