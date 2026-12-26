/**
 * What Binance, Bybit, OKX, BingX and Bitunix must all do alike, each driven whole on its own
 * messages: the same order goes out held to the same guards, the same push
 * reads into the same state, and the kill switch, TP / SL and the algos'
 * orders act the same, whichever exchange is behind them.
 */
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { BY_REST, NAMES, readOrder, rig, type Name, type Rig } from './cex.harness.ts';
import { onCore } from '../core/checks.ts';
import { unanswered } from './common.ts';

// Timers the connection keeps (its throttled notices) outlive a test by design.
const each = (name: string, run: (r: Rig, venue: Name) => Promise<void> | void, but: Name[] = []) => {
  for (const v of NAMES) if (!but.includes(v)) Deno.test({ name: `${v}: ${name}`, fn: () => run(rig(v), v), sanitizeOps: false, sanitizeResources: false });
};
const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const near = (a: number, b: number, by = 1e-6) => assert(Math.abs(a - b) <= by, `${a} is not ${b}`);
const settle = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---- orders out ----

each('a limit goes out once, on the grid, under an id of tradoor’s', async (r) => {
  assertEquals(await r.c.place(req({ size: 0.0129, price: 44_000.04, tif: 'Alo' })), null);
  const [s, ...more] = r.asked();
  assertEquals(more, []);
  assertEquals(s!.ws, !BY_REST.includes(r.name));
  const o = readOrder(r, s!);
  assertEquals([o.buy, o.price, o.tif, o.reduce], [true, 44_000, 'Alo', false]);
  // Binance's and Bybit's step is 0.001 BTC, the others' 0.0001 (OKX's is a hundredth of a contract).
  assertEquals(o.size, /binance|bybit/.test(r.name) ? 0.012 : 0.0129);
  assertMatch(o.id, /^td[0-9a-z]{8,30}$/);
  assertEquals(r.notes.map((n) => n.state), ['sent', 'ok']);
});

each('a market order is a limit that fills at once, no further than the slippage guard', async (r) => {
  await r.c.place(req({ kind: 'market', price: undefined, guards: { ...DEFAULT_GUARDS, slippage: 0.004 } }));
  await r.c.place(req({ kind: 'market', price: undefined, buy: false, guards: { ...DEFAULT_GUARDS, slippage: 0.004 } }));
  const [buy, sell] = r.asked().map((s) => readOrder(r, s));
  assertEquals([buy!.tif, sell!.tif], ['Ioc', 'Ioc']);
  // On the grid and inside the guard: never past it.
  assert(buy!.price <= 45_000.1 * 1.004 && buy!.price > 45_000.1 * 1.004 - 0.2, String(buy!.price));
  assert(sell!.price >= 45_000 * 0.996 && sell!.price < 45_000 * 0.996 + 0.2, String(sell!.price));
});

each("a market order stays inside the exchange's own band when the guard is wider", async (r) => {
  await r.c.place(req({ kind: 'market', price: undefined, guards: { ...DEFAULT_GUARDS, slippage: 0.05 } }));
  const o = readOrder(r, r.asked()[0]!);
  const band = { binance: 0.03, bybit: 0.01, okx: 1, bingx: 0.0501, bitunix: 0.01 }[r.name];
  assert(o.price <= 45_000 * (1 + band), `${o.price}`);
  assert(o.price > 45_000.1, `${o.price}`);
  // OKX brings the price inside its own band itself, when asked.
  if (r.name === 'okx') assertEquals(r.asked()[0]!.rows[0].pxAmendType, '1');
});

each('the guards refuse before anything is sent', async (r) => {
  assertMatch((await r.c.place(req({ size: 1, guards: { ...DEFAULT_GUARDS, maxUsd: 1000 } })))!, /over your limit/);
  assertMatch((await r.c.place(req({ price: 60_000 })))!, /price guard/);
  assertMatch((await r.c.place(req({ size: 0.00001 })))!, /smallest size/);
  assertMatch((await r.c.place(req({ coin: 'NOPE' })))!, /not traded/);
  assertMatch((await r.c.place(req({ kind: 'stop', trigger: 0 })))!, /trigger/);
  assertEquals(r.asked(), []);
});

