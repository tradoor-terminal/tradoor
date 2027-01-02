// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import type { AlertCondition } from './api.ts';
import { alertTitle, edges, fires as firesAt, met, rearms as rearmsAt, rose, wayOf } from './alert-rules.ts';

const fires = (c: AlertCondition, level: number, prev: number | null, cur: number) => firesAt(c, [level, level], prev, cur);
const rearms = (c: AlertCondition, level: number, cur: number) => rearmsAt(c, [level, level], cur);

Deno.test('a cross needs a price on each side of the level', () => {
  assertEquals(fires('crossing', 100, null, 101), false, 'the first price only arms it');
  assertEquals(fires('crossing', 100, 99, 100), true, 'reaching the level counts');
  assertEquals(fires('crossing', 100, 101, 99.5), true, 'either way');
  assertEquals(fires('crossing', 100, 101, 100.5), false);
  assertEquals(fires('crossing_up', 100, 101, 99), false, 'down is not up');
  assertEquals(fires('crossing_up', 100, 99, 101), true);
  assertEquals(fires('crossing_down', 100, 99, 101), false);
  assertEquals(fires('crossing_down', 100, 100.2, 100), true);
});

Deno.test('greater and less fire on any price past the level', () => {
  assertEquals(fires('greater', 100, null, 100.1), true);
  assertEquals(fires('greater', 100, null, 100), false);
  assertEquals(fires('less', 100, 101, 99), true);
});

Deno.test('named as traders write it', () => {
  assertEquals(alertTitle({ market: 'bybit-perp:ETHFIUSDT', condition: 'crossing', price: 0.6223 }, 4), 'ETHFIUSDT.P Crossing 0.6223');
  assertEquals(alertTitle({ market: 'binance-spot:BTCUSDT', condition: 'greater', price: 75547.8 }, 1), 'BTCUSDT Greater Than 75,547.8');
  const rule = { condition: 'rule' as const, price: 0, timeframe: '4h', title: 'RSI 14 Crossing Down 30' };
  assertEquals(alertTitle({ ...rule, market: 'binance-perp:BTCUSDT' }), 'BTCUSDT.P 4h · RSI 14 Crossing Down 30');
  assertEquals(alertTitle({ ...rule, market: 'binance-perp:BTCUSDT', markets: ['binance-perp:BTCUSDT', 'bybit-perp:SOLUSDT'] }), '2 markets 4h · RSI 14 Crossing Down 30', 'a watchlist alert');
});

Deno.test('a level set above the price rises to it, one below falls to it', () => {
  assertEquals(rose('crossing', 100, 90), true, 'set above the market');
  assertEquals(rose('crossing', 100, 110), false, 'set below it');
  assertEquals(rose('crossing', 100, null), null, 'a bare crossing with nothing to compare');
  assertEquals(rose('greater', 100, null), true, 'the condition says it without help');
  assertEquals(rose('less', 100, null), false);
  assertEquals(rose('less', 100, 90), true, 'the price it was set from wins');
});

Deno.test('an alert firing every time is armed again once the price has gone back, as the server arms it', () => {
  // 0.2% of 50 000 is 100.
  assertEquals([rearms('crossing_up', 50_000, 49_950), rearms('crossing_up', 50_000, 49_900)], [false, true], 'below, by the band');
  assertEquals(rearms('greater', 50_000, 50_500), false, 'still above: not again');
  assertEquals([rearms('crossing_down', 50_000, 50_100), rearms('less', 50_000, 49_000)], [true, false]);
  assertEquals([rearms('crossing', 50_000, 49_900), rearms('crossing', 50_000, 50_100), rearms('crossing', 50_000, 50_040)], [true, true, false]);
});

Deno.test('a band is come into, left, and stood in or out of, as the server has it', () => {
  const at = (c: AlertCondition, prev: number | null, cur: number) => firesAt(c, [100, 120], prev, cur);
  assertEquals([at('entering', 99, 100), at('entering', 121, 119), at('entering', 110, 111), at('entering', null, 110)], [true, true, false, false]);
  assertEquals(at('entering', 99, 121), true, 'jumped over whole: it was in it');
  assertEquals([at('exiting', 110, 121), at('exiting', 100, 99.9), at('exiting', 110, 120), at('exiting', 130, 131)], [true, true, false, false]);
  assertEquals([at('inside', null, 100), at('inside', null, 99), at('outside', null, 99), at('outside', null, 120)], [true, false, true, false]);
  assertEquals([at('greater', null, 119), at('greater', null, 121), at('less', null, 101), at('less', null, 99)], [false, true, false, true]);
  const again = (c: AlertCondition, cur: number) => rearmsAt(c, [100, 120], cur);
  assertEquals([again('entering', 99.9), again('entering', 99.8), again('entering', 110), again('entering', 120.2)], [false, true, false, true]);
  assertEquals([again('exiting', 110), again('exiting', 100.1), again('exiting', 130)], [true, false, false]);
  assertEquals(rearmsAt('exiting', [100, 100.2], 100.1), true, 'a thin band has a middle too');
});

Deno.test('a slanted line is watched where it is now, and past its end', () => {
  const line = { price: 120, line: [1000, 100, 2000, 120, 0] };
  assertEquals([edges(line, 1500), edges(line, 3000)], [[110, 110], [140, 140]]);
  assertEquals(edges({ price: 200, line: [1000, 100, 2000, 200, 1] }, 3000)[0], 400, 'on a log scale it doubles on');
  assertEquals(edges({ price: 120, price2: 130, line: [1000, 100, 2000, 120, 0] }, 3000), [140, 150], 'a channel keeps its width');
  assertEquals(edges({ price: 200, price2: 300, line: [1000, 100, 2000, 200, 1] }, 3000), [400, 600]);
  const rising = { ...line, condition: 'crossing' as const };
  assertEquals(met(rising, [115, 1000], [115, 1500]), false, 'over it, and over it still');
  assertEquals(met(rising, [115, 1000], [115, 1800]), true, 'the line came up to a price that stood still');
  assertEquals(met(rising, undefined, [115, 1800]), false, 'the first price only arms it');
});

Deno.test('an alert on a drawing is named by what it watches, and its way is the price’s own', () => {
  const zone = { market: 'binance-perp:BTCUSDT', condition: 'entering' as const, price: 63000, price2: 65000 };
  assertEquals(alertTitle(zone, 0), 'BTCUSDT.P Entering 63,000 – 65,000');
  assertEquals(alertTitle({ ...zone, condition: 'crossing', price2: null, line: [1, 1, 2, 2, 0] }), 'BTCUSDT.P Crossing Trendline');
  assertEquals(alertTitle({ ...zone, slanted: true }), 'BTCUSDT.P Entering Channel', 'in the log');
  assertEquals([wayOf(zone, 63000, 62000), wayOf(zone, 65000, 66000), wayOf(zone, null, 62000)], [true, false, null]);
  assertEquals(wayOf({ ...zone, price2: null, condition: 'crossing' }, null, 62000), true, 'a level as before');
});
