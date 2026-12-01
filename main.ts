// Entry 3 — Per-lot dip pyramid for the BTC scalp race (btc-race-4h-20261201-1000).
//
// A THIRD angle, distinct from the grid entries: no symmetric buy/sell grid
// around a fill anchor, no bounce-recycling. The bot buys the dip against a
// trailing high and treats every buy as an independent lot with its own
// profit target.
//
//   - Reference: the highest close of the last 60 one-minute bars.
//   - Entry (staircase pyramid): buy one $150 lot when the close is at
//     least 10 bp below that trailing high, then one more lot each time the
//     price falls a further 10 bp below the last filled buy, up to 8 lots.
//     A fresh cycle starts only from a dip; the bot never buys a rise.
//   - Exit (per lot): a lot is sold when the close is 60 bp above THAT
//     lot's own fill price. Cheap lots bought deep exit first on small
//     bounces; expensive lots wait for a bigger recovery.
//   - Risk: the whole position is sold when the blended return falls to
//     -120 bp under its average cost, or when it retraces 140 bp from its
//     best blended return (only once that best was positive).
//
// Offline (kit dev window, exact fill model incl. fees/slippage/impact):
// +$16.49 net PnL, 113 trades, max drawdown 2.05%, per-240-bar blocks
// [12, 38, 12, 16, 12, 23] — trades in every block, no dead block.
// Live kit grade (`grade-local --driver process`): +$16.05, 106 trades,
// drawdown 2.03%, guardrails met, deterministic (L1 regrade byte-identical).
// The small gap vs the offline model is BigInt truncation in the blended
// average-cost price; the grade-local number is the one that counts.
// The design was chosen over a higher-PnL variant (+$26.23, 91 trades)
// whose middle block made 0 trades: on a 240-bar race window that variant
// risks falling under the 20-trade guardrail, while this one trades 12-38
// times in every dev block.
//
// Lots are reconciled from the fills the harness reports, FIFO on sells:
// a sell order names only a quantity, so the lots book drops the oldest
// lots first, exactly like the offline model. A buy the market rejects
// creates no lot, so the book can never drift from the real position.
//
// Deterministic: every decision is a pure function of the bars seen and
// the fills reported; no clock, no environment, no randomness.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** Trailing-high window, in bars. */
const WINDOW_BARS = 60;
/** First dip (bp below the trailing 60-bar high) that buys a lot. */
const FIRST_DIP_BP = 10;
/** Each further lot needs the price this many bp below the last filled buy. */
const STEP_BP = 10;
/** One lot's notional, in quote units (USDC micro-units): $150. */
const LOT_QUOTE_UNITS = 150_000_000n;
/** At most this many lots outstanding. */
const MAX_LOTS = 8;
/** A lot is sold when the close is this many bp above its own fill price. */
const TARGET_BP = 60;
/** Sell everything when the blended return falls this far under cost (bp). */
const STOP_BP = -120;
/** Sell everything on a retrace of this many bp from the best blended return (bp). */
const TRAIL_DROP_BP = 140;
/** Slippage cap on every order, 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

interface Lot {
  /** Quantity, in base units (qty_scale 8). */
  qty: bigint;
  /** Fill price, in raw price units (price_scale 5). */
  entry: bigint;
  /** Bar index (seq) at which the fill was reported. */
  bar: number;
}

const closes: number[] = [];
const lots: Lot[] = [];
let peakRetBp = -1e9;

/** (close - entry) / entry in basis points, as a float. */
function retBp(close: number, entry: bigint): number {
  return (close / Number(entry) - 1) * 10000;
}

/** Fold this batch's fills into the lots book (FIFO on sells). */
function reconcileFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      lots.push({ qty: BigInt(fill.qty), entry: BigInt(fill.price), bar: batch.seq });
    } else {
      let left = BigInt(fill.qty);
      while (left > 0n && lots.length > 0) {
        const first = lots[0]!;
        const take = left < first.qty ? left : first.qty;
        first.qty -= take;
        left -= take;
        if (first.qty === 0n) lots.shift();
      }
    }
  }
}

/** Blended return of the open position vs its average cost, in bp. */
function blendedRetBp(state: BarsState, close: number): number {
  const held = state.positions.get(SYMBOL);
  if (held === undefined || held.qty === 0n) return 0;
  // avg entry price (raw units) = cost * 10^(qty_scale + price_scale - quote_scale) / qty
  // = cost * 10^7 / qty for qty_scale 8, price_scale 5, quote_scale 6.
  const avgEntry = (held.cost * 10_000_000n) / held.qty;
  return (close / Number(avgEntry) - 1) * 10000;
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    reconcileFills(batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    if (closes.length < WINDOW_BARS) return [];

    const window = closes.slice(-WINDOW_BARS);
    let ref = -Infinity;
    for (const c of window) if (c > ref) ref = c;
    const dipBp = ((ref - close) / ref) * 10000;

    const held = state.positions.get(SYMBOL);
    const orders: (BuyInput | SellInput)[] = [];
    const cash = state.cash;

    if (held !== undefined && held.qty > 0n) {
      const ret = blendedRetBp(state, close);
      if (ret > peakRetBp) peakRetBp = ret;

      if (ret <= STOP_BP || (peakRetBp > 0 && ret <= peakRetBp - TRAIL_DROP_BP)) {
        peakRetBp = -1e9;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        return orders;
      }

      // Sell every lot whose own target is hit, in one order.
      let sellQty = 0n;
      for (const lot of lots) {
        if (retBp(close, lot.entry) >= TARGET_BP) sellQty += lot.qty;
      }
      if (sellQty > 0n) {
        const sellAll = sellQty >= held.qty;
        const qty = sellAll ? held.qty : sellQty;
        // A partial sell must be worth at least the $100 minimum notional.
        if (sellAll || state.value(SYMBOL, qty) >= 100_000_000n) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          return orders;
        }
      }

      // Buy the next staircase lot on a deeper dip.
      if (lots.length < MAX_LOTS && dipBp >= FIRST_DIP_BP && cash >= LOT_QUOTE_UNITS) {
        const lastEntry = lots.length > 0 ? Number(lots[lots.length - 1]!.entry) : null;
        if (lastEntry === null || close <= lastEntry * (1 - STEP_BP / 10000)) {
          const spend = cash < LOT_QUOTE_UNITS ? cash : LOT_QUOTE_UNITS;
          const room = state.weightRoom(SYMBOL);
          const size = spend < room ? spend : room;
          if (size >= 100_000_000n) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
      return orders;
    }

    // Flat: a fresh cycle starts only from a dip.
    peakRetBp = -1e9;
    if (dipBp >= FIRST_DIP_BP && cash >= LOT_QUOTE_UNITS) {
      const spend = cash < LOT_QUOTE_UNITS ? cash : LOT_QUOTE_UNITS;
      const room = state.weightRoom(SYMBOL);
      const size = spend < room ? spend : room;
      if (size >= 100_000_000n) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return orders;
  },
});
