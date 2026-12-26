/**
 * The order core held against the TypeScript where the random tests
 * (`../venues/cex.stress.test.ts`) do not go: an exchange opened, its prices
 * and books, what is asked of an account now and then. The same goes in, and
 * the same has to come out. Then what is the host's own: what it will not sign,
 * and a core that stops on a fault.
 */
import '../venues/alone.ts';
import { assert, assertEquals, assertMatch, assertRejects } from 'jsr:@std/assert';
import { BybitHub } from '../venues/bybit.ts';
import { rig, type Rig } from '../venues/cex.harness.ts';
import { CALM } from '../venues/cex.trip.ts';
import { Clock, Exchange, Luck, Net, put } from '../venues/cex.world.ts';
import { BYBIT } from './bybit.ts';
import { compiled, run } from './checks.ts';
import { CoreHub } from './hub.ts';
import { FELL } from './module.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const sorted = (_: string, v: unknown): unknown => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);

const perp = (base: string, quote = 'USDT', tick = '0.10', more = {}) => ({ symbol: quote === 'USDC' ? `${base}PERP` : `${base}${quote}`, contractType: 'LinearPerpetual', status: 'Trading', baseCoin: base, quoteCoin: quote, leverageFilter: { maxLeverage: '100.00' }, priceFilter: { tickSize: tick }, lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '5' }, riskParameters: { priceLimitRatioX: '0.01' }, ...more });
const PERPS = [perp('BTC'), perp('BTC', 'USDC'), perp('ETH', 'USDT', '0.01'), perp('1000PEPE', 'USDT', '0.0000001'), perp('OLD', 'USDT', '0.1', { status: 'Closed' }), perp('FUT', 'USDT', '0.1', { contractType: 'LinearFutures' }), perp('NONE', 'USDT', '0'), perp('BTC', 'USD')];
const SPOTS = ['BTC', 'ETH'].map((b) => ({ symbol: `${b}USDT`, status: 'Trading', baseCoin: b, quoteCoin: 'USDT', lotSizeFilter: { basePrecision: '0.000001', minOrderQty: '0.000001', minOrderAmt: '5' }, priceFilter: { tickSize: '0.01' }, riskParameters: { priceLimitRatioX: '0.005' } }));
const bars = Array.from({ length: 5 }, (_, i) => [String(1_766_534_400_000 - i * 900_000), '45000.1', '45100', '44900.25', String(45_000 + i), '12.5', '562500.75']);

