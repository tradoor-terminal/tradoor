import { assertAlmostEquals, assertEquals } from 'jsr:@std/assert';
import { fillNames, moveOf, roundTrips } from './round-trips.ts';
import type { Fill } from './protocol.ts';

let tid = 0;
const fill = (time: number, buy: boolean, size: number, price: number, pnl = 0, coin = 'BTC'): Fill => ({ coin, price, size, buy, time, dir: '', pnl, fee: 0.1, oid: tid, tid: ++tid, crossed: true });

Deno.test('an open and a close are one trade, its entry and exit their prices', () => {
  const t = roundTrips([fill(1, true, 0.01, 100), fill(5, false, 0.01, 110, 0.1)], () => 0);
  assertEquals(t.length, 1);
  assertEquals([t[0].long, t[0].size, t[0].entry, t[0].exit, t[0].opened, t[0].closed], [true, 0.01, 100, 110, 1, 5]);
  assertAlmostEquals(t[0].pnl, 0.1);
  assertAlmostEquals(t[0].fee, 0.2);
});

Deno.test('a trade built up and taken off in parts is still one trade', () => {
  const t = roundTrips([fill(1, false, 1, 10), fill(2, false, 1, 12), fill(3, true, 1, 9, 2), fill(4, true, 1, 8, 3)], () => 0);
  assertEquals(t.length, 1);
  assertEquals([t[0].long, t[0].size, t[0].entry, t[0].exit], [false, 2, 11, 8.5]);
});

Deno.test('a position still open is no trade yet', () => {
  assertEquals(roundTrips([fill(1, true, 1, 10)], () => 1), []);
});

Deno.test('a trade opened before the oldest fill takes its entry from the closed PnL', () => {
  // Held short 0.5 before; bought back at 90 for +5: entry 100.
  const t = roundTrips([fill(7, true, 0.5, 90, 5)], () => 0);
  assertEquals(t.length, 1);
  assertEquals([t[0].long, t[0].entry, t[0].exit], [false, 100, 90]);
});

Deno.test('a fill that turns a long round closes it and opens a short', () => {
  const t = roundTrips([fill(1, true, 1, 100), fill(2, false, 3, 110, 10), fill(3, true, 2, 105, 10)], () => 0);
  assertEquals(t.map((x) => [x.long, x.size, x.entry, x.exit]), [
    [false, 2, 110, 105],
    [true, 1, 100, 110],
  ]);
});

Deno.test('coins apart, newest closed first', () => {
  const t = roundTrips([fill(1, true, 1, 10), fill(2, false, 1, 11, 1), fill(3, true, 1, 20, 0, 'ETH'), fill(4, false, 1, 21, 1, 'ETH')], () => 0);
  assertEquals(t.map((x) => x.coin), ['ETH', 'BTC']);
});

Deno.test('a move is the trade own way', () => {
  assertAlmostEquals(moveOf({ long: true, entry: 100, exit: 101 }), 0.01);
  assertAlmostEquals(moveOf({ long: false, entry: 100, exit: 101 }), -0.01);
});

const told = (time: number, buy: boolean, size: number, pnl = 0, coin = 'BTC'): Fill => ({ ...fill(time, buy, size, 100, pnl, coin), dir: buy ? 'Buy' : 'Sell' });
const named = (list: Fill[], held: number, twoSided = false) => {
  const names = fillNames([...list].reverse(), () => held, twoSided);
  return list.map((f) => names.get(f.tid));
};

Deno.test('a fill told as a buy or a sell alone is named by the position before it', () => {
  // A short closed, then a long opened in two parts and closed in two, the last at its entry price: it made nothing.
  assertEquals(named([told(1, true, 0.0042, 0.26), told(2, true, 0.0021), told(3, true, 0.0021), told(4, false, 0.0021, 6.08), told(5, false, 0.0021)], 0), ['Close Short', 'Open Long', 'Open Long', 'Close Long', 'Close Long']);
  // Still held: the sell opened it.
  assertEquals(named([told(1, false, 2), told(2, false, 1), told(3, true, 1)], -2), ['Open Short', 'Open Short', 'Close Short']);
  // Sums that come out a hair off nothing are nothing.
  assertEquals(named([told(1, true, 0.1), told(2, true, 0.2), told(3, false, 0.3, 1), told(4, false, 0.1)], -0.1), ['Open Long', 'Open Long', 'Close Long', 'Open Short']);
});

Deno.test('held both ways a fill closes where it made or lost money, and spot and the exchange\'s own words are let be', () => {
  assertEquals(named([told(1, false, 1), told(2, true, 1, -3)], 5, true), ['Open Short', 'Close Short']);
  assertEquals(named([told(1, true, 1, 0, 'BTC/USDT'), { ...told(2, false, 1), dir: 'Close Long' }], 0), [undefined, undefined]);
});
