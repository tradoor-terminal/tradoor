/** Money, sizes and prices as the trading panels write them. With amounts hidden (the 👁 in the
 *  Trade and Positions panels), money, sizes and percentages read ★★★; prices stay. */
import { chartPrefs } from './client';
import { priceText } from './price-text';

const HIDDEN = '★★★';
const hidden = () => chartPrefs().hide;

/** One writer for each pair of decimals: `toLocaleString` makes a new one on every call, half the time of drawing a table. */
const writers = new Map<number, Intl.NumberFormat>();
const written = (v: number, least: number, most: number): string => {
  const key = least * 100 + most;
  let w = writers.get(key);
  if (!w) writers.set(key, (w = new Intl.NumberFormat('en-US', { minimumFractionDigits: least, maximumFractionDigits: most })));
  return w.format(v);
};

export const usd = (v: number, signed = false): string => {
  if (hidden()) return HIDDEN;
  const s = written(Math.abs(v), 2, 2);
  return `${v < 0 ? '−' : signed && v > 0 ? '+' : ''}$${s}`;
};

/** A size to the coin's own decimals. */
export const coins = (v: number, decimals: number): string => (hidden() ? HIDDEN : written(Math.abs(v), 0, Math.max(0, decimals)));

/** Six significant figures at most: the exchange's prices have five, a middle of the book one more, and its liquidation prices many. */
export const price = (v: number | null | undefined): string => (v === null || v === undefined || !(v > 0) ? '—' : priceText(v));

export const pct = (v: number, signed = true): string => hidden() ? HIDDEN : `${v < 0 ? '−' : signed && v > 0 ? '+' : ''}${Math.abs(v * 100).toFixed(2)}%`;

export const short = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;