/** An exchange opened on a pretend network, and all that it sent and said, as `play` goes. */
async function opened(rust: boolean, play: (h: any, tell: (kind: string, m: unknown) => void, at: { clock: Clock; net: Net; out: string[] }) => Promise<void>, answer: (path: string, q: Record<string, string>) => unknown = () => undefined): Promise<string[]> {
  const clock = new Clock();
  const net = new Net(clock, new Exchange(clock, { ...CALM, latency: [20, 20] }, new Luck(1)));
  const out: string[] = [];
  net.wrote = { push: (l: string) => out.push(l) } as never;
  net.dialect = {
    line: (url: string) => (url.includes('/spot') ? 'spot' : 'linear'),
    keyed: 'none', orders: /^$/, astray: () => false, named: (_: string, text: string) => text, heard: () => {},
    rest: (_: string, path: string, q: Record<string, string>) => answer(path, q) ?? { retCode: 0, retMsg: 'OK', result: { list: path.endsWith('/instruments-info') ? (q.category === 'spot' ? SPOTS : PERPS) : path.endsWith('/kline') ? bars : [{ symbol: q.symbol, bid1Price: '44999.9', ask1Price: '45000.1' }] }, time: clock.now },
  } as never;
  const undo = put(clock, net);
  const env = { say: (m: unknown) => out.push(`${clock.now} said ${JSON.stringify(m, sorted)}`), secret: async () => null, activity: () => () => {}, auth: () => ({}) } as never;
  const hub: any = rust ? new CoreHub(BYBIT, 'mainnet', env, async () => compiled()) : new BybitHub('mainnet', env);
  try {
    await play(hub, (line, m) => { for (const s of net.socks) if (s.line === line) net.tell(s, m); }, { clock, net, out });
  } finally {
    hub.close();
    undo();
  }
  return out;
}
/** The same on both, line for line. */
async function same(play: Parameters<typeof opened>[1], answer?: Parameters<typeof opened>[2]) {
  const [ts, rust] = [even(await opened(false, play, answer)), even(await opened(true, play, answer))];
  assertEquals(rust, ts);
  assert(ts.length > 2);
}
/** Of what was asked and said in one moment, what was asked first, by its words: which of the two went first is a toss-up. */
const even = (out: string[]): string[] => {
  const all: string[] = [];
  for (const l of Map.groupBy(out.map((l, i) => [/^\d{13} /.test(l) ? l.slice(0, 13) : `${i}`, l] as const), ([at]) => at).values()) {
    const [asked, said] = [l.filter(([, x]) => x.includes(' GET ')), l.filter(([, x]) => !x.includes(' GET '))];
    all.push(...asked.map(([, x]) => x).sort(), ...said.map(([, x]) => x));
  }
  return all;
};
/** Until what was asked is there, the clock going on. */
async function until<T>(clock: Clock, p: Promise<T>): Promise<T | string> {
  let over: { v: T | string } | null = null;
  p.then((v) => (over = { v }), (e) => (over = { v: `threw ${e.message}` }));
  for (let i = 0; i < 400 && !over; i++) await clock.advance(50);
  return (over as { v: T | string } | null)?.v ?? 'never';
}

test('an exchange opened: its markets, the prices and the book of what is followed, and what goes with a line that drops', () =>
  same(async (h, tell, { clock, net, out }) => {
    await until(clock, h.start());
    await clock.advance(200);
    const books = () => out.push(`books ${JSON.stringify(h.books, sorted)}`);
    h.follow(['BTC', 'ETH', 'NOWHERE'], [{ account: 'a', coin: 'BTC/USDT' }], ['BTC', 'BTC/USDT']);
    await clock.advance(200);
    tell('linear', { topic: 'tickers.BTCUSDT', type: 'snapshot', data: { symbol: 'BTCUSDT', bid1Price: '45000.1', ask1Price: '45000.2', markPrice: '45000.15', fundingRate: '0.0001' } });
    tell('linear', { topic: 'tickers.BTCUSDT', type: 'delta', data: { symbol: 'BTCUSDT', bid1Price: '45000.0' } });
    tell('linear', { topic: 'tickers.ETHUSDT', type: 'delta', data: { symbol: 'ETHUSDT', markPrice: '3000.5' } });
    tell('linear', { topic: 'tickers.WHATUSDT', type: 'delta', data: { markPrice: '1' } });
    const side = (from: number, by: number) => Array.from({ length: 40 }, (_, i) => [(from + i * by).toFixed(1), String(0.5 + i)]);
    tell('linear', { topic: 'orderbook.50.BTCUSDT', type: 'snapshot', data: { s: 'BTCUSDT', b: side(45_000, -0.1), a: side(45_000.1, 0.1) } });
    tell('spot', { topic: 'orderbook.50.BTCUSDT', type: 'snapshot', data: { s: 'BTCUSDT', b: side(45_010, -0.1), a: side(45_010.1, 0.1) } });
    await clock.advance(300);
    books();
    tell('linear', { topic: 'orderbook.50.BTCUSDT', type: 'delta', data: { b: [['45000.0', '0'], ['44990.0', '7']], a: [['45000.1', '9.25']] } });
    tell('spot', { topic: 'orderbook.50.BTCUSDT', type: 'delta', data: { b: [['45010.0', '0']], a: [] } });
    tell('linear', { op: 'subscribe', success: true, ret_msg: '' });
    await clock.advance(300);
    books();
    out.push(JSON.stringify([await until(clock, h.candles('BTC', '15m', 5)), await until(clock, h.candles('BTC/USDT', '1d', 5)), await until(clock, h.candles('BTC', '7m', 5)), await until(clock, h.best('BTC')), await until(clock, h.best('BTC-USDC')), await until(clock, h.best('NOWHERE'))], sorted));
    h.want('algo', ['1000PEPE', 'BTC']);
    await clock.advance(100);
    h.follow(['BTC'], [], []);
    await clock.advance(100);
    books();
    h.want('algo', []);
    await clock.advance(100);
    net.drop('linear');
    await clock.advance(20);
    books();
    await clock.advance(20_000);
    h.follow([], [], []);
    await clock.advance(40_000);
    books();
  }));

