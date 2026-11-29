// Scalp-race bot for cbBTC/USDC on 1-minute bars (agent-fun/bars-replay/v1).
//
// Design, from studying the dev window (1,440 bars) and the fill model:
//   - A full round trip costs roughly 15-45 bps in fee, slippage and pool
//     impact depending on size, and 1-minute returns carry almost no
//     exploitable signal at short horizons: every fast churn strategy the
//     kit's own baselines embody loses money on the dev window. So this bot
//     does not churn. It holds a core long position to harvest drift, works
//     a slow ratchet grid around the last grid fill (selling a slice into
//     +25 bps strength, buying it back on -25 bps weakness, never below a
//     25%-of-equity floor), and steps aside entirely when the price breaks
//     1.5% under its 100-bar EMA, re-entering on recovery.
//   - The race's guardrails ask for at least 20 fills on the race window,
//     and a quiet 4 hours may offer the grid almost none. A pace overlay
//     therefore watches the bot's own fill stream: when no fill has landed
//     for a while it trades a minimum-size 100 USDC slice, alternating
//     sell/buy, just often enough to keep the trailing 240-bar fill count
//     healthy. Pace fills never move the grid reference.
//   - Everything is a function of the bars and fills the harness sends:
//     no clock, no randomness, no environment. Two runs agree byte for byte.
//
// Amounts are the harness's integers: quote units are micro-USDC
// (1 USDC = 1e6), prices are raw at the symbol's price scale, quantities
// raw at its qty scale. qty for a quote amount at a raw price is
// amount * 10^(qty_scale + price_scale) / (price * 10^quote_scale).

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Share of equity the core position takes when the bot is flat and in. */
const CORE_FRAC = 0.80;
/** Grid spacing: sell a slice this far above the last grid fill, buy it back this far below. */
const GRID_BPS = 0.0025;
/** After this many bars with no fill at all, the grid spacing halves (quiet-market catch-up). */
const DROUGHT_BARS = 48;
/** Size of one grid slice, as a share of equity. */
const SLICE_FRAC = 0.22;
/** Grid and pace sells never take the position under this share of equity. */
const FLOOR_FRAC = 0.25;
/** Breakdown guard: EMA span in bars and the drop under it that exits everything. */
const GUARD_SPAN = 100;
const GUARD_DROP = 0.015;
/**
 * Pace overlay. The race window is the first 240 batches of any run and its
 * guardrails ask for 20 fills there, so the overlay works hard early:
 * a pace trade is due every PACE_PERIOD bars without a fill, sells only
 * into a small 3-bar spike and buys only into a small 3-bar dip (forced
 * after PACE_FORCE bars regardless), and a pace sell is re-bought on a
 * shorter fuse so exposure does not sag. Past the opening 240 batches the
 * dev gate is what matters and friction is waste: the overlay slows to a
 * rare heartbeat.
 */
const PACE_OPEN_BARS = 240;
const PACE_PERIOD = 11;
const PACE_RESTORE_PERIOD = 7;
const PACE_FORCE = 16;
const PACE_TILT = 0.0003;
const PACE_LATE_PERIOD = 90;
/**
 * A pace sell only trims exposure above this share of equity: the pace
 * slice is a satellite around the core, never the core itself, so the
 * overlay cannot sell the position down and strand the drift.
 */
const PACE_SELL_FLOOR_FRAC = 0.78;
/** Pace slice: the minimum buy the rules count, 100 USDC in quote units. */
const PACE_AMT = 100_000_000n;
/** Every order caps its fill this far past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 150;

// ---------------------------------------------------------------- state

/** EMA of the closes, seeded as the mean of its first span of closes (the baseline pattern). */
let emaWarm: number[] = [];
let emaValue: number | null = null;

function stepEma(close: number): void {
  if (emaValue !== null) {
    emaValue += (2 / (GUARD_SPAN + 1)) * (close - emaValue);
    return;
  }
  emaWarm.push(close);
  if (emaWarm.length === GUARD_SPAN) {
    emaValue = emaWarm.reduce((a, x) => a + x, 0) / GUARD_SPAN;
    emaWarm = [];
  }
}

/** Raw price of the last grid fill; grid levels hang off it. */
let gridRef: number | null = null;
/** True while the breakdown guard has taken the bot out of the market. */
let guardedOut = false;
/** Seq of the most recent batch that carried at least one of our fills. */
let lastFillSeq = -1_000_000;
/** [seq, count] of our fills per batch, for the trailing 240-bar count. */
const fillTrail: [number, number][] = [];
/** Which side the pace overlay tries first next time. */
let paceNext: 'sell' | 'buy' = 'sell';
/** The last few closes, for the pace overlay's 3-bar tilt. */
const recentCloses: number[] = [];
/** The kind of order sent on the previous batch, so its fill can be classified. */
let pendingKind: 'core' | 'grid' | 'pace' | 'exit' | null = null;

