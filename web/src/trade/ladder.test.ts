/// <reference lib="deno.ns" />
import { assert, assertAlmostEquals, assertEquals } from 'jsr:@std/assert@1';
import { amountForRisk, fromPicks, fromPrice, ladder, nearerTo, totalWorth } from './ladder.ts';

Deno.test('the orders grow by the multiplier and add up as the recording shows', () => {
  assertAlmostEquals(totalWorth(1000, 1.5, 7), 32171.875, 1e-6);
  assertAlmostEquals(totalWorth(1000, 1.5, 8), 49257.8125, 1e-6);
  assertAlmostEquals(totalWorth(1000, 1.5, 6), 20781.25, 1e-6);
});

Deno.test('a sell ladder from the price: first and last order where the percentages put them', () => {
  const { near, far } = fromPrice(43750, false, 0.025, 0.0801);
  const l = ladder({ buy: false, near, far, count: 7, mult: 1.5, amount: 1000, stopPct: null });
  assertAlmostEquals(l.rungs[0]!.price, 44843.75, 0.01);
  assertAlmostEquals(l.rungs[6]!.price, 47254.375, 0.01);
  // The smallest order nearest the price, the biggest at the far end.
  assert(l.rungs[0]!.usd < l.rungs[6]!.usd);
  assertEquals(l.stop, null);
});

Deno.test('the average is worth over coins', () => {
  const l = ladder({ buy: false, near: 44835, far: 47245, count: 7, mult: 1.5, amount: 1000, stopPct: null });
  assertAlmostEquals(l.avg, 46607, 2);
});

Deno.test('the stop sits one step past the far order, then its own distance', () => {
  // Buy ladder 42316 … 40168, 358 apart: 40168 − 358 = 39810, − 0.61 % = 39567.
  const l = ladder({ buy: true, near: 42316, far: 40168, count: 7, mult: 1.5, amount: 1000, stopPct: 0.0061 });
  assertAlmostEquals(l.stop!, 39567.2, 0.5);
  // A sell ladder with the 0.2 % stop: 46385 + 340.33 → + 0.2 %.
  const s = ladder({ buy: false, near: 44343, far: 46385, count: 7, mult: 1.5, amount: 1000, stopPct: 0.002 });
  assertAlmostEquals(s.stop!, 46818, 1);
});

Deno.test('the stop loses the whole ladder from its average', () => {
  const l = ladder({ buy: true, near: 42316, far: 40168, count: 7, mult: 1.5, amount: 1000, stopPct: 0.0061 });
  assertAlmostEquals(l.loss, (l.avg - l.stop!) * l.size, 1e-6);
  assert(l.loss > 0);
});

Deno.test('two chart clicks: side from the price, nearer one first', () => {
  assertEquals(fromPicks(43770, 46385, 44343), { buy: false, near: 44343, far: 46385 });
  assertEquals(fromPicks(43770, 41855, 40111), { buy: true, near: 41855, far: 40111 });
});

Deno.test('sized by risk: the stop loses what was risked', () => {
  const spec = { buy: true, near: 42316, far: 40168, count: 7, mult: 1.5, stopPct: 0.0061 };
  const amount = amountForRisk(spec, 250);
  assertAlmostEquals(ladder({ ...spec, amount }).loss, 250, 1e-6);
});

Deno.test('rounding: prices to the tick, sizes down', () => {
  const l = ladder({ buy: true, near: 100.04, far: 90.03, count: 3, mult: 2, amount: 100, stopPct: 0.01 }, { px: (p) => Math.round(p), sz: (s) => Math.floor(s * 100) / 100 });
  assertEquals(l.rungs.map((r) => r.price), [100, 95, 90]);
  assertEquals(l.rungs.map((r) => r.size), [1, 2.1, 4.44]);
});

Deno.test('one order: no step, the stop at its own distance', () => {
  const l = ladder({ buy: false, near: 100, far: 100, count: 1, mult: 1.5, amount: 50, stopPct: 0.02 });
  assertEquals(l.rungs.length, 1);
  assertAlmostEquals(l.stop!, 102, 1e-9);
});

Deno.test('an order under the market’s least size goes at that size, not as nothing', () => {
  const round = { px: (p: number) => Math.round(p * 10) / 10, sz: (s: number) => Math.floor(s * 1000 + 1e-9) / 1000, least: 0.001 };
  const l = ladder({ buy: true, near: 46670, far: 46630, count: 7, mult: 1.5, amount: 1000 / totalWorth(1, 1.5, 7), stopPct: 0.005 }, round);
  assertEquals(l.rungs.length, 7);
  assert(l.rungs.every((r) => r.size >= 0.001), JSON.stringify(l.rungs));
  assertEquals(l.rungs[0]!.size, 0.001);
});

Deno.test('a finger’s tap moves the nearer end of a ladder to it, whichever was clicked first', () => {
  assertEquals(nearerTo([49000, 48000], 49300), [49300, 48000]);
  assertEquals(nearerTo([49000, 48000], 48900), [48900, 48000]);
  assertEquals(nearerTo([49000, 48000], 47000), [49000, 47000]);
  assertEquals(nearerTo([48000, 49000], 49300), [48000, 49300]);
  // On an end already: nothing moves, and the two never meet by a tap on one of them.
  assertEquals(nearerTo([49000, 48000], 48000), [49000, 48000]);
});