test('spot not listed at first is asked for again, and an exchange with no markets or a refusal does not open', async () => {
  let n = 0;
  await same(async (h, _, { clock, out }) => {
    n = 0;
    out.push(String(await until(clock, h.start())));
    await clock.advance(70_000);
  }, (path, q) => (path.endsWith('/instruments-info') && q.category === 'spot' && n++ < 2 ? { retCode: 10016, retMsg: 'busy' } : undefined));
  await same(async (h, _, { clock, out }) => void out.push(String(await until(clock, h.start()))), (path) => (path.endsWith('/instruments-info') ? { retCode: 0, result: { list: [] } } : undefined));
  await same(async (h, _, { clock, out }) => void out.push(String(await until(clock, h.start()))), (path) => (path.endsWith('/instruments-info') ? { retCode: 10006, retMsg: 'Too many visits!' } : undefined));
});

// ---- what is asked of an account now and then ----

const DAY = 86_400_000;
const past = [{ symbol: 'BTCUSDT', orderId: '1', orderLinkId: 'td1', side: 'Buy', orderType: 'Limit', price: '44000', qty: '0.01', cumExecQty: '0.004', orderStatus: 'Cancelled', timeInForce: 'GTC', createdTime: '1700000000000', updatedTime: '1700000005000' }, { symbol: 'BTCUSDT', orderId: '2', orderLinkId: '', side: 'Sell', orderType: 'Market', price: '0', qty: '0.02', cumExecQty: '0.02', orderStatus: 'Filled', timeInForce: 'IOC', stopOrderType: 'TakeProfit', triggerPrice: '46000', triggerDirection: 1, createdTime: '1700000001000', updatedTime: '1700000002000' }, { symbol: 'BTCUSDT', orderId: '3', orderStatus: 'New', side: 'Buy', qty: '1' }];
const paid = [{ symbol: 'BTCUSDT', type: 'SETTLEMENT', funding: '-0.25', feeRate: '0.0001', size: '-0.02', transactionTime: '1700000000000' }, { symbol: 'BTCUSDT', type: 'SETTLEMENT', funding: '0.5', feeRate: '', size: '0.02', transactionTime: '1700028800000' }, { symbol: 'BTCUSDT', type: 'TRADE', funding: '', transactionTime: '1700028800000' }, { symbol: 'GONEUSDT', type: 'SETTLEMENT', funding: '1', transactionTime: '1' }];

/** Reads side by side, by their words: each is signed on a thread of its own, and which of them went first is a toss-up. */
const lined = (sent: unknown[][]): unknown[][] => {
  const [reads, rest] = [sent.filter((x) => /^GET /.test(String(x[0]))), sent.filter((x) => !/^GET /.test(String(x[0])))];
  return [...rest, ...reads.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1))];
};

