/**
 * What is Bitunix's own way of doing it: its signature, a close by the
 * position's id, a TP and a SL that are one order there, fills its list tells
 * late, and what it does not take at all. What it does as the others do is in
 * `cex.test.ts`.
 */
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { login, loginRefusal, signedHeaders } from './bitunix-api.ts';
import { readFunding, readPairs } from './bitunix.ts';
import { rig, type Rig } from './cex.harness.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `bitunix: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const rest = { id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01, state: 'open' as const };
const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Bitunix's answers to a kind of request, one after another, the last one kept; the harness's own for the rest. */
const answers = (r: Rig, op: RegExp, list: any[]) => {
  const signed = r.hub.reach.signed;
  r.hub.reach.signed = async (...a: any[]) => {
    const said = await signed(...a);
    return op.test(`${a[2].method} ${a[2].path}`) ? { json: { code: 0, msg: 'Success', data: list.length > 1 ? list.shift() : list[0] }, status: 200, refused: null } : said;
  };
};
const EXITS = /GET .*tpsl\/get_pending_orders/;
const both = { id: '50', positionId: 'p1', symbol: 'BTCUSDT', tpPrice: '47000', tpStopType: 'MARK_PRICE', tpOrderType: 'MARKET', slPrice: '43000', slStopType: 'MARK_PRICE', slOrderType: 'MARKET' };
const words = (r: Rig) => r.asked().map((s) => [s.op.replace(/^.*futures\//, ''), s.rows[0]]);

test('signed twice over the nonce, the time, the key and what is sent', async () => {
  // Its own page's example, worked out apart from tradoor with Python's hashlib.
  const c = { k: 'yourApiKey', s: 'yourSecretKey' };
  const h = await signedHeaders(c, 'id1uid200', '{"uid":"2899","arr":[{"id":1,"name":"maple"},{"id":2,"name":"lily"}]}', 1724285700000, '123456');
  assertEquals(h, { 'api-key': 'yourApiKey', nonce: '123456', timestamp: '1724285700000', sign: 'a67a326b6695840399c65556d7ac3fb9724fc23cd25f9d21ce57c29316ee6a8f' });
  assertEquals(((await login(c, 1724285700999, '123456')) as any).args[0], { apiKey: 'yourApiKey', timestamp: 1724285700, nonce: '123456', sign: '1988ccfbbe50e54686ede0a20155db9ac0650b8e7c37030c13bf149a6cdaadfb' });
  // As its stream said it to a made-up key, 2026-12-24.
  assertEquals(loginRefusal({ op: 'login', data: { msg: 'invalid params，Authorize: Token invalid', result: false } }), 'Bitunix does not know this API key');
});

test('its markets: those open to the API, by their symbol, with what the smallest order is worth now', () => {
  const row = { symbol: '1000PEPEUSDT', base: 'PEPE', quote: 'USDT', minTradeVolume: '790', basePrecision: 0, quotePrecision: 7, maxLeverage: 75, priceProtectScope: '0.05', symbolStatus: 'OPEN', isApiSupported: true };
  const list = readPairs([row, { ...row, symbol: 'TSLAUSDT', isApiSupported: false }, { ...row, symbol: 'BTCUSD', quote: 'USD' }, { ...row, symbol: '1000PEPEUSDC', quote: 'USDC' }], [{ symbol: '1000PEPEUSDT', lastPrice: '0.0040000' }]);
  assertEquals(list.map((m) => [m.coin, m.tick, m.step, m.minQty, m.minUsd, m.band]), [['1000PEPE', 1e-7, 1, 790, 3.23, 0.05], ['1000PEPE-USDC', 1e-7, 1, 790, 0, 0.05]]);
});

test('one-way, an order says its side alone; in hedge mode, whether it opens or closes, and which position', async () => {
  const r = rig('bitunix');
  await r.c.place(req({ tp: 47_000, sl: 43_000 }));
  const a = r.asked()[0]!.rows[0];
  assertEquals([a.side, a.tradeSide, a.positionId, a.reduceOnly, a.orderType, a.effect], ['BUY', undefined, undefined, undefined, 'LIMIT', 'GTC']);
  assertEquals([a.tpPrice, a.tpStopType, a.tpOrderType, a.slPrice, a.slStopType, a.slOrderType], ['47000.0', 'MARK_PRICE', 'MARKET', '43000.0', 'MARK_PRICE', 'MARKET']);
  r.c.setHedge(true);
  await r.c.place(req({ buy: false, price: 46_000 }));
  assertEquals([r.asked()[1]!.rows[0].side, r.asked()[1]!.rows[0].tradeSide], ['SELL', 'OPEN']);
  // Nothing held to close: said here, and nothing is opened by mistake.
  assertMatch((await r.c.place(req({ buy: false, price: 46_000, reduceOnly: true })))!, /no position for this order to close/);
  r.position(0.02, { side: 'long' });
  await r.c.place(req({ buy: false, price: 46_000, reduceOnly: true }));
  const c = r.asked()[2]!.rows[0];
  assertEquals([c.side, c.tradeSide, c.positionId, c.reduceOnly], ['BUY', 'CLOSE', 'plong', true]);
});

test('the account says its position mode before the next order goes', async () => {
  const r = rig('bitunix');
  answers(r, /GET .*futures\/account$/, [{ marginCoin: 'USDT', available: '900', frozen: '20', margin: '80', positionMode: 'HEDGE', crossUnrealizedPNL: '5', isolationUnrealizedPNL: '1', transfer: '900', bonus: '0' }]);
  await r.c.readAccount();
  assertEquals([r.c.hedge, r.state().value, r.state().marginUsed, r.state().withdrawable], [true, 1006, 100, 905]);
});

test('locked money counted as free as well, for a moment, is not shown as money', async () => {
  const r = rig('bitunix');
  const a = { marginCoin: 'USDT', available: '1000', frozen: '20', margin: '80', positionMode: 'ONE_WAY', crossUnrealizedPNL: '-10', isolationUnrealizedPNL: '0', transfer: '890', bonus: '0' };
  answers(r, /GET .*futures\/account$/, [[a], [{ ...a, available: '900' }]]);
  await r.c.readAccount();
  assertEquals([r.state().value, r.state().withdrawable], [990, 890]);
  await r.c.readAccount();
  assertEquals([r.state().value, r.state().withdrawable], [990, 890]);
});

test('a stop that would open a position is refused in words, one that closes goes on the position', async () => {
  const r = rig('bitunix');
  assertMatch((await r.c.place(req({ kind: 'stop', trigger: 46_000, price: undefined })))!, /takes no stop that opens a position/);
  assertEquals(r.asked(), []);
  r.position(0.02);
  assertEquals(await r.c.place(req({ kind: 'stopLimit', buy: false, trigger: 43_000, price: 42_900, reduceOnly: true, size: 0.01 })), null);
  assertEquals(words(r)[0], ['tpsl/place_order', { symbol: 'BTCUSDT', positionId: 'p1', slPrice: '43000.0', slStopType: 'LAST_PRICE', slOrderType: 'LIMIT', slOrderPrice: '42900.0', slQty: '0.0100' }]);
});

test('a TP and a SL are one order there and two here; one leg set says the other again', async () => {
  const r = rig('bitunix');
  r.position(0.02);
  assertEquals(await r.c.exits('BTC', 47_000, 43_000), null);
  assertEquals(words(r)[0], ['tpsl/position/place_order', { symbol: 'BTCUSDT', positionId: 'p1', tpPrice: '47000.0', tpStopType: 'MARK_PRICE', slPrice: '43000.0', slStopType: 'MARK_PRICE' }]);
  r.c.hear({ ch: 'tpsl', data: { ...both, id: undefined, orderId: '50', event: 'CREATE', status: 'NEW' } });
  assertEquals(r.state().orders.map((o) => [o.kind, o.trigger, o.size, o.positionTpsl, o.triggerCondition]), [['Take Profit Market', 47_000, 0.02, true, '≥ 47000'], ['Stop Market', 43_000, 0.02, true, '≤ 43000']]);
  assertEquals(await r.c.exits('BTC', null, 44_000), null);
  assertEquals(words(r)[1], ['tpsl/position/modify_order', { symbol: 'BTCUSDT', positionId: 'p1', tpPrice: '47000', tpStopType: 'MARK_PRICE', slPrice: '44000.0', slStopType: 'MARK_PRICE' }]);
  // Dragged on the chart: the same, in place.
  assertEquals(await r.c.move(r.state().orders[0]!, 48_000), null);
  assertEquals([words(r)[2]![0], words(r)[2]![1].tpPrice, words(r)[2]![1].slPrice], ['tpsl/position/modify_order', '48000.0', '43000']);
});

test('one leg cancelled leaves the other: changed in place where Bitunix does that', async () => {
  const r = rig('bitunix');
  r.position(0.02);
  const { tpPrice: _p, tpStopType: _s, tpOrderType: _o, ...sl } = both;
  answers(r, EXITS, [[both], [sl]]);
  await r.c.readOpen();
  const tp = r.state().orders.find((o) => /^Take/.test(o.kind))!;
  assertEquals(await r.c.cancel([{ coin: 'BTC', oid: tp.oid }]), null);
  assertEquals(words(r), [['tpsl/position/modify_order', { symbol: 'BTCUSDT', positionId: 'p1', slPrice: '43000', slStopType: 'MARK_PRICE' }]]);
  assertEquals(r.state().orders.map((o) => [o.kind, o.trigger]), [['Stop Market', 43_000]]);
});

test('one leg cancelled leaves the other: off and on again where a change keeps both', async () => {
  const r = rig('bitunix');
  r.position(0.02);
  answers(r, EXITS, [[both]]);
  await r.c.readOpen();
  const tp = r.state().orders.find((o) => /^Take/.test(o.kind))!;
  assertEquals(await r.c.cancel([{ coin: 'BTC', oid: tp.oid }]), null);
  assertEquals(words(r).map(([op]) => op), ['tpsl/position/modify_order', 'tpsl/cancel_order', 'tpsl/position/place_order']);
  assertEquals(words(r)[2]![1], { symbol: 'BTCUSDT', positionId: 'p1', slPrice: '43000', slStopType: 'MARK_PRICE' });
  // Refused then, both go back: a stop never goes missing without a word.
  r.refuse(/position\/place_order/, 30005);
  const no = await r.c.cancel([{ coin: 'BTC', oid: tp.oid }]);
  assertMatch(no!, /The one there before stays/);
  assertEquals([words(r).at(-1)![1].tpPrice, words(r).at(-1)![1].slPrice], ['47000', '43000']);
});

test('both legs cancelled are one cancel', async () => {
  const r = rig('bitunix');
  r.position(0.02);
  answers(r, EXITS, [[both], []]);
  await r.c.readOpen();
  assertEquals(await r.c.cancel(r.state().orders.map((o) => ({ coin: 'BTC', oid: o.oid }))), null);
  assertEquals(words(r), [['tpsl/cancel_order', { symbol: 'BTCUSDT', orderId: '50' }]]);
});

test('an order moved keeps the TP / SL it carries', async () => {
  const r = rig('bitunix');
  r.c.tell([r.c.told({ orderId: '1', symbol: 'BTCUSDT', clientId: 'td1', side: 'BUY', orderType: 'LIMIT', qty: '0.01', tradeQty: '0', price: '44000', effect: 'GTC', status: 'NEW_', reduceOnly: false, tpPrice: '47000', tpStopType: 'MARK_PRICE', tpOrderType: 'MARKET', ctime: 1, mtime: 1 })]);
  assertEquals(await r.c.move(r.state().orders[0]!, 44_100), null);
  assertEquals(words(r)[0], ['trade/modify_order', { symbol: 'BTCUSDT', orderId: '1', qty: '0.0100', price: '44100.0', tpPrice: '47000', tpStopType: 'MARK_PRICE', tpOrderType: 'MARKET' }]);
});

test('a size it took for what is left of an order is put right, and asked that way from then on', async () => {
  const r = rig('bitunix');
  const now = { orderId: '1', status: 'PART_FILLED', tradeQty: '0.0040' };
  answers(r, /get_order_detail/, [{ ...now, qty: '0.0140', price: '44100' }, { ...now, qty: '0.0100', price: '44100' }, { ...now, qty: '0.0100', price: '44200' }]);
  r.order({ ...rest, filled: 0.004 });
  assertEquals(await r.c.move(r.state().orders[0]!, 44_100), null);
  await settle(700);
  assertEquals(await r.c.move(r.state().orders[0]!, 44_200), null);
  await settle(200);
  assertEquals(words(r).map(([, o]) => [o.price, o.qty]), [['44100.0', '0.0100'], ['44100.0', '0.0060'], ['44200.0', '0.0060']]);
  assert(r.c.childAnew, 'an algo takes its order off and places another');
});

test('a size it took for the whole of an order filled in part is known from then on, and not looked at again', async () => {
  const r = rig('bitunix');
  answers(r, /get_order_detail/, [{ orderId: '1', status: 'PART_FILLED', tradeQty: '0.0040', qty: '0.0100', price: '44100' }]);
  r.order({ ...rest, filled: 0.004 });
  assertEquals(await r.c.move(r.state().orders[0]!, 44_100), null);
  await settle(200);
  assertEquals(await r.c.move(r.state().orders[0]!, 44_200), null);
  assertEquals(words(r).map(([, o]) => [o.price, o.qty]), [['44100.0', '0.0100'], ['44200.0', '0.0100']]);
  assertEquals(r.c.childAnew, false);
});

test('a whole TP or SL refused is set again on the whole one there, never on a part as large as the position', async () => {
  const r = rig('bitunix');
  const row = (id: string, legs: Record<string, string>) => ({ id, positionId: 'p7', symbol: 'BTCUSDT', side: 'BUY', ctime: '1700000000000', ...legs });
  const rows = [row('5', { slPrice: '46219.9', slStopType: 'MARK_PRICE', slOrderType: 'MARKET', slQty: '0.02' }), row('6', { tpPrice: '45228.5', tpStopType: 'MARK_PRICE', tpOrderType: 'MARKET' })];
  answers(r, /tpsl.get_pending_orders/, [rows, rows]);
  r.c.hear({ ch: 'position', data: { positionId: 'p7', symbol: 'BTCUSDT', side: 'SHORT', positionMode: 'ONE_WAY', marginMode: 'CROSS', leverage: '10', margin: '90', unrealizedPNL: '0', funding: '0', event: 'OPEN', qty: '0.02' } });
  await r.c.readOpen();
  r.refuse(/tpsl.position.modify/, '30020');
  await r.c.exits('BTC', null, 46_174.1);
  const sent = r.asked().map((s) => s.rows[0]).filter((o) => o.slPrice === '46174.1');
  assert(sent.length > 0 && sent.every((o) => o.tpPrice === '45228.5'), JSON.stringify(sent));
});

test('a fill is read from the list until it is there, and counted once', async () => {
  const r = rig('bitunix');
  await r.c.place(req({}));
  const cid = r.asked()[0]!.rows[0].clientId;
  const trade = { tradeId: '9', orderId: '7', symbol: 'BTCUSDT', qty: '0.01', price: '44000', side: 'BUY', positionMode: 'ONE_WAY', fee: '0.088', realizedPNL: '0', reduceOnly: false, clientId: cid, ctime: 1_700_000_000_000, roleType: 'MAKER' };
  // Late by two readings.
  answers(r, /get_history_trades/, [{ tradeList: [] }, { tradeList: [] }, { tradeList: [trade] }]);
  r.c.hear({ ch: 'order', data: { event: 'CLOSE', orderId: '7', symbol: 'BTCUSDT', clientId: cid, side: 'BUY', type: 'LIMIT', qty: '0.01', price: '44000', orderStatus: 'FILLED', dealAmount: '0.01', averagePrice: '44000', ctime: '2023-11-14T22:13:20.123456789Z', mtime: '2023-11-14T22:13:20.223456789Z' } });
  // The algos know at once; the fill's own row comes with its price and fee.
  assertEquals(r.c.childState({ id: cid }).filled, 0.01);
  await settle(1600);
  assertEquals(r.state().fills.map((f) => [f.size, f.price, f.fee, f.crossed, f.dir, f.cloid]), [[0.01, 44_000, 0.088, false, 'Open Long', cid]]);
  assertEquals(r.c.owed.size, 0);
});

test('a position told on the stream shows at once, at its last fill’s price', () => {
  const r = rig('bitunix');
  r.c.hear({ ch: 'order', data: { event: 'CLOSE', orderId: '7', symbol: 'BTCUSDT', clientId: '', side: 'SELL', type: 'MARKET', qty: '0.02', price: '0', orderStatus: 'FILLED', dealAmount: '0.02', averagePrice: '45010', ctime: '', mtime: '' } });
  const p = { positionId: 'p7', symbol: 'BTCUSDT', side: 'SHORT', positionMode: 'ONE_WAY', marginMode: 'CROSS', leverage: '10', margin: '90', unrealizedPNL: '0.2', funding: '0' };
  r.c.hear({ ch: 'position', data: { ...p, event: 'OPEN', qty: '0.02' } });
  assertEquals(r.state().positions.map((x) => [x.size, x.entry, x.leverage]), [[-0.02, 45_010, 10]]);
  // Half of it closed keeps the entry; its end is its own, not another position's.
  r.c.hear({ ch: 'position', data: { ...p, event: 'UPDATE', qty: '0.01' } });
  assertEquals(r.state().positions.map((x) => [x.size, x.entry]), [[-0.01, 45_010]]);
  r.c.hear({ ch: 'position', data: { ...p, positionId: 'p6', event: 'CLOSE', qty: '0' } });
  assertEquals(r.state().positions.length, 1);
  r.c.hear({ ch: 'position', data: { ...p, event: 'CLOSE', qty: '0' } });
  assertEquals(r.state().positions, []);
});

test('busy with another order for a moment, it is asked again; an order is never placed twice for it', async () => {
  const r = rig('bitunix');
  r.refuse(/place_order/, 10009, '', 2);
  assertEquals(await r.c.place(req({})), null);
  assertEquals(r.asked().length, 3);
  assertEquals(new Set(r.asked().map((s) => s.rows[0].clientId)).size, 1);
});

test('its stream says a price a few times a second, its own clock as it opens, and a book whole', () => {
  const r = rig('bitunix');
  r.hub.followed = new Set(['BTC']);
  r.hub.hear({ op: 'connect', ts: Date.now() + 90_000, data: { result: true } });
  assert(Math.abs(r.hub.reach.now() - Date.now() - 90_000) < 1000);
  r.hub.hear({ ch: 'depth_book1', symbol: 'BTCUSDT', ts: 1, data: { b: [['47013.4', '4.2']], a: [['47013.5', '6.3']] } });
  r.hub.hear({ ch: 'price', symbol: 'BTCUSDT', ts: 1, data: { ip: '47028.3', mp: '47013.6', fr: '0.01' } });
  assertEquals([r.hub.books.BTC, r.hub.marks.BTC], [{ bid: 47_013.4, ask: 47_013.5 }, 47_013.6]);
  const [feed] = r.hub.feeds;
  assertEquals(feed.o.ask(true, ['depth_book1|BTCUSDT', 'price|BTCUSDT']), { op: 'subscribe', args: [{ ch: 'depth_book1', symbol: 'BTCUSDT' }, { ch: 'price', symbol: 'BTCUSDT' }] });
});

test('a list a moment behind the stream undoes nothing it said, and is read again', async () => {
  const r = rig('bitunix');
  r.c.lag = 300;
  const p = { positionId: 'p7', symbol: 'BTCUSDT', side: 'LONG', positionMode: 'ONE_WAY', marginMode: 'CROSS', leverage: '10', margin: '90', unrealizedPNL: '0', funding: '0' };
  const row = { ...p, qty: '0.02', avgOpenPrice: '45000', liqPrice: '40000' };
  let [positions, open, exits]: any[][] = [[], [], []];
  const signed = r.hub.reach.signed;
  r.hub.reach.signed = async (...a: any[]) => {
    const said = await signed(...a);
    const path = a[2].path;
    const data = /get_pending_positions/.test(path) ? positions : EXITS.test(`GET ${path}`) ? exits : /trade\/get_pending_orders/.test(path) ? { orderList: open } : null;
    return data ? { json: { code: 0, msg: '', data }, status: 200, refused: null } : said;
  };
  r.hub.marks.BTC = 45_000;
  r.c.hear({ ch: 'position', data: { ...p, event: 'OPEN', qty: '0.02' } });
  r.c.hear({ ch: 'tpsl', data: { ...both, positionId: 'p7', id: undefined, orderId: '50', event: 'CREATE', status: 'NEW' } });
  r.order(rest);
  await r.c.readAll();
  assertEquals([r.state().positions.map((x) => x.size), r.state().orders.length], [[0.02], 3]);
  // Caught up since: read again by itself, with what only the list says.
  [positions, open, exits] = [[row], [{ orderId: '1', symbol: 'BTCUSDT', clientId: 'td1', side: 'BUY', orderType: 'LIMIT', qty: '0.01', tradeQty: '0', price: '44000', effect: 'GTC', status: 'NEW', reduceOnly: false, ctime: 1, mtime: 1 }], [{ ...both, positionId: 'p7' }]];
  await settle(1100);
  assertEquals([r.state().positions.map((x) => [x.size, x.liquidation]), r.state().orders.length], [[[0.02, 40_000]], 3]);
  // And closed: a list that still has it does not bring it back.
  r.c.hear({ ch: 'position', data: { ...p, event: 'CLOSE', qty: '0' } });
  await r.c.readAll();
  assertEquals(r.state().positions, []);
});

test('funding is what each position came to', () => {
  const r = rig('bitunix');
  assertEquals(readFunding({ symbol: 'BTCUSDT', funding: '-0.2' }, 5, r.hub), { coin: 'BTC', time: 5, amount: -0.2, rate: NaN, size: 0 });
  assertEquals(readFunding({ symbol: 'BTCUSDT', funding: '0' }, 5, r.hub), null);
});

test('an order learnt to be over by asking about it is not brought back by a list that trails behind', () => {
  const r = rig('bitunix');
  r.order({ id: '71', cid: 'td71', buy: true, price: 44_000, size: 0.01, state: 'open' });
  const row = { id: '72', open: true, order: { ...r.state().orders[0]!, cloid: 'td72', status: 'new', statusTime: 0 } };
  r.c.tell([row], { of: () => true, asked: r.c.asking() });
  assertEquals(r.state().orders.some((o) => o.cloid === 'td72'), true);
  r.c.tell([{ ...row, open: false, order: { ...row.order, size: 0, status: 'filled' } }], { of: () => false, asked: r.c.asking() });
  assertEquals(r.state().orders.some((o) => o.cloid === 'td72'), false);
  r.c.tell([row], { of: () => true, asked: r.c.asking() });
  assertEquals(r.state().orders.some((o) => o.cloid === 'td72'), false);
});

test('what an algo’s order filled is counted from a list, though it was shown resting a moment before', () => {
  const r = rig('bitunix');
  r.order({ id: '71', cid: 'td71', buy: true, price: 44_000, size: 0.01, state: 'open' });
  const row = { id: '72', open: true, order: { ...r.state().orders[0]!, cloid: 'td72', status: 'new', statusTime: 0 } };
  const child = { id: 'td72', coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Alo', reduceOnly: false };
  r.c.kids.add('td72');
  r.c.tell([row], { of: () => true, asked: r.c.asking() });
  assertEquals([r.c.childState(child).open, r.c.childState(child).filled], [true, 0]);
  r.c.tell([{ ...row, open: false, order: { ...row.order, size: 0, status: 'filled' } }], { of: () => false, asked: r.c.asking() });
  assertEquals([r.c.childState(child).open, r.c.childState(child).filled], [false, 0.01]);
});

test('an order that filled before any list showed it is not brought on by one from a moment before', () => {
  const r = rig('bitunix');
  r.order({ id: '71', cid: 'td71', buy: true, price: 44_000, size: 0.01, state: 'open' });
  const row = { id: '90', open: true, order: { ...r.state().orders[0]!, cloid: null, price: 44_300, status: 'new', statusTime: 0 } };
  // A stop limit that fired: the stream says the order it became, and that it filled, before a list has it.
  const push = (d: object) => r.c.hear({ ch: 'order', ts: 1, data: { event: 'UPDATE', orderId: '90', clientId: '', symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', effect: 'GTC', qty: '0.01', price: '44300', dealAmount: '0', averagePrice: '0', orderStatus: 'NEW', ...d } });
  push({});
  const asked = r.c.asking();
  push({ event: 'CLOSE', dealAmount: '0.01', averagePrice: '44300', orderStatus: 'FILLED' });
  r.c.tell([row], { of: () => false, asked });
  assertEquals(r.state().orders.some((o) => o.price === 44_300), false);
  r.c.tell([row], { of: () => false, asked: r.c.asking() });
  assertEquals(r.state().orders.some((o) => o.price === 44_300), false);
});

test('two lists asked for together that say an order differently: a third settles it', async () => {
  const r = rig('bitunix');
  r.order({ id: '71', cid: 'td71', buy: true, price: 44_000, size: 0.01, state: 'open' });
  await settle(2_100);
  const at = (price: number) => ({ id: '71', open: true, order: { ...r.state().orders[0]!, price, status: 'new', statusTime: 0 } });
  let again = 0;
  const read = r.c.readOpen;
  r.c.readOpen = (...a: any[]) => (again++, read.apply(r.c, a));
  r.c.tell([at(44_100)], { of: () => true, asked: r.c.asking() });
  r.c.tell([at(44_200)], { of: () => true, asked: r.c.asking() });
  await settle(2_600);
  assertEquals(again > 0, true);
});

test('with the line down, a list asked for just after one that showed a fill does not take the position back', async () => {
  const r = rig('bitunix');
  const row = (qty: string) => r.c.held({ positionId: 'p1', symbol: 'BTCUSDT', side: 'LONG', qty, leverage: '10', marginMode: 'CROSS', margin: '45', unrealizedPNL: '0', funding: '0', avgOpenPrice: '45000', liqPrice: '40000' });
  r.c.hold(row('0.01'), { asked: r.c.asking() });
  await settle(2_100);
  r.c.hold(row('0.02'), { asked: r.c.asking() });
  r.c.hold(row('0.01'), { asked: r.c.asking() });
  assertEquals(r.state().positions[0]!.size, 0.02);
  await settle(2_100);
  // Still so once the lists have caught up: it was sold.
  r.c.hold(row('0.01'), { asked: r.c.asking() });
  assertEquals(r.state().positions[0]!.size, 0.01);
});
