/**
 * Gate's account connection, driven end to end: a socket that keeps what tradoor sends and answers as Gate's
 * WebSocket API does (an ack, then the result), and the server relay standing in for REST. What Gate pushes
 * and lists (orders, fills, positions, TP / SL) must read into the same state, and each kind of order must go
 * out as the same request, whatever changes around it. Fields as Gate's futures API v4 names them.
 */
import { assert, assertEquals } from 'jsr:@std/assert';
import { PARTNER } from '../partner.ts';
import { DEFAULT_GUARDS, type AccountRef, type AccountState, type OpenOrder, type OrderRequest } from '../protocol.ts';
import { FLATTEN_AT_ONCE, GateConn, refusal } from './gate.ts';

// Timers the connection keeps (its throttled notices, a request's timeout) outlive a test by design.
const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

/** BTC_USDT: a contract is 0.0001 BTC. */
const BTC = { coin: 'BTC', contract: 'BTC_USDT', q: 0.0001, tick: 0.1, minContracts: 1, slip: 0.05, szDecimals: 4, pxDecimals: 1, maxLeverage: 125, minUsd: 1 };
const REF = { id: 'acct', venue: 'gate', network: 'testnet', owner: 'k', label: 'Gate 1', mode: 'trade', agent: 'k' } as unknown as AccountRef;

type Rest = { method: string; path: string; params: any; json: any };

/** A connection logged in on a fake socket: `sent` the requests over it, `rest` what went to the relay. */
function conn(o: { answer?: (m: any) => any; lists?: Record<string, unknown> } = {}) {
  const ok = (m: any) => ({ request_id: m.payload.req_id, header: { status: '200', channel: m.channel }, data: { result: { req_id: m.payload.req_id, id: 1 } } });
  const answer = o.answer ?? ok;
  const sent: any[] = [];
  const rest: Rest[] = [];
  const env = { say() {}, secret: async () => new TextEncoder().encode('{"k":"k","s":"s"}'), activity: () => () => {}, auth: () => ({}) };
  const hub = { env, network: 'testnet', books: { BTC: { bid: 45_000, ask: 45_000.1 } }, byCoin: new Map([['BTC', BTC]]), byContract: new Map([['BTC_USDT', BTC]]), best: async () => ({ bid: 45_000, ask: 45_000.1 }) };
  const c = new GateConn(REF, hub as never) as any;
  c.stopped = false;
  c.ws = {
    readyState: WebSocket.OPEN,
    send(s: string) {
      const m = JSON.parse(s);
      sent.push(m);
      // Gate answers an API request twice: that it took it, then how it went.
      queueMicrotask(() => (c.onMessage({ request_id: m.payload.req_id, ack: true }), c.onMessage(answer(m))));
    },
  };
  c.readyNow();
  c.rest = async (method: string, path: string, params: any = {}, json?: any) => (rest.push({ method, path, params, json }), { error: null, data: o.lists?.[path] ?? [] });
  return { c, sent, rest, state: () => c.state as AccountState, req: (i: number) => sent[i].payload.req_param };
}

const order = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const update = (channel: string, result: unknown[]) => ({ time: 1_700_000_000, channel, event: 'update', result });

/** A position as Gate's GET /futures/usdt/positions lists it. */
const POSITION = { user: 10000, contract: 'BTC_USDT', size: 100, leverage: '0', cross_leverage_limit: '40', risk_limit: '1000000', leverage_max: '125', maintenance_rate: '0.004', value: '451.35', margin: '11.35', entry_price: '45173.4', liq_price: '44608.7', mark_price: '45135.5', unrealised_pnl: '-0.38', realised_pnl: '0', pnl_fund: '-0.01', mode: 'single', pos_margin_mode: 'cross' };
const ACCOUNT = { user: 10000, total: '2320.9', unrealised_pnl: '-0.38', position_margin: '11.35', order_margin: '41.85', available: '2267.32', currency: 'USDT' };

/** An order as Gate's futures.orders channel pushes it. */
const ORDER = { contract: 'BTC_USDT', create_time: 1_700_000_000, create_time_ms: 1_700_000_000_123, fill_price: 0, finish_as: '', finish_time: 0, finish_time_ms: 0, iceberg: 0, id: 4_872_460, id_string: '4872460', is_close: false, is_liq: false, is_reduce_only: false, left: 60, price: 44_000, size: 100, status: 'open', text: 't-td1', tif: 'poc', tkfr: 0.0005, mkfr: 0.0002, user: 10000, update_time: 1_700_000_001 };

// ---- what Gate lists and pushes, read ----