each('a reduce-only order is never larger than the position, and says it reduces', async (r) => {
  r.position(0.02);
  await r.c.place(req({ buy: false, size: 0.05, kind: 'market', price: undefined, reduceOnly: true }));
  const o = readOrder(r, r.asked()[0]!);
  assertEquals([o.size, o.reduce, o.buy], [0.02, true, false]);
});

each('a refusal is said in words, and nothing is sent again', async (r) => {
  r.refuse(/order/, { binance: -2019, bybit: 110007, okx: 51008, bingx: 101204, bitunix: 20003 }[r.name]);
  assertMatch((await r.c.place(req({})))!, /Not enough free in your/);
  assertEquals(r.asked().length, 1);
  assertEquals(r.notes.at(-1)!.state, 'refused');
});

each('an order that got no answer is not sent again, over REST or the socket', async (r) => {
  const l = r.name === 'okx' ? r.c.user : r.c.orders;
  let n = 0;
  const lost = `${r.hub.name} did not answer in 10 s: check the order before sending it again`;
  if (l) l.ask = async () => (n++, { lost });
  else r.hub.reach.signed = async (_: unknown, __: string, q: any) => ((n += q.method === 'GET' ? 0 : 1), { json: null, status: 0, refused: lost });
  assertMatch((await r.c.place(req({})))!, /check the order before sending it again/);
  assertEquals([n, r.asked().length], [1, 0]);
});

