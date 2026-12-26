/**
 * What is Bybit's own way of doing it: its signature, its batches of ten a
 * second, TP / SL set on the position, and one margin mode for the account.
 * What it does as the others do is in `cex.test.ts`.
 */
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { readFunding } from './bybit.ts';
import { login, signedHeaders } from './bybit-api.ts';
import { rig } from './cex.harness.ts';
import { hmac256hex } from './rest.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `bybit: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const kids = (n: number, coin = 'BTC') => Array.from({ length: n }, (_, i) => ({ id: `tdk${i}`, coin, buy: true, size: 0.01, price: 44_000 - i, tif: 'Gtc' as const, reduceOnly: false }));

test('the time, the key, the window and what is sent are signed, in that order', async () => {
  const h = await signedHeaders({ k: 'KEY', s: 'SECRET' }, 1000, 'category=linear&symbol=BTCUSDT');
  assertEquals(h['X-BAPI-SIGN'], await hmac256hex('SECRET', '1000KEY5000category=linear&symbol=BTCUSDT'));
  assertEquals([h['X-BAPI-API-KEY'], h['X-BAPI-TIMESTAMP'], h['X-BAPI-RECV-WINDOW']], ['KEY', '1000', '5000']);
  assertEquals((await login({ k: 'KEY', s: 'SECRET' }, 1000)).args, ['KEY', 11_000, await hmac256hex('SECRET', 'GET/realtime11000')]);
});

