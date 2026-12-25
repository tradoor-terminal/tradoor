/** What is typed in a price field, read, and prices written: apart from keypad.ts, so it is tested without a page. */
import { decimalsOf, formatPrice, inFull, priceDecimals } from '../lib/format';

export { inFull };

/** As many as a number can be asked for. */
const MOST = 20;

/** Six significant figures, an exponent never: 50199.4, 0.00000000615123. */
export const six = (v: number): string => (v.toPrecision(6).includes('e') ? inFull(Number(v.toPrecision(6))) : v.toPrecision(6));

/** A message with every number in it in full: "Move SATS buy to 6.15e-9" is no price to read. */
export const spelt = (text: string): string => text.replace(/(?<![\w.-])\d+(?:\.\d+)?e-\d{1,2}(?![\w-])/g, (x) => inFull(Number(x)));

/** A price to read: six significant figures at most, and all of them however small it is. Cut at eight decimals, a
 *  coin of 0.00000000615 showed its entry, its mark and its liquidation as 0.00000001 all three. */
export const priceText = (v: number): string => {
  const p = Number(v.toPrecision(6));
  return formatPrice(p, Math.max(priceDecimals(p), Math.min(MOST, decimalsOf(p))));
};

/** The text with the comma just typed, the one before the caret, made a point; null where there is none. */
export function pointed(text: string, caret: number | null): string | null {
  const i = (caret ?? text.length) - 1;
  if (i < 0 || text[i] !== ',') return null;
  // A second point would make it no number at all: the key does nothing.
  const rest = text.slice(0, i) + text.slice(i + 1);
  return rest.includes('.') ? rest : `${text.slice(0, i)}.${text.slice(i + 1)}`;
}

/** Something is written in a price field, but it is no price: never sent as if the field were empty. */
export const unread = (s: string) => s.trim() !== '' && !(Number.isFinite(Number(s)) && Number(s) > 0);