test('the account and its positions, read over REST: contracts to coins, cross where leverage is 0', async () => {
  const { c, state } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
  await c.readAccount();
  assertEquals([state().value, state().marginUsed, state().withdrawable], [2320.9 - 0.38, 11.35 + 41.85, 2267.32]);
  assertEquals(state().positions, [{ coin: 'BTC', size: 0.01, entry: 45_173.4, value: 451.35, pnl: -0.38, roe: -0.38 / 11.35, liquidation: 44_608.7, leverage: 40, cross: true, margin: 11.35, funding: -0.01, maint: 0.004 }]);
  // What Gate asks for behind it, its fee to close counted: that over its value, where Gate says it.
  c.rest = async (_: string, path: string) => ({ error: null, data: path === '/positions' ? [{ ...POSITION, maintenance_margin: '2.1439' }] : ACCOUNT });
  await c.readAccount();
  assertEquals(state().positions[0]!.maint, 2.1439 / 451.35);
});

test('a cross position sent with no margin has what its value takes at its leverage, and its ROE by that', async () => {
  const { c, state } = conn({ lists: { '/accounts': { ...ACCOUNT, position_margin: '0', order_margin: '0', cross_initial_margin: '0.49', cross_order_margin: '0.2' }, '/positions': [{ ...POSITION, size: -20, margin: '0', value: '98.58', cross_leverage_limit: '200', unrealised_pnl: '0.02' }] } });
  await c.readAccount();
  const [p] = state().positions;
  assertEquals([p!.margin, p!.roe, p!.leverage], [98.58 / 200, 0.02 / (98.58 / 200), 200]);
  assertEquals(state().marginUsed, 0.49 + 0.2);
});

test('an isolated position with no margin sent is not guessed at', async () => {
  const { c, state } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [{ ...POSITION, leverage: '20', margin: '0' }] } });
  await c.readAccount();
  assertEquals([state().positions[0]!.margin, state().positions[0]!.roe], [0, 0]);
});

test('a short is negative contracts; isolated has its own leverage; no liquidation price is none', async () => {
  const { c, state } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [{ ...POSITION, size: -500, leverage: '20', liq_price: '0', pos_margin_mode: 'isolated' }] } });
  await c.readAccount();
  const [p] = state().positions;
  assertEquals([p!.size, p!.cross, p!.leverage, p!.liquidation], [-0.05, false, 20, null]);
});

test('an open order is in coins, what is left of it, post-only; finished, it goes to the history', () => {
  const { c, state } = conn();
  c.onMessage(update('futures.orders', [ORDER]));
  const [o] = state().orders;
  assertEquals([o!.coin, o!.buy, o!.price, o!.size, o!.origSize, o!.kind, o!.tif, o!.reduceOnly, o!.cloid, o!.time], ['BTC', true, 44_000, 0.006, 0.01, 'Limit', 'Alo', false, 't-td1', 1_700_000_000_123]);
  c.onMessage(update('futures.orders', [{ ...ORDER, left: 0, status: 'finished', finish_as: 'filled', finish_time_ms: 1_700_000_005_000 }]));
  assertEquals(state().orders, []);
  assertEquals([c.lists.closed[0].status, c.lists.closed[0].statusTime], ['filled', 1_700_000_005_000]);
});

test('an algo’s slice at the market, a limit to Gate, is called a market order, after a refresh too', () => {
  const { c } = conn();
  const { c: fresh, state } = conn();
  fresh.onMessage(update('futures.orders', [c.childId('BTC', true), c.childId('BTC')].map((text, i) => ({ ...ORDER, id_string: `${i + 5}`, text, tif: 'ioc' }))));
  assertEquals(state().orders.map((o) => o.kind), ['Market', 'Limit']);
});

test('a sell is negative contracts, a market order has price 0, reduce-only and close both reduce', () => {
  const { c, state } = conn();
  c.onMessage(update('futures.orders', [{ ...ORDER, id_string: '2', size: -100, left: -100, price: 0, tif: 'ioc', is_reduce_only: true }, { ...ORDER, id_string: '3', size: -100, left: -100, is_close: true }]));
  const [a, b] = state().orders;
  assertEquals([a!.buy, a!.size, a!.kind, a!.tif, a!.reduceOnly], [false, 0.01, 'Market', 'Ioc', true]);
  assertEquals(b!.reduceOnly, true);
});

test('a fill from futures.usertrades: its side, open or close, fee and role, once however often pushed', () => {
  const { c, state } = conn();
  const f = { id: '2297931', create_time: 1_700_000_002, create_time_ms: 1_700_000_002_456, contract: 'BTC_USDT', order_id: '4872460', size: -40, price: '45200', role: 'taker', text: 't-td1', fee: 0.0904, point_fee: 0, close_size: -40 };
  c.onMessage(update('futures.usertrades', [f]));
  c.onMessage(update('futures.usertrades', [f]));
  assertEquals(state().fills.length, 1);
  const [x] = state().fills;
  assertEquals([x!.coin, x!.buy, x!.price, x!.size, x!.dir, x!.fee, x!.crossed, x!.cloid, x!.time], ['BTC', false, 45_200, 0.004, 'Close Long', 0.0904, true, 't-td1', 1_700_000_002_456]);
  c.onMessage(update('futures.usertrades', [{ ...f, id: '2297932', size: 40, close_size: 0, role: 'maker' }]));
  assertEquals([state().fills[0]!.dir, state().fills[0]!.crossed], ['Open Long', false]);
});

