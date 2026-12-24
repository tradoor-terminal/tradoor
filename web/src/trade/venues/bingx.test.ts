/**
 * What is BingX's own way of doing it: its signature, orders moved by one put
 * in another's place, stops read from its lists, a stream that leaves things
 * unsaid, and requests counted a kind at a time. What it does as the others
 * do is in `cex.test.ts`.
 */
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { GONE, json, movedOf, refusal, signedQuery, unmoved } from './bingx-api.ts';
import { readFunding, readPerps, readSpots } from './bingx.ts';
import { rig, type Rig } from './cex.harness.ts';
import { unanswered } from './common.ts';
import { Pace } from './pace.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `bingx: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const rest = { id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01, state: 'open' as const };
/** BingX's answers to a kind of request, one after another; the harness's own for the rest. */
const answers = (r: Rig, op: RegExp, list: any[]) => {
  const signed = r.hub.reach.signed;
  r.hub.reach.signed = async (...a: any[]) => {
    const said = await signed(...a);
    return op.test(`${a[2].method} ${a[2].path}`) && list.length ? { json: list.shift(), status: 200, refused: null } : said;
  };
};
const moved = (o: object) => ({ code: 0, msg: '', data: o });

test('what is sent is signed sorted and as it reads, and encoded only after', async () => {
  // Worked out apart from tradoor, with Python's hmac.
  assertEquals(await signedQuery({ k: 'key', s: 'secret' }, { symbol: 'BTC-USDT', quantity: '0.0100', price: '44000.0' }, 1724285700000), 'price=44000.0&quantity=0.0100&symbol=BTC-USDT&timestamp=1724285700000&signature=aa5ee32498c2fd51d3f4f24f6e69c0e9be750a136fbc0657a63f41a2b5ece3a8');
  const many = await signedQuery({ k: 'key', s: 'secret' }, { batchOrders: '[{"symbol":"BTC-USDT","quantity":0.0100}]' }, 1724285700000);
  assert(many.startsWith('batchOrders=%5B%7B%22symbol%22%3A%22BTC-USDT%22%2C%22quantity%22%3A0.0100%7D%5D&timestamp='), many);
  assert(many.endsWith('signature=215eb30db7943718b43d129283716f4b17616533ac9ff618ad02506e4a16e4a4'));
  // Digit for digit: a number written again by JavaScript could lose its last zeros, and BingX its match.
  assertEquals(json([{ symbol: 'BTC-USDT', quantity: '0.0100', price: '44000.0', clientOrderId: 'td1' }]), '[{"symbol":"BTC-USDT","quantity":0.0100,"price":44000.0,"clientOrderId":"td1"}]');
});

test('its markets: those open to the API, and stocks and metals by names no coin has', () => {
  const row = { symbol: 'BTC-USDT', currency: 'USDT', status: 1, apiStateOpen: 'true', pricePrecision: 1, quantityPrecision: 4, tradeMinQuantity: 0.0001, tradeMinUSDT: 2 };
  const list = readPerps([row, { ...row, symbol: '1000PEPE-USDT', pricePrecision: 7, quantityPrecision: 0, tradeMinQuantity: 400 }, { ...row, symbol: 'NCSKTSLA2USD-USDT', pricePrecision: 2 }, { ...row, symbol: 'X-USDT', apiStateOpen: 'false' }, { ...row, symbol: 'Y-USDT', status: 25 }, { ...row, symbol: 'BTC-USDC', currency: 'USDC' }]);
  assertEquals(list.map((m) => [m.coin, m.tick, m.step, m.minQty]), [['BTC', 0.1, 0.0001, 0.0001], ['1000PEPE', 1e-7, 1, 400], ['NCSKTSLA2USD', 0.01, 0.0001, 0.0001], ['BTC-USDC', 0.1, 0.0001, 0.0001]]);
  assertEquals(readSpots([{ symbol: 'BTC-USDT', status: 1, apiStateBuy: true, apiStateSell: true, tickSize: 0.01, stepSize: 0.000001, minQty: 0.00002, minNotional: 1 }, { symbol: 'BTC-USDC', status: 1, apiStateBuy: true, apiStateSell: true, tickSize: 1, stepSize: 1 }]).map((m) => [m.coin, m.symbol, m.szDecimals, m.pxDecimals]), [['BTC/USDT', 'BTC-USDT', 6, 2]]);
});

