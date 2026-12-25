/**
 * The sums behind a position's dialogs (PositionDialogs): where a panel stands so all of it is on the screen,
 * and which share of the position its size is.
 */

/** A dialog's width, as trade.css has it: this, or the page's less a margin each side where that is narrower. */
const WIDE = 340;
const MARGIN = 8;

/**
 * How far a panel's right edge (one `max` wide at most) stands from the page's: on the right edge of what opened it, but never so far
 * left that its own left side is off the page (a phone's "Close by…" is not its row's last button).
 */
export function fromRight(opener: number, page: number, max = WIDE): number {
  const wide = Math.min(max, page - 2 * MARGIN);
  return Math.max(MARGIN, Math.min(page - opener, page - MARGIN - wide));
}

/** A share of a position in the coin, at the decimals its exchange takes. */
export const shareOf = (size: number, share: number, dec: number): number => Number((size * share).toFixed(dec));

/**
 * The one share a size typed or picked is. A small position's shares may come to the same size (half of 0.003 and
 * three quarters of it are both 0.002): the one picked, else the nearest; null where it is none of them.
 */
export function litShare(shares: number[], size: number, dec: number, qty: number, picked: number | null): number | null {
  const same = shares.filter((f) => qty > 0 && Math.abs(shareOf(size, f, dec) - qty) < 10 ** -dec / 2);
  if (picked !== null && same.includes(picked)) return picked;
  return same.reduce<number | null>((best, f) => (best === null || Math.abs(size * f - qty) < Math.abs(size * best - qty) ? f : best), null);
}