test("price-triggered orders: the whole position's TP and SL, and a partial stop, by Gate's rules", async () => {
  const { c, state } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
  await c.readAccount();
  const t = (id: number, rule: number, price: string, initial: object, order_type: string) => ({ id, user: 10000, status: 'open', create_time: 1_700_000_000, order_type, initial: { contract: 'BTC_USDT', price: '0', tif: 'ioc', ...initial }, trigger: { strategy_type: 0, price_type: 1, price, rule } });
  c.readTriggers([
    t(1, 1, '47000', { size: 0, close: true, reduce_only: true }, 'close-long-position'),
    t(2, 2, '44000', { size: 0, close: true, reduce_only: true }, 'close-long-position'),
    t(3, 2, '43633', { size: -40, reduce_only: true }, 'plan-close-long-position'),
  ]);
  const by = (p: number) => state().orders.find((o) => o.trigger === p)!;
  assertEquals([by(47_000).kind, by(47_000).buy, by(47_000).size, by(47_000).positionTpsl, by(47_000).triggerCondition], ['Take Profit Market', false, 0.01, true, '≥ 47000']);
  assertEquals([by(44_000).kind, by(44_000).positionTpsl, by(44_000).triggerCondition], ['Stop Market', true, '≤ 44000']);
  assertEquals([by(43_633).kind, by(43_633).size, by(43_633).positionTpsl], ['Stop Market', 0.004, false]);
});

// ---- what tradoor sends ----

test("a limit buy goes on the socket as futures.order_place, signed, with tradoor's channel id", async () => {
  const { c, sent, req } = conn();
  assertEquals(await c.place(order({ price: 44_000.06, size: 0.01234 })), null);
  const m = sent[0];
  assertEquals([m.channel, m.event, m.payload.api_key, m.payload.req_header], ['futures.order_place', 'api', 'k', { 'X-Gate-Channel-Id': PARTNER.gate }]);
  assert(/^[0-9a-f]{128}$/.test(m.payload.signature));
  const { text, ...o } = req(0);
  assert(/^t-td[0-9a-z]+$/.test(text) && text.length <= 30);
  // Coins to whole contracts, rounded down; the price to the tick.
  assertEquals(o, { contract: 'BTC_USDT', size: 123, price: '44000.1', tif: 'gtc' });
});

test('post-only, a reduce-only market sell with its slippage, sizes in signed contracts', async () => {
  const { c, req } = conn();
  await c.place(order({ tif: 'Alo' }));
  await c.place(order({ buy: false, kind: 'market', price: undefined, reduceOnly: true, guards: { ...DEFAULT_GUARDS, slippage: 0.02 } }));
  assertEquals(req(0).tif, 'poc');
  const { text: _, ...market } = req(1);
  assertEquals(market, { contract: 'BTC_USDT', size: -100, price: '0', tif: 'ioc', reduce_only: true, market_order_slip_ratio: '0.02' });
});

test('a stop goes over REST as a price-triggered order: a buy stop waits for the price to rise to it', async () => {
  const { c, rest, sent } = conn();
  await c.place(order({ kind: 'stop', trigger: 46_000, price: undefined }));
  await c.place(order({ buy: false, kind: 'stopLimit', trigger: 44_000, price: 43_990 }));
  assertEquals(sent, []);
  const [a, b] = rest.filter((r) => r.method === 'POST');
  const strip = (j: any) => ({ ...j, initial: { ...j.initial, text: undefined } });
  assertEquals([a!.path, strip(a!.json)], ['/price_orders', { initial: { contract: 'BTC_USDT', size: 100, price: '0', tif: 'ioc', text: undefined }, trigger: { strategy_type: 0, price_type: 0, price: '46000.0', rule: 1 } }]);
  assertEquals(strip(b!.json), { initial: { contract: 'BTC_USDT', size: -100, price: '43990.0', tif: 'gtc', text: undefined }, trigger: { strategy_type: 0, price_type: 0, price: '44000.0', rule: 2 } });
});

test('what is refused before it is sent: under one contract, past the price guard, a limit entry with TP / SL', async () => {
  const { c, sent, rest } = conn();
  assert(/smallest size/.test(await c.place(order({ size: 0.00005 }))));
  assert(/price guard/.test(await c.place(order({ price: 50_000 }))));
  assert(/TP \/ SL on the position/.test(await c.place(order({ tp: 47_000 }))));
  assertEquals([sent, rest], [[], []]);
});

