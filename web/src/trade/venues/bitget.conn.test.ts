/**
 * Bitget's account connection, driven end to end: a socket that keeps what tradoor sends and answers as
 * Bitget does, and the server relay standing in for REST. What Bitget pushes (account, positions, orders,
 * fills, TP / SL) must read into the same state, and each kind of order must go out as the same request,
 * whatever changes around it (algos, tickets, chart). The pushes are in the fields of Bitget's UTA (API v3).
 */
import { assert, assertEquals } from 'jsr:@std/assert';
import { PARTNER } from '../partner.ts';
import { DEFAULT_GUARDS, type AccountRef, type OrderRequest } from '../protocol.ts';
import { tradesOf } from '../trips.ts';
import { fillEvents, newSeen } from '../fill-events.ts';
import { fillNames } from '../round-trips.ts';
import { BitgetConn, didOf } from './bitget.ts';
import { unanswered } from './common.ts';

// Timers the connection keeps (its throttled notices, a request's timeout) outlive a test by design.
const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const BTC = { coin: 'BTC', symbol: 'BTCUSDT', szDecimals: 4, pxDecimals: 1, maxLeverage: 100, minUsd: 5, tick: 0.1, step: 0.0001, minQty: 0.0001 };
const REF = { id: 'acct', venue: 'bitget', network: 'testnet', owner: '', label: 'Bitget 1', mode: 'trade', agent: 'key' } as unknown as AccountRef;

/** A connection logged in on a fake socket: `sent` what went over it, `rest` what went to the relay. */
function conn(answer: (m: any) => any = (m) => ({ event: 'trade', id: m.id, code: '0', args: m.args.map(() => ({ code: '0' })) })) {
  const sent: any[] = [];
  const rest: { method: string; path: string; params: any }[] = [];
  const env = { say() {}, secret: async () => new TextEncoder().encode('{"k":"k","s":"s","p":"p"}'), activity: () => () => {}, auth: () => ({}) };
  const hub = { env, network: 'testnet', books: { BTC: { bid: 45_000, ask: 45_000.1 } }, byCoin: new Map([['BTC', BTC]]), bySymbol: new Map([['BTCUSDT', BTC]]), best: async () => ({ bid: 45_000, ask: 45_000.1 }) };
  const c = new BitgetConn(REF, hub as never) as any;
  c.stopped = false;
  c.ws = {
    readyState: WebSocket.OPEN,
    send(s: string) {
      const m = JSON.parse(s);
      sent.push(m);
      queueMicrotask(() => c.onMessage(answer(m)));
    },
  };
  c.readyNow();
  c.rest = async (method: string, path: string, params: any) => (rest.push({ method, path, params }), { error: null, data: { list: [] } });
  return { c, sent, rest, state: () => c.state as import('../protocol.ts').AccountState };
}

const order = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const push = (topic: string, data: unknown[], action = 'update') => ({ action, arg: { instType: 'UTA', topic }, data });

// ---- what Bitget pushes, read ----

test('the account push gives its equity, margin in use and what is free', () => {
  const { c, state } = conn();
  c.onMessage(push('account', [{ totalEquity: '2320.52', imr: '53.20', coin: [{ coin: 'USDT', available: '2267.32' }] }], 'snapshot'));
  assertEquals(state().value, 2320.52);
  assertEquals(state().marginUsed, 53.2);
  assertEquals(state().withdrawable, 2267.32);
});

test('a position push reads into a signed size, entry, liquidation and margin mode', () => {
  const { c, state } = conn();
  c.onMessage(push('position', [
    { symbol: 'BTCUSDT', posSide: 'long', holdMode: 'one_way_mode', size: '0.0100', avgPrice: '45173.4', markPrice: '45135.5', unrealisedPnl: '-0.38', marginSize: '11.35', liqPrice: '44608.7', leverage: '40', marginMode: 'crossed', totalFundingFee: '-0.01', positionStatus: 'normal' },
    { symbol: 'BTCUSDT', posSide: 'short', size: '0', avgPrice: '0' },
  ], 'snapshot'));
  const [p] = state().positions;
  assertEquals(state().positions.length, 1);
  assertEquals(p, { coin: 'BTC', size: 0.01, entry: 45_173.4, value: 0.01 * 45_135.5, pnl: -0.38, roe: -0.38 / 11.35, liquidation: 44_608.7, leverage: 40, cross: true, margin: 11.35, funding: -0.01, maint: undefined });
  assertEquals(state().twoSided, false);
});

test('the positions are read again now and then: what their liquidation price has become, and the maintenance margin', async () => {
  const { c, state, rest } = conn();
  const HELD = { symbol: 'BTCUSDT', posSide: 'long', holdMode: 'one_way_mode', avgPrice: '45000', markPrice: '45000', unrealisedPnl: '0', leverage: '40', marginMode: 'crossed' };
  let held: Record<string, string> = { ...HELD, total: '0.02', positionBalance: '22.5', liquidationPrice: '41000', mmr: '0.005' };
  c.rest = async (method: string, path: string, params: any) => (rest.push({ method, path, params }), { error: null, data: { list: path.endsWith('/current-position') ? [held] : [] } });
  // Nothing held, nothing asked.
  await c.readHeld();
  assertEquals(rest.length, 0);
  const pushed = (size: string) => c.onMessage(push('position', [{ ...HELD, size, marginSize: '22.5', liqPrice: '40000' }], 'snapshot'));
  pushed('0.02');
  // Just told of by the stream: REST may still say what was before.
  await c.readHeld();
  assertEquals(rest.filter((r) => r.path.endsWith('/current-position')).length, 0);
  c.heldAt = 0;
  await c.readHeld();
  assertEquals([state().positions[0]!.liquidation, state().positions[0]!.maint], [41_000, 0.005]);
  // A push without the rate keeps it.
  pushed('0.03');
  assertEquals([state().positions[0]!.size, state().positions[0]!.liquidation, state().positions[0]!.maint], [0.03, 40_000, 0.005]);
  // Asked before a push and answered after it: the push stands.
  c.heldAt = 0;
  const late = c.readHeld();
  held = { ...held, total: '0.02' };
  pushed('0.04');
  await late;
  assertEquals(state().positions[0]!.size, 0.04);
});

test("a short is a negative size, isolated is not cross, and hedge mode holds the account's two sides apart", () => {
  const { c, state } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'short', holdMode: 'hedge_mode', size: '0.5', avgPrice: '45000', markPrice: '44900', unrealisedPnl: '50', marginSize: '1125', liqPrice: '0', leverage: '20', marginMode: 'isolated' }], 'snapshot'));
  const [p] = state().positions;
  assertEquals(p!.size, -0.5);
  assertEquals(p!.cross, false);
  assertEquals(p!.liquidation, null);
  assertEquals(state().twoSided, true);
});

test('an ended position leaves the list', () => {
  const { c, state } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', positionStatus: 'ended' }]));
  assertEquals(state().positions, []);
});

