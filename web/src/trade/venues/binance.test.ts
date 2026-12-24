/**
 * What is Binance's own way of doing it: its signature, its algo orders for
 * TP / SL and stops, a new order in a moved stop's place, its spot wallet
 * apart, and its reasons. What it does as the others do is in `cex.test.ts`.
 */
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { refusal, signedParams, signedQuery } from './binance-api.ts';
import { BinanceHub, readFunding, readPerps } from './binance.ts';
import { rig } from './cex.harness.ts';
import { exactly, hmac256hex, keyPair } from './rest.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `binance: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const ops = (r: ReturnType<typeof rig>) => r.asked().map((s) => s.op);

test("the signature is the one in Binance's own example", async () => {
  // The key pair its documentation publishes for this, good for nothing else.
  const c = { k: 'vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A', s: 'NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j' };
  const p = await signedParams(c, { symbol: 'BTCUSDT', side: 'SELL', type: 'LIMIT', timeInForce: 'GTC', quantity: '0.01000000', price: '52000.00', newOrderRespType: undefined, recvWindow: 100 }, 1_645_423_376_532);
  assertEquals(p.signature, 'aa1b5712c094bc4e57c05a1a5c1fd8d88dcd628338ea863fec7b88e59fe2db24');
  assertEquals('newOrderRespType' in p, false);
});

test('a key in no key\'s shape is a key it does not know, on spot as on futures', () => {
  const said = refusal({ code: -1100, msg: "Illegal characters found in parameter 'apiKey'; legal range is '^[a-zA-Z0-9]{36,64}$'." }, true);
  assertEquals(said, refusal({ code: -2014, msg: 'API-key format invalid.' }));
  assertMatch(refusal({ code: -1100, msg: "Illegal characters found in parameter 'price'" }), /price/);
});

test('the spot list is asked for small enough to pass the relay: only what trades, no permission names', async () => {
  const asked: string[] = [];
  const hub = new BinanceHub('mainnet', { say() {} } as any) as any;
  hub.read = async (url: string) => (asked.push(url), { symbols: [] });
  await hub.spots();
  assertMatch(asked[0]!, /symbolStatus=TRADING&showPermissionSets=false$/);
});

test('a REST query is signed as it is sent', async () => {
  const q = await signedQuery({ k: 'k', s: 'secret' }, { symbol: 'BTCUSDT', side: undefined }, 1000);
  const [body, sign] = q.split('&signature=');
  assertEquals(body, 'symbol=BTCUSDT&timestamp=1000');
  assertEquals(sign, await hmac256hex('secret', body!));
});

test('a key pair made here signs what its public half proves', async () => {
  const pair = await keyPair();
  assertMatch(pair.shared, /^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----$/);
  const p = await signedParams({ k: 'key', s: pair.secret }, { symbol: 'BTCUSDT' }, 1000);
  const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('spki', bytes(pair.shared.split('\n')[1]!), { name: 'Ed25519' }, false, ['verify']);
  assert(await crypto.subtle.verify('Ed25519', key, bytes(p.signature as string), new TextEncoder().encode('apiKey=key&symbol=BTCUSDT&timestamp=1000')));
});

test('order ids past what a number holds come through whole', () => {
  assertEquals(exactly('{"orderId":8389765519993909145,"price":"44000.1","t":1700000000000,"s":"id 8389765519993909145, kept"}'), { orderId: '8389765519993909145', price: '44000.1', t: 1_700_000_000_000, s: 'id 8389765519993909145, kept' });
  assertEquals(exactly('[8389765519993909145,8389765519993909146]'), ['8389765519993909145', '8389765519993909146']);
  // In a sentence of the exchange's own it is left as it is.
  assertEquals(exactly('{"code":-1,"msg":"order: 8389765519993909145, gone"}').msg, 'order: 8389765519993909145, gone');
});

test('stock and metal perpetuals are listed with the coins; dated futures and other quotes are not', () => {
  const s = (o: object) => ({ symbol: 'X', status: 'TRADING', baseAsset: 'X', quoteAsset: 'USDT', contractType: 'PERPETUAL', requiredMarginPercent: '5', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'LOT_SIZE', minQty: '0.1', stepSize: '0.1' }], ...o });
  assertEquals(readPerps([s({}), s({ baseAsset: 'TSLA', contractType: 'TRADIFI_PERPETUAL' }), s({ baseAsset: 'D', contractType: 'CURRENT_QUARTER' }), s({ baseAsset: 'C', quoteAsset: 'USDC' }), s({ baseAsset: 'B', quoteAsset: 'BTC' }), s({ baseAsset: 'S', status: 'SETTLING' })]).map((m) => m.coin), ['X', 'TSLA', 'C-USDC']);
});

