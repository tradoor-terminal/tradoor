/**
 * A scaled ladder of limit orders: N orders evenly spaced from the end
 * nearest the price to the far end, each worth `mult` times the one before,
 * and a stop one step past the far end, then `stopPct` further. The stop
 * closes the whole ladder: its size is every order's coins together.
 *
 * Checked against a recording of the way it is meant to work: 1000 $, ×1.5,
 * 7 orders is 32 171.88 $; at 0.61 % the stop of a buy ladder ending at
 * 40 168 with 358 between orders is 39 567.
 */

export interface LadderSpec {
  buy: boolean;
  /** The order nearest the price, and the farthest one. */
  near: number;
  far: number;
  count: number;
  /** Each order's worth over the one before it. */
  mult: number;
  /** The first (nearest) order's worth, USD. */
  amount: number;
  /** The stop's distance past the step after the far order, as a fraction; null for no stop. */
  stopPct: number | null;
}

export interface Rung {
  price: number;
  /** Coins. */
  size: number;
  usd: number;
}

export interface Ladder {
  buy: boolean;
  rungs: Rung[];
  /** Every order's coins and worth together. */
  size: number;
  usd: number;
  /** The average price if every order fills. */
  avg: number;
  stop: number | null;
  /** What the stop loses once every order has filled, USD, before fees. */
  loss: number;
}

/** How prices and sizes are rounded for the exchange; plain numbers when left out. */
export interface Rounding {
  px(price: number): number;
  /** Down, to the sizes the market takes. */
  sz(size: number): number;
  /** The market's least size: an order smaller than it is sent at it, not rounded to nothing (a ladder's first,
   *  smallest orders on a dear coin: $1000 over 7 at ×1.5 starts at $31, under one 0.001 BTC). */
  least?: number;
}

const PLAIN: Rounding = { px: (p) => p, sz: (s) => s };

/** The orders' worth, nearest first: amount, amount × m, amount × m², … */
export const worths = (amount: number, mult: number, count: number): number[] => Array.from({ length: Math.max(0, count) }, (_, i) => amount * mult ** i);

/** Every order's worth together: amount × (mᴺ − 1)/(m − 1). */
export const totalWorth = (amount: number, mult: number, count: number): number => worths(amount, mult, count).reduce((a, b) => a + b, 0);

export function ladder(spec: LadderSpec, round: Rounding = PLAIN): Ladder {
  const n = Math.max(1, Math.round(spec.count));
  const step = n > 1 ? (spec.far - spec.near) / (n - 1) : 0;
  const rungs: Rung[] = worths(spec.amount, spec.mult, n).map((usd, i) => {
    const price = round.px(spec.near + step * i);
    const size = price > 0 && usd > 0 ? Math.max(round.sz(usd / price), round.least ?? 0) : 0;
    return { price, size, usd: size * price };
  });
  const size = rungs.reduce((a, r) => a + r.size, 0);
  const usd = rungs.reduce((a, r) => a + r.usd, 0);
  const avg = size > 0 ? usd / size : 0;
  // Past the far order by one more step (away from the price), then the stop's own distance further.
  const away = spec.buy ? -1 : 1;
  const beyond = spec.far + (step === 0 ? 0 : Math.abs(step) * away);
  const stop = spec.stopPct === null ? null : round.px(beyond * (1 + away * spec.stopPct));
  const loss = stop === null ? 0 : Math.max(0, (spec.buy ? avg - stop : stop - avg) * size);
  return { buy: spec.buy, rungs, size, usd, avg, stop, loss };
}

/** The ends of a ladder set by distance from the price: the first order `offset` away, the last `last` away. */
export const fromPrice = (ref: number, buy: boolean, offset: number, last: number): { near: number; far: number } => (buy ? { near: ref * (1 - offset), far: ref * (1 - last) } : { near: ref * (1 + offset), far: ref * (1 + last) });

/**
 * The ends of a ladder from two prices clicked on the chart: whichever is
 * nearer the price is the first order. Above the price a sell, below a buy.
 */
export function fromPicks(ref: number, a: number, b: number): { buy: boolean; near: number; far: number } {
  const buy = (a + b) / 2 < ref;
  const [near, far] = Math.abs(a - ref) <= Math.abs(b - ref) ? [a, b] : [b, a];
  return { buy, near, far };
}

/** A ladder's two ends with the one nearer a price moved to it. */
export const nearerTo = (e: [number, number], p: number): [number, number] => (Math.abs(p - e[0]) <= Math.abs(p - e[1]) ? [p, e[1]] : [e[0], p]);

/** The first order's worth that makes the stop lose `risk` USD: the loss grows with the worth, in step. */
export function amountForRisk(spec: Omit<LadderSpec, 'amount'>, risk: number): number {
  if (!(risk > 0) || spec.stopPct === null) return 0;
  const unit = ladder({ ...spec, amount: 1 }).loss;
  return unit > 0 ? risk / unit : 0;
}

/** A taker fee on the stop's fill, USD, at a fraction of its worth. */
export const stopFee = (l: Ladder, rate: number): number => (l.stop === null ? 0 : l.size * l.stop * rate);