test("Gate's refusal comes back in words, and the ack alone is not the answer", async () => {
  const { c } = conn({ answer: (m) => ({ request_id: m.payload.req_id, header: { status: '400' }, data: { errs: { label: 'NEW_ODD_LABEL', message: 'something new' } } }) });
  const no = await c.place(order({}));
  assert(no !== null && /something new|NEW_ODD_LABEL/.test(no), String(no));
});

test('an order is moved and cancelled on the socket by its id; a TP / SL is moved where it stands, its number digit for digit', async () => {
  const { c, sent, rest } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
  await c.readAccount();
  c.onMessage(update('futures.orders', [ORDER]));
  const limit = c.state.orders[0];
  await c.move(limit, 43_950);
  await c.cancel([{ coin: 'BTC', oid: limit.oid }]);
  assertEquals(sent.map((m) => [m.channel, m.payload.req_param]), [
    ['futures.order_amend', { order_id: '4872460', price: '43950.0' }],
    ['futures.order_cancel', { order_id: '4872460' }],
  ]);
  c.readTriggers([{ ...STOP, id: 2110911746238578700, id_string: '2110911746238578688' }]);
  const stop = c.state.orders.find((o: any) => o.trigger === 44_000);
  rest.length = 0;
  assertEquals(await c.move(stop, 44_100), null);
  assertEquals([rest[0]!.method, rest[0]!.path, rest[0]!.json], ['PUT', '/price_orders/amend/2110911746238578688', '{"order_id":2110911746238578688,"size":0,"price":"0","trigger_price":"44100.0","price_type":0,"close":true}']);
  assertEquals(rest.filter((r) => r.method !== 'GET').length, 1);
});

test("a stop-limit moved by its trigger takes its limit along, the gap kept; a market stop's limit stays 0", async () => {
  // Listed too: the read after the first move must not lose the second.
  const stops = [
    { id: 81, status: 'open', create_time: 1, initial: { contract: 'BTC_USDT', size: 100, price: '46010', tif: 'gtc', text: 't-sl' }, trigger: { strategy_type: 0, price_type: 0, price: '46000', rule: 1 } },
    { id: 82, status: 'open', create_time: 2, initial: { contract: 'BTC_USDT', size: 100, price: '0', tif: 'ioc', text: 't-sm' }, trigger: { strategy_type: 0, price_type: 0, price: '46500', rule: 1 } },
  ];
  const { c, rest } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION], '/price_orders': stops } });
  await c.readAccount();
  c.readTriggers(stops);
  const stopLimit = c.state.orders.find((o: any) => o.trigger === 46_000);
  const stopMarket = c.state.orders.find((o: any) => o.trigger === 46_500);
  rest.length = 0;
  assertEquals(await c.move(stopLimit, 45_500), null);
  assertEquals(await c.move(stopMarket, 45_800), null);
  const placed = rest.filter((r) => r.method === 'POST').map((r) => [r.json.trigger.price, r.json.initial.price]);
  assertEquals(placed, [['45500.0', '45510.0'], ['45800.0', '0']]);
});

test("a position's TP / SL: the whole one closes all of it; a part of it is its contracts, reduce-only", async () => {
  const { c, rest } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
  await c.readAccount();
  await c.exits('BTC', 47_000, 44_000);
  await c.exits('BTC', null, 43_633, 0.4);
  const [tp, sl, part] = rest.filter((r) => r.method === 'POST');
  const strip = (j: any) => ({ ...j, initial: { ...j.initial, text: undefined } });
  assertEquals(strip(tp!.json), { initial: { contract: 'BTC_USDT', size: 0, price: '0', tif: 'ioc', close: true, reduce_only: true, text: undefined }, trigger: { strategy_type: 0, price_type: 1, price: '47000.0', rule: 1 }, order_type: 'close-long-position' });
  assertEquals([sl!.json.trigger.rule, sl!.json.trigger.price], [2, '44000.0']);
  assertEquals(strip(part!.json), { initial: { contract: 'BTC_USDT', size: -40, price: '0', tif: 'ioc', reduce_only: true, text: undefined }, trigger: { strategy_type: 0, price_type: 1, price: '43633.0', rule: 2 }, order_type: 'plan-close-long-position' });
});