test('an entry’s TP / SL goes with it, at the mark price', async () => {
  const r = rig('bingx');
  assertEquals(await r.c.place(req({ tp: 47_000, sl: 43_000 })), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals([o.takeProfit, o.stopLoss], ['{"type":"TAKE_PROFIT_MARKET","stopPrice":47000.0,"price":47000.0,"workingType":"MARK_PRICE"}', '{"type":"STOP_MARKET","stopPrice":43000.0,"price":43000.0,"workingType":"MARK_PRICE"}']);
  assertEquals([o.positionSide, o.type, o.reduceOnly], ['BOTH', 'LIMIT', undefined]);
});

test('an order not from here is read from the list as well: the stream does not say whether it only closes', async () => {
  const r = rig('bingx');
  let read = 0;
  r.c.readOpen = async () => void read++;
  const push = (i: string, c: string) => r.c.hear({ e: 'ORDER_TRADE_UPDATE', E: 1, T: 1, o: { s: 'BTC-USDT', S: 'BUY', o: 'LIMIT', q: '0.002', p: '44000', x: 'NEW', X: 'NEW', i, l: '0', z: '0', L: '0', n: '0', N: 'USDT', T: 1, c, sp: '0', ps: 'BOTH', rp: '0' } });
  push('900', '');
  await new Promise((ok) => setTimeout(ok, 400));
  assertEquals([r.state().orders.some((o) => o.price === 44_000), read], [true, 1]);
  // Heard of already, it is not read each time.
  push('900', '');
  await new Promise((ok) => setTimeout(ok, 400));
  assertEquals(read, 1);
});

test('an order moved is the same order here, and the old one’s end is no news', async () => {
  const r = rig('bingx');
  r.order(rest);
  const before = r.state().orders[0]!;
  assertEquals(await r.c.move(before, 44_100), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals([o.cancelOrderId, o.price, o.quantity, o.cancelReplaceMode, o.cancelRestrictions], ['1', '44100.0', '0.0100', 'STOP_ON_FAILURE', 'ONLY_PENDING']);
  assert(o.clientOrderId !== 'td1');
  // The two pushes, in either order, under names tradoor never showed.
  r.c.hear({ e: 'TRADE_UPDATE', o: { s: 'BTC-USDT', i: '1', c: 'td1', S: 'BUY', o: 'LIMIT', q: '0.01', p: '44000', x: 'CANCELED', X: 'CANCELED', z: '0', ps: 'BOTH', T: 1 } });
  r.c.hear({ e: 'TRADE_UPDATE', o: { s: 'BTC-USDT', i: '2', c: o.clientOrderId, S: 'BUY', o: 'LIMIT', q: '0.01', p: '44100', x: 'NEW', X: 'NEW', z: '0', ps: 'BOTH', T: 2 } });
  assertEquals(r.state().orders.map((x) => [x.cloid, x.price, x.size]), [['td1', 44_100, 0.01]]);
  assertEquals(r.notes.filter((n) => n.late), []);
  assertEquals(r.c.childState({ id: 'td1' }).open, true);
  // Moved again and cancelled: by the newest id each time.
  assertEquals(await r.c.move(r.state().orders[0]!, 44_200), null);
  assertEquals(r.asked()[1]!.rows[0].cancelOrderId, '2');
});

test('BingX names a resting order’s status one way or the other: the one it takes is kept', async () => {
  const r = rig('bingx');
  answers(r, /cancelReplace/, [moved({ cancelResult: 'false', cancelMsg: 'order status not match', replaceResult: 'false' })]);
  r.order(rest);
  assertEquals(await r.c.move(r.state().orders[0]!, 44_100), null);
  assertEquals(r.asked().map((s) => s.rows[0].cancelRestrictions), ['ONLY_PENDING', 'ONLY_NEW']);
  r.order({ ...rest, id: '5', cid: 'td5' });
  assertEquals(await r.c.move(r.state().orders.find((o) => o.cloid === 'td5')!, 44_300), null);
  assertEquals(r.asked()[2]!.rows[0].cancelRestrictions, 'ONLY_NEW');
});

test('a move that got no answer is not tried again, and the order stays as it was', async () => {
  const r = rig('bingx');
  r.order(rest);
  let n = 0;
  r.hub.reach.signed = async (_: unknown, __: string, q: any) => ((n += /cancelReplace/.test(q.path) ? 1 : 0), { json: null, status: 0, refused: 'BingX did not answer in 10 s: check the order before sending it again' });
  assertMatch((await r.c.move(r.state().orders[0]!, 44_100))!, /check the order before/);
  assertEquals(n, 1);
  assertEquals(r.state().orders.map((o) => [o.cloid, o.price]), [['td1', 44_000]]);
});

test('off and not on again is said, and the order is gone here too', async () => {
  const r = rig('bingx');
  answers(r, /cancelReplace/, [moved({ cancelResult: 'true', replaceResult: 'false', replaceMsg: 'Insufficient margin', cancelResponse: { orderId: '1' }, newOrderResponse: null })]);
  r.order(rest);
  const no = r.c.move(r.state().orders[0]!, 44_100);
  await new Promise((done) => setTimeout(done, 5));
  r.order({ ...rest, state: 'canceled' });
  assertMatch((await no)!, /The order was cancelled to move it, and is not at its old price any more/);
  assertEquals(r.state().orders, []);
});

test('an order filled in part is moved in two steps, and the new one is for what its cancel says was left', async () => {
  const r = rig('bingx');
  // 0.004 of 0.01 filled as far as tradoor knew; 0.006 by the time BingX took the old one off.
  answers(r, /trade.order$/, [moved({ order: { orderId: '1', executedQty: '0.0060' } }), moved({ order: { orderId: '2' } })]);
  r.order({ ...rest, filled: 0.004 });
  assertEquals(await r.c.move(r.state().orders[0]!, 44_100), null);
  assertEquals(r.asked().map((s) => [s.rows[0].orderId, s.rows[0].quantity]), [['1', undefined], [undefined, '0.0040']]);
});

test('either of the two shapes its pages show a move’s answer in is read', () => {
  const ok = movedOf({ error: null, result: { cancelResult: { code: 0, msg: '', result: true }, openResult: { code: 0, msg: '', result: true }, orderOpenResponse: { orderId: '9' }, orderCancelResponse: { orderId: '8', executedQty: '0.5' } } });
  assertEquals([ok.off, ok.on, ok.id, ok.why], [true, true, '9', null]);
  assertEquals(movedOf({ error: null, result: { cancelResult: 'true', replaceResult: 'true', newOrderResponse: { orderId: '9' } } }).on, true);
  const none = movedOf({ error: null, result: {} });
  assert(!none.on && unanswered(none.why!), 'an answer that says nothing leaves it open');
  const gone = movedOf({ error: refusal({ code: 109421, msg: 'order not exist' }), result: null });
  assertEquals([gone.off, unmoved(gone)], [false, GONE]);
});

test('a fill on the stream is counted once, though the list tells it again', async () => {
  const r = rig('bingx');
  await r.c.place(req({ tif: 'Alo' }));
  const cid = r.asked()[0]!.rows[0].clientOrderId;
  r.c.hear({ e: 'TRADE_UPDATE', o: { s: 'BTC-USDT', i: '7', c: cid, S: 'BUY', o: 'LIMIT', q: '0.01', p: '44000', x: 'TRADE', X: 'PARTIALLY_FILLED', z: '0.004', l: '0.004', L: '44000', n: '-0.0352', N: 'USDT', rp: '0', td: 501, ps: 'BOTH', T: 1_700_000_000_000 } });
  assertEquals(r.state().fills.map((f) => [f.size, f.price, f.crossed, f.cloid, f.dir, Number(f.fee.toFixed(4))]), [[0.004, 44_000, false, cid, 'Open Long', 0.0352]]);
  answers(r, /fillHistory/, [moved({ total: 1, fill_history_orders: [{ symbol: 'BTC-USDT', qty: '0.004', price: '44000', role: 'maker', commission: '-0.0352', commissionAsset: 'USDT', orderId: '7', tradeId: '501', filledTime: '2023-11-15T06:13:20.000+0800', side: 'BUY', positionSide: 'BOTH', realisedPNL: '0', clientOrderID: cid }] })]);
  await r.c.readFills();
  assertEquals(r.state().fills.length, 1);
  assertEquals(r.c.childState({ id: cid }).filled, 0.004);
});

test('a position told without which way it is waits for the list, and is not taken for a long', () => {
  const r = rig('bingx');
  r.c.hear({ e: 'ACCOUNT_UPDATE', a: { P: [{ s: 'BTC-USDT', pa: '0.02', ep: '45000', up: '0', mt: 'cross', ps: 'BOTH' }] } });
  assertEquals(r.state().positions, []);
  r.c.hear({ e: 'ACCOUNT_UPDATE', a: { P: [{ s: 'BTC-USDT', pa: '0.02', ep: '45000', up: '0', mt: 'cross', ps: 'SHORT' }] } });
  assertEquals(r.state().positions.map((p) => p.size), [-0.02]);
});

test('a TP or SL goes on the whole position, the new one before the old one goes', async () => {
  const r = rig('bingx');
  r.position(0.02);
  assertEquals(await r.c.exits('BTC', null, 43_000), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals([o.type, o.closePosition, o.stopPrice, o.workingType, o.side, o.reduceOnly], ['STOP_MARKET', 'true', '43000.0', 'MARK_PRICE', 'SELL', undefined]);
  r.exit('91', false, 43_000);
  assertEquals(await r.c.move(r.state().orders[0]!, 43_500), null);
  assertEquals(r.asked().slice(1).map((s) => s.op), ['POST /openApi/swap/v2/trade/order', 'DELETE /openApi/swap/v2/trade/order']);
  assertEquals(r.asked()[2]!.rows[0].orderId, '91');
});

test('where BingX keeps one stop, the old one gives way; and comes back if the new one is refused', async () => {
  const r = rig('bingx');
  r.position(0.02);
  r.exit('91', false, 43_000);
  answers(r, /^POST .*trade\/order$/, [{ code: 110407, msg: 'x' }, { code: 110413, msg: 'x' }]);
  const no = await r.c.move(r.state().orders[0]!, 43_500);
  assertMatch(no!, /already past this trigger.*The one there before stays/);
  assertEquals(r.asked().map((s) => [s.op.split(' ')[0], s.rows[0].stopPrice]), [['POST', '43500.0'], ['DELETE', undefined], ['POST', '43500.0'], ['POST', '43000.0']]);
});

test('an entry stop waits on the last price, and never stands twice when moved', async () => {
  const r = rig('bingx');
  assertEquals(await r.c.place(req({ kind: 'stop', trigger: 46_000, price: undefined })), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals([o.type, o.stopPrice, o.workingType, o.side], ['TRIGGER_MARKET', '46000.0', 'CONTRACT_PRICE', 'BUY']);
  const row = { symbol: 'BTC-USDT', orderId: '900', side: 'BUY', positionSide: 'BOTH', type: 'TRIGGER_MARKET', origQty: '0.01', executedQty: '0', stopPrice: '46000', status: 'NEW', time: 1, updateTime: 1 };
  r.c.tell([r.c.told(r.c.rowOf(row))]);
  assertEquals([r.state().orders[0]!.kind, r.state().orders[0]!.triggerCondition], ['Stop Market', '≥ 46000']);
  assertEquals(await r.c.move(r.state().orders[0]!, 46_500), null);
  assertEquals(r.asked().slice(1).map((s) => [s.op.split(' ')[0], s.rows[0].stopPrice]), [['DELETE', undefined], ['POST', '46500.0']]);
});

test('cancels go ten at a time by market, each refusal its own', async () => {
  const r = rig('bingx');
  for (let i = 1; i <= 12; i++) r.order({ ...rest, id: `${i}`, cid: `td${i}` });
  assertEquals(await r.c.cancel(r.state().orders.map((o) => ({ coin: 'BTC', oid: o.oid }))), null);
  // Side by side: whichever is signed first goes first.
  assertEquals(new Set(r.asked().map((s) => `${s.op} ${s.rows[0].orderIdList}`)), new Set(['DELETE /openApi/swap/v2/trade/batchOrders [1,2,3,4,5,6,7,8,9,10]', 'DELETE /openApi/swap/v2/trade/batchOrders [11,12]']));
  answers(r, /^DELETE .*batchOrders/, [moved({ success: [{ orderId: '1' }], failed: [{ orderId: '2', errorCode: 109201, errorMsg: 'x' }] })]);
  assertMatch((await r.c.cancel(['1', '2'].map((id) => ({ coin: 'BTC', oid: r.c.idOf(id) }))))!, /under this id already/);
});

test('orders BingX passes over in its answer may stand: they are not sent again', async () => {
  const r = rig('bingx');
  const kids = [0, 1, 2].map((i) => ({ id: `tdk${i}`, coin: 'BTC', buy: true, size: 0.01, price: 44_000 - i, tif: 'Gtc' as const, reduceOnly: false }));
  answers(r, /batchOrders/, [moved({ orders: [{ orderId: '1', clientOrderId: 'tdk0' }, { orderId: '2', clientOrderId: 'tdk2' }] })]);
  assert(unanswered((await r.c.childPlace(kids, 'Ladder'))!));
  answers(r, /batchOrders/, [moved({ orders: [{ orderId: '1', clientOrderId: 'tdk0' }, { orderId: '2', clientOrderId: 'tdk2' }], errors: [{ clientOrderId: 'tdk1', errorCode: 101204, errorMsg: 'x' }] })]);
  assertMatch((await r.c.childPlace(kids, 'Ladder'))!, /Not enough free/);
});

test('a stream that says nothing of an order BingX took is opened again, and the account read whole', async () => {
  const r = rig('bingx');
  let [opened, read] = [0, 0];
  r.c.word.within = 60;
  r.c.user.restart = () => void opened++;
  r.c.snapshot = async () => void read++;
  const pushed = (id: string) => ({ e: 'TRADE_UPDATE', o: { s: 'BTC-USDT', i: '7', c: id, S: 'BUY', o: 'LIMIT', q: '0.01', p: '44000', x: 'NEW', X: 'NEW', z: '0', ps: 'BOTH', T: 1 } });
  await r.c.place(req({}));
  r.c.hear(pushed(r.asked()[0]!.rows[0].clientOrderId));
  await new Promise((done) => setTimeout(done, 100));
  assertEquals([opened, read], [0, 0]);
  // The key is no longer good: BingX leaves the stream open, and silent.
  await r.c.place(req({}));
  await new Promise((done) => setTimeout(done, 100));
  assertEquals([opened, read], [1, 1]);
  // One that was refused is not waited for.
  r.refuse(/order/, 101204);
  await r.c.place(req({}));
  await new Promise((done) => setTimeout(done, 100));
  assertEquals([opened, read], [1, 1]);
});

test('a kind of request BingX has shut is not asked again until it opens, and another way is used', async () => {
  const r = rig('bingx');
  const until = Date.now() + 200_000;
  r.order(rest);
  r.refuse(/^DELETE .*trade\/order$/, 100410, `rate limited, unblocked after ${until}`);
  assertMatch((await r.c.cancel([{ coin: 'BTC', oid: r.state().orders[0]!.oid }]))!, /takes them again in (199|200) s/);
  // The kill switch does not wait for it: BingX counts its cancels of several by themselves.
  r.order(rest);
  assertEquals(await r.c.cancel([{ coin: 'BTC', oid: r.state().orders[0]!.oid }]), null);
  assertEquals(r.asked().map((s) => s.op.split('/').at(-1)), ['order', 'batchOrders']);
});

test('so many a second and no more, each kind by itself', async () => {
  const pace = new Pace('BingX');
  const t0 = Date.now();
  await Promise.all([1, 2, 3].map(() => pace.turn('a', 2)));
  assert(Date.now() - t0 >= 1000);
  const t1 = Date.now();
  await pace.turn('b', 2);
  assert(Date.now() - t1 < 50);
});

test('spot: an order moved stays the same one, and a fill on the stream is the wallet’s', async () => {
  const r = rig('bingx');
  r.order({ ...rest, spot: true });
  assertEquals(await r.c.move(r.state().orders[0]!, 44_100), null);
  const s = r.asked()[0]!;
  assertEquals([s.op, s.rows[0].cancelOrderId, s.rows[0].price, s.rows[0].cancelRestrictions], ['POST /openApi/spot/v1/trade/order/cancelReplace', '1', '44100.00', 'PENDING']);
  r.c.spot.hear({ e: 'executionReport', s: 'BTC-USDT', i: '2', C: s.rows[0].newClientOrderId, S: 'BUY', o: 'LIMIT', q: '0.01', p: '44100', x: 'TRADE', X: 'PARTIALLY_FILLED', z: '0.004', l: '0.004', L: '44100', n: '-0.000004', N: 'BTC', t: 77, m: true, T: 5, O: 4 });
  assertEquals(r.state().orders.map((o) => [o.coin, o.cloid, o.price, o.size]), [['BTC/USDT', 'td1', 44_100, 0.006]]);
  assertEquals(r.state().fills.map((f) => [f.dir, f.size, f.crossed, f.cloid, Number(f.fee.toFixed(4))]), [['Buy', 0.004, false, 'td1', 0.1764]]);
});

test('spot: an order filled in part is moved in two steps, the new one for what was left', async () => {
  const r = rig('bingx');
  answers(r, /spot.*(trade.order|cancel)$/, [moved({ orderId: '1', executedQty: '0.0060' }), moved({ orderId: '2' })]);
  r.order({ ...rest, spot: true, filled: 0.004 });
  assertEquals(await r.c.move(r.state().orders[0]!, 44_100), null);
  assertEquals(r.asked().map((s) => [s.rows[0].orderId, Number(s.rows[0].quantity ?? 0)]), [['1', 0], [undefined, 0.004]]);
});

test('funding is what each settlement paid', () => {
  const coinOf = (s: string) => (s === 'BTC-USDT' ? 'BTC' : undefined);
  assertEquals(readFunding({ symbol: 'BTC-USDT', incomeType: 'FUNDING_FEE', income: '-0.12', time: 5 }, coinOf), { coin: 'BTC', time: 5, amount: -0.12, rate: NaN, size: 0 });
  assertEquals(readFunding({ symbol: 'BTC-USDT', incomeType: 'REALIZED_PNL', income: '3', time: 5 }, coinOf), null);
});