test('an algo’s slice at the market, a limit to Bitget, is called a market order, after a refresh too', async () => {
  const { c, sent } = conn();
  await c.childPlace([{ id: c.childId('BTC', true), coin: 'BTC', buy: true, size: 0.01, price: 45_450, tif: 'Ioc', reduceOnly: false }, { id: c.childId('BTC'), coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc', reduceOnly: false }], 'Swarm');
  const [slice, rung] = sent.at(-1).args;
  assertEquals([slice.orderType, slice.timeInForce, slice.price], ['limit', 'ioc', '45450.0']);
  const { c: fresh } = conn();
  fresh.onMessage(push('order', [slice, rung].map((o, i) => ({ ...o, orderId: `${i + 1}`, cumExecQty: '0.0100', orderStatus: 'filled', createdTime: '1700000000000', updatedTime: '1700000001000' }))));
  assertEquals(fresh.lists.closed.map((o: any) => [o.cloid === slice.clientOid, o.kind]).sort(), [[false, 'Limit'], [true, 'Market']]);
});

test('a live order is open with what is left of it; filled, it leaves the open list for the history', () => {
  const { c, state } = conn();
  const o = { symbol: 'BTCUSDT', orderId: '1234567890123456789', clientOid: 'td1', side: 'buy', orderType: 'limit', price: '44000', qty: '0.0100', cumExecQty: '0.0040', timeInForce: 'post_only', reduceOnly: 'no', createdTime: '1700000000000', updatedTime: '1700000001000' };
  c.onMessage(push('order', [{ ...o, orderStatus: 'partially_filled' }]));
  const [open] = state().orders;
  assertEquals(state().orders.length, 1);
  assertEquals([open!.coin, open!.buy, open!.price, open!.size, open!.origSize, open!.kind, open!.tif, open!.reduceOnly, open!.cloid], ['BTC', true, 44_000, 0.006, 0.01, 'Limit', 'Alo', false, 'td1']);
  c.onMessage(push('order', [{ ...o, cumExecQty: '0.0100', orderStatus: 'filled' }]));
  assertEquals(state().orders, []);
  assertEquals(c.lists.closed[0].status, 'filled');
});

test("Bitget's 19-digit order ids keep their own small ids, the same each time", () => {
  const { c, state } = conn();
  const o = { symbol: 'BTCUSDT', side: 'sell', orderType: 'limit', price: '46000', qty: '0.01', cumExecQty: '0', orderStatus: 'live' };
  c.onMessage(push('order', [{ ...o, orderId: '1234567890123456789' }, { ...o, orderId: '1234567890123456790' }]));
  const [a, b] = state().orders;
  assert(a!.oid !== b!.oid);
  c.onMessage(push('order', [{ ...o, orderId: '1234567890123456789', price: '46100' }]));
  assertEquals(state().orders.find((x) => x.price === 46_100)!.oid, a!.oid);
});

test('a fill reads its side, open or close, fees and maker or taker, once however often it is pushed', () => {
  const { c, state } = conn();
  const f = { symbol: 'BTCUSDT', execId: '99', orderId: '1234567890123456789', clientOid: 'td1', side: 'sell', tradeSide: 'close', execPrice: '45200', execQty: '0.004', execPnl: '1.2', execTime: '1700000002000', tradeScope: 'taker', feeDetail: [{ feeCoin: 'USDT', fee: '-0.108' }] };
  c.onMessage(push('fill', [f]));
  c.onMessage(push('fill', [f]));
  assertEquals(state().fills.length, 1);
  const [x] = state().fills;
  assertEquals([x!.coin, x!.buy, x!.price, x!.size, x!.dir, x!.pnl, x!.fee, x!.crossed, x!.cloid, x!.time], ['BTC', false, 45_200, 0.004, 'Close Long', 1.2, 0.108, true, 'td1', 1_700_000_002_000]);
});

test("one TP / SL order holding both legs lists as a take profit and a stop, the whole position's", () => {
  const { c, state } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '555', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000', qty: '', createdTime: '1700000000000' }]));
  const tp = state().orders.find((o) => o.kind === 'Take Profit Market')!;
  const sl = state().orders.find((o) => o.kind === 'Stop Market')!;
  assertEquals([tp.trigger, tp.buy, tp.size, tp.reduceOnly, tp.positionTpsl], [47_000, false, 0.01, true, true]);
  assertEquals([sl.trigger, sl.buy, sl.size, sl.positionTpsl], [44_000, false, 0.01, true]);
});

test('a partial stop is a part of the position, not the whole one', () => {
  const { c, state } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '556', posSide: 'long', status: 'live', tpslMode: 'partial', triggerType: 'stopLoss', stopLoss: '43633', qty: '0.004' }]));
  const [sl] = state().orders;
  assertEquals([sl!.kind, sl!.trigger, sl!.size, sl!.positionTpsl], ['Stop Market', 43_633, 0.004, false]);
});

// ---- what tradoor sends ----

test("a limit buy goes on the socket as Bitget's place-order, with tradoor's partner code", async () => {
  const { c, sent } = conn();
  assertEquals(await c.place(order({ price: 44_000.06, size: 0.01234 })), null);
  assertEquals(sent.length, 1);
  const { args, ...m } = sent[0];
  assertEquals({ ...m, id: undefined }, { op: 'trade', id: undefined, category: 'usdt-futures', topic: 'place-order', apiCode: PARTNER.bitget });
  const { clientOid, ...o } = args[0];
  assert(/^td[0-9a-z]+$/.test(clientOid) && clientOid.length <= 32);
  // The size rounded down to the step, never up; the price to the tick.
  assertEquals(o, { symbol: 'BTCUSDT', qty: '0.0123', orderType: 'limit', side: 'buy', price: '44000.1', timeInForce: 'gtc' });
});

test('post-only, a reduce-only market sell, and an entry with its TP and SL', async () => {
  const { c, sent } = conn();
  await c.place(order({ tif: 'Alo' }));
  await c.place(order({ buy: false, kind: 'market', price: undefined, reduceOnly: true, guards: { ...DEFAULT_GUARDS, slippage: 0.02 } }));
  await c.place(order({ tp: 47_000, sl: 43_500 }));
  assertEquals(sent[0].args[0].timeInForce, 'post_only');
  const { clientOid: _, ...market } = sent[1].args[0];
  assertEquals(market, { symbol: 'BTCUSDT', qty: '0.0100', orderType: 'market', side: 'sell', reduceOnly: 'YES', slippageTolerance: '0.02' });
  assertEquals([sent[2].args[0].takeprofit, sent[2].args[0].stoploss], ['47000.0', '43500.0']);
});

test('in hedge mode an order says the side it opens or closes, and carries no reduce-only', async () => {
  const { c, sent } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', holdMode: 'hedge_mode', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  await c.place(order({ buy: true }));
  await c.place(order({ buy: false, price: 46_000, reduceOnly: true }));
  assertEquals([sent[0].args[0].side, sent[0].args[0].posSide, sent[0].args[0].reduceOnly], ['buy', 'long', undefined]);
  assertEquals([sent[1].args[0].side, sent[1].args[0].posSide, sent[1].args[0].reduceOnly], ['sell', 'long', undefined]);
});

test("what is refused before it is sent: a stop, a size under Bitget's least, past the price guard", async () => {
  const { c, sent } = conn();
  assert(/Stop orders on Bitget/.test(await c.place(order({ kind: 'stop', trigger: 46_000 }))));
  assert(/smallest size/.test(await c.place(order({ size: 0.00001 }))));
  assert(/price guard/.test(await c.place(order({ price: 50_000 }))));
  assertEquals(sent, []);
});

test("Bitget's refusal comes back in words", async () => {
  const { c } = conn((m) => ({ event: 'trade', id: m.id, code: '0', args: [{ code: '25232', msg: 'reduce only' }] }));
  assertEquals(await c.place(order({ reduceOnly: true })), 'Reduce only, and there is no position for it to reduce');
  const { c: d } = conn((m) => ({ event: 'error', id: m.id, code: '99999', msg: 'something new' }));
  assertEquals(await d.place(order({})), 'something new (99999)');
});

test('locked keys send nothing, though the socket is still logged in, and say so', async () => {
  const { c, sent, rest } = conn();
  c.onMessage(push('order', [{ symbol: 'BTCUSDT', orderId: '777', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'live' }]));
  const said: string[] = [];
  c.hub.env.activity = () => (state: string) => void said.push(state);
  c.hub.env.secret = async () => Promise.reject(new Error('locked'));
  const LOCKED = 'The keys are locked: unlock them to trade';
  const o = c.state.orders[0];
  assertEquals(await c.place(order({})), LOCKED);
  assertEquals(await c.place(order({ kind: 'market' })), LOCKED);
  assertEquals(await c.move(o, 43_950), LOCKED);
  assertEquals(await c.cancel([{ coin: 'BTC', oid: o.oid }]), LOCKED);
  assertEquals([sent, rest], [[], []]);
  assertEquals(said, Array(4).fill(['sent', 'refused']).flat());
});