test("an algo's orders: placed each by its own text, moved and cancelled by the id Gate gave it", async () => {
  const { c, sent } = conn();
  const kid = (id: string, price: number, reduceOnly = false) => ({ id, coin: 'BTC', buy: true, size: 0.002, price, tif: 'Alo' as const, reduceOnly });
  await c.childPlace([kid('t-a', 44_000), kid('t-b', 43_900, true)], 'Scale');
  // Sent all at once: they leave in either order.
  assertEquals(sent.map((m) => m.payload.req_param).sort((x, y) => x.text.localeCompare(y.text)), [
    { contract: 'BTC_USDT', size: 20, price: '44000.0', tif: 'poc', text: 't-a' },
    { contract: 'BTC_USDT', size: 20, price: '43900.0', tif: 'poc', text: 't-b', reduce_only: true },
  ]);
  c.onMessage(update('futures.orders', [{ ...ORDER, id_string: '901', text: 't-a', size: 20, left: 20 }]));
  await c.childMove(kid('t-a', 44_050), null);
  await c.childCancel([kid('t-a', 0)], null);
  assertEquals(sent.slice(2).map((m) => [m.channel, m.payload.req_param]), [
    ['futures.order_amend', { order_id: '901', price: '44050.0' }],
    ['futures.order_cancel', { order_id: '901' }],
  ]);
  assertEquals(await c.childMove(kid('t-gone', 1), null), 'That order is no longer open');
});

test("an algo asks what became of an order nothing was heard of: by its text, then among those that are over, and it is not there once it was in neither twice", async () => {
  const { c } = conn();
  const kid = { id: 't-a', coin: 'BTC', buy: true, size: 0.002, price: 44_000, tif: 'Gtc' as const, reduceOnly: false };
  await c.childPlace([kid], null);
  const none = { error: 'Gate has no such order', data: null };
  let over: any = { error: null, data: [] };
  const asked: any[] = [];
  c.rest = async (method: string, path: string, params: any) => (asked.push([method, path, params]), path === '/orders' ? over : none);
  assertEquals(await c.childLook(kid), 'unanswered');
  assertEquals(asked, [['GET', '/orders/t-a', undefined], ['GET', '/orders', { status: 'finished', contract: 'BTC_USDT', limit: 100 }]]);
  over = { error: "tradoor's server did not answer in 15 s", data: null };
  assertEquals(await c.childLook(kid), 'unanswered');
  const now = Date.now;
  Date.now = () => now() + 3000;
  try {
    over = { error: null, data: [] };
    assertEquals(await c.childLook(kid), 'absent');
  } finally {
    Date.now = now;
  }
  over = { error: null, data: [{ ...ORDER, id_string: '901', text: 't-a', size: 20, left: 5, fill_price: '43990', status: 'finished', finish_as: 'cancelled' }] };
  assertEquals(await c.childLook(kid), 'over');
  assertEquals([c.childState(kid).open, c.childState(kid).filled, c.childState(kid).avg, c.childState(kid).sure], [false, 0.0015, 43_990, true]);
});

test("an algo's order moved or cancelled before its push came: by the id its placing was answered with, or asked for", async () => {
  const kid = { id: 't-a', coin: 'BTC', buy: true, size: 0.002, price: 44_000, tif: 'Gtc' as const, reduceOnly: false };
  for (const told of [true, false]) {
    const { c, sent } = conn({ answer: (m) => ({ request_id: m.payload.req_id, header: { status: '200', channel: m.channel }, data: { result: told && m.channel === 'futures.order_place' ? { ...ORDER, id_string: '901', text: 't-a' } : {} } }) });
    const asked: string[] = [];
    c.rest = async (_m: string, path: string) => (asked.push(path), { error: null, data: { ...ORDER, id_string: '901', text: 't-a', size: 20, left: 20, status: 'open' } });
    await c.childPlace([kid], null);
    assertEquals(await c.childMove({ ...kid, price: 44_050 }, null), null);
    assertEquals(await c.childCancel([kid], null), null);
    assertEquals(sent.slice(1).map((m) => [m.channel, m.payload.req_param.order_id]), [['futures.order_amend', '901'], ['futures.order_cancel', '901']]);
    assertEquals(asked, told ? [] : ['/orders/t-a']);
  }
});

test("an algo's order Gate's id is not known of yet is asked for before it is cancelled", async () => {
  const { c, sent } = conn();
  const kid = { id: 't-a', coin: 'BTC', buy: true, size: 0.002, price: 44_000, tif: 'Gtc' as const, reduceOnly: false };
  await c.childPlace([kid], null);
  c.rest = async () => ({ error: null, data: { ...ORDER, id_string: '901', text: 't-a', size: 20, left: 20, status: 'open' } });
  assertEquals(await c.childCancel([kid], null), null);
  assertEquals(sent.slice(1).map((m) => [m.channel, m.payload.req_param]), [['futures.order_cancel', { order_id: '901' }]]);
});

