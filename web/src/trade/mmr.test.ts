/// <reference lib="deno.ns" />
import { assert, assertAlmostEquals, assertEquals } from 'jsr:@std/assert@1';
import { mmrOf, mmrText } from './mmr.ts';
import type { Position } from './protocol.ts';

/** A position at `mark`, its liquidation price worked out as the exchanges do: where what is behind it is down to its maintenance. */
const held = (o: Partial<Position> & { coin: string; size: number; mark: number; maint?: number }): Position => {
  const { mark, ...p } = o;
  return { entry: mark, value: Math.abs(o.size) * mark, pnl: 0, roe: 0, liquidation: null, leverage: 10, cross: true, margin: (Math.abs(o.size) * mark) / 10, funding: 0, ...p };
};
/** Where the margin `behind` a coin's positions is gone to the maintenance of all it holds, the others standing still. */
const liqAt = (behind: number, need: number, size: number, mark: number, maint: number) => mark + (need - behind) / (size - Math.abs(size) * maint);
const none = () => 0;
const account = (positions: Position[], value: number, more: { withdrawable?: number; usdcFree?: number } = {}) => ({ positions, value, withdrawable: 0, ...more });

Deno.test('isolated: the margin and PnL behind it over its maintenance, 100% at the liquidation price', () => {
  // As a real one stood on BingX: 0.0001 BTC at 20x, margin 0.4118 with its PnL, liquidated at 78,153.7, risk rate 0.0895.
  const p = held({ coin: 'BTC', size: 0.0001, mark: 81919.9, entry: 81896.8, pnl: 0.0023, margin: 0.4095, cross: false, maint: 0.0045, liquidation: 78153.7 });
  const m = mmrOf(p, account([p], 0), none)!;
  assertAlmostEquals(1 / m.at, 0.0895, 0.0002);
  assert(m.sure);
  const there = { ...p, value: 0.0001 * 78153.7, pnl: 0.0001 * (78153.7 - 81896.8) };
  assertAlmostEquals(mmrOf(there, account([there], 0), none)!.at, 1, 1e-9);
  const past = { ...p, value: 7.5, pnl: 0.0001 * (75000 - 81896.8) };
  assertEquals(mmrOf(past, account([past], 0), none)!.at, 0, 'never under nothing');
});

Deno.test('isolated with no price that liquidates it: from its margin', () => {
  const p = held({ coin: 'ETH', size: 1, mark: 2000, entry: 2100, pnl: -100, margin: 2100, leverage: 1, cross: false, maint: 0.005 });
  assertAlmostEquals(mmrOf(p, account([p], 5000), none)!.at, 2000 / 10, 1e-9);
});

Deno.test('cross: one figure for all of them, whichever is asked', () => {
  const btc = held({ coin: 'BTC', size: 0.1, mark: 80000, maint: 0.004 });
  const eth = held({ coin: 'ETH', size: -2, mark: 2500, maint: 0.01 });
  const need = 8000 * 0.004 + 5000 * 0.01;
  btc.liquidation = liqAt(400, need, 0.1, 80000, 0.004);
  eth.liquidation = liqAt(400, need, -2, 2500, 0.01);
  const s = account([btc, eth], 400);
  assertAlmostEquals(mmrOf(btc, s, none)!.at, 400 / need, 1e-9);
  assertEquals(mmrOf(btc, s, none), mmrOf(eth, s, none));
  // The exchange counts a coin owned for less than its worth: its own liquidation price says so, the account's value does not.
  assertAlmostEquals(mmrOf(btc, account([btc, eth], 9000), none)!.at, 400 / need, 1e-9);
});

Deno.test('cross: an isolated one beside them has its own, and takes nothing from theirs', () => {
  const btc = held({ coin: 'BTC', size: 0.1, mark: 80000, maint: 0.004 });
  const sol = held({ coin: 'SOL', size: 10, mark: 100, margin: 100, pnl: -20, cross: false, maint: 0.01 });
  // No price liquidates the cross one: the account's value less what the isolated one holds.
  const s = account([btc, sol], 20_080);
  assertAlmostEquals(mmrOf(btc, s, none)!.at, 20_000 / 32, 1e-9);
  assertAlmostEquals(mmrOf(sol, s, none)!.at, 80 / 10, 1e-9);
});

Deno.test('cross, held both ways: the two sides of a coin move against each other', () => {
  const [long, short] = [held({ coin: 'BTC', size: 0.3, mark: 80000, maint: 0.004 }), held({ coin: 'BTC', size: -0.1, mark: 80000, maint: 0.004 })];
  const need = 32000 * 0.004;
  // At one price for both: what is behind falls by the 0.2 between them, while the maintenance is of all 0.4.
  long.liquidation = short.liquidation = 80000 + (need - 1000) / (0.2 - 0.4 * 0.004);
  assertAlmostEquals(mmrOf(short, account([long, short], 1000), none)!.at, 1000 / need, 1e-9);
});

Deno.test('cross: USDC a wallet of its own, or one with USDT', () => {
  const usdt = held({ coin: 'BTC', size: 0.1, mark: 80000, maint: 0.005 });
  const usdc = held({ coin: 'BTC-USDC', size: 0.1, mark: 80000, maint: 0.005 });
  usdt.liquidation = liqAt(400, 40, 0.1, 80000, 0.005);
  usdc.liquidation = liqAt(2000, 40, 0.1, 80000, 0.005);
  const apart = account([usdt, usdc], 2400, { withdrawable: 10, usdcFree: 1200 });
  assertAlmostEquals(mmrOf(usdt, apart, none)!.at, 10, 1e-9);
  assertAlmostEquals(mmrOf(usdc, apart, none)!.at, 50, 1e-9);
  const one = account([usdt, usdc], 2400, { withdrawable: 10, usdcFree: 10 });
  assertEquals(mmrOf(usdt, one, none), mmrOf(usdc, one, none));
});

Deno.test('the exchange’s own ratio stands; with no maintenance told, half the initial margin at the most leverage, marked so', () => {
  const p = held({ coin: 'BTC', size: 0.1, mark: 80000, mmr: 14.05 });
  assertEquals(mmrOf(p, account([p], 1), none), { at: 14.05, sure: true });
  const q = held({ coin: 'BTC', size: 0.1, mark: 80000 });
  assertEquals(mmrOf(q, account([q], 400), () => 100), { at: 10, sure: false });
  assertEquals(mmrOf(q, account([q], 400), none), null, 'nothing says');
  const known = held({ coin: 'ETH', size: 1, mark: 2000, maint: 0.005 });
  assertEquals(mmrOf(known, account([known, q], 400), none), null, 'one of the cross ones unknown: too safe a figure otherwise');
});

Deno.test('written with a tenth where it is near, and only as far where it is far', () => {
  assertEquals([1, 1.5237, 9.9994, 15.2, 164.991, 1000, 0].map(mmrText), ['100.0%', '152.4%', '999.9%', '1,520%', '16,499%', '> 99,999%', '0.0%']);
});
