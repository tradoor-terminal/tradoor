/// <reference lib="deno.ns" />
// Hyperliquid's account side without a network: how an algo's own order is read back.
import { assertEquals } from 'jsr:@std/assert@1';
import { HlConn } from './hl.ts';
import { refusal, type ExchangeReply } from '../hyperliquid.ts';
import { DEFAULT_GUARDS, type AccountRef } from '../protocol.ts';

const REF = { id: 'h', venue: 'hyperliquid', network: 'testnet', owner: '0xabc', label: 'H', mode: 'trade', agent: null, validUntil: 0, created: 0 } as unknown as AccountRef;
const child = { id: '0x0000000000000000000000000000abcd', coin: 'BTC', buy: true, size: 0.002, price: 45_100, tif: 'Ioc' as const, reduceOnly: false };

Deno.test("an algo's IOC slice whose answer was lost is found by its own id in the fills: counted, not sent again", () => {
  const c = new HlConn(REF, {} as never);
  assertEquals(c.childState(child).known, false);
  c.state.fills = [{ coin: 'BTC', price: 45_050, size: 0.002, buy: true, time: 1, dir: 'Open Long', pnl: 0, fee: 0.04, oid: 991, tid: 1, crossed: true, cloid: child.id }];
  const st = c.childState(child);
  assertEquals([st.open, st.filled, st.avg, st.known], [false, 0.002, 45_050, true]);
});

Deno.test("a real account's spot and other dexes' orders and fills are left out: tradoor trades its perpetuals only", () => {
  const c = new HlConn(REF, {} as never) as any;
  c.changed = () => {};
  const order = (coin: string, oid: number) => ({ coin, oid, side: 'B', limitPx: '1', sz: '1', origSz: '1', timestamp: 1 });
  c.readOrders(['BTC', '@107', 'PURR/USDC', 'xyz:TSLA', 'kPEPE'].map(order));
  assertEquals(c.state.orders.map((o: { coin: string }) => o.coin), ['BTC', 'kPEPE']);
  const fill = (coin: string, tid: number) => ({ coin, tid, side: 'B', px: '1', sz: '1', time: tid, dir: 'Buy', closedPnl: '0', fee: '0', oid: tid });
  c.readFills(['@107', 'ETH', 'xyz:TSLA'].map(fill), true);
  assertEquals(c.state.fills.map((f: { coin: string }) => f.coin), ['ETH']);
});

Deno.test('a new stop refused after the old one was cancelled says the position has none', async () => {
  const hub = { assets: new Map([['BTC', { name: 'BTC', asset: 0, szDecimals: 5, maxLeverage: 40, onlyIsolated: false }]]) };
  const c = new HlConn(REF, hub as never) as any;
  c.state.positions = [{ coin: 'BTC', size: 1 }];
  c.state.orders = [{ coin: 'BTC', oid: 5, buy: false, price: 1, size: 1, origSize: 1, kind: 'Stop Market', trigger: 40_000, reduceOnly: true, positionTpsl: true }];
  c.send = async (a: { type: string }) => (a.type === 'cancel' ? null : 'Refused');
  assertEquals(await c.exits('BTC', null, 41_000), 'Refused (the BTC stop before it was already cancelled: set it again)');
});

/** An account holding a coin with a TP and an SL, and an entry resting: `cancels` how the exchange answers each cancel. */
function holding(cancels: string[]) {
  const hub = { assets: new Map([['BTC', { name: 'BTC', asset: 0, szDecimals: 5, maxLeverage: 40, onlyIsolated: false }]]), marketPrice: async () => 40_000 };
  const c = new HlConn(REF, hub as never) as any;
  const order = (oid: number, kind: string, exit: boolean) => ({ coin: 'BTC', oid, buy: !exit, price: 1, size: 1, origSize: 1, kind, trigger: exit ? 40_000 : null, reduceOnly: exit, positionTpsl: exit });
  c.state.positions = [{ coin: 'BTC', size: 1 }];
  c.state.orders = [order(1, 'Limit', false), order(5, 'Stop Market', true), order(6, 'Take Profit Market', true)];
  const sent: string[] = [];
  c.send = async (a: { type: string; cancels?: unknown[] }, _what: string, gone?: boolean) => {
    sent.push(a.type);
    if (a.type !== 'cancel') return null;
    return refusal({ status: 'ok', response: { type: 'cancel', data: { statuses: a.cancels!.map((_, i) => ({ error: cancels[i]! })) } } } as ExchangeReply, gone);
  };
  return { c, sent };
}
const GONE = 'Order was never placed, already canceled, or filled. asset=0';

Deno.test('a position closed is closed: its TP and SL, gone with it, are no refusal; another reason is said as what it is', async () => {
  const all = holding([GONE, GONE]);
  assertEquals(await all.c.flatten('BTC', DEFAULT_GUARDS), null);
  const one = holding([GONE, 'Too many cumulative requests']);
  assertEquals(await one.c.flatten('BTC', DEFAULT_GUARDS), 'Closed, but its TP / SL could not be taken off: Too many cumulative requests');
});

Deno.test('the kill switch closes every position though an entry filled just before it was cancelled', async () => {
  const { c, sent } = holding([GONE, GONE]);
  assertEquals(await c.flatten(null, DEFAULT_GUARDS), null);
  assertEquals(sent, ['cancel', 'order', 'cancel']);
});