test("every order tradoor places on Gate's socket carries its channel id: an entry of each kind and an algo's", async () => {
  const { c, sent } = conn();
  const kid = (id: string, price: number, reduceOnly = false) => ({ id, coin: 'BTC', buy: true, size: 0.002, price, tif: 'Gtc' as const, reduceOnly });
  await c.place(order({}));
  await c.place(order({ tif: 'Alo' }));
  await c.place(order({ buy: false, kind: 'market', price: undefined, reduceOnly: true }));
  await c.childPlace([kid('t-a', 44_000), kid('t-b', 43_900, true)], 'Scale');
  const placing = sent.filter((m) => m.channel === 'futures.order_place');
  assertEquals(placing.length, 5);
  for (const m of placing) assertEquals(m.payload.req_header, { 'X-Gate-Channel-Id': PARTNER.gate });
});

test('watching only: nothing is sent', async () => {
  const { c, sent, rest } = conn();
  c.ref = { ...REF, mode: 'watch' };
  assert(/Watching only/.test(await c.place(order({}))));
  assertEquals([sent, rest], [[], []]);
});

test('several cancelled at once: one refused stops none of the others', async () => {
  const { c, sent } = conn();
  c.onMessage(update('futures.orders', [ORDER, { ...ORDER, id: 4_872_461, id_string: '4872461' }]));
  const real = c.request.bind(c);
  c.request = async (...a: any[]) => (await real(...a), a[1].order_id === '4872460' ? 'refused' : null);
  assertEquals(await c.cancel(c.state.orders.map((o: OpenOrder) => ({ coin: 'BTC', oid: o.oid }))), 'refused');
  assertEquals(sent.length, 2);
});

test('a list of open orders that Gate made before a push came, landing after it, neither brings back a cancelled order nor drops a new one', async () => {
  const NEW = { ...ORDER, id: 4_872_470, id_string: '4872470', text: 't-new' };
  let answer: (v: any) => void = () => {};
  const { c, state } = conn();
  c.onMessage(update('futures.orders', [ORDER]));
  // The list asked for while the order was open, held back until the pushes are in.
  c.rest = (_m: string, path: string) => (path === '/orders' ? new Promise((r) => (answer = r)) : Promise.resolve({ error: null, data: [] }));
  const read = c.snapshot();
  c.onMessage(update('futures.orders', [{ ...ORDER, status: 'finished', finish_as: 'cancelled' }, NEW]));
  answer({ error: null, data: [ORDER] });
  await read;
  assertEquals(state().orders.map((o) => o.cloid), ['t-new']);
});

/** Gate's own answers over REST, through tradoor's server: a DELETE is told `label`. */
async function refused(c: any, label: string, run: () => Promise<unknown>) {
  delete c.rest;
  const was = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    const { method, path } = JSON.parse(init.body);
    if (method === 'DELETE') return new Response(JSON.stringify({ label, message: label === 'SERVER_ERROR' ? 'Server busy' : 'Order not found' }), { status: 400 });
    return new Response(JSON.stringify(method === 'POST' ? { id: 78 } : path.endsWith('/accounts') ? ACCOUNT : path.endsWith('/positions') ? [POSITION] : []));
  }) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = was;
  }
}
const STOP = { id: 77, status: 'open', order_type: 'close-long-position', create_time: 1, initial: { contract: 'BTC_USDT', size: 0, price: '0', tif: 'ioc', close: true, reduce_only: true, text: 't-old' }, trigger: { strategy_type: 0, price_type: 0, price: '44000', rule: 2 } };

test('a TP / SL gone before tradoor takes it off is no refusal: not of a close, not of one moved or replaced', async () => {
  for (const label of ['ORDER_NOT_FOUND', 'ORDER_FINISHED', 'AUTO_ORDER_NOT_FOUND']) {
    for (const what of ['close', 'move', 'replace', 'busy']) {
      const { c } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
      await c.readAccount();
      c.readTriggers([STOP]);
      const run = () => (what === 'move' ? c.move(c.state.orders[0], 44_100) : what === 'replace' ? c.exits('BTC', null, 44_200) : c.flatten('BTC', DEFAULT_GUARDS));
      assertEquals(await refused(c, what === 'busy' ? 'SERVER_ERROR' : label, run), what === 'busy' ? 'Closed, but its TP / SL could not be taken off: Server busy (SERVER_ERROR)' : null, `${label} ${what}`);
    }
  }
});

/** A connection holding a long with a stop at 44,000, and what Gate says to each request that changes something. */
const stopped = async (says: (method: string, json: any) => string | null) => {
  const t = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
  await t.c.readAccount();
  t.c.readTriggers([STOP]);
  const did: string[] = [];
  const read = t.c.rest;
  t.c.rest = async (method: string, path: string, params: any, json: any) => {
    if (method === 'GET') return read(method, path, params, json);
    did.push(method === 'POST' ? `POST ${json.trigger.price}` : method);
    return { error: says(method, json), data: {} };
  };
  return { ...t, did };
};

