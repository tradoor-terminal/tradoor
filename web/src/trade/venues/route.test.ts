/**
 * Off tradoor's relay and back to the exchange: one failure does not keep the
 * page on the slow way, each line moves once the exchange answers, no request
 * loses its answer in the move or is sent twice, and a key that is good from
 * tradoor's server alone stays there.
 */
import './alone.ts';
import { assert, assertEquals, assertRejects } from 'jsr:@std/assert';
import { FakeTime } from 'jsr:@std/testing@1/time';
import { wake } from '../../engine/reach.ts';
import { BitgetConn, BitgetHub } from './bitget.ts';
import type { Env } from './common.ts';
import { Feed, Line, loggedIn, Reach } from './reach.ts';
import { Route } from './route.ts';

/** The network: which of the exchange's own hosts it lets through; whether what opens there answers a ping, a login and an order. */
const net = { hosts: (_: string) => true as boolean, rest: true, pongs: true, login: 'yes', orders: true, zipped: false };
let socks: Fake[] = [];
let asked: string[] = [];

class Fake {
  static OPEN = 1;
  static CLOSED = 3;
  readyState = 0;
  sent: any[] = [];
  onopen: any = null;
  onclose: any = null;
  onerror: any = null;
  onmessage: any = null;
  readonly round: boolean;
  private ends: (() => void)[] = [];
  constructor(readonly url: string) {
    socks.push(this);
    this.round = url.includes('/api/relay/');
    queueMicrotask(() => (this.round || net.hosts(new URL(url).host) ? ((this.readyState = 1), this.onopen?.()) : this.end()));
  }
  addEventListener(type: string, fn: any) {
    if (type === 'close') this.ends.push(fn);
  }
  say(m: unknown) {
    queueMicrotask(async () => {
      const text = typeof m === 'string' ? m : JSON.stringify(m);
      const data = net.zipped && !this.round ? await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).blob() : text;
      if (this.readyState === 1) this.onmessage?.({ data });
    });
  }
  send(s: string) {
    if (s === 'ping') return void ((this.round || net.pongs) && this.say('pong'));
    const m = JSON.parse(s);
    this.sent.push(m);
    if (m.op === 'login') this.say({ event: 'login', code: this.round || net.login === 'yes' ? '0' : '1' });
    if (m.op === 'trade' && net.orders) this.answer(m);
  }
  answer = (m: any) => this.say({ event: 'trade', id: m.id, code: '0', args: [{ code: '0' }] });
  /** Closed at its other end. */
  end() {
    this.readyState = 3;
    this.onclose?.();
    for (const f of this.ends) f();
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const f of this.ends) f();
  }
}

const env = { say() {}, auth: () => ({}), secret: async () => new TextEncoder().encode('{"k":"k","s":"s","p":"p"}'), activity: () => () => {} } as unknown as Env;
const open = () => socks.filter((s) => s.readyState === 1);
const orders = (s: Fake) => s.sent.filter((m) => m.op === 'trade');
const seconds = async (time: FakeTime, n: number) => {
  // A long wait in longer strides: each timer still goes at its own time.
  const stride = n > 30 ? 5_000 : 250;
  for (let left = n * 1000; left > 0; left -= stride) await time.tickAsync(Math.min(left, stride));
};