test('each order reads the key once more, which is what keeps the keys open while trading', async () => {
  const { c, sent } = conn();
  let read = 0;
  const bytes: Uint8Array[] = [];
  c.hub.env.secret = async () => (read++, bytes.push(new TextEncoder().encode('{"k":"k","s":"s","p":"p"}')), bytes.at(-1));
  await c.place(order({}));
  await c.place(order({ kind: 'market' }));
  assertEquals([sent.length, read], [2, 2]);
  assert(bytes.every((b) => b.every((x) => x === 0)), 'the key left in memory');
});

test('a fault of Bitget’s own leaves it open whether the order was taken, and is not read as a refusal', async () => {
  for (const code of ['25000', '25001']) {
    const { c } = conn((m) => ({ event: 'error', id: m.id, code, msg: 'whatever it says' }));
    const no = await c.place(order({}));
    assert(/check the order before sending it again/.test(no) && unanswered(no), no);
  }
});

test('an order is cancelled and moved on the socket; a TP / SL over REST, as Bitget keeps them apart', async () => {
  const { c, sent, rest } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  c.onMessage(push('order', [{ symbol: 'BTCUSDT', orderId: '777', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'live' }]));
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '888', posSide: 'long', status: 'live', tpslMode: 'full', stopLoss: '43000', triggerType: 'stopLoss' }]));
  const limit = c.state.orders.find((o: any) => o.kind === 'Limit');
  const stop = c.state.orders.find((o: any) => o.kind === 'Stop Market');
  await c.move(limit, 43_950);
  await c.cancel([{ coin: 'BTC', oid: limit.oid }]);
  assertEquals(sent.map((m) => [m.topic, m.args[0]]), [
    ['modify-order', { orderId: '777', symbol: 'BTCUSDT', price: '43950.0', autoCancel: 'no' }],
    ['cancel-order', { orderId: '777' }],
  ]);
  await c.move(stop, 43_100);
  await c.cancel([{ coin: 'BTC', oid: stop.oid }]);
  const posts = rest.filter((r) => r.method === 'POST');
  assertEquals(posts.map((r) => [r.path, r.params]), [
    ['/api/v3/trade/modify-strategy-order', { category: 'USDT-FUTURES', orderId: '888', qty: '0.0100', stopLoss: '43100.0' }],
    ['/api/v3/trade/cancel-strategy-order', { category: 'USDT-FUTURES', orderId: '888' }],
  ]);
});

test("a position's TP / SL: the whole one placed, then changed where it is; a part of it beside", async () => {
  const { c, rest } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  await c.exits('BTC', 47_000, 44_000);
  const [placed] = rest.filter((r) => r.method === 'POST');
  const { clientOid: _, ...whole } = placed!.params;
  assertEquals(whole, { category: 'USDT-FUTURES', symbol: 'BTCUSDT', posSide: 'long', marginMode: 'crossed', tpTriggerBy: 'mark', slTriggerBy: 'mark', tpOrderType: 'market', slOrderType: 'market', type: 'tpsl', tpslMode: 'full', takeProfit: '47000.0', stopLoss: '44000.0' });
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '900', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000' }]));
  await c.exits('BTC', null, 44_500);
  await c.exits('BTC', 48_000, null, 0.5);
  const [, changed, part] = rest.filter((r) => r.method === 'POST');
  assertEquals([changed!.path, changed!.params], ['/api/v3/trade/modify-strategy-order', { category: 'USDT-FUTURES', orderId: '900', qty: '0.0100', stopLoss: '44500.0' }]);
  assertEquals([part!.path, part!.params.tpslMode, part!.params.qty, part!.params.takeProfit, part!.params.stopLoss], ['/api/v3/trade/place-strategy-order', 'partial', '0.0050', '48000.0', undefined]);
  assertEquals([part!.params.tpTriggerBy, part!.params.slTriggerBy, part!.params.slOrderType], ['mark', undefined, undefined], 'a TP alone carries no SL settings');
});

test("a position's SL alone, or TP alone, goes with its own settings only", async () => {
  const { c, rest } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'short', size: '0.02', avgPrice: '45000', marginMode: 'isolated' }], 'snapshot'));
  await c.exits('BTC', null, 46_000);
  const [sl] = rest.filter((r) => r.method === 'POST');
  const { clientOid: _, ...alone } = sl!.params;
  assertEquals(alone, { category: 'USDT-FUTURES', symbol: 'BTCUSDT', posSide: 'short', marginMode: 'isolated', slTriggerBy: 'mark', slOrderType: 'market', type: 'tpsl', tpslMode: 'full', stopLoss: '46000.0' });
  const { c: c2, rest: rest2 } = conn();
  c2.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  await c2.exits('BTC', 47_000, null);
  const [tp] = rest2.filter((r) => r.method === 'POST');
  assertEquals([tp!.params.takeProfit, tp!.params.tpTriggerBy, tp!.params.tpOrderType, tp!.params.stopLoss, tp!.params.slTriggerBy], ['47000.0', 'mark', 'market', undefined, undefined]);
});

test("an algo's orders: several at once as one batch, reduce-only ones one by one, each by tradoor's id", async () => {
  const { c, sent } = conn();
  const kid = (id: string, price: number, reduceOnly = false) => ({ id, coin: 'BTC', buy: true, size: 0.002, price, tif: 'Alo' as const, reduceOnly });
  await c.childPlace([kid('a', 44_000), kid('b', 43_900), kid('c', 43_800)], 'Scale');
  await c.childPlace([kid('d', 44_000, true), kid('e', 43_900, true)], 'Close');
  assertEquals(sent.map((m) => [m.topic, m.args.map((a: any) => a.clientOid)]), [['batch-place', ['a', 'b', 'c']], ['place-order', ['d']], ['place-order', ['e']]]);
  assertEquals(sent[0].args[1], { symbol: 'BTCUSDT', qty: '0.0020', orderType: 'limit', price: '43900.0', timeInForce: 'post_only', clientOid: 'b', side: 'buy' });
  await c.childMove(kid('a', 44_050), null);
  await c.childCancel([kid('a', 0), kid('b', 0)], null);
  assertEquals(sent.slice(3).map((m) => [m.topic, m.args]), [
    ['modify-order', [{ clientOid: 'a', symbol: 'BTCUSDT', price: '44050.0', autoCancel: 'no' }]],
    ['batch-cancel', [{ clientOid: 'a' }, { clientOid: 'b' }]],
  ]);
});