test('a TP and a SL are algo orders that close all of the position, at the mark price', async () => {
  const r = rig('binance');
  r.position(0.02);
  assertEquals(await r.c.exits('BTC', 47_000, 44_000), null);
  assertEquals(ops(r), ['algoOrder.place', 'algoOrder.place']);
  const [sl, tp] = r.asked().map((s) => s.rows[0]);
  assertEquals([sl.type, sl.triggerPrice, sl.side, sl.closePosition, sl.workingType, sl.quantity], ['STOP_MARKET', '44000.0', 'SELL', 'true', 'MARK_PRICE', undefined]);
  assertEquals([tp.type, tp.triggerPrice], ['TAKE_PROFIT_MARKET', '47000.0']);
});

test('a stop there already gives way only when Binance will not hold two, and comes back if the new one is refused', async () => {
  const held = () => {
    const r = rig('binance');
    r.position(0.02);
    r.exit('92', false, 44_000);
    return r;
  };
  // It holds both for a moment: the new one is there before the old one goes.
  const two = held();
  assertEquals(await two.c.exits('BTC', null, 44_500), null);
  assertEquals(ops(two), ['algoOrder.place', 'algoOrder.cancel']);
  assertEquals(two.asked()[1]!.rows[0].clientAlgoId, 'c92');
  // One only: off, on.
  const one = held();
  one.refuse(/algoOrder\.place/, -4130);
  assertEquals(await one.c.exits('BTC', null, 44_600), null);
  assertEquals(ops(one), ['algoOrder.place', 'algoOrder.cancel', 'algoOrder.place']);
  // The new one refused with the old one gone: the old one goes back on, and the person is told.
  const back = held();
  back.refuse(/algoOrder\.place/, -4130);
  back.refuse(/algoOrder\.place/, -2021);
  assertMatch((await back.c.exits('BTC', null, 44_900))!, /The one there before stays/);
  // Not known whether the new one is there: the old one is not put beside it.
  for (const lost of ['Binance answered 502: check the order before sending it again', "tradoor's server could not be reached"]) {
    const un = held();
    un.refuse(/algoOrder\.place/, -4130);
    const real = un.c.orders.ask;
    let n = 0;
    un.c.orders.ask = async (id: string, m: any) => (m.method === 'algoOrder.place' && ++n === 2 ? { lost } : real(id, m));
    assertEquals(await un.c.exits('BTC', null, 44_900), `Stop: ${lost}`);
    assertEquals(n, 2);
  }
  assertEquals(back.asked().map((s) => [s.op, s.rows[0].triggerPrice]), [['algoOrder.place', '44900.0'], ['algoOrder.cancel', undefined], ['algoOrder.place', '44900.0'], ['algoOrder.place', '44000.0']]);
});