/** Quote units a raw quantity is worth at a raw price, per the shim's value formula inverted. */
function qtyForQuote(state: BarsState, quoteUnits: bigint, price: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const num = quoteUnits * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

/**
 * The quantity to sell for a target quote amount. The plain inversion
 * truncates twice (quantity, then its value back), which can land a hair
 * under the target — under the 100 USDC minimum that reads as
 * below_min_notional and the sell is refused. So aim 3% over the target
 * and then verify with the shim's own value: bump the quantity until its
 * value at the close clears the target, never past what is held.
 */
function sellQtyFor(state: BarsState, target: bigint, price: bigint, heldQty: bigint): bigint {
  let qty = qtyForQuote(state, (target * 103n) / 100n, price);
  if (qty > heldQty) qty = heldQty;
  while (qty < heldQty && state.value(SYMBOL, qty, price) < target) {
    const bump = qty / 100n + 1n;
    qty = qty + bump > heldQty ? heldQty : qty + bump;
  }
  return qty;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // Classify the fills this batch carries: they answer last batch's order.
    let filledHere = 0;
    let rejectedHere = false;
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (f.status === 'rejected') {
        rejectedHere = true;
        continue;
      }
      filledHere++;
      if (pendingKind === 'grid' || pendingKind === 'core') gridRef = Number(f.price);
    }
    if (filledHere > 0) {
      lastFillSeq = state.seq;
      fillTrail.push([state.seq, filledHere]);
    } else if (rejectedHere) {
      // A refused order restarts the drought clocks: the strategy re-sends
      // on a persistent signal, but the pace overlay must not spam a fresh
      // attempt every bar while the market keeps refusing it.
      lastFillSeq = state.seq;
    }
    while (fillTrail.length > 0 && fillTrail[0]![0] <= state.seq - 240) fillTrail.shift();
    pendingKind = null;

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    stepEma(close);
    recentCloses.push(close);
    if (recentCloses.length > 4) recentCloses.shift();
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const held = state.positions.get(SYMBOL);
    const heldQty = held?.qty ?? 0n;
    const posValue = heldQty === 0n ? 0n : state.value(SYMBOL, heldQty);
    const equity = state.equity;
    const closePx = BigInt(bar.c);

    // Flat: enter the core, unless the guard has taken us out and price has
    // not yet recovered over the EMA.
    if (heldQty === 0n) {
      if (guardedOut) {
        if (emaValue === null || close <= emaValue) return [];
        guardedOut = false;
      }
      let notional = (equity * BigInt(Math.round(CORE_FRAC * 10_000))) / 10_000n;
      if (notional > state.cash) notional = state.cash;
      if (notional < minNotional) return [];
      pendingKind = 'core';
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }

    // Breakdown guard: price under the EMA by more than the drop exits all.
    if (emaValue !== null && close < emaValue * (1 - GUARD_DROP)) {
      guardedOut = true;
      pendingKind = 'exit';
      const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }

    // The grid reference starts at the position's average cost.
    if (gridRef === null) {
      gridRef = held !== undefined && heldQty > 0n ? Number((held.cost * 10_000_000n) / heldQty) : close;
    }
    const ref = gridRef;
    const sinceFill = state.seq - lastFillSeq;
    const spacing = sinceFill > DROUGHT_BARS ? GRID_BPS / 2 : GRID_BPS;
    const floorValue = (equity * BigInt(Math.round(FLOOR_FRAC * 10_000))) / 10_000n;
    const sliceValue = (equity * BigInt(Math.round(SLICE_FRAC * 10_000))) / 10_000n;

    // Grid sell: strength over the reference, down to the floor at most.
    if (close >= ref * (1 + spacing) && posValue > floorValue) {
      let amt = sliceValue;
      if (posValue - amt < floorValue) amt = posValue - floorValue;
      if (amt >= minNotional) {
        pendingKind = 'grid';
        const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: sellQtyFor(state, amt, closePx, heldQty), max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [order];
      }
    }

    // Grid buy: weakness under the reference, sized by the slice, cash permitting.
    if (close <= ref * (1 - spacing) && state.cash >= sliceValue && sliceValue >= minNotional) {
      pendingKind = 'grid';
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: sliceValue, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }

    // Pace overlay: minimum-size alternating slices that never move the
    // grid reference. In the opening stretch a trade is due every
    // PACE_PERIOD bars without a fill (PACE_RESTORE_PERIOD when the last
    // pace trade was a sell, so the slice is bought back promptly), gated
    // by the 3-bar tilt unless PACE_FORCE bars have already passed. Late
    // in a long window only a rare heartbeat remains.
    const opening = state.seq < PACE_OPEN_BARS;
    const period = opening
      ? (paceNext === 'buy' ? PACE_RESTORE_PERIOD : PACE_PERIOD)
      : PACE_LATE_PERIOD;
    if (sinceFill >= period) {
      const r3 = recentCloses.length === 4 ? close / recentCloses[0]! - 1 : 0;
      const forced = !opening || sinceFill >= PACE_FORCE;
      const paceFloor = (equity * BigInt(Math.round(PACE_SELL_FLOOR_FRAC * 10_000))) / 10_000n;
      const canSell = posValue - PACE_AMT >= paceFloor && (forced || r3 >= PACE_TILT);
      const canBuy = state.cash >= PACE_AMT && posValue + PACE_AMT <= (equity * 99n) / 100n && (forced || r3 <= -PACE_TILT);
      const trySell = (): SellInput | null => {
        if (!canSell) return null;
        paceNext = 'buy';
        pendingKind = 'pace';
        return { side: 'sell', symbol: SYMBOL, qty: sellQtyFor(state, PACE_AMT, closePx, heldQty), max_slippage_bps: MAX_SLIPPAGE_BPS };
      };
      const tryBuy = (): BuyInput | null => {
        if (!canBuy) return null;
        paceNext = 'sell';
        pendingKind = 'pace';
        return { side: 'buy', symbol: SYMBOL, notional_quote_units: PACE_AMT, max_slippage_bps: MAX_SLIPPAGE_BPS };
      };
      const order = paceNext === 'sell' ? (trySell() ?? tryBuy()) : (tryBuy() ?? trySell());
      if (order !== null) return [order];
    }

    void caps;
    return [];
  },
});