function test(name: string, run: (time: FakeTime) => Promise<void>) {
  Deno.test({
    name: `route: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const kept = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, timeout: AbortSignal.timeout };
      Object.assign(net, { hosts: () => true, rest: true, pongs: true, login: 'yes', orders: true, zipped: false });
      [socks, asked] = [[], []];
      Object.defineProperty(globalThis, 'location', { value: { origin: 'https://tradoor.test' }, configurable: true });
      (globalThis as any).WebSocket = Fake;
      globalThis.fetch = (async (url: string) => {
        asked.push(String(url));
        if (/^\/api\/.*ticket/.test(url)) return new Response('{"ticket":"t"}');
        if (String(url).startsWith('/api/')) return new Response('{"at":0}');
        if (!net.rest) throw new TypeError('Failed to fetch');
        return new Response('{"at":0}');
      }) as typeof fetch;
      const time = new FakeTime();
      try {
        await run(time);
      } finally {
        time.restore();
        AbortSignal.timeout = kept.timeout;
        Object.assign(globalThis, { fetch: kept.fetch, WebSocket: kept.WebSocket });
      }
    },
  });
}

/** An exchange read once on a network that blocks it, or not. */
async function reach(blocked: boolean, relayed = false) {
  const r = new Reach('Bybit', 'bybit', false, relayed);
  if (blocked) (net.rest = false), (net.hosts = () => false);
  if (!relayed) await r.clock('https://api.x.test/time', () => Date.now()).catch(() => {});
  const stop = r.route.start();
  return { r, stop };
}
const PING = { text: 'ping', pong: (raw: string) => raw === 'pong', every: 20_000 };
/** An account's line: logged in, its answers told by id. */
const line = (r: Reach, more: { through?: boolean; up?: () => void } = {}) =>
  new Line({
    name: 'Bybit',
    open: async () => loggedIn(await r.socket('wss://stream.x.test/v5/trade', { env }, more.through), 'Bybit', { op: 'login' }, (m) => (m.event !== 'login' ? undefined : m.code === '0' ? null : 'The key was refused')),
    ping: PING,
    id: (m) => (m.event === 'trade' ? m.id : undefined),
    hear: () => {},
    up: more.up,
  });

test('tried again soon at first, then ever later, and only while a hub uses it', async (time) => {
  let up = false;
  const tries: number[] = [];
  const from = Date.now();
  const r = new Route(async () => (tries.push(Math.round((Date.now() - from) / 1000)), up));
  let back = 0;
  r.onBack(() => back++);
  r.fail();
  await seconds(time, 60);
  assertEquals(tries, [], 'nobody uses it');
  const [stop, other] = [r.start(), r.start()];
  await seconds(time, 600);
  assertEquals(tries.map((t) => t - 60), [5, 20, 50, 110, 230, 530]);
  stop(), stop();
  up = true;
  await seconds(time, 300);
  assertEquals([back, r.blocked], [1, false], 'one hub still used it');
  r.fail();
  other();
  tries.length = 0;
  await seconds(time, 600);
  assertEquals(tries, []);
});

test('a phone that wakes asks at once, and once', async (time) => {
  let tries = 0;
  const r = new Route(async () => (tries++, tries > 1));
  const stop = r.start();
  r.fail();
  wake(), wake();
  await time.tickAsync(1);
  assertEquals([tries, r.blocked], [1, true]);
  await time.tickAsync(3_100);
  wake();
  await time.tickAsync(1);
  assertEquals([tries, r.blocked], [2, false]);
  stop();
});

test('one that comes and goes is not asked as if for the first time each time', async (time) => {
  let tries = 0;
  const r = new Route(async () => (tries++, true));
  const stop = r.start();
  for (let i = 0; i < 4; i++) r.fail(), await seconds(time, 61);
  assertEquals(tries, 4);
  r.fail();
  await seconds(time, 61);
  assertEquals(tries, 4, 'two minutes to wait by now');
  stop();
});

test('an order that waits keeps its line until it is answered, and is sent once', async (time) => {
  const { r, stop } = await reach(true);
  let ups = 0;
  const l = line(r, { up: () => ups++ });
  l.start();
  await seconds(time, 1);
  const old = open()[0]!;
  assert(old.round && l.live);
  net.orders = false;
  const answer = l.ask('1', { op: 'trade', id: '1' });
  net.rest = true;
  net.hosts = () => true;
  await seconds(time, 9);
  assertEquals(r.blocked, false);
  assertEquals(open().map((s) => s.round), [true, false], 'the new line is ready beside it');
  assertEquals(ups, 1);
  old.answer({ id: '1' });
  assertEquals((await answer).code, '0');
  await seconds(time, 1);
  assertEquals(open().map((s) => s.round), [false]);
  assertEquals(ups, 2, 'the account is read again on the new line');
  assertEquals(socks.flatMap(orders).length, 1);
  net.orders = true;
  assertEquals((await l.ask('2', { op: 'trade', id: '2' })).code, '0');
  assertEquals(orders(open()[0]!).length, 1);
  l.stop(), stop();
  assertEquals(open(), []);
});

test('an order never answered holds the move ten seconds, no more', async (time) => {
  const { r, stop } = await reach(true);
  const l = line(r);
  l.start();
  await seconds(time, 4);
  net.orders = false;
  const answer = l.ask('1', { op: 'trade', id: '1' });
  Object.assign(net, { rest: true, hosts: () => true });
  await seconds(time, 9);
  assertEquals(open().length, 2);
  await seconds(time, 2);
  assert(/check the order/.test((await answer).lost));
  assertEquals(open().map((s) => s.round), [false]);
  l.stop(), stop();
});

test('a key good from tradoor’s server alone never leaves it', async (time) => {
  const { r, stop } = await reach(true);
  const l = line(r, { through: true });
  l.start();
  await seconds(time, 1);
  Object.assign(net, { rest: true, hosts: () => true });
  await seconds(time, 900);
  assertEquals(r.blocked, false);
  assertEquals(open().map((s) => s.round), [true]);
  assertEquals(socks.filter((s) => !s.round && s.sent.length), []);
  l.stop(), stop();
});

test('half a way is none: the relay goes on while one of the hosts is blocked, or opens and passes nothing', async (time) => {
  const { r, stop } = await reach(true);
  const l = line(r);
  l.start();
  await seconds(time, 1);
  net.rest = true;
  await seconds(time, 60);
  assert(r.blocked, 'its sockets are blocked still');
  Object.assign(net, { hosts: () => true, pongs: false });
  await seconds(time, 300);
  assertEquals(open().filter((s) => s.sent.length).map((s) => s.round), [true]);
  assert(l.live && r.blocked);
  net.pongs = true;
  await seconds(time, 320);
  assertEquals(open().map((s) => s.round), [false]);
  l.stop(), stop();
});

test('refused at the exchange itself, the line stays where it works and is not asked over and over', async (time) => {
  const { r, stop } = await reach(true);
  const l = line(r);
  l.start();
  await seconds(time, 1);
  Object.assign(net, { rest: true, hosts: () => true, login: 'no' });
  await seconds(time, 600);
  assertEquals(open().map((s) => s.round), [true]);
  assertEquals(socks.filter((s) => !s.round && s.sent.length).length, 4, 'once, then after one, two and five minutes');
  net.login = 'yes';
  await seconds(time, 601);
  assertEquals(open().map((s) => s.round), [false]);
  l.stop(), stop();
});

test('prices move too, their topics asked for again, and the ping says which way it went', async (time) => {
  const { r, stop } = await reach(true);
  const pings: boolean[] = [];
  const links: string[] = [];
  const f = new Feed({ open: () => r.stream('wss://stream.x.test/public', 'x-perp'), ping: PING, ask: (on, topics) => ({ op: on ? 'subscribe' : 'unsubscribe', topics }), most: 10, always: true, hear: () => {}, link: (l) => links.push(l), rtt: (_, relayed) => pings.push(relayed) });
  f.follow(new Set(['a', 'b']));
  await seconds(time, 4);
  assertEquals([open().length, open()[0]!.round, pings.every((p) => p), pings.length > 0], [1, true, true, true]);
  Object.assign(net, { rest: true, hosts: () => true });
  await seconds(time, 20);
  assertEquals(open().map((s) => s.round), [false]);
  assertEquals(open()[0]!.sent, [{ op: 'subscribe', topics: ['a', 'b'] }]);
  assertEquals(pings.at(-1), false);
  assertEquals(links, ['connecting', 'open', 'open'], 'never said to be closed');
  f.stop(), stop();
});

test('a phone gone from a wifi to a network that blocks it takes the relay without a reload, and comes back', async (time) => {
  const { r, stop } = await reach(false);
  const l = line(r);
  l.start();
  await seconds(time, 1);
  assertEquals(open().map((s) => s.round), [false]);
  Object.assign(net, { rest: false, hosts: () => false });
  open()[0]!.end();
  await seconds(time, 3);
  assertEquals([r.blocked, ...open().map((s) => s.round)], [true, true]);
  Object.assign(net, { rest: true, hosts: () => true });
  await seconds(time, 20);
  assertEquals([r.blocked, ...open().map((s) => s.round)], [false, false]);
  // The line alone lost, the exchange reached all the same: no relay for that.
  net.hosts = () => false;
  open()[0]!.end();
  await seconds(time, 3);
  assertEquals([r.blocked, open().length], [false, 0]);
  await assertRejects(() => r.socket('wss://stream.x.test/v5/trade', { env }), Error, 'Bybit could not be reached');
  l.stop(), stop();
});

test('an exchange whose REST always goes through tradoor (BingX, Bitunix): its lines alone are asked for', async (time) => {
  const { r, stop } = await reach(true, true);
  const l = line(r);
  l.start();
  await seconds(time, 2);
  assertEquals([r.blocked, ...open().map((s) => s.round)], [true, true]);
  net.hosts = () => true;
  asked = [];
  await seconds(time, 20);
  assertEquals([r.blocked, ...open().map((s) => s.round)], [false, false]);
  assertEquals(asked.filter((u) => !u.startsWith('/api/')), []);
  l.stop(), stop();
});

Deno.test({
  name: 'route: a line whose frames come zipped (BingX) proves itself as well',
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const kept = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket };
    Object.assign(net, { hosts: () => false, rest: false, pongs: true, zipped: true });
    socks = [];
    Object.assign(globalThis, { WebSocket: Fake, fetch: async () => new Response('{"ticket":"t"}') });
    try {
      const r = new Reach('BingX', 'bingx', false, true);
      const stop = r.route.start();
      const f = new Feed({ open: () => r.stream('wss://open.x.test/swap-market', 'bingx-perp'), ping: PING, ask: () => ({}), most: 1, always: true, hear: () => {} });
      f.start();
      const until = async (ok: () => boolean) => {
        for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
        assert(ok());
      };
      await until(() => f.live);
      assert(open()[0]!.round);
      net.hosts = () => true;
      wake();
      await until(() => open().some((s) => !s.round) && open().every((s) => !s.round));
      f.stop(), stop();
    } finally {
      Object.assign(globalThis, kept);
    }
  },
});

test('Bitget: prices and the account move, and an order waiting keeps its answer', async (time) => {
  const rtts: any[] = [];
  Object.assign(net, { rest: false, hosts: () => false });
  const hub = new BitgetHub('mainnet', { ...env, say: (m: any) => m.t === 'rtt' && rtts.push(m) } as never) as any;
  hub.get = async () => [{ symbol: 'BTCUSDT', status: 'online', quoteCoin: 'USDT', type: 'perpetual', pricePrecision: '1', quantityPrecision: '4', maxLeverage: '100', minOrderQty: '0.0001' }];
  const c = new BitgetConn({ id: 'a', venue: 'bitget', network: 'mainnet', label: 'B', mode: 'trade' } as never, hub) as any;
  c.rest = async () => ({ error: null, data: { list: [] } });
  await hub.start();
  hub.follow(['BTC'], []);
  hub.add(c);
  await seconds(time, 4);
  assert(hub.route.blocked && hub.ws.round && c.ws.round);
  assertEquals(rtts.at(-1).relayed, true);

  net.orders = false;
  const old = c.ws as Fake;
  const answer = c.request('place-order', [{}], true);
  await seconds(time, 0.25);
  assertEquals(orders(old).length, 1);
  Object.assign(net, { rest: true, hosts: () => true });
  wake();
  await seconds(time, 2);
  assertEquals([hub.ws.round, c.ws === old], [false, true], 'prices moved; the account waits for its order');
  assert(hub.ws.sent.some((m: any) => m.op === 'subscribe' && m.args.some((a: any) => a.symbol === 'BTCUSDT')));
  old.answer(orders(old)[0]);
  assertEquals((await answer).error, null);
  await seconds(time, 1);
  assertEquals([c.ws.round, old.readyState], [false, 3]);
  assertEquals(socks.flatMap(orders).length, 1);
  assert(c.ws.sent.some((m: any) => m.op === 'subscribe'));
  await seconds(time, 6);
  assertEquals(rtts.at(-1).relayed, false);
  assertEquals(open().length, 2);
  hub.close();
  await seconds(time, 2);
  assertEquals(open().length, 0);
  assertEquals((hub.route as any).users, 0);
});