/** One thing asked of an account on both: what was sent for it, what the person was told, and what came of it. */
async function each(what: (r: Rig) => Promise<unknown>, answers: Record<string, unknown> = {}) {
  const [ts, rust] = await Promise.all([false, true].map(async (rust) => {
    const r = await run(rust, async () => rig('bybit'));
    const signed = r.hub.reach.signed;
    r.hub.reach.signed = async (...a: any[]) => {
      const said = await signed(...a);
      const x = answers[a[2].path];
      return x ? { ...said, json: { retCode: 0, retMsg: 'OK', result: { list: x } } } : said;
    };
    const came = await what(r).catch((e) => `threw ${e.message}`);
    await new Promise((done) => setTimeout(done, 30));
    const { at: _, ...state } = r.state();
    return JSON.parse(JSON.stringify({ came, sent: lined(r.sent.map((s) => [s.op, s.rows, s.ws])), notes: r.notes, state, told: r.says.filter((m) => m.t === 'error') }, sorted).replace(/tdx?[0-9a-z]{9,}/g, '').replace(/((?:start|end)Time":)"?\d{13}"?/g, '$10'));
  }));
  assertEquals(rust, ts);
  return ts.came;
}

test('leverage, margin, the orders past and the funding paid: the same is asked and the same comes of it', async () => {
  const held = (r: Rig) => (r.position(0.02, { entry: 45_000, mark: 45_100, cross: false }), r);
  assertEquals(await each((r) => r.c.leverage('BTC', 7.4, true)), null);
  assertMatch(await each((r) => r.c.leverage('BTC', 900, false)), /for the whole account/);
  await each((r) => r.c.leverage('NOWHERE', 5, true));
  await each((r) => (r.refuse(/leverage/, 110043, 'leverage not modified'), r.c.leverage('BTC', 5, true)));
  await each((r) => (r.refuse(/leverage/, 110013, 'no'), r.c.leverage('BTC', 5, true)));
  await each((r) => held(r).c.margin('BTC', 25.5));
  await each((r) => held(r).c.margin('BTC', -10));
  await each((r) => r.c.margin('BTC', 10));
  await each((r) => (r.refuse(/margin/, 110044, 'no'), held(r).c.margin('BTC', 10)));
  assertEquals((await each((r) => r.c.history(), { '/v5/order/history': past })).length, 2);
  await each((r) => (r.refuse(/history/, 10016, 'no'), r.c.history()));
  const list = await each((r) => r.c.fundingHistory(Date.now() - 10 * DAY), { '/v5/account/transaction-log': paid });
  assertEquals(list.length, 4);
  await each((r) => (r.refuse(/transaction-log/, 10018, 'no', 9), r.c.fundingHistory(Date.now() - 10 * DAY)));
});

test('orders of every kind, and every refusal in words, are the same', async () => {
  const guards = { maxUsd: 0, slippage: 0.01, band: 0.2 } as never;
  const o = { coin: 'BTC', buy: true, size: 0.0125, kind: 'limit', price: 44_000.05, tif: 'Gtc', guards };
  for (const req of [o, { ...o, tif: 'Alo' }, { ...o, kind: 'market', price: undefined, buy: false }, { ...o, tp: 46_000, sl: 43_000 }, { ...o, tp: 43_000 }, { ...o, sl: 45_000 }, { ...o, kind: 'stop', trigger: 46_000, price: undefined }, { ...o, kind: 'stop', trigger: 44_000, price: undefined }, { ...o, kind: 'stopLimit', trigger: 46_000, price: 46_010 }, { ...o, kind: 'stopLimit', trigger: 46_000, price: undefined }, { ...o, reduceOnly: true }, { ...o, coin: 'NOWHERE' }, { ...o, coin: 'BTC/USDT' }, { ...o, coin: 'BTC/USDT', kind: 'market', price: undefined }, { ...o, coin: 'BTC/USDT', reduceOnly: true }, { ...o, coin: 'BTC/USDT', tp: 50_000 }, { ...o, size: 0.0001 }, { ...o, size: 1e9 }, { ...o, price: undefined }, { ...o, price: -1 }, { ...o, size: NaN }, { ...o, guards: { maxUsd: 100, slippage: 0.01, band: 0.2 } }, { ...o, guards: { maxUsd: 0, slippage: 0.01, band: 0.01 } }])
    await each((r) => r.c.place(req as never));
  for (const code of [10001, 10002, 10003, 10004, 10005, 10006, 10010, 10016, 10018, 10024, 33004, 110003, 110007, 110017, 110020, 110079, 110090, 110094, 110123, 170131, 170193, 170218, 0.5, 999999])
    await each((r) => (r.refuse(/order\.create/, code, code > 99_999 ? 'something else' : ''), r.c.place(o as never)));
});

// ---- the host's own ----

test('what is not on its list is not signed, whatever asks for it, and no list has a transfer or a withdrawal', async () => {
  const r = await run(true, async () => rig('bybit'));
  let asked = 0;
  r.hub.reach.signed = r.c.orders.ask = async () => (asked++, { json: {}, status: 200, refused: null });
  const said: unknown[][] = [];
  const reply = r.hub.core.reply;
  r.hub.core.reply = (...a: unknown[]) => said.push(a);
  const was = console.error;
  console.error = () => {};
  try {
    for (const path of ['/v5/asset/withdraw/create', '/v5/asset/transfer/inter-transfer', '/v5/user/create-sub-api', '/v5/order/create/../../asset/withdraw/create']) for (const post of [true, false]) r.c.act({ do: 'rest', id: 1, account: 'acct', post, path, query: '', body: '{}', quiet: false });
    r.c.act({ do: 'rest', id: 1, account: 'acct', post: true, path: '/v5/order/realtime', query: '', body: '{}', quiet: false });
    r.c.act({ do: 'ask', id: 1, account: 'acct', line: 0, op: 'withdraw', text: '{}' });
    await new Promise((done) => setTimeout(done, 5));
  } finally {
    console.error = was;
    r.hub.core.reply = reply;
  }
  assertEquals([asked, said.length], [0, 10]);
  for (const [, ok, , why] of said) assert(ok === false && /nothing was sent$/.test(why as string));
  for (const list of Object.values(BYBIT.may)) for (const p of list) assert(!/withdraw|transfer|asset|sub/i.test(p), p);
});

test('a core that stops on a fault answers what was under way, says so, and is opened again with its accounts', async () => {
  const says: any[] = [];
  await opened(true, async (h, _, { clock }) => {
    await until(clock, h.start());
    h.env.say = (m: unknown) => says.push(m);
    h.follow(['BTC'], [], []);
    const { CoreConn } = await import('./hub.ts');
    h.env.secret = async () => new TextEncoder().encode('{"k":"k","s":"s"}');
    const c = new CoreConn({ id: 'acct', venue: 'bybit', network: 'mainnet', owner: 'k', label: 'one', mode: 'trade', agent: 'k', validUntil: 0, created: 0 } as never, h);
    h.add(c);
    await clock.advance(20_000);
    const first = h.core;
    c.lines[0]!.ask = () => new Promise(() => {});
    const under = c.place({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_990, tif: 'Gtc', guards: { maxUsd: 0, slippage: 0.01, band: 0.2 } } as never);
    await clock.advance(100);
    const was = console.error;
    const told: string[] = [];
    console.error = (m: string) => told.push(m);
    h.core.tell({ do: 'poke', what: 'fault', v: 0 });
    console.error = was;
    assertMatch(told[0]!, /asked for by a test/);
    assertEquals(await until(clock, under), FELL);
    assertEquals(says.at(-1).message, "Bybit: tradoor's order core stopped on a fault of its own and is starting again. Check your orders");
    // Asked while it is down: an id is an id all the same; the rest is refused in words, nothing sent.
    assertMatch(c.childId('BTC'), /^td[0-9a-z]{9,}$/);
    assertEquals(await until(clock, c.cancel([{ coin: 'BTC', oid: 1 }])), FELL);
    says.length = 0;
    await clock.advance(20_000);
    assert(h.core !== first);
    assertEquals(says.findLast((m) => m.t === 'markets').markets.length, 6);
    assert(says.some((m) => m.t === 'state' && m.account === 'acct') || c.state.at === 0);
    assert((c.lines as unknown as { on: boolean }[]).every((l) => l.on));
    assertEquals(await until(clock, h.best('ETH')), { bid: 44_999.9, ask: 45_000.1 });
    await assertRejects(() => h.best('NOWHERE'));
  });
});
