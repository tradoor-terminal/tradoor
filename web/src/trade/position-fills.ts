/**
 * The fills a chart marks (`markedFills`), and of those the ones that built a position still open, however long
 * ago: its opening arrow stays while it is held, past the number the others are kept to. Walked back from the newest: the fills since the position was last
 * flat (or the other way) sum to its size, and the one that took it from flat or turned it is the first of them.
 */
import type { Fill } from './protocol';
import { roundTrips } from './round-trips';

/** `fills` newest first, as the venues give them; `size` the position's, short below 0. Their `tid`s. */
export function positionFills(fills: readonly Fill[], coin: string, size: number, most = 200): Set<number> {
  const out = new Set<number>();
  if (!size) return out;
  const long = size > 0, want = Math.abs(size), eps = want * 1e-9;
  // In hedge mode a coin has a long and a short: a fill told as the other side's alone is not this one's.
  const other = long ? /short/i : /long/i, own = long ? /long/i : /short/i;
  let built = 0;
  for (const f of fills) {
    if (f.coin !== coin || (other.test(f.dir) && !own.test(f.dir))) continue;
    out.add(f.tid);
    built += (f.buy === long ? 1 : -1) * f.size;
    // What this fill and the later ones did is all the position: before it, it was flat or the other way.
    if (built >= want - eps || out.size >= most) break;
  }
  return out;
}

/**
 * The fills of one coin its chart marks, of `fills` (newest first): the newest `most`, and the rest of the trade the
 * oldest of them was part of, from its first fill on and as many again at most. So a sell never stands there
 * without the buy it closed. `size`: the position now, signed.
 */
export function markedFills(fills: readonly Fill[], size: number, most = 100): readonly Fill[] {
  if (fills.length <= most) return fills;
  const newest = new Set(fills.slice(0, most));
  const cut = roundTrips(fills, () => size).find((t) => t.fills.some((f) => newest.has(f)) && t.fills.some((f) => !newest.has(f)));
  const rest = (cut?.fills ?? []).filter((f) => !newest.has(f)).slice(0, most);
  return [...newest, ...rest];
}