test('a stop replaced goes by the one there: moved; not movable, taken off first, for Gate keeps one; refused, put back', async () => {
  const moved = await stopped(() => null);
  assertEquals([await moved.c.exits('BTC', null, 44_200), moved.did], [null, ['PUT']]);
  const same = await stopped(() => null);
  assertEquals([await same.c.exits('BTC', null, 44_000), same.did], [null, []], 'already there: nothing to ask');
  const placed = await stopped((m) => (m === 'PUT' ? 'not a trading path tradoor carries' : null));
  assertEquals([await placed.c.exits('BTC', null, 44_200), placed.did], [null, ['PUT', 'DELETE', 'POST 44200.0']]);
  const stays = await stopped((m) => (m === 'POST' ? null : 'Server busy (SERVER_ERROR)'));
  assertEquals([await stays.c.exits('BTC', null, 44_200), stays.did], ['SL: Server busy (SERVER_ERROR) (the one at 44000 stays)', ['PUT', 'DELETE']]);
  const back = await stopped((m, j) => (m === 'PUT' ? 'odd (ODD)' : m === 'POST' && j.trigger.price === '44200.0' ? 'too many (TOO_MANY)' : null));
  assertEquals([await back.c.exits('BTC', null, 44_200), back.did], ['SL: too many (TOO_MANY) (the one at 44000 stays)', ['PUT', 'DELETE', 'POST 44200.0', 'POST 44000.0']]);
  const lost = await stopped((m) => (m === 'PUT' ? 'odd (ODD)' : m === 'POST' ? 'too many (TOO_MANY)' : null));
  assert(/could not be placed again: set it again/.test(await lost.c.exits('BTC', null, 44_200)));
  // A price Gate does not take is not asked for twice, nor the stop taken off for it.
  const price = await stopped(() => 'invalid argument: Trigger.Price must < last_price (AUTO_TRIGGER_PRICE_LESS_LAST)');
  assertEquals([(await price.c.exits('BTC', null, 46_000))!.endsWith('(the one at 44000 stays)'), price.did], [true, ['PUT']]);
});

test('Gate has a stop tradoor was not told of: read, and moved', async () => {
  const { c, rest } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION], '/price_orders': [STOP] } });
  await c.readAccount();
  const read = c.rest;
  c.rest = async (method: string, path: string, params: any, json: any) => (method === 'POST' ? { error: refusal('AUTO_USER_EXIST_POSITION_ORDER', 'user exist close position order rule:2'), data: null } : read(method, path, params, json));
  assertEquals(await c.exits('BTC', null, 44_200), null);
  assertEquals(rest.filter((r) => r.method === 'PUT').map((r) => r.path), ['/price_orders/amend/77']);
});

// ---- closing, as BTC's contract is since December: 1% of slippage at most ----

const slipOf = (sent: any[]) => sent.filter((m) => m.channel === 'futures.order_place').map((m) => m.payload.req_param.market_order_slip_ratio);

test("a market order asks for no more slippage than the market's own limit; a lower one named in a refusal is kept", async () => {
  const { c, sent } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
  await c.readAccount();
  const btc = { ...BTC, slip: 0.01 };
  c.hub.byCoin.set('BTC', btc);
  assertEquals(await c.flatten('BTC', DEFAULT_GUARDS), null);
  assertEquals(slipOf(sent), ['0.01']);
  btc.slip = 0.05;
  const old = conn({
    lists: { '/accounts': ACCOUNT, '/positions': [POSITION] },
    answer: (m) => (m.payload.req_param.market_order_slip_ratio > 0.01 ? { request_id: m.payload.req_id, header: { status: '400' }, data: { errs: { label: 'INVALID_SLIP_RATIO', message: 'valid range: (0, 0.01]' } } } : { request_id: m.payload.req_id, header: { status: '200' }, data: { result: {} } }),
  });
  old.c.hub.byCoin.set('BTC', btc);
  await old.c.readAccount();
  assertEquals(await old.c.flatten(null, DEFAULT_GUARDS), null);
  assertEquals([slipOf(old.sent), btc.slip], [['0.02', '0.01'], 0.01]);
});

test('a close refused keeps the TP / SL, one coin closed or the kill switch; gone all the same, they come off', async () => {
  const busy = (m: any) => ({ request_id: m.payload.req_id, header: { status: '400' }, data: { errs: { label: 'SERVER_ERROR', message: 'Server busy' } } });
  for (const coin of ['BTC', null]) {
    for (const gone of [false, true]) {
      const positions = [POSITION];
      const { c, rest } = conn({ lists: { '/accounts': ACCOUNT, '/positions': positions }, answer: (m) => (gone && positions.pop(), busy(m)) });
      await c.readAccount();
      c.readTriggers([STOP]);
      const no = await c.flatten(coin, DEFAULT_GUARDS);
      assertEquals([no, rest.filter((r) => r.method === 'DELETE').length], gone ? [null, 1] : ['BTC: Server busy (SERVER_ERROR) (its TP / SL are kept)', 0], `${coin} ${gone}`);
    }
  }
});

