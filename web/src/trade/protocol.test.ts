// Which exchanges an account may be added on, by who asks, and which of them trade spot beside the perpetuals.
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { type AccountState, ADDABLE, addable, futuresMoney, OPEN_VENUES, spotOn, TRIED_VENUES, type Venue, VENUE_INFO } from './protocol.ts';

Deno.test('an exchange being tried out is offered to tradoor’s own admin alone', () => {
  const [member, selfRun, admin] = [addable(false, false), addable(true, false), addable(true, true)];
  assertEquals(member, ['bitget']);
  assertEquals(selfRun, ['hyperliquid', 'lighter', 'bitget', 'gate']);
  assertEquals(admin, ADDABLE);
  assert(TRIED_VENUES.every((v) => admin.includes(v) && !member.includes(v) && !selfRun.includes(v) && !OPEN_VENUES.includes(v)));
});

Deno.test('spot is there where the account trades it: not on an exchange of perpetuals alone, nor on a demo without it', () => {
  const on = (network: 'mainnet' | 'testnet') => ADDABLE.filter((venue) => spotOn({ venue, network }));
  assertEquals(on('mainnet'), ['bitget', 'gate', 'binance', 'bybit', 'okx', 'bingx']);
  assert(!on('testnet').includes('bingx'));
});

Deno.test('an account made with an API key is a live one: no exchange offers its demo', () => {
  assert(ADDABLE.filter((v) => VENUE_INFO[v].connect === 'apiKey').every((v) => VENUE_INFO[v].networks.join() === 'mainnet'));
});

Deno.test('money on futures is listed apart where spot is an account of its own, and never twice', () => {
  const state = { value: 9.8, withdrawable: 7.5 } as AccountState;
  const of = (venue: Venue, s: AccountState | undefined = state) => futuresMoney({ venue, network: 'mainnet' }, s);
  // Gate, 2026-12-27: $9.80 on futures was in the total and in no row.
  assertEquals(of('gate'), { asset: 'USDT', coin: null, amount: 9.8, available: 7.5, value: 9.8 });
  assertEquals([of('binance')?.asset, of('bingx')?.asset, of('bitunix')?.asset, of('hyperliquid')?.asset, of('lighter')?.asset], ['USDT', 'USDT', 'USDT', 'USDC', 'USDC']);
  assertEquals(of('binance', { ...state, usdcFree: 3 })?.asset, 'USDT + USDC');
  // One account for both lists it among its coins.
  assertEquals([of('bitget'), of('bybit'), of('okx')], [null, null, null]);
  assertEquals([futuresMoney({ venue: 'gate', network: 'mainnet' }, undefined), of('gate', { ...state, value: 0 })], [null, null]);
  assertEquals(of('gate', { ...state, withdrawable: 12 })?.available, 9.8);
  assertEquals(of('gate', { ...state, withdrawable: -1 })?.available, 0);
});
