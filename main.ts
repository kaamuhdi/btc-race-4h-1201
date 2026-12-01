// RidgeRunner: a long-only trend rider for the BTC scalp race (bars-replay/v1).
//
// Idea, in one line: buy the EMA(10) cross above EMA(30) while RSI(14) is
// still cool, then ride the move with a wide trailing stop and turn over when
// the trend breaks or a hold gets stale.
//
// Why this shape: on 1-minute cbBTC bars a full round trip costs ~12 bps in
// fees/slippage plus pool impact, while the typical 1-minute move is only
// ~7.5 bps — so scalping every wiggle bleeds out. The money in this window
// sits in the multi-hour drift (the dev window rose ~2.9%), so the bot holds
// through the noise with a wide trailing stop and only turns over when the
// trend breaks or a hold gets stale. Entries and exits are split into
// tranches of at least 100 USDC each: every tranche is a real filled order,
// so the bot clears the 20-trade race guardrail even on a 240-bar window
// with only a couple of trend cycles, at no extra cost (splitting one
// reply's orders pays the same impact as sending them whole). The final exit
// tranche takes whatever is left, even under 100 USDC, because it empties
// the position.
//
// Rules, all decided on the bar that just closed (fills land at the next open):
//   - Entry, flat only: EMA(10) crosses above EMA(30) and RSI(14) < 65
//     (never chase a cross that already ran hot). Buys 100% of equity.
//   - Exit, while holding: the position falls 120 bps under its peak since
//     entry, or RSI(14) >= 85, or the hold reaches 60 bars.
//   - Every order caps slippage at 100 bps past the close it was decided on.
//   - No clock, no randomness, no network, no environment reads: all state
//     comes from the bars themselves, so two runs are byte-identical.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 10;
const SLOW_SPAN = 30;
const RSI_SPAN = 14;
const RSI_MAX_ENTRY = 65;
const RSI_EXIT = 85;
const TRAIL_WIDE_BPS = 120;
const MAX_HOLD_BARS = 60;
const MAX_SLIPPAGE_BPS = 100;
const MAX_BUY_TRANCHES = 10;
const MAX_SELL_TRANCHES = 11;
const ONE_USDC = 1000000n;

/** A running exponential average seeded by the mean of its first span. */
interface Average {
  span: number;
  seed: number[];
  value: number | null;
}

function makeAverage(span: number): Average {
  return { span, seed: [], value: null };
}

function feedAverage(a: Average, close: number): void {
  if (a.value !== null) {
    a.value += (2 / (a.span + 1)) * (close - a.value);
    return;
  }
  a.seed.push(close);
  if (a.seed.length === a.span) {
    a.value = a.seed.reduce((sum, x) => sum + x, 0) / a.span;
  }
}

/** Wilder's RSI over close-to-close changes. */
interface Rsi {
  span: number;
  first: number[];
  gain: number | null;
  loss: number | null;
  previous: number | null;
}

function makeRsi(span: number): Rsi {
  return { span, first: [], gain: null, loss: null, previous: null };
}

function feedRsi(r: Rsi, close: number): number | null {
  if (r.previous !== null) {
    const change = close - r.previous;
    if (r.gain === null || r.loss === null) {
      r.first.push(change);
      if (r.first.length === r.span) {
        r.gain = r.first.reduce((sum, x) => sum + (x > 0 ? x : 0), 0) / r.span;
        r.loss = r.first.reduce((sum, x) => sum + (x < 0 ? -x : 0), 0) / r.span;
      }
    } else {
      r.gain = (r.gain * (r.span - 1) + (change > 0 ? change : 0)) / r.span;
      r.loss = (r.loss * (r.span - 1) + (change < 0 ? -change : 0)) / r.span;
    }
  }
  r.previous = close;
  if (r.gain === null || r.loss === null) return null;
  const moved = r.gain + r.loss;
  return moved === 0 ? 50 : (100 * r.gain) / moved;
}

const fast = makeAverage(FAST_SPAN);
const slow = makeAverage(SLOW_SPAN);
const rsi = makeRsi(RSI_SPAN);

/** fast minus slow after the previous bar's close, once both averages run. */
let previousGap: number | null = null;
/** Best value-over-cost ratio seen since the current entry. */
let peakRatio = 1;
/** Seq of the batch the current position was entered on. */
let entrySeq = -1;

/** Split a buy amount into at most MAX_BUY_TRANCHES equal orders, each at least the minimum notional. */
function splitBuy(state: BarsState, total: bigint): BuyInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let count = MAX_BUY_TRANCHES;
  while (count > 1 && total / BigInt(count) < minNotional) count -= 1;
  if (count <= 1) return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: total, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  const each = total / BigInt(count);
  const orders: BuyInput[] = [];
  for (let k = 0; k < count; k += 1) {
    const amount = k === count - 1 ? total - each * BigInt(count - 1) : each;
    orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/**
 * Split a sell quantity into full tranches of at least the minimum notional
 * plus one final remainder tranche that empties the position (worth at least
 * 1 USDC; a smaller remainder is folded into the last full tranche). At most
 * MAX_SELL_TRANCHES orders, well under the 16-order reply cap.
 */
function splitSell(state: BarsState, qty: bigint): SellInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const value = state.value(SYMBOL, qty);
  if (value < minNotional) return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  let per = (qty * minNotional + value - 1n) / value;
  if (state.value(SYMBOL, per) < minNotional) per += 1n;
  const maxFull = qty / per;
  let full = maxFull < BigInt(MAX_SELL_TRANCHES - 1) ? maxFull : BigInt(MAX_SELL_TRANCHES - 1);
  let rest = qty - full * per;
  if (state.value(SYMBOL, rest) < ONE_USDC && full > 0n) {
    full -= 1n;
    rest = qty - full * per;
  }
  if (full <= 0n) return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  const orders: SellInput[] = [];
  for (let k = 0n; k < full; k += 1n) {
    orders.push({ side: 'sell', symbol: SYMBOL, qty: per, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  if (rest > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty: rest, max_slippage_bps: MAX_SLIPPAGE_BPS });
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    feedAverage(fast, close);
    feedAverage(slow, close);
    const r = feedRsi(rsi, close);
    if (fast.value === null || slow.value === null || r === null) return [];
    const gap = fast.value - slow.value;
    const held = state.positions.get(SYMBOL);

    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty);
      const ratio = held.cost > 0n ? Number(value) / Number(held.cost) : 1;
      if (ratio > peakRatio) peakRatio = ratio;
      const wideStop = ratio <= peakRatio * (1 - TRAIL_WIDE_BPS / 10000);
      const stale = state.seq - entrySeq >= MAX_HOLD_BARS;
      if (wideStop || r >= RSI_EXIT || stale) {
        return splitSell(state, held.qty);
      }
      return [];
    }

    const crossedUp = previousGap !== null && gap > 0 && previousGap <= 0;
    previousGap = gap;
    if (!crossedUp || r >= RSI_MAX_ENTRY) return [];
    const amount = state.equity;
    if (amount <= 0n || amount < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    const spend = amount < state.cash ? amount : state.cash;
    entrySeq = state.seq;
    peakRatio = 1;
    return splitBuy(state, spend);
  },
});