test("an algo's order reads back from what Bitget pushes: open, then filled at its average", () => {
  const { c } = conn();
  const kid = { id: 'td-kid', coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc' as const, reduceOnly: false };
  c.onMessage(push('order', [{ symbol: 'BTCUSDT', orderId: '1', clientOid: 'td-kid', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0.004', orderStatus: 'partially_filled' }]));
  assertEquals(c.childState(kid), { open: true, remaining: 0.006, filled: 0.004, avg: 0, known: true, sure: true });
  c.onMessage(push('order', [{ symbol: 'BTCUSDT', orderId: '1', clientOid: 'td-kid', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0.01', orderStatus: 'filled' }]));
  c.onMessage(push('fill', [
    { symbol: 'BTCUSDT', execId: '1', orderId: '1', clientOid: 'td-kid', side: 'buy', execPrice: '44000', execQty: '0.004', execTime: '1' },
    { symbol: 'BTCUSDT', execId: '2', orderId: '1', clientOid: 'td-kid', side: 'buy', execPrice: '43990', execQty: '0.006', execTime: '2' },
  ]));
  const s = c.childState(kid);
  assertEquals([s.open, s.filled, s.known, Math.round(s.avg * 100) / 100], [false, 0.01, true, 43_994]);
});

/** An algo's order as Bitget answers when asked for it by tradoor's id. */
const INFO = { symbol: 'BTCUSDT', category: 'USDT-FUTURES', orderId: '9', clientOid: 'td-kid', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', timeInForce: 'gtc' };

test('an algo asks what became of an order nothing was heard of: over, with what it filled, and an older list does not open it again', async () => {
  const { c } = conn();
  const kid = { id: 'td-kid', coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc' as const, reduceOnly: false };
  await c.childPlace([kid], null);
  assertEquals([c.childState(kid).open, c.childState(kid).sure], [false, false]);
  const asked: any[] = [];
  const before = c.lists.asking();
  c.rest = async (...a: any[]) => (asked.push(a), { error: null, data: { ...INFO, cumExecQty: '0.01', avgPrice: '43995', orderStatus: 'filled' } });
  assertEquals(await c.childLook(kid), 'over');
  assertEquals(asked, [['GET', '/api/v3/trade/order-info', { clientOid: 'td-kid' }]]);
  assertEquals(c.childState(kid), { open: false, remaining: 0, filled: 0.01, avg: 43_995, known: true, sure: true });
  c.readOrders([{ ...INFO, cumExecQty: '0', orderStatus: 'live' }], before, 'perp');
  assertEquals([c.childState(kid).open, c.childState(kid).filled], [false, 0.01]);
});

test('an algo is told an order never got there only when Bitget says so: an answer that names no order, or none at all, is no answer', async () => {
  const { c } = conn();
  const kid = { id: 'td-kid', coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc' as const, reduceOnly: false };
  await c.childPlace([kid], null);
  const says = async (r: any) => ((c.rest = async () => r), await c.childLook(kid));
  assertEquals(await says({ error: 'Bitget has no such order', data: null }), 'absent');
  assertEquals(await says({ error: 'The data of the order cannot be found, please confirm the order number (40109)', data: null }), 'absent');
  assertEquals(await says({ error: null, data: null }), 'refused');
  assertEquals(await says({ error: null, data: { list: [] } }), 'refused');
  assertEquals(await says({ error: "tradoor's server did not answer in 15 s", data: null }), 'unanswered');
  assertEquals(await says({ error: 'Too Many Requests (429)', data: null }), 'unanswered');
  assertEquals(await says({ error: 'The API key lacks a permission this needs', data: null }), 'refused');
});

test("an algo's orders refused, or not sent after one that was, are known not to be there", async () => {
  const { c } = conn((m) => ({ event: 'error', id: m.id, code: '25232', msg: 'no' }));
  const kid = (id: string) => ({ id, coin: 'BTC', buy: true, size: 0.002, price: 44_000, tif: 'Gtc' as const, reduceOnly: true });
  const list = [kid('a'), kid('b')];
  assertEquals(await c.childPlace(list, null), 'Reduce only, and there is no position for it to reduce');
  assertEquals(list.map((k) => [c.childState(k).open, c.childState(k).sure]), [[false, true], [false, true]]);
});

test("every order tradoor places on Bitget carries its partner code: an entry of each kind and an algo's, alone or in a batch", async () => {
  const { c, sent } = conn();
  const kid = (id: string, price: number, reduceOnly = false) => ({ id, coin: 'BTC', buy: true, size: 0.002, price, tif: 'Gtc' as const, reduceOnly });
  await c.place(order({}));
  await c.place(order({ tif: 'Alo', tp: 47_000, sl: 43_000 }));
  await c.place(order({ kind: 'market', price: undefined, reduceOnly: true }));
  await c.childPlace([kid('a', 44_000), kid('b', 43_900)], 'Scale');
  await c.childPlace([kid('c', 44_000, true)], 'Close');
  const placing = sent.filter((m) => m.topic === 'place-order' || m.topic === 'batch-place');
  assertEquals(placing.length, 5);
  for (const m of placing) assertEquals(m.apiCode, PARTNER.bitget, m.topic);
});

test('watching only: nothing is sent', async () => {
  const { c, sent } = conn();
  c.ref = { ...REF, mode: 'watch' };
  assert(/Watching only/.test(await c.place(order({}))));
  assertEquals(sent, []);
});

test('an order refused for the position mode goes once more in the other mode, and the mode is kept', async () => {
  const { c, sent, state } = conn((m) => ({ event: 'trade', id: m.id, code: '0', args: m.args.map((a: any) => ({ code: a.posSide ? '0' : '40774' })) }));
  assertEquals(await c.place(order({ kind: 'market', price: undefined })), null);
  assertEquals(sent.length, 2);
  assertEquals(sent[0].args[0].posSide, undefined);
  assertEquals(sent[1].args[0].posSide, 'long');
  assert(sent[0].args[0].clientOid !== sent[1].args[0].clientOid);
  assertEquals(state().twoSided, true);
});

test('the position mode is read from the account settings, with no position open', async () => {
  const { c, state } = conn();
  c.rest = async (_m: string, path: string) => ({ error: null, data: path === '/api/v3/account/settings' ? { holdMode: 'hedge_mode' } : { list: [] } });
  await c.snapshot(true);
  assertEquals(state().twoSided, true);
});

test("a market's leverage is read from the account settings on connecting, with no position open", async () => {
  const { c, state } = conn();
  c.available = 1000;
  const settings = { holdMode: 'one_way_mode', symbolConfigList: [{ category: 'USDT-FUTURES', symbol: 'BTCUSDT', marginMode: 'crossed', leverage: '150' }, { category: 'COIN-FUTURES', symbol: 'BTCUSD', marginMode: 'isolated', leverage: '3' }] };
  c.rest = async (_m: string, path: string) => ({ error: null, data: path === '/api/v3/account/settings' ? settings : { list: [] } });
  // As on connecting: the socket up, the orders and fills read, and the settings with them.
  await c.snapshot(false, true);
  assertEquals(state().assetData.BTC?.leverage, 150);
  assertEquals(state().assetData.BTC?.cross, true);
  // Its sizes at that leverage, not at 10×.
  assertEquals(Math.round(state().assetData.BTC!.maxBuy * 45_000.05), 150_000);
});

test('a leverage set stays after the account is read again', async () => {
  const { c, state } = conn();
  c.rest = async (_m: string, path: string) => ({ error: null, data: path === '/api/v3/account/settings' ? { symbolConfigList: [{ category: 'USDT-FUTURES', symbol: 'BTCUSDT', marginMode: 'crossed', leverage: '150' }] } : { list: [] } });
  await c.snapshot(false, true);
  // A fresh state, as after the account's sizes are worked out anew: the setting still gives 150×.
  c.state.assetData = {};
  c.sizes();
  assertEquals(state().assetData.BTC?.leverage, 150);
});

test('the equity follows a position as its price moves, between account pushes', () => {
  const { c, state } = conn();
  c.hub.marks = { BTC: 45_000 };
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', holdMode: 'one_way_mode', size: '0.1', avgPrice: '45000', markPrice: '45000', unrealisedPnl: '0', marginSize: '45', leverage: '100', marginMode: 'crossed' }], 'snapshot'));
  c.onMessage(push('account', [{ totalEquity: '100', imr: '45', coin: [{ coin: 'USDT', available: '55' }] }], 'snapshot'));
  assertEquals(state().value, 100);
  // The mark up 100: the long 0.1 up 10, and the equity with it, with no account push.
  c.hub.marks = { BTC: 45_100 };
  c.priced();
  assertEquals(Math.round(state().value * 100) / 100, 110);
});

test('a fill reads the balance again, for the margin in use and what is free', async () => {
  const { c, state, rest } = conn();
  c.stopped = false;
  c.rest = async (_m: string, path: string) => (rest.push({ method: 'GET', path, params: {} }), { error: null, data: path === '/api/v3/account/assets' ? { accountEquity: '4.82', imr: '1.43', assets: [{ coin: 'USDT', available: '3.39' }] } : { list: [] } });
  c.onMessage(push('fill', [{ symbol: 'BTCUSDT', orderId: '1', execId: '9', side: 'sell', execPrice: '45000', execQty: '0.0001', execTime: String(Date.now()), fee: [] }]));
  await new Promise((r) => setTimeout(r, 1100));
  assertEquals(rest.some((r) => r.path === '/api/v3/account/assets'), true);
  assertEquals([state().value, state().marginUsed, state().withdrawable], [4.82, 1.43, 3.39]);
});

test("removing a position's TP keeps its SL: the order holding both cancelled, the SL placed again alone", async () => {
  const { c, rest } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  // Set one at a time, as the user did: Bitget's one order for the whole position holds both.
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '901', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000' }]));
  const tp = c.state.orders.find((o: any) => o.kind === 'Take Profit Market');
  assertEquals(await c.cancel([{ coin: 'BTC', oid: tp.oid }]), null);
  const posts = rest.filter((r) => r.method === 'POST');
  assertEquals(posts.map((r) => r.path), ['/api/v3/trade/cancel-strategy-order', '/api/v3/trade/place-strategy-order']);
  const again = posts[1]!.params;
  assertEquals([again.tpslMode, again.stopLoss, again.takeProfit, again.posSide, again.type], ['full', '44000.0', undefined, 'long', 'tpsl']);
});

test('removing both legs places nothing again', async () => {
  const { c, rest } = conn();
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '902', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000' }]));
  await c.cancel(c.state.orders.filter((o: any) => o.trigger !== null).map((o: any) => ({ coin: 'BTC', oid: o.oid })));
  assertEquals(rest.filter((r) => r.method === 'POST').map((r) => r.path), ['/api/v3/trade/cancel-strategy-order']);
});

const bothWays = (c: any) => c.onMessage(push('position', [
  { symbol: 'BTCUSDT', posSide: 'long', holdMode: 'hedge_mode', size: '0.01', avgPrice: '45000', markPrice: '45000', marginMode: 'crossed' },
  { symbol: 'BTCUSDT', posSide: 'short', holdMode: 'hedge_mode', size: '0.02', avgPrice: '45000', markPrice: '45000', marginMode: 'crossed' },
], 'snapshot'));

test("held both ways, the short's SL is kept on the short when its TP is removed", async () => {
  const { c, rest } = conn();
  bothWays(c);
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '950', posSide: 'short', status: 'live', tpslMode: 'full', takeProfit: '43000', stopLoss: '46000' }]));
  await c.cancel([{ coin: 'BTC', oid: c.state.orders.find((o: any) => /Take Profit/.test(o.kind)).oid }]);
  const again = rest.filter((r) => r.method === 'POST').at(-1)!.params;
  assertEquals([again.posSide, again.stopLoss, again.slOrderType], ['short', '46000.0', 'market']);
});

test('a limit TP kept when its SL is removed stays a limit, at its price', async () => {
  const { c, rest } = conn();
  bothWays(c);
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '951', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000', tpOrderType: 'limit', tpLimitPrice: '46990' }]));
  await c.cancel([{ coin: 'BTC', oid: c.state.orders.find((o: any) => /Stop/.test(o.kind)).oid }]);
  const again = rest.filter((r) => r.method === 'POST').at(-1)!.params;
  assertEquals([again.posSide, again.takeProfit, again.tpOrderType, again.tpLimitPrice], ['long', '47000.0', 'limit', '46990.0']);
});

test('held both ways, a TP or SL goes on the side its price is for, and changes that side\'s order alone', async () => {
  const { c, rest } = conn();
  bothWays(c);
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '952', posSide: 'long', status: 'live', tpslMode: 'full', stopLoss: '44000' }]));
  await c.exits('BTC', 43_000, 46_000);
  await c.exits('BTC', null, 44_500);
  const posts = rest.filter((r) => r.method === 'POST');
  assertEquals([posts[0]!.path, posts[0]!.params.posSide], ['/api/v3/trade/place-strategy-order', 'short']);
  assertEquals([posts[1]!.path, posts[1]!.params.orderId, posts[1]!.params.qty], ['/api/v3/trade/modify-strategy-order', '952', '0.0100']);
  assertEquals(typeof (await c.exits('BTC', 46_000, 46_500)), 'string', 'both above the price: neither side');
  assertEquals(rest.filter((r) => r.method === 'POST').length, 2);
});

test('an SL that cannot be placed again says so', async () => {
  const { c } = conn();
  bothWays(c);
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '953', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000' }]));
  const rested = c.rested.bind(c);
  c.rested = (what: string, path: string, params: any) => (path.endsWith('place-strategy-order') ? Promise.resolve({ error: 'refused', data: null }) : rested(what, path, params));
  const no = await c.cancel([{ coin: 'BTC', oid: c.state.orders.find((o: any) => /Take Profit/.test(o.kind)).oid }]);
  assertEquals(/stop loss at 44000 .*set it again/.test(no ?? ''), true);
});

/** Bitget's own answers over REST, through tradoor's server: `says` a path's code and message. */
function answering(c: any, says: (path: string) => [string, string]) {
  delete c.rest;
  const was = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    const [code, msg] = says(JSON.parse(init.body).path);
    return new Response(JSON.stringify({ code, msg, data: { list: [] } }));
  }) as typeof fetch;
  return () => void (globalThis.fetch = was);
}
const GONE_TPSL: [string, string] = ['25575', 'Failed to stop the strategy because the corresponding strategy ID could not be found'];

test('a position closed is closed: its TP and SL, which Bitget took off with it before tradoor asked, are no refusal', async () => {
  const { c } = conn();
  bothWays(c);
  c.onMessage(push('strategy-order', [
    { symbol: 'BTCUSDT', orderId: '970', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000' },
    { symbol: 'BTCUSDT', orderId: '971', posSide: 'long', status: 'live', tpslMode: 'partial', qty: '0.005', stopLoss: '44000' },
  ]));
  const noted: string[] = [];
  c.hub.env.activity = (_: string, what: string) => (how: string) => how === 'refused' && noted.push(what);
  const asked: string[] = [];
  const back = answering(c, (path) => (asked.push(path), path.endsWith('cancel-strategy-order') ? GONE_TPSL : ['00000', 'success']));
  try {
    assertEquals(await c.flatten('BTC', { maxUsd: 0, band: 0, slippage: 0.01 }, true), null);
    assertEquals([asked.filter((p) => p.endsWith('cancel-strategy-order')).length, noted], [2, []]);
  } finally {
    back();
  }
});

test('closed, and its TP / SL could not be taken off for another reason: said as that, not as a close refused', async () => {
  const { c } = conn();
  bothWays(c);
  c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '972', posSide: 'long', status: 'live', tpslMode: 'full', stopLoss: '44000' }]));
  const back = answering(c, (path) => (path.endsWith('cancel-strategy-order') ? ['40010', 'Request timed out'] : ['00000', 'success']));
  try {
    assertEquals(await c.flatten('BTC', { maxUsd: 0, band: 0, slippage: 0.01 }, true), 'Closed, but its TP / SL could not be taken off: Request timed out (40010)');
  } finally {
    back();
  }
});

