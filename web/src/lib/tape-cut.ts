/**
 * Ticks and ranges cut from trades: the rules the seconds worker cuts the live
 * trades by. The server's day of them (lib/tape.ts) is cut by the same rules in
 * Rust (crates/tape-wasm), to the same bars; tape-cut.test.ts holds the two
 * together.
 */

/** `[time, open, high, low, close, volume, buy]` */
export type SecondBar = [number, number, number, number, number, number, number];

export function addTrade(b: SecondBar, price: number, qty: number, buy: boolean): void {
  if (price > b[2]) b[2] = price;
  if (price < b[3]) b[3] = price;
  b[4] = price;
  b[5] += qty;
  if (buy) b[6] += qty;
}

/**
 * One chart's cut: a bar every `count` trades, or (`ranges`) each `count`
 * price steps of `step`. Each bar opens at its first trade's time, a
 * millisecond on from the last bar at least, so no two share a time.
 */
export class Cutter {
  bar: SecondBar | null = null;
  /** The trades in the forming tick bar. */
  trades = 0;
  /** The newest closed bar's time. */
  last = Number.NEGATIVE_INFINITY;
  /** A price in steps written back as steps over this: no float dust. */
  readonly scale: number;

  constructor(
    readonly ranges: boolean,
    readonly count: number,
    readonly step = 0,
  ) {
    this.scale = ranges ? 10 ** Math.max(0, Math.round(-Math.log10(step))) : 1;
  }

  /**
   * One trade; the bar it closed, if it did. A tick bar closes with its last
   * trade. A range bar closes before a trade that would stretch it past its
   * range, and the next opens at that trade: so every bar holds a trade at
   * least, and a jump (a sweep through a thin book) shows as a gap between two
   * bars, not as bars no trade made.
   */
  cut(time: number, price: number, qty: number, buy: boolean): SecondBar | null {
    let closed: SecondBar | null = null;
    if (this.ranges) {
      // Counted in whole steps, so a range is exact however the price is written.
      const at = Math.round(price / this.step);
      const p = at / this.scale;
      const b = this.bar;
      if (b && Math.max(Math.round(b[2] / this.step), at) - Math.min(Math.round(b[3] / this.step), at) > this.count) closed = this.close();
      addTrade(this.open(time, p), p, qty, buy);
    } else {
      addTrade(this.open(time, price), price, qty, buy);
      this.trades += 1;
      if (this.trades >= this.count) {
        this.trades = 0;
        closed = this.close();
      }
    }
    return closed;
  }

  private open(time: number, price: number): SecondBar {
    return (this.bar ??= [Math.max(time, this.last + 1), price, price, price, price, 0, 0]);
  }

  private close(): SecondBar | null {
    const b = this.bar;
    if (b) this.last = b[0];
    this.bar = null;
    return b;
  }
}
