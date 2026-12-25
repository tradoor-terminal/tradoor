import { assertEquals } from 'jsr:@std/assert';
import { markedFills, positionFills } from './position-fills.ts';
import type { Fill } from './protocol.ts';

let n = 0;
const f = (buy: boolean, size: number, dir = '', coin = 'BTC'): Fill =>
  ({ coin, price: 100, size, buy, time: 0, dir, pnl: 0, fee: 0, oid: 0, tid: ++n }) as Fill;
const tids = (s: Set<number>) => [...s];

Deno.test('a short opened days ago keeps its opening fill, and nothing from before it', () => {
  n = 0;
  // Newest first: added to, opened, then an older long closed before it.
  const fills = [f(false, 0.0018), f(false, 0.002), f(false, 1), f(true, 1)];
  assertEquals(tids(positionFills(fills, 'BTC', -0.0038)), [1, 2]);
});

Deno.test('a partial close and the fills before it back to flat', () => {
  n = 0;
  const fills = [f(true, 1), f(false, 3), f(false, 2)]; // short 2, short 3 more, bought 1 back: short 4
  assertEquals(tids(positionFills(fills, 'BTC', -4)), [1, 2, 3]);
});

Deno.test('a fill that turned the position is where it starts', () => {
  n = 0;
  const fills = [f(true, 1), f(true, 3), f(false, 2)]; // short 2, bought 3 (long 1), bought 1: long 2
  assertEquals(tids(positionFills(fills, 'BTC', 2)), [1, 2]);
});

Deno.test('hedge mode: the other side and other coins are not this position', () => {
  n = 0;
  const fills = [f(true, 5, 'Open Long'), f(false, 1, 'Open Short', 'ETH'), f(false, 2, 'Open Short'), f(true, 9, 'Open Long')];
  assertEquals(tids(positionFills(fills, 'BTC', -2)), [3]);
  assertEquals(tids(positionFills(fills, 'BTC', 5)), [1]);
});

Deno.test('no position, no fills; history that runs out keeps what there is', () => {
  n = 0;
  assertEquals(positionFills([f(true, 1)], 'BTC', 0).size, 0);
  n = 0;
  assertEquals(tids(positionFills([f(true, 1)], 'BTC', 3)), [1]);
});

/** `list` oldest first, a second apart, given newest first as the venues do. */
const newest = (list: Fill[]) => list.map((x, i) => ({ ...x, time: i })).reverse();

Deno.test('a chart marks a buy and the sells that closed it, however old, and never the sells alone', () => {
  n = 0;
  // Bought twice, sold twice: a day later the buys were gone from the chart and the sells were not.
  const fills = newest([f(true, 0.0021), f(true, 0.0021), f(false, 0.0021), f(false, 0.0021)]);
  assertEquals(markedFills(fills, 0).length, 4);
  // Past the number kept, the trade cut through stays whole, and the one before it goes.
  assertEquals(markedFills(newest([f(true, 1), f(false, 1), ...fills.toReversed()]), 0, 2).length, 4);
  // Cut between two trades: nothing more.
  assertEquals(markedFills(newest([f(true, 1), f(false, 1), f(true, 1), f(false, 1)]), 0, 2).length, 2);
});

Deno.test('a trade of very many fills has its first ones marked, and no more than as many again', () => {
  n = 0;
  const fills = newest([...Array.from({ length: 500 }, () => f(true, 1)), ...Array.from({ length: 500 }, () => f(false, 1))]);
  const marked = markedFills(fills, 0, 100);
  assertEquals([marked.length, marked.filter((x) => x.buy).length], [200, 100]);
  assertEquals(marked.some((x) => x.time === 0), true);
});