test('a close refused keeps the TP / SL and the reduce-only orders of that side: one coin closed, or the kill switch', async () => {
  for (const coin of ['BTC', null]) {
    const { c, sent, rest } = conn((m) => (m.args[0].posSide === 'long' ? { event: 'error', id: m.id, code: '40010', msg: 'Request timed out' } : { event: 'trade', id: m.id, code: '0', args: [{ code: '0' }] }));
    bothWays(c);
    c.onMessage(push('strategy-order', [
      { symbol: 'BTCUSDT', orderId: '980', posSide: 'long', status: 'live', tpslMode: 'full', stopLoss: '44000' },
      { symbol: 'BTCUSDT', orderId: '981', posSide: 'short', status: 'live', tpslMode: 'full', stopLoss: '46000' },
    ]));
    c.onMessage(push('order', [{ symbol: 'BTCUSDT', orderId: '5', side: 'sell', posSide: 'long', orderType: 'limit', price: '47000', qty: '0.002', cumExecQty: '0', orderStatus: 'live', reduceOnly: 'yes' }]));
    assertEquals(await c.flatten(coin, { maxUsd: 0, band: 0, slippage: 0.01 }), 'BTC: Request timed out (40010) (its TP / SL are kept)');
    assertEquals([sent.map((m) => m.topic), rest.filter((r) => r.method === 'POST').map((r) => r.params.orderId)], [['place-order', 'place-order'], ['981']]);
  }
});