test('a close the book had too little for goes again for the rest, and says so when some of it stays open', async () => {
  const left = (n: number) => (m: any) => ({ request_id: m.payload.req_id, header: { status: '200' }, data: { result: { text: m.payload.req_param.text, status: 'finished', left: Math.trunc(m.payload.req_param.size * n) } } });
  const thin = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] }, answer: left(0.3) });
  await thin.c.readAccount();
  thin.c.readTriggers([STOP]);
  assertEquals(await thin.c.flatten('BTC', DEFAULT_GUARDS), 'BTC: 0.0002 still open, the book had too little near the price (its TP / SL are kept)');
  assertEquals(thin.sent.map((m) => m.payload.req_param.size), [-100, -30, -9]);
  assertEquals(thin.rest.filter((r) => r.method === 'DELETE'), []);
});

test("Gate's nineteen-digit numbers are read digit for digit, and asked for so", async () => {
  const { c } = conn({ lists: { '/accounts': ACCOUNT, '/positions': [POSITION] } });
  await c.readAccount();
  delete c.rest;
  const asked: string[] = [];
  const was = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const q = JSON.parse(String(init.body));
    asked.push(`${q.method} ${q.path.split('/usdt')[1]}`);
    return new Response(q.method === 'GET' && q.path.endsWith('/price_orders') ? JSON.stringify([STOP]).replace('"id":77', '"id":2110911746238578688') : '{}');
  }) as typeof fetch;
  try {
    await c.readTriggerOrders();
    await c.cancel([{ coin: 'BTC', oid: c.state.orders[0].oid }]);
  } finally {
    globalThis.fetch = was;
  }
  assert(asked.includes('DELETE /price_orders/2110911746238578688'), asked.join());
});

// ---- hedge mode (Gate's dual): a long and a short of one coin ----

const LONG = { ...POSITION, mode: 'dual_long' };
const SHORT = { ...POSITION, size: -400, value: '1805.4', mode: 'dual_short' };
const hedged = async (positions: unknown[] = [LONG, SHORT]) => {
  const t = conn({ lists: { '/accounts': { ...ACCOUNT, position_mode: 'dual' }, '/positions': positions } });
  await t.c.readAccount();
  t.rest.length = 0;
  return t;
};
const placed = (rest: Rest[]) => rest.filter((r) => r.method === 'POST' && r.path === '/price_orders').map((r) => [r.json.initial.auto_size, r.json.initial.close, r.json.order_type, r.json.trigger.rule]);

test("in hedge mode a position's TP and SL name the side they close, by the price; one-way names none", async () => {
  const { c, rest, state } = await hedged();
  assertEquals([state().twoSided, state().positions.map((p) => p.size)], [true, [0.01, -0.04]]);
  await c.exits('BTC', 46_000, null);
  await c.exits('BTC', null, 46_000);
  assertEquals(placed(rest), [['close_long', undefined, 'close-long-position', 1], ['close_short', undefined, 'close-short-position', 1]]);
  assert(/either side of the price/.test(await c.exits('BTC', 46_000, 47_000)));
  const one = conn({ lists: { '/accounts': { ...ACCOUNT, position_mode: 'single' }, '/positions': [SHORT] } });
  await one.c.readAccount();
  await one.c.exits('BTC', null, 46_000);
  assertEquals(placed(one.rest), [[undefined, true, 'close-short-position', 1]]);
});

test("a hedged TP is read on its own side, at that side's size, and replacing it leaves the other side's", async () => {
  const { c, rest, state } = await hedged();
  const tp = (id: number, side: string, rule: number, price: string) => ({ id, status: 'open', initial: { contract: 'BTC_USDT', size: 0, price: '0', auto_size: `close_${side}`, reduce_only: true }, trigger: { price, rule }, order_type: `close-${side}-position` });
  c.readTriggers([tp(1, 'long', 1, '46000'), tp(2, 'short', 2, '44000')]);
  assertEquals(state().orders.map((o) => [o.buy, o.kind, o.size, o.positionTpsl]), [[false, 'Take Profit Market', 0.01, true], [true, 'Take Profit Market', 0.04, true]]);
  await c.exits('BTC', 47_000, null);
  assertEquals(rest.filter((r) => r.method !== 'GET').map((r) => [r.method, r.path, r.json]), [['PUT', '/price_orders/amend/1', '{"order_id":1,"size":0,"price":"0","trigger_price":"47000.0","price_type":0,"auto_size":"close_long"}']]);
});

test('leverage in hedge mode goes to its own route', async () => {
  const { c, rest } = await hedged();
  await c.leverage('BTC', 5, true);
  assertEquals([rest[0]!.path, rest[0]!.params], ['/dual_comp/positions/BTC_USDT/leverage', { leverage: '0', cross_leverage_limit: '5' }]);
});