each('an algo\'s order asked about while the exchange wants fewer requests is asked about again, not given up', async (r) => {
  r.refuse(/order/i, { binance: -1015, bybit: 10018, okx: 50011, bingx: 100410, bitunix: 10006 }[r.name], '', 3);
  assertEquals(await r.c.childLook({ id: r.c.childId('BTC'), coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Alo', reduceOnly: false }), 'unanswered');
});

each('an exchange that does not know itself whether it took the order is not read as refusing it', async (r) => {
  for (const code of { binance: [-1000, -1006, -1007], bybit: [10000, 10016], okx: [50004, 50026, 51149], bingx: [100500, 101500, 109500], bitunix: [1, 10001] }[r.name]) {
    r.refuse(/order/, code, 'whatever it says');
    const no = await r.c.place(req({}));
    assertMatch(no!, /check the order before sending it again/);
    assert(unanswered(no!), `${code}: an algo would send it again`);
  }
  // Too many requests is a refusal, though its words speak of a network.
  // Bitunix is asked once more by itself, a second later: that one is refused too.
  r.refuse(/order/, { binance: -1015, bybit: 10018, okx: 50011, bingx: 100410, bitunix: 10006 }[r.name], '', r.name === 'bitunix' ? 2 : 1);
  assert(!unanswered((await r.c.place(req({})))!));
});

each('with the socket away the same order goes over REST, once', async (r) => {
  const l = r.name === 'okx' ? r.c.user : r.c.orders;
  l.soon = async () => false;
  assertEquals(await r.c.place(req({ tif: 'Alo' })), null);
  const out = r.asked();
  assertEquals(out.length, 1);
  assertEquals(out[0]!.ws, false);
  const { side, ...named } = out[0]!.rows[0];
  assertMatch(side, /buy/i);
  // OKX's REST knows a market by its name, its socket by number.
  if (r.name === 'okx') assertEquals([named.instId, named.instIdCode], ['BTC-USDT-SWAP', undefined]);
}, BY_REST);

each('refused for the position mode, an order goes once more in the other', async (r) => {
  r.refuse(/order/, { binance: -4061, bybit: 10001, okx: 51000, bingx: 109400, bitunix: 0 }[r.name], { binance: '', bybit: 'position idx not match position mode', okx: 'Parameter posSide error', bingx: "In the One-way mode, the 'PositionSide' field can only be set to BOTH.", bitunix: '' }[r.name]);
  assertEquals(await r.c.place(req({})), null);
  const [a, b] = r.asked().map((s) => s.rows[0]);
  const at = (o: any) => o.positionSide ?? o.positionIdx ?? o.posSide;
  assertEquals([at(a), at(b)], { binance: [undefined, 'LONG'], bybit: [0, 1], okx: [undefined, 'long'], bingx: ['BOTH', 'LONG'], bitunix: [] }[r.name]);
  // The same id: had the first been taken after all, the second would be refused as its double.
  assertEquals(readOrder(r, r.asked()[0]!).id, readOrder(r, r.asked()[1]!).id);
  // Bitunix says no mode is wrong in words of its own: it is told before the order instead, in its own test.
}, ['bitunix']);

each('watching alone sends nothing', async (r) => {
  r.c.ref = { ...r.c.ref, mode: 'watch' };
  assertMatch((await r.c.place(req({})))!, /Watching only/);
  assertMatch((await r.c.leverage('BTC', 5, true))!, /Watching only/);
  assertEquals(r.asked(), []);
});

each('locked keys refuse in words', async (r) => {
  r.hub.env.secret = async () => Promise.reject(new Error('locked'));
  assertMatch((await r.c.place(req({})))!, /unlock them to trade/);
  assertEquals(r.asked(), []);
});

// ---- what is pushed, read ----

each('an order opens, fills in part, and leaves the list when it is done', (r) => {
  const o = { id: '8389765519993909145', cid: 'td1', buy: true, price: 44_000, size: 0.01, tif: 'Alo' as const };
  r.order({ ...o, filled: 0.004, state: 'open' });
  const [open] = r.state().orders;
  near(open!.size, 0.006);
  assertEquals([open!.coin, open!.buy, open!.price, open!.origSize, open!.kind, open!.tif, open!.reduceOnly, open!.cloid, open!.trigger], ['BTC', true, 44_000, 0.01, 'Limit', 'Alo', false, 'td1', null]);
  r.order({ ...o, state: 'filled' });
  assertEquals(r.state().orders, []);
  assertEquals(r.c.childState({ id: 'td1' }), { open: false, remaining: 0, filled: 0.01, avg: 0, known: true, sure: true });
});

each('19-digit order ids stay apart, and keep the same small one', (r) => {
  const o = { buy: false, price: 46_000, size: 0.01, state: 'open' as const };
  r.order({ ...o, id: '8389765519993909145' });
  r.order({ ...o, id: '8389765519993909146' });
  const [a, b] = r.state().orders;
  assert(a!.oid !== b!.oid);
  r.order({ ...o, id: '8389765519993909145', price: 46_100 });
  assertEquals(r.state().orders.find((x) => x.price === 46_100)!.oid, a!.oid);
});

each('an order the exchange undoes after taking it is said aloud, an algo’s own is not', async (r) => {
  r.order({ id: '1', cid: 'td1', buy: true, price: 45_000, size: 0.01, state: 'canceled', why: 'post', tif: 'Alo' });
  assertMatch(r.notes[0]!.detail, /would have crossed the book/);
  assert(r.notes[0]!.late);
  await r.c.childPlace([{ id: 'td2', coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Alo', reduceOnly: false }], null);
  r.order({ id: '2', cid: 'td2', buy: true, price: 45_000, size: 0.01, state: 'canceled', why: 'post', tif: 'Alo' });
  assertEquals(r.notes.length, 1);
});

each('a cancel the person asked for is no news', (r) => {
  const o = { id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01 };
  r.order({ ...o, state: 'open' });
  r.order({ ...o, state: 'canceled' });
  assertEquals([r.state().orders, r.notes], [[], []]);
});

each('a position is signed, and moves with the mark price', (r) => {
  r.position(-0.02, { entry: 45_000, mark: 44_900 });
  const [p] = r.state().positions;
  assertEquals([p!.coin, p!.size, p!.entry, p!.cross], ['BTC', -0.02, 45_000, true]);
  near(p!.pnl, 2);
  r.hub.mark(r.hub.byCoin.get('BTC'), 44_000);
  near(r.state().positions[0]!.pnl, 20);
  near(r.state().positions[0]!.value, 880);
  r.position(0);
  assertEquals(r.state().positions, []);
  // Nothing of the worker's own goes to the page.
  assertEquals('side' in p!, false);
});

each('equity moves with the positions between two readings', (r) => {
  r.position(0.02, { entry: 45_000, mark: 45_000 });
  r.c.balance(1000, 90, 910);
  r.hub.mark(r.hub.byCoin.get('BTC'), 45_500);
  near(r.state().value, 1010);
});

each('nothing is said of an account before it is read: a kill switch would take no positions for none', async (r) => {
  r.c.loaded = false;
  r.order({ id: '1', buy: true, price: 44_000, size: 0.01, state: 'open' });
  await settle(80);
  assertEquals(r.state().at, 0);
  assertEquals(r.says.filter((m) => m.t === 'state'), []);
});

each('a list asked for before a push does not undo it', (r) => {
  // The order core's own is in crates/order/src/ledger.rs.
  if (onCore(r.name)) return;
  r.c.lag = 0;
  r.order({ id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01, state: 'open' });
  const asked = r.c.pushes;
  const listed = [...r.c.open].map(([id, o]: any) => ({ id, open: true, order: { ...o, status: 'open', statusTime: 0 } }));
  r.order({ id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01, state: 'canceled' });
  r.order({ id: '2', cid: 'td2', buy: true, price: 43_000, size: 0.01, state: 'open' });
  // The list has the first, which is gone since, and not the second, which came since.
  r.c.tell(listed, { of: (o: any) => o.trigger === null, asked });
  assertEquals(r.state().orders.map((o) => o.cloid), ['td2']);
  // One asked for later is the newer word.
  r.c.tell([], { of: (o: any) => o.trigger === null, asked: r.c.pushes });
  assertEquals(r.state().orders, []);
});

each('the same trouble is told once, however often it is met', (r) => {
  for (const why of ['one', 'two', 'one', 'two', 'The keys are locked: unlock them to trade']) r.c.complain(why);
  assertEquals(r.says.flatMap((m) => (m.t === 'error' ? [m.message] : [])), [`${r.name} 1: one`, `${r.name} 1: two`]);
  // What may come back is told again after a while.
  r.c.complain('three', 0);
  r.c.complain('three', 0);
  assertEquals(r.says.filter((m) => m.t === 'error').length, 4);
});

// ---- TP / SL ----

each('a TP and a SL are the whole position’s, as large as it is by then', (r) => {
  r.position(0.02);
  r.exit('91', true, 47_000);
  r.exit('92', false, 44_000);
  const get = () => ({ tp: r.state().orders.find((o) => /^Take Profit/.test(o.kind))!, sl: r.state().orders.find((o) => /^Stop/.test(o.kind))! });
  assertEquals([get().tp.trigger, get().tp.buy, get().tp.size, get().tp.reduceOnly, get().tp.positionTpsl], [47_000, false, 0.02, true, true]);
  assertEquals([get().sl.trigger, get().sl.size, get().sl.triggerCondition], [44_000, 0.02, '≤ 44000']);
  assertEquals(get().tp.triggerCondition, '≥ 47000');
  r.position(0.03);
  assertEquals([get().tp.size, get().sl.size], [0.03, 0.03]);
});

each('a part’s TP is as large as it was set, beside the whole’s', (r) => {
  r.position(0.02);
  r.exit('91', true, 47_000);
  r.exit('93', true, 46_000, { size: 0.005 });
  const sizes = r.state().orders.map((o) => [o.trigger, o.size, o.positionTpsl]);
  assertEquals(sizes, [[47_000, 0.02, true], [46_000, 0.005, false]]);
});

each('exits with nothing held say so', async (r) => {
  assertMatch((await r.c.exits('BTC', 47_000, null))!, /No BTC position/);
  assertEquals(r.asked(), []);
});

each('a share of a position is never more than the other shares leave', async (r) => {
  r.position(0.02);
  r.exit('93', true, 46_000, { size: 0.015 });
  assertEquals(await r.c.exits('BTC', 46_500, null, 0.5), null);
  const o = r.asked().at(-1)!.rows[0];
  const size = { binance: Number(o.quantity), bybit: Number(o.tpSize), okx: Number(o.sz) * 0.01, bingx: Number(o.quantity), bitunix: Number(o.tpQty) }[r.name];
  near(size, 0.005);
  r.exit('94', true, 46_500, { size: 0.005 });
  assertMatch((await r.c.exits('BTC', 46_800, null, 0.25))!, /already cover the whole position/);
});

// ---- the kill switch ----

/** What a request is, whichever exchange's words it is in. */
const kindOf = (r: Rig, op: string, row: any): string => {
  // BingX cancels a stop as any order: known by its id in these tests.
  if (/trading-stop|cancel-algos|algoOrder\.cancel|tpsl\/cancel/.test(op) || row.orderId === '91') return 'exit off';
  if (/cancel|^DELETE/.test(op)) return 'cancel';
  return /order/.test(op) ? (readOrder(r, { op, rows: [row], ws: true }).reduce ? 'close' : 'open') : op;
};

each('the kill switch takes entries off first, closes, then takes the exits off', async (r) => {
  r.position(0.02);
  r.order({ id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01, state: 'open' });
  r.order({ id: '2', cid: 'td2', buy: false, price: 46_000, size: 0.01, state: 'open', reduce: true });
  r.exit('91', true, 47_000);
  r.own(0, 100);
  const spot = r.name !== 'bitunix';
  if (spot) r.order({ id: '3', cid: 'td3', buy: true, price: 44_000, size: 0.01, state: 'open', spot: true });
  assertEquals(await r.c.flatten(null, DEFAULT_GUARDS), null);
  const did = r.asked().map((s) => kindOf(r, s.op, s.rows[0]));
  const close = did.indexOf('close');
  assertEquals(did.filter((d) => d === 'cancel').length, spot ? 3 : 2);
  assertEquals(did.slice(0, close), spot ? ['cancel', 'cancel'] : ['cancel']);
  assertEquals(did.slice(close + 1).sort(), ['cancel', 'exit off']);
  const o = readOrder(r, r.asked()[close]!);
  assertEquals([o.buy, o.size, o.reduce, o.tif], [false, 0.02, true, 'Ioc']);
});

each('one coin closed keeps its entries and takes its exits off', async (r) => {
  r.position(-0.02);
  r.order({ id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01, state: 'open' });
  r.exit('91', false, 46_000);
  assertEquals(await r.c.flatten('BTC', DEFAULT_GUARDS), null);
  assertEquals(r.asked().map((s) => kindOf(r, s.op, s.rows[0])), ['close', 'exit off']);
  assertEquals(readOrder(r, r.asked()[0]!).buy, true);
});

each('a close refused keeps the TP / SL: one coin closed, or the kill switch', async (r) => {
  for (const coin of ['BTC', null]) {
    r.position(-0.02);
    r.exit('91', false, 46_000);
    const from = r.asked().length;
    // Refused however often it is asked: the kill switch tries more than once.
    r.refuse(/order/, { binance: -2019, bybit: 110007, okx: 51008, bingx: 101204, bitunix: 20003 }[r.name], '', 9);
    const no = (await r.c.flatten(coin, DEFAULT_GUARDS))!;
    assertMatch(no, /BTC: .*\(its TP \/ SL are kept\)/);
    assertEquals([...new Set(r.asked().slice(from).map((s) => kindOf(r, s.op, s.rows[0])))], ['close']);
  }
});

each('the kill switch says so when the spot orders were not read', async (r) => {
  r.c.spotKnown = false;
  assertMatch((await r.c.flatten(null, DEFAULT_GUARDS))!, /spot orders are not read yet/);
}, ['bitunix']);

each('an order gone by itself is no failure of the kill switch', async (r) => {
  r.order({ id: '1', cid: 'td1', buy: true, price: 44_000, size: 0.01, state: 'open' });
  r.c.spotKnown = true;
  r.refuse(/cancel|^DELETE/, { binance: -2011, bybit: 110001, okx: 51400, bingx: 109421, bitunix: 20007 }[r.name]);
  assertEquals(await r.c.flatten(null, DEFAULT_GUARDS), null);
});

// ---- the algos' orders ----

each('an algo’s order is placed, moved and cancelled by tradoor’s own id until the exchange’s is known', async (r) => {
  const child = { id: r.c.childId('BTC'), coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Alo' as const, reduceOnly: false };
  assertEquals(r.c.childState(child).known, false);
  assertEquals(await r.c.childPlace([child], 'Chase'), null);
  assertEquals(await r.c.childMove({ ...child, price: 44_010 }, null), null);
  assertEquals(await r.c.childCancel([child], null), null);
  const [move, off] = r.asked().slice(1).map((s) => s.rows[0]);
  const names = [move, off].map((o) => o.origClientOrderId ?? o.orderLinkId ?? o.clOrdId ?? o.clientId ?? o.cancelClientOrderId ?? o.clientOrderId);
  // BingX changes no order: the one in its place has a name of its own there, and the cancel goes to that one.
  assertEquals(names, [child.id, r.name === 'bingx' ? move.clientOrderId : child.id]);
  r.order({ id: '77', cid: child.id, buy: true, price: 44_010, size: 0.01, filled: 0.004, state: 'open' });
  const s = r.c.childState(child);
  near(s.remaining, 0.006);
  near(s.filled, 0.004);
  assertEquals([s.open, s.known], [true, true]);
});

each('an algo’s slice at the market is called a market order, as a plain one is, after a refresh too; an IOC limit of the user’s own is not', async (r) => {
  const slice = { id: r.c.childId('BTC', true), coin: 'BTC', buy: true, size: 0.01, price: 45_100, tif: 'Ioc' as const, reduceOnly: false };
  assertEquals(await r.c.childPlace([slice], 'Swarm'), null);
  await r.c.place(req({ kind: 'market', price: undefined }));
  await r.c.place(req({ tif: 'Ioc' }));
  // Another connection, as after a refresh: all it knows of an order is what the exchange says.
  const fresh = rig(r.name);
  const kinds = r.asked().map((s, i) => {
    const o = readOrder(r, s);
    assertEquals([o.tif, o.id.length <= 32], ['Ioc', true]);
    fresh.order({ id: `9${i}`, cid: o.id, buy: true, price: 45_100, size: 0.01, state: 'open', tif: 'Ioc' });
    return fresh.state().orders.find((x) => x.cloid === o.id)!.kind;
  });
  assertEquals(kinds, ['Market', 'Market', 'Limit']);
});

each('a move keeps the order’s whole size, what has filled with it', async (r) => {
  const child = { id: 'td9', coin: 'BTC', buy: true, size: 0.006, price: 44_010, tif: 'Alo' as const, reduceOnly: false };
  r.order({ id: '77', cid: 'td9', buy: true, price: 44_000, size: 0.01, filled: 0.004, state: 'open' });
  assertEquals(await r.c.childMove(child, null), null);
  const o = r.asked()[0]!.rows[0];
  // Binance takes the size again, whole; the others the price alone.
  if (r.name === 'binance') assertEquals([o.quantity, o.price], ['0.010', '44010.0']);
  else if (r.name === 'bitunix') assertEquals([o.qty, o.price], ['0.0100', '44010.0']);
  // BingX's new order in its place is for what is left, and stays the algo's own.
  else if (r.name === 'bingx') {
    const [off, on] = r.asked();
    assertEquals([off!.rows[0].orderId, on!.rows[0].quantity, on!.rows[0].price, r.c.mine(on!.rows[0].clientOrderId)], ['77', '0.0060', '44010.0', 'td9']);
  }
  else assertEquals([o.price ?? o.newPx, o.qty ?? o.newSz], ['44010.0', undefined]);
});

each('several of an algo’s orders go together, each refusal its own', async (r) => {
  const kids = [44_000, 43_900, 43_800].map((price, i) => ({ id: `tdk${i}`, coin: 'BTC', buy: true, size: 0.01, price, tif: 'Gtc' as const, reduceOnly: false }));
  assertEquals(await r.c.childPlace(kids, 'Ladder'), null);
  const rows = r.asked().flatMap((s) => s.rows);
  assertEquals(rows.length, 3);
  // Binance's go side by side, whichever is signed first.
  assertEquals(rows.map((_, i) => readOrder(r, { op: '', rows, ws: true }, i).price).sort((a, b) => b - a), [44_000, 43_900, 43_800]);
});

// ---- spot ----

each('spot: a market buy takes coins, bounded, with nothing borrowed', async (r) => {
  assertEquals(await r.c.place(req({ coin: 'BTC/USDT', kind: 'market', price: undefined, size: 0.00123 })), null);
  const s = r.asked()[0]!;
  const o = readOrder(r, s);
  assertEquals([o.tif, o.size, o.buy], ['Ioc', 0.00123, true]);
  assert(o.price > 45_010.1 && o.price <= 45_010.1 * 1.05, String(o.price));
  if (r.name === 'bybit') assertEquals([s.rows[0].isLeverage, s.rows[0].positionIdx], [0, undefined]);
  if (r.name === 'okx') assertEquals([s.rows[0].tdMode, s.rows[0].instIdCode], ['cash', 3]);
}, ['bitunix']);

each('spot: no stops, TP / SL or reduce-only', async (r) => {
  for (const o of [{ kind: 'stop' as const, trigger: 46_000 }, { tp: 47_000 }, { reduceOnly: true }]) assert(await r.c.place(req({ coin: 'BTC/USDT', ...o })));
  assertEquals(r.asked(), []);
});

each('spot and the perpetual of one coin never mix', (r) => {
  r.order({ id: '5', cid: 'tda', buy: true, price: 44_000, size: 0.01, state: 'open' });
  r.order({ id: '5', cid: 'tdb', buy: true, price: 44_000, size: 0.02, state: 'open', spot: true });
  const apart = /binance|bingx/.test(r.name);
  if (!apart) r.order({ id: '6', cid: 'tdb', buy: true, price: 44_000, size: 0.02, state: 'open', spot: true });
  assertEquals(r.state().orders.filter((o) => o.cloid === 'tdb').map((o) => o.coin).at(-1), 'BTC/USDT');
  if (apart) assertEquals(r.state().orders.length, 2);
}, ['bitunix']);

each('spot: what is owned, with its market, and what a buy or a sell can be', (r) => {
  r.own(0.5, 450);
  const h = r.state().holdings!;
  assertEquals(h.map((x) => [x.asset, x.amount, x.coin]).sort(), [['BTC', 0.5, 'BTC/USDT'], ['USDT', 450, null]]);
  const d = r.state().assetData['BTC/USDT']!;
  near(d.maxBuy, 450 / 45_010.05, 1e-6);
  assertEquals(d.maxSell, 0.5);
}, ['bitunix']);

// ---- leverage, and one side of two ----

each('leverage is no more than the coin’s most, and shown once taken', async (r) => {
  assertEquals(await r.c.leverage('BTC', 500, true), null);
  assertEquals(r.state().assetData.BTC!.leverage, { binance: 20, bybit: 100, okx: 100, bingx: 150, bitunix: 200 }[r.name]);
  assertEquals(r.state().assetData.BTC!.cross, true);
});

each('held long and short, a close is of the side asked for alone', async (r) => {
  r.c.setHedge(true);
  r.position(0.02, { side: 'long' });
  r.position(-0.01, { side: 'short' });
  assertEquals(r.state().positions.map((p) => p.size).sort(), [-0.01, 0.02]);
  assertEquals(await r.c.flatten('BTC', DEFAULT_GUARDS, false), null);
  const o = r.asked()[0]!.rows[0];
  assertEquals(r.asked().length, 1);
  // Bitunix names the position's side, and that it closes it.
  if (r.name === 'bitunix') assertEquals([o.side, o.tradeSide, o.positionId], ['SELL', 'CLOSE', 'pshort']);
  else assertMatch(o.side, /buy/i);
  assertEquals(o.positionSide ?? o.positionIdx ?? o.posSide, { binance: 'SHORT', bybit: 2, okx: 'short', bingx: 'SHORT', bitunix: undefined }[r.name]);
});