test('a reduce-only order that ended with the position is no refusal of the close either, alone or among several', async () => {
  for (const ids of [['1'], ['1', '2']]) {
    const { c } = conn((m) => (m.topic === 'place-order' ? { event: 'trade', id: m.id, code: '0', args: [{ code: '0' }] } : ids.length === 1 ? { event: 'error', id: m.id, code: '25204', msg: 'Order does not exist' } : { event: 'trade', id: m.id, code: '0', args: m.args.map(() => ({ code: '25204', msg: 'Order does not exist' })) }));
    bothWays(c);
    c.onMessage(push('order', ids.map((orderId) => ({ symbol: 'BTCUSDT', orderId, side: 'sell', posSide: 'long', orderType: 'limit', price: '47000', qty: '0.002', cumExecQty: '0', orderStatus: 'live', reduceOnly: 'yes' }))));
    assertEquals(c.state.orders.length, ids.length);
    assertEquals(await c.flatten('BTC', { maxUsd: 0, band: 0, slippage: 0.01 }, true), null);
  }
});

test('held both ways, closing one side leaves the other and its TP / SL', async () => {
  const { c, sent, rest } = conn();
  bothWays(c);
  c.onMessage(push('strategy-order', [
    { symbol: 'BTCUSDT', orderId: '960', posSide: 'long', status: 'live', tpslMode: 'full', stopLoss: '44000' },
    { symbol: 'BTCUSDT', orderId: '961', posSide: 'short', status: 'live', tpslMode: 'full', stopLoss: '46000' },
  ]));
  const g = { maxUsd: 0, band: 0, slippage: 0.01 };
  await c.flatten('BTC', g, true);
  assertEquals(sent.map((m) => [m.topic, m.args[0].side, m.args[0].posSide, m.args[0].qty]), [['place-order', 'sell', 'long', '0.0100']]);
  assertEquals(rest.filter((r) => r.method === 'POST').map((r) => r.params.orderId), ['960']);
  // No side given: both, as the kill switch.
  await c.flatten('BTC', g);
  assertEquals(sent.length, 3);
});

test('in one-way mode Bitget says only buy_single and sell_single: a close is still a close', () => {
  const { c, state } = conn();
  const f = (id: string, side: string, price: string, size: string, at: number, pnl: string) => ({ symbol: 'BTCUSDT', execId: id, orderId: `9${id}`, side, tradeSide: `${side}_single`, execPrice: price, execQty: size, execPnl: pnl, execTime: String(at), tradeScope: 'taker', feeDetail: [] });
  const list = [f('1', 'buy', '46763.9', '0.0042', 1_798_100_000_000, '0.26'), f('2', 'buy', '46774.6', '0.0021', 1_798_100_004_000, '0'), f('3', 'buy', '46778', '0.0021', 1_798_100_005_000, '0'), f('4', 'sell', '49672.4', '0.0021', 1_798_190_000_000, '6.08181')];
  c.onMessage(push('fill', list));
  const before = structuredClone(state());
  before.positions = [{ coin: 'BTC', size: 0.0021, entry: 46_776.3 } as any];
  c.onMessage(push('fill', [f('5', 'sell', '49660.1', '0.0021', 1_798_190_021_000, '6.05598')]));
  const names = fillNames(state().fills, () => 0);
  assertEquals(state().fills.map((x) => names.get(x.tid) ?? x.dir), ['Close Long', 'Close Long', 'Open Long', 'Open Long', 'Close Short']);
  // What is said of it as it fills: a position closed, not an entry.
  assertEquals(fillEvents(newSeen(0), before, state(), 1_798_190_021_000).at(-1)?.kind, 'close');
});

test('every word Bitget has for a fill is read, in either position mode', () => {
  const did = (tradeSide: string, side: string, hedge = false, more = {}) => didOf({ tradeSide, side, ...more }, hedge);
  // By Bitget itself: a liquidation, a part of one, a delivery, an auto-deleveraging.
  assertEquals(['burst_sell_single', 'reduce_sell_single', 'delivery_sell_single', 'dte_sys_adl_sell_in_single_side_mode'].map((w) => did(w, 'sell')), Array(4).fill('Close Long'));
  assertEquals([did('burst_buy_single', 'buy'), did('buy_single', 'buy'), did('sell_single', 'sell'), did('', 'buy'), did('open', 'buy')], ['Close Short', 'Buy', 'Sell', 'Buy', 'Buy']);
  // Held both ways: the word and the side it holds.
  assertEquals([did('open', 'sell', true, { holdSide: 'short' }), did('close', 'buy', true, { holdSide: 'short' }), did('open', 'buy', true), did('close', 'sell', true)], ['Open Short', 'Close Short', 'Open Long', 'Close Long']);
  assertEquals(['open_long', 'close_long', 'open_short', 'burst_close_short', 'dte_migrate_position_open_long'].map((w) => did(w, 'buy', true)), ['Open Long', 'Close Long', 'Open Short', 'Close Short', 'Open Long']);
});

const twoExits = (c: any) => c.onMessage(push('strategy-order', [
  { symbol: 'BTCUSDT', orderId: '970', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000' },
  { symbol: 'BTCUSDT', orderId: '971', posSide: 'short', status: 'live', tpslMode: 'full', takeProfit: '43000', stopLoss: '46000' },
]));

test('several cancelled at once: one refused stops none of the others, nor a stop from being placed again', async () => {
  const { c, sent, rest } = conn();
  bothWays(c);
  twoExits(c);
  c.onMessage(push('order', [{ symbol: 'BTCUSDT', orderId: '980', side: 'buy', posSide: 'long', orderType: 'limit', price: '40000', qty: '0.01', orderStatus: 'live' }]));
  const real = c.rest;
  c.rest = async (method: string, path: string, params: any) => (await real(method, path, params), path.endsWith('cancel-strategy-order') && params.orderId === '970' ? { error: 'refused', data: null } : { error: null, data: { list: [] } });
  const oids = c.state.orders.filter((o: any) => o.trigger === null || /Take Profit/.test(o.kind)).map((o: any) => ({ coin: 'BTC', oid: o.oid }));
  assertEquals(oids.length, 3);
  assertEquals(await c.cancel(oids), 'refused');
  assertEquals(sent.map((m) => m.topic), ['cancel-order']);
  const again = rest.filter((r) => r.path.endsWith('place-strategy-order'));
  assertEquals(again.map((r) => [r.params.posSide, r.params.stopLoss]), [['short', '46000.0']]);
});

test('a TP changed, or moved, and the SL then removed: the TP is placed again at its new price', async () => {
  for (const change of [(c: any) => c.exits('BTC', 48_000, null), (c: any) => c.move(c.state.orders.find((o: any) => /Take Profit/.test(o.kind)), 48_000)]) {
    const { c, rest } = conn();
    c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', markPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
    c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '972', posSide: 'long', status: 'live', tpslMode: 'full', takeProfit: '47000', stopLoss: '44000' }]));
    // The exchange's own word of the change comes later.
    c.snapshot = async () => {};
    const sl = c.state.orders.find((o: any) => /Stop/.test(o.kind)).oid;
    await change(c);
    await c.cancel([{ coin: 'BTC', oid: sl }]);
    assertEquals(rest.filter((r) => r.method === 'POST').at(-1)!.params.takeProfit, '48000.0');
  }
});

test("in hedge mode a resting close is read as one by its side and posSide, with no reduce-only flag", () => {
  const { c } = conn();
  bothWays(c);
  c.onMessage(push('order', [
    { symbol: 'BTCUSDT', orderId: '990', side: 'sell', posSide: 'long', orderType: 'limit', price: '46000', qty: '0.01', orderStatus: 'live', reduceOnly: 'no' },
    { symbol: 'BTCUSDT', orderId: '991', side: 'sell', posSide: 'short', orderType: 'limit', price: '46000', qty: '0.01', orderStatus: 'live', reduceOnly: 'no' },
  ]));
  assertEquals(c.state.orders.map((o: any) => o.reduceOnly), [true, false]);
});