test('an entry stop moved is never there twice', async () => {
  const r = rig('binance');
  assertEquals(await r.c.place(req({ kind: 'stop', trigger: 46_000, price: undefined })), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals([o.type, o.side, o.triggerPrice, o.quantity, o.workingType, o.reduceOnly], ['STOP_MARKET', 'BUY', '46000.0', '0.010', 'CONTRACT_PRICE', undefined]);
  r.c.hear({ e: 'ALGO_UPDATE', T: 1, o: { caid: o.clientAlgoId, aid: 5, o: 'STOP_MARKET', s: 'BTCUSDT', S: 'BUY', ps: 'BOTH', q: '0.010', X: 'NEW', tp: '46000.0', p: '0', cp: false, R: false } });
  const [stop] = r.state().orders;
  assertEquals([stop!.trigger, stop!.triggerCondition, stop!.reduceOnly], [46_000, '≥ 46000', false]);
  r.sent.length = 0;
  assertEquals(await r.c.move(stop!, 46_500), null);
  assertEquals(ops(r), ['algoOrder.cancel', 'algoOrder.place']);
});

test('a market entry’s TP / SL goes on once it has filled, and not when nothing did', async () => {
  const r = rig('binance');
  assertEquals(await r.c.place(req({ kind: 'market', price: undefined, tp: 47_000, sl: 44_000 })), null);
  assertEquals(ops(r), ['order.place', 'algoOrder.place', 'algoOrder.place']);
  const none = rig('binance');
  const ask = none.c.orders.ask;
  none.c.orders.ask = async (id: string, m: any) => ({ ...(await ask(id, m)), result: { status: 'EXPIRED', executedQty: '0' } });
  assertEquals(await none.c.place(req({ kind: 'market', price: undefined, tp: 47_000 })), null);
  assertEquals(ops(none), ['order.place']);
  // A limit fills later, with no page there to see it.
  assertMatch((await rig('binance').c.place(req({ tp: 47_000 })))!, /once the entry fills/);
});

test('a fill reads its side, open or close, its fee in dollars and maker or taker, once', () => {
  const r = rig('binance');
  const o = { s: 'BTCUSDT', c: 'td1', S: 'SELL', o: 'LIMIT', f: 'GTC', q: '0.010', p: '45200', x: 'TRADE', X: 'PARTIALLY_FILLED', i: '8389765519993909145', l: '0.004', z: '0.004', L: '45200', n: '0.108', N: 'USDT', T: 1_700_000_002_000, t: 99, m: false, R: false, ps: 'BOTH', rp: '1.2' };
  r.c.hear({ e: 'ORDER_TRADE_UPDATE', o });
  r.c.hear({ e: 'ORDER_TRADE_UPDATE', o });
  assertEquals(r.state().fills.length, 1);
  const f = r.state().fills[0]!;
  assertEquals([f.coin, f.buy, f.price, f.size, f.dir, f.pnl, f.fee, f.crossed, f.cloid], ['BTC', false, 45_200, 0.004, 'Close Long', 1.2, 0.108, true, 'td1']);
});

test('leverage and margin mode are two requests, the mode only when it changes', async () => {
  const r = rig('binance');
  await r.c.leverage('BTC', 5, true);
  assertEquals(r.asked().map((s) => [s.op, s.rows[0].marginType ?? s.rows[0].leverage]), [['POST /fapi/v1/marginType', 'CROSSED'], ['POST /fapi/v1/leverage', '5']]);
  r.sent.length = 0;
  await r.c.leverage('BTC', 7, true);
  assertEquals(ops(r), ['POST /fapi/v1/leverage']);
  // It is that already: no fault.
  r.sent.length = 0;
  r.refuse(/marginType/, -4046, 'No need to change margin type.');
  assertEquals(await r.c.leverage('BTC', 7, false), null);
});

test('spot: post only is a type of its own, and an order moved stays the same one here', async () => {
  const r = rig('binance');
  assertEquals(await r.c.place(req({ coin: 'BTC/USDT', tif: 'Alo', price: 44_000 })), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals([o.type, o.timeInForce, o.quantity, o.price], ['LIMIT_MAKER', undefined, '0.01000', '44000.00']);
  r.order({ id: '7', cid: o.newClientOrderId, buy: true, price: 44_000, size: 0.01, tif: 'Alo', state: 'open', spot: true });
  const spot = () => r.state().orders;
  assertEquals(await r.c.move(spot()[0]!, 44_100), null);
  const m = r.asked()[1]!;
  assertEquals([m.op, m.rows[0].cancelReplaceMode, m.rows[0].cancelOrigClientOrderId, m.rows[0].quantity, m.rows[0].price], ['order.cancelReplace', 'STOP_ON_FAILURE', o.newClientOrderId, '0.01000', '44100.00']);
  r.order({ id: '8', cid: m.rows[0].newClientOrderId, buy: true, price: 44_100, size: 0.01, tif: 'Alo', state: 'open', spot: true });
  // Under tradoor's first id for it, whatever Binance has it under: an algo moving it finds it.
  assertEquals(spot().map((x) => [x.cloid, x.price]), [[o.newClientOrderId, 44_100]]);
  assertEquals(await r.c.cancel([{ coin: 'BTC/USDT', oid: spot()[0]!.oid }]), null);
  assertEquals(r.asked().at(-1)!.rows[0].origClientOrderId, m.rows[0].newClientOrderId);
});

test('spot: an order cancelled for a move and not placed again is said so', async () => {
  const r = rig('binance');
  r.order({ id: '7', cid: 'td7', buy: true, price: 44_000, size: 0.01, state: 'open', spot: true });
  r.refuse(/cancelReplace/, -2022, 'Order would immediately match and take.');
  const no = await r.c.move(r.state().orders[0]!, 45_500);
  assertMatch(no!, /was cancelled to move it/);
});

test('funding: only what was paid or taken, a coin at a time', () => {
  const of = (s: string) => (s === 'BTCUSDT' ? 'BTC' : undefined);
  assertEquals(readFunding({ symbol: 'BTCUSDT', incomeType: 'FUNDING_FEE', income: '-0.37500000', time: 1_700_000_000_000 }, of), { coin: 'BTC', time: 1_700_000_000_000, amount: -0.375, rate: NaN, size: 0 });
  assertEquals(readFunding({ symbol: 'BTCUSDT', incomeType: 'COMMISSION', income: '-1', time: 1 }, of), null);
  assertEquals(readFunding({ symbol: 'OLDUSDT', incomeType: 'FUNDING_FEE', income: '-1', time: 1 }, of), null);
});