test('an entry’s TP / SL goes with it, for the whole position', async () => {
  const r = rig('bybit');
  assertEquals(await r.c.place(req({ tp: 47_000, sl: 43_000 })), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals([o.takeProfit, o.stopLoss, o.tpslMode, o.tpTriggerBy, o.slTriggerBy, o.positionIdx], ['47000.0', '43000.0', 'Full', 'MarkPrice', 'MarkPrice', 0]);
});

test('a TP / SL is set on the position, one leg without touching the other, and taken off with a zero', async () => {
  const r = rig('bybit');
  r.position(0.02);
  assertEquals(await r.c.exits('BTC', 47_000, null), null);
  assertEquals(r.asked()[0]!.rows[0], { category: 'linear', symbol: 'BTCUSDT', positionIdx: 0, tpslMode: 'Full', takeProfit: '47000.0', tpTriggerBy: 'MarkPrice' });
  r.exit('91', true, 47_000);
  const tp = r.state().orders[0]!;
  assertEquals(await r.c.move(tp, 47_500), null);
  assertEquals([r.asked()[1]!.op, r.asked()[1]!.rows[0].takeProfit, r.asked()[1]!.rows[0].stopLoss], ['POST /v5/position/trading-stop', '47500.0', undefined]);
  assertEquals(await r.c.cancel([{ coin: 'BTC', oid: tp.oid }]), null);
  assertEquals(r.asked()[2]!.rows[0].takeProfit, '0');
});

test('eleven orders go ten and one, a second apart, and one there was no room for goes once more', async () => {
  const r = rig('bybit');
  const at: number[] = [];
  const ask = r.c.orders.ask;
  let first = true;
  r.c.orders.ask = async (id: string, m: any) => {
    at.push(Date.now());
    const a = await ask(id, m);
    // The third of the first ten: over the limit.
    if (first) a.retExtInfo.list[2] = { code: 10006, msg: 'Too many visits!' };
    first = false;
    return a;
  };
  assertEquals(await r.c.childPlace(kids(11), 'Ladder'), null);
  assertEquals(r.asked().map((s) => [s.op, s.rows.length]), [['order.create-batch', 10], ['order.create-batch', 1], ['order.create-batch', 1]]);
  assertEquals(r.asked()[1]!.rows[0].orderLinkId, 'tdk2');
  assertEquals(r.asked()[2]!.rows[0].orderLinkId, 'tdk10');
  assert(at[1]! - at[0]! >= 1000 && at[2]! - at[1]! >= 1000, String(at));
});

test('one refused of a batch is said, the others stand', async () => {
  const r = rig('bybit');
  const ask = r.c.orders.ask;
  r.c.orders.ask = async (id: string, m: any) => {
    const a = await ask(id, m);
    a.retExtInfo.list[1] = { code: 110007, msg: 'ab not enough for new order' };
    return a;
  };
  assertMatch((await r.c.childPlace(kids(3), 'Ladder'))!, /Not enough free/);
  assertEquals(r.asked().length, 1);
});

test('cross or isolated is the account’s: said, not sent', async () => {
  const r = rig('bybit');
  assertMatch((await r.c.leverage('BTC', 5, false))!, /for the whole account/);
  assertEquals(r.asked(), []);
  // The leverage it is at already is no fault.
  r.refuse(/set-leverage/, 110043, 'leverage not modified');
  assertEquals(await r.c.leverage('BTC', 5, true), null);
  assertEquals([r.asked()[0]!.rows[0].buyLeverage, r.asked()[0]!.rows[0].sellLeverage], ['5', '5']);
});

test('a stop says which way the price comes to it', async () => {
  const r = rig('bybit');
  await r.c.place(req({ kind: 'stop', trigger: 46_000, price: undefined }));
  await r.c.place(req({ kind: 'stopLimit', trigger: 44_500, price: 44_490 }));
  const [up, down] = r.asked().map((s) => s.rows[0]);
  assertEquals([up.triggerDirection, up.triggerPrice, up.orderType, up.price], [1, '46000.0', 'Market', undefined]);
  assertEquals([down.triggerDirection, down.triggerPrice, down.orderType, down.price], [2, '44500.0', 'Limit', '44490.0']);
});

test('funding is not a fill, and a close’s PnL comes from the fill', () => {
  const r = rig('bybit');
  const f = { category: 'linear', symbol: 'BTCUSDT', execId: 'e1', orderId: '1', orderLinkId: 'td1', side: 'Sell', execPrice: '45200', execQty: '0.004', execPnl: '1.2', execFee: '0.108', feeCurrency: '', closedSize: '0.004', isMaker: false, execTime: '1700000002000' };
  r.c.hear({ topic: 'execution', data: [{ ...f, execType: 'Trade' }, { ...f, execId: 'e2', execType: 'Funding' }] });
  assertEquals(r.state().fills.map((x) => [x.dir, x.pnl, x.fee, x.crossed]), [['Close Long', 1.2, 0.108, true]]);
});

test('funding: a settlement alone, its rate and the position it was on', () => {
  const of = (s: string) => (s === 'BTCUSDT' ? 'BTC' : undefined);
  assertEquals(readFunding({ symbol: 'BTCUSDT', type: 'SETTLEMENT', funding: '-0.375', feeRate: '0.0001', size: '0.02', transactionTime: '1700000000000' }, of), { coin: 'BTC', time: 1_700_000_000_000, amount: -0.375, rate: 0.0001, size: 0.02 });
  assertEquals(readFunding({ symbol: 'BTCUSDT', type: 'TRADE', funding: '', transactionTime: '1' }, of), null);
});

test('a 401 with no words in it is a key Bybit does not know', async () => {
  const r = rig('bybit');
  let status = 401;
  r.hub.reach.signed = async () => ({ json: null, status, refused: `Bybit answered ${status}` });
  assertEquals(await r.c.leverage('BTC', 5, true), 'Bybit does not know this API key');
  status = 503;
  assertEquals(await r.c.leverage('BTC', 5, true), 'Bybit answered 503');
});

test('a key renewed on Bybit shows its new day here, asked for once', async () => {
  const r = rig('bybit');
  const until = Date.now() + 90 * 86_400_000;
  const signed = r.hub.reach.signed;
  r.hub.reach.signed = async (...a: any[]) => {
    const said = await signed(...a);
    return a[2].path === '/v5/user/query-api' ? { json: { retCode: 0, retMsg: '', result: { expiredAt: new Date(until).toISOString() } }, status: 200, refused: null } : said;
  };
  const asked = () => r.sent.filter((s) => s.op === 'GET /v5/user/query-api').length;
  // Bound to an IP address, a key has no last day: nothing is asked.
  await r.c.readAll();
  assertEquals([asked(), r.dates], [0, []]);
  r.c.ref = { ...r.c.ref, validUntil: 1 };
  await r.c.readAll();
  await r.c.readAll();
  await new Promise((done) => setTimeout(done, 20));
  assertEquals([asked(), r.dates], [1, [['acct', until]]]);
});