test('opened on the laptop and closed on the phone, each with a key of its own: the journal is told of one trade', async () => {
  const at = 1_766_588_400_000;
  // As each comes: pushed as it happens, or read back over REST, some ms later by Bitget's own time there.
  const fill = (execId: string, side: string, price: string, t: number, rest = false) => ({ symbol: 'BTCUSDT', category: 'USDT-FUTURES', execId, orderId: `o${execId}`, side, execPrice: price, execQty: '0.01', tradeSide: side === 'buy' ? 'open' : 'close', feeDetail: [{ feeCoin: 'USDT', fee: '-0.1' }], ...(rest ? { createdTime: String(t + 7) } : { execTime: String(t) }) });
  const held = (c: any, size: string) => c.onMessage(push('position', size === '0' ? [] : [{ symbol: 'BTCUSDT', posSide: 'long', holdMode: 'one_way_mode', size, avgPrice: '47000', markPrice: '46900', marginMode: 'crossed', leverage: '10' }], 'snapshot'));
  const device = async (key: string, fills: unknown[]) => {
    const { c } = conn();
    c.ref = { ...c.ref, owner: key };
    c.rest = async (_m: string, path: string, params: any) => ({ error: null, data: path.endsWith('/account/settings') ? { uid: '1234567890', holdMode: 'one_way_mode' } : path.endsWith('/trade/fills') && params.category === 'USDT-FUTURES' ? { list: fills } : { list: [] } });
    await c.snapshot(false, true);
    return { c, told: () => tradesOf(c.ref, c.state, () => 'bitget-perp:BTCUSDT') };
  };
  const laptop = await device('LaptopKey', []);
  laptop.c.onMessage(push('fill', [fill('1', 'buy', '47000', at)]));
  held(laptop.c, '0.01');
  const phone = await device('PhoneKey', [fill('1', 'buy', '47000', at, true)]);
  held(phone.c, '0.01');
  phone.c.onMessage(push('strategy-order', [{ symbol: 'BTCUSDT', orderId: '980', posSide: 'long', status: 'live', tpslMode: 'full', stopLoss: '46000' }]));
  assertEquals(phone.told().map((t) => [t.closedAt, t.stop]), [[undefined, 46_000]]);
  // Closed on the phone, its stop gone before tradoor asked: what the close answers changes nothing of what filled.
  const back = answering(phone.c, (path) => (path.endsWith('cancel-strategy-order') ? GONE_TPSL : ['00000', 'success']));
  try {
    assertEquals(await phone.c.flatten('BTC', { maxUsd: 0, band: 0, slippage: 0.01 }), null);
  } finally {
    back();
  }
  for (const { c } of [laptop, phone]) (c.onMessage(push('fill', [fill('2', 'sell', '46800', at + 60_000)])), held(c, '0'));
  const [l, p] = [laptop.told(), phone.told()];
  assertEquals([l.length, p.length], [1, 1]);
  assertEquals([l[0]!.source, p[0]!.source], [`bitget:mainnet:1234567890:BTC:${at}`, `bitget:mainnet:1234567890:BTC:${at + 7}`].map((s) => s.replace('mainnet', laptop.c.ref.network)));
  assertEquals([l[0]!.was, p[0]!.was], [`bitget:${laptop.c.ref.network}:laptopkey:BTC:${at}`, `bitget:${laptop.c.ref.network}:phonekey:BTC:${at + 7}`]);
  for (const t of [l[0]!, p[0]!]) assertEquals([t.side, t.entry, t.exit, t.closedAt], ['long', 47_000, 46_800, at + 60_000]);
});

// ---- the perpetuals priced in USDC, and USDC as margin ----

const BTC_USDC = { ...BTC, coin: 'BTC-USDC', symbol: 'BTCPERP', maxLeverage: 125 };
const HELD = { symbol: 'BTCPERP', posSide: 'long', holdMode: 'one_way_mode', total: '0.0200', avgPrice: '45000', markPrice: '45100', unrealisedPnl: '2', positionBalance: '9', liquidationPrice: '40000', leverage: '100', marginMode: 'crossed' };

/** The same, on an exchange whose USDC markets are read; `lists` is what REST answers, by path and category. */
function usdcConn(lists: Record<string, unknown> = {}) {
  const r = conn();
  const hub = r.c.hub;
  hub.usdc = 'there';
  hub.byCoin.set('BTC-USDC', BTC_USDC);
  hub.bySymbol.set('BTCPERP', BTC_USDC);
  hub.books['BTC-USDC'] = { bid: 45_000, ask: 45_000.1 };
  r.c.rest = async (method: string, path: string, params: any) => (r.rest.push({ method, path, params }), { error: null, data: lists[`${path.split('/').pop()} ${params.category ?? ''}`.trim()] ?? { list: [] } });
  return r;
}
const settings = (accountLevel: string) => ({ settings: { uid: '7', holdMode: 'one_way_mode', accountLevel, symbolConfigList: [{ category: 'USDC-FUTURES', symbol: 'BTCPERP', leverage: '25', marginMode: 'crossed' }] } });

test('USDC alone is free money where Bitget pools the two dollars, and only then', async () => {
  for (const [level, free] of [['basic', 900], ['advanced', 900], ['isolated', 0], ['delta', 0]] as const) {
    const { c, state } = usdcConn(settings(level));
    c.onMessage(push('account', [{ totalEquity: '1000', effEquity: '1000', imr: '100', coin: [{ coin: 'USDC', available: '1000', balance: '1000', usdValue: '1000' }] }], 'snapshot'));
    // Before Bitget has said how the account is set, nothing is taken for granted.
    assertEquals(state().withdrawable, 0, level);
    await c.snapshot(false, true);
    assertEquals(state().withdrawable, free, level);
    assertEquals(state().usdcFree, free || 1000, level);
    // The most a buy can be follows it, in each market with its own.
    assertEquals(state().assetData.BTC!.maxBuy > 0, free > 0, level);
    assertEquals(state().assetData['BTC-USDC']!.maxBuy > 0, true, level);
  }
});

test('USDT and USDC add up, never past the margin left, and never below the USDT there is', async () => {
  const both = async (a: Record<string, unknown>, usdt: string, usdc: string) => {
    const { c, state } = usdcConn(settings('basic'));
    await c.snapshot(false, true);
    c.onMessage(push('account', [{ ...a, coin: [{ coin: 'USDT', available: usdt }, { coin: 'USDC', available: usdc }] }], 'snapshot'));
    return state().withdrawable;
  };
  assertEquals(await both({ totalEquity: '3000', effEquity: '3000', imr: '0' }, '2000', '1000'), 3000);
  assertEquals(await both({ totalEquity: '3000', effEquity: '3000', imr: '500' }, '2000', '1000'), 2500);
  // A push without the equity that counts as margin: the whole of it, which the two dollars together still bound.
  assertEquals(await both({ totalEquity: '9000', imr: '500' }, '2000', '1000'), 3000);
  assertEquals(await both({ totalEquity: '1990', effEquity: '1990', imr: '0' }, '2000', '0'), 2000);
  assertEquals(await both({ totalEquity: '900', effEquity: '900', imr: '1000' }, '-50', '950'), 0);
});

test("a USDC position opened elsewhere is shown, whether Bitget's stream tells of it or not", async () => {
  const { c, state, rest } = usdcConn({ ...settings('basic'), 'current-position USDC-FUTURES': { list: [HELD] } });
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.01', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  await c.snapshot(false, true);
  assertEquals(state().positions.map((p) => [p.coin, p.size]), [['BTC', 0.01], ['BTC-USDC', 0.02]]);
  assertEquals(state().positions[1]!.liquidation, 40_000);
  // USDT's told of whole again: USDC's stays, as the stream has never told of one.
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.03', avgPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  assertEquals(state().positions.map((p) => [p.coin, p.size]).sort(), [['BTC', 0.03], ['BTC-USDC', 0.02]]);
  // Once it has, it is the word on them, and REST is asked no more.
  c.onMessage(push('position', [{ symbol: 'BTCPERP', posSide: 'long', size: '0.02', avgPrice: '45000', positionStatus: 'ended' }]));
  assertEquals(state().positions.map((p) => p.coin), ['BTC']);
  const asked = rest.length;
  await c.readUsdc();
  assertEquals(rest.length, asked);
});

