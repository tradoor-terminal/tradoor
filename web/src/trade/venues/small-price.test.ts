/**
 * Coins priced far below a cent's millionth (BABYDOGE near 0.000000000228 on spot, SATS near 0.00000000615):
 * the price that goes to the exchange is the one asked for, in full, on the market's own step. Cut at twelve
 * decimals, a step of thirteen sent "0" on Bybit and lost the last figure on Bitget.
 */
import { assertEquals } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type AccountRef } from '../protocol.ts';
import { BitgetConn, fixed as bitgetFixed } from './bitget.ts';
import { decimals, fixed, px, type Market } from './cex.ts';
import { onCore } from '../core/checks.ts';
import { rig, type Name } from './cex.harness.ts';
import { decimals as gateDecimals } from './gate.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const BOOK = { bid: 2.281e-10, ask: 2.285e-10 };
const small = { szDecimals: 0, digits: 0, pxDecimals: decimals(1e-13), tick: 1e-13, step: 1, minQty: 1, lot: 1, minUsd: 1 };

test('a step is read to its last decimal, however small, and the steps of every day as before', () => {
  assertEquals([1e-13, 1e-12, 1e-11, 5e-10, 1e-9, 1e-8, 0.00001, 0.0005, 0.25, 0.1, 1, 10].map(decimals), [13, 12, 11, 10, 9, 8, 5, 4, 2, 1, 0, 0]);
  assertEquals([1e-11, 1e-10, 1e-9, 0.0001, 0.1, 1, 10].map(gateDecimals), [11, 10, 9, 4, 1, 0, 0]);
  assertEquals([fixed(2.283e-10, 13), bitgetFixed(2.283e-10, 13), fixed(6.151e-9, 12)], ['0.0000000002283', '0.0000000002283', '0.000000006151']);
  assertEquals(px(small as unknown as Market, 2.28349e-10), '0.0000000002283');
});

// What a limit order's price is called in each exchange's own message.
const PRICE: Partial<Record<Name, string>> = { binance: 'price', bybit: 'price', okx: 'px', bingx: 'price' };
for (const [name, key] of Object.entries(PRICE) as [Name, string][]) {
  test(`${name}: a spot order at 0.0000000002283 goes out at that price`, async () => {
    const r = rig(name);
    if (onCore(name)) r.hub.listed([{ symbol: 'BTCUSDT', status: 'Trading', baseCoin: 'BTC', quoteCoin: 'USDT', lotSizeFilter: { basePrecision: '1', minOrderQty: '1', minOrderAmt: '1' }, priceFilter: { tickSize: '0.0000000000001' } }], true);
    else Object.assign(r.hub.byCoin.get('BTC/USDT'), small);
    r.hub.books['BTC/USDT'] = BOOK;
    assertEquals(await r.c.place({ coin: 'BTC/USDT', buy: true, size: 1e11, kind: 'limit', price: 2.283e-10, tif: 'Gtc', guards: DEFAULT_GUARDS }), null);
    const [s, ...more] = r.asked();
    assertEquals(more, []);
    assertEquals(String(s!.rows[0][key]), '0.0000000002283');
  });
}

test('bitget: a spot order at 0.0000000002283 goes out at that price', async () => {
  const spot = { coin: 'BTC/USDT', symbol: 'BTCUSDT', szDecimals: 0, pxDecimals: 13, maxLeverage: 1, minUsd: 1, tick: 10 ** -13, step: 1, minQty: 1 };
  const sent: any[] = [];
  const env = { say: () => {}, secret: async () => new TextEncoder().encode('{"k":"k","s":"s","p":"p"}'), activity: () => () => {}, auth: () => ({}) };
  const hub = { env, network: 'testnet', books: { 'BTC/USDT': BOOK }, byCoin: new Map([['BTC/USDT', spot]]), bySymbol: new Map(), spotBySymbol: new Map([['BTCUSDT', spot]]), best: async () => BOOK };
  const c = new BitgetConn({ id: 'acct', venue: 'bitget', network: 'testnet', owner: 'k', label: 'bitget', mode: 'trade', agent: 'k' } as unknown as AccountRef, hub as never) as any;
  c.stopped = false;
  c.ws = { readyState: WebSocket.OPEN, send: (s: string) => (sent.push(JSON.parse(s)), queueMicrotask(() => c.onMessage({ event: 'trade', id: JSON.parse(s).id, code: '0', args: [{ code: '0' }] }))) };
  c.readyNow();
  assertEquals(await c.place({ coin: 'BTC/USDT', buy: true, size: 1e11, kind: 'limit', price: 2.283e-10, tif: 'Gtc', guards: DEFAULT_GUARDS }), null);
  assertEquals(sent.filter((m) => m.topic === 'place-order').map((m) => m.args[0].price), ['0.0000000002283']);
});