test('a list of USDC positions asked for before the stream told of one is old', async () => {
  const { c, state } = usdcConn();
  let answer!: (r: unknown) => void;
  c.rest = () => new Promise((r) => (answer = r));
  const read = c.readUsdc();
  c.onMessage(push('position', [{ symbol: 'BTCPERP', posSide: 'long', size: '0', positionStatus: 'ended' }]));
  answer({ error: null, data: { list: [HELD] } });
  await read;
  assertEquals(state().positions, []);
});

test('every request for a USDC market names its own category', async () => {
  const { c, sent, rest } = usdcConn();
  c.onMessage(push('position', [{ ...HELD, size: '0.02' }], 'snapshot'));
  const o = { symbol: 'BTCPERP', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'live' };
  c.onMessage(push('order', [{ ...o, orderId: '71' }, { ...o, orderId: '72', symbol: 'BTCUSDT' }]));
  const [usdc, usdt] = ['BTC-USDC', 'BTC'].map((coin) => c.state.orders.find((x: any) => x.coin === coin));
  sent.length = 0;
  assertEquals(await c.place(order({ coin: 'BTC-USDC' })), null);
  assertEquals(await c.move(usdc, 44_100), null);
  assertEquals(await c.cancel([usdc, usdt]), null);
  assertEquals(await c.childPlace([{ id: 'td9', coin: 'BTC-USDC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc', reduceOnly: false }], null), null);
  assertEquals(sent.map((m) => [m.topic, m.category]), [['place-order', 'usdc-futures'], ['modify-order', 'usdc-futures'], ['cancel-order', 'usdc-futures'], ['cancel-order', 'usdt-futures'], ['place-order', 'usdc-futures']]);
  assertEquals(sent[0].args[0].symbol, 'BTCPERP');
  rest.length = 0;
  assertEquals(await c.leverage('BTC-USDC', 20, true), null);
  assertEquals(await c.exits('BTC-USDC', 50_000, 40_000), null);
  assertEquals(rest.filter((x) => x.method === 'POST').map((x) => [x.path.split('/').pop(), x.params.category, x.params.symbol]), [['set-leverage', 'USDC-FUTURES', 'BTCPERP'], ['place-strategy-order', 'USDC-FUTURES', 'BTCPERP']]);
});

test('the kill switch closes what is held in USDC with the rest, and says so when it cannot know', async () => {
  const resting = { symbol: 'BTCPERP', orderId: '71', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'live' };
  const { c, sent, rest } = usdcConn({ ...settings('basic'), 'current-position USDC-FUTURES': { list: [HELD] }, 'unfilled-orders USDC-FUTURES': { list: [resting] }, 'unfilled-strategy-orders USDC-FUTURES': [{ symbol: 'BTCPERP', orderId: '90', posSide: 'long', stopLoss: '40000', status: 'pending' }] });
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'short', size: '0.01', avgPrice: '45000', markPrice: '45000', marginMode: 'crossed' }], 'snapshot'));
  assert(/USDC are not read yet/.test(await c.flatten(null, DEFAULT_GUARDS)));
  sent.length = 0;
  await c.snapshot(false, true);
  rest.length = 0;
  assertEquals(await c.flatten(null, DEFAULT_GUARDS), null);
  assertEquals(sent.map((m) => [m.topic, m.category, m.args[0].symbol ?? m.args[0].orderId, m.args[0].side, m.args[0].qty]), [
    ['cancel-order', 'usdc-futures', '71', undefined, undefined],
    ['place-order', 'usdt-futures', 'BTCUSDT', 'buy', '0.0100'],
    ['place-order', 'usdc-futures', 'BTCPERP', 'sell', '0.0200'],
  ]);
  assertEquals(rest.filter((x) => x.method === 'POST').map((x) => [x.path.split('/').pop(), x.params]), [['cancel-strategy-order', { category: 'USDC-FUTURES', orderId: '90' }]]);
});

test('cancelled together, an order in USDC that is refused does not keep the one in USDT', async () => {
  const { c } = usdcConn();
  const o = { symbol: 'BTCPERP', side: 'buy', orderType: 'limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'live' };
  c.onMessage(push('order', [{ ...o, orderId: '71' }, { ...o, orderId: '72', symbol: 'BTCUSDT' }]));
  const asked: string[] = [];
  c.cancelIds = async (_ids: object[], _what: string, _quiet: boolean, coin: string) => (asked.push(coin), coin === 'BTC-USDC' ? 'refused' : null);
  assertEquals(await c.cancel(c.state.orders), 'refused');
  assertEquals(asked, ['BTC-USDC', 'BTC']);
});

test('the kill switch closes what filled in USDC a moment before, though the list does not have it yet', async () => {
  const lists: Record<string, unknown> = { ...settings('basic') };
  const { c, sent, state } = usdcConn(lists);
  await c.snapshot(false, true);
  c.onMessage(push('fill', [{ symbol: 'BTCPERP', execId: '5', orderId: '71', side: 'buy', tradeSide: 'open', execPrice: '45000', execQty: '0.02', execTime: String(Date.now()), tradeScope: 'taker', feeDetail: [] }]));
  assertEquals(state().positions, []);
  sent.length = 0;
  const no = c.flatten(null, DEFAULT_GUARDS);
  setTimeout(() => (lists['current-position USDC-FUTURES'] = { list: [HELD] }), 1200);
  assertEquals(await no, null);
  assertEquals(sent.map((m) => [m.topic, m.category, m.args[0].symbol, m.args[0].side, m.args[0].qty]), [['place-order', 'usdc-futures', 'BTCPERP', 'sell', '0.0200']]);
  clearTimeout(c.usdcLate);
});

test('an account with nothing in USDC is asked about it at login alone', async () => {
  const { c, rest } = usdcConn(settings('basic'));
  await c.snapshot(false, true);
  assertEquals(rest.filter((x) => x.params.category === 'USDC-FUTURES').length, 4);
  rest.length = 0;
  await c.snapshot(false);
  assertEquals(rest.filter((x) => x.params.category === 'USDC-FUTURES').length, 0);
});

test('half a position closed is a fill of its own, and the position is the half that is left', () => {
  const { c, state } = conn();
  const f = (id: string, side: string, tradeSide: string, price: string, size: string, at: number, pnl = '0') => ({ symbol: 'BTCUSDT', execId: id, orderId: `9${id}`, side, tradeSide, execPrice: price, execQty: size, execPnl: pnl, execTime: String(at), tradeScope: 'taker', feeDetail: [] });
  c.onMessage(push('fill', [f('1', 'buy', 'open', '46776.3', '0.0042', 1_798_100_000_000)]));
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.0042', avgPrice: '46776.3', marginMode: 'crossed', marginSize: '1.31' }], 'snapshot'));
  c.onMessage(push('fill', [f('2', 'sell', 'close', '49600', '0.0021', 1_798_100_600_000, '5.93')]));
  c.onMessage(push('position', [{ symbol: 'BTCUSDT', posSide: 'long', size: '0.0021', avgPrice: '46776.3', marginMode: 'crossed', marginSize: '0.655' }]));
  assertEquals(state().positions.map((p) => [p.size, p.margin]), [[0.0021, 0.655]]);
  const [t] = tradesOf(REF, state(), () => 'bitget-perp:BTCUSDT');
  assertEquals([t!.closedAt, t!.fills.map((x) => [x.kind, x.price, x.qty])], [undefined, [['entry', 46_776.3, 0.0042], ['take', 49_600, 0.0021]]]);
});
