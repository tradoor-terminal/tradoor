/**
 * The way to an exchange: straight from the browser; through tradoor's server
 * where a network blocks it, and never to get round the exchange's own
 * refusal; and a socket's requests each with one answer, or told as not
 * answered, and none ever sent twice.
 */
import './alone.ts';
import { assert, assertEquals, assertMatch, assertRejects } from 'jsr:@std/assert';
import { FakeTime } from 'jsr:@std/testing@1/time';
import { wake } from '../../engine/reach.ts';
import type { Env } from './common.ts';
import { Feed, Line, loggedIn, Reach } from './reach.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `reach: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const env = { say() {}, auth: () => ({ 'x-tradoor-session': 'browser' }), secret: async () => null, activity: () => () => {} } as unknown as Env;

/** Runs with `fetch` answered by `answer`; every address asked, in order. */
async function fetching(answer: (url: string, init: RequestInit) => Response | Promise<Response>, run: (asked: { url: string; init: RequestInit }[]) => Promise<void>) {
  const real = globalThis.fetch;
  const asked: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => (asked.push({ url: String(url), init }), answer(String(url), init))) as typeof fetch;
  try {
    await run(asked);
  } finally {
    globalThis.fetch = real;
  }
}
const fail = () => Promise.reject(new TypeError('Failed to fetch'));
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });

test('a network that blocks the exchange is found once, and tradoor’s server carries from then on', async () => {
  const r = new Reach('OKX', 'okx', false);
  await fetching((url) => (url.startsWith('/api/') ? json({ ok: 1 }) : fail()), async (asked) => {
    assertEquals(await (await r.get('https://openapi.okx.com/x')).json(), { ok: 1 });
    assert(r.blocked);
    asked.length = 0;
    await r.get('https://openapi.okx.com/y');
    assertEquals(asked.map((a) => a.url), ['/api/relay/rest?url=https%3A%2F%2Fopenapi.okx.com%2Fy']);
    asked.length = 0;
    // A signed request with it: once, whole, with the browser's session and no secret.
    const a = await r.signed(env, 'https://openapi.okx.com', { method: 'POST', path: '/api/v5/trade/order', body: '{"a":1}', headers: { 'OK-ACCESS-KEY': 'k' } });
    assertEquals([a.refused, a.json], [null, { ok: 1 }]);
    assertEquals(asked.map((x) => x.url), ['/api/trade/okx']);
    assertEquals(JSON.parse(String(asked[0]!.init.body)), { query: '', body: '{"a":1}', headers: { 'OK-ACCESS-KEY': 'k' }, method: 'POST', path: '/api/v5/trade/order', demo: false });
  });
});

test('an exchange that turns this network away itself is not gone round', async () => {
  const r = new Reach('Binance', 'binance', false);
  // A page may not read its answer, but there is one.
  await fetching((_, init) => (init.mode === 'no-cors' ? new Response(null) : fail()), async (asked) => {
    await assertRejects(() => r.get('https://fapi.binance.com/x'), Error, 'does not serve this network');
    assertEquals(r.blocked, false);
    assertEquals(asked.filter((a) => a.url.startsWith('/api/')), []);
  });
});

test('a gateway’s 5xx on an order leaves it open whether it was taken; on a reading it is only an error', async () => {
  const r = new Reach('Bybit', 'bybit', false);
  await fetching(() => new Response('<html>', { status: 502 }), async () => {
    assertEquals((await r.signed(env, 'https://api.bybit.com', { method: 'POST', path: '/v5/order/create', body: '{}', headers: {} })).refused, 'Bybit answered 502: check the order before sending it again');
    assertEquals((await r.signed(env, 'https://api.bybit.com', { method: 'GET', path: '/v5/x', headers: {} })).refused, 'Bybit answered 502');
  });
  await fetching(() => new Response('<html>', { status: 403 }), async () => {
    assertEquals((await r.signed(env, 'https://api.bybit.com', { method: 'POST', path: '/v5/order/create', body: '{}', headers: {} })).refused, 'Bybit answered 403');
  });
});

test('a signed request that got no answer is not sent again, by either way', async () => {
  const r = new Reach('Bybit', 'bybit', false);
  await fetching(fail, async (asked) => {
    const a = await r.signed(env, 'https://api.bybit.com', { method: 'POST', path: '/v5/order/create', body: '{}', headers: {} });
    assertMatch(a.refused!, /check the order before sending it again/);
    assertEquals(asked.map((x) => x.url), ['https://api.bybit.com/v5/order/create']);
  });
});

test('a page in place of an answer is said, not read', async () => {
  const r = new Reach('Bybit', 'bybit', false);
  await fetching(() => new Response('<html>', { status: 502 }), async () => {
    assertEquals((await r.signed(env, 'https://api.bybit.com', { method: 'GET', path: '/v5/x', headers: {} })).refused, 'Bybit answered 502');
  });
});

test('a device whose clock is off signs with the exchange’s time', async () => {
  const r = new Reach('OKX', 'okx', false);
  await fetching(() => json({ ts: Date.now() + 90_000 }), async () => {
    await r.clock('https://openapi.okx.com/t', (a) => a.ts);
    assert(Math.abs(r.now() - Date.now() - 90_000) < 200);
  });
  await fetching(() => json({ ts: Date.now() + 200 }), async () => {
    await r.clock('https://openapi.okx.com/t', (a) => a.ts);
    assert(Math.abs(r.now() - Date.now()) < 50);
  });
});

test('no network at all is not a block: back on it, the exchange is asked straight', async () => {
  const r = new Reach('Bybit', 'bybit', false);
  await fetching(fail, () => assertRejects(() => r.get('https://api.bybit.com/x')).then(() => {}));
  assertEquals(r.blocked, false);
  await fetching(() => json({ ok: 1 }), async (asked) => {
    await r.get('https://api.bybit.com/x');
    assertEquals(asked.map((a) => a.url), ['https://api.bybit.com/x']);
  });
});

test('a blocked name that hangs before the way round is taken does not put the clock out', async () => {
  const time = new FakeTime();
  try {
    const r = new Reach('Bybit', 'bybit', false);
    // The device's own clock is right; the way round takes 460 ms, and the exchange reads its clock halfway.
    const round = async () => {
      await new Promise((ok) => setTimeout(ok, 230));
      const at = Date.now();
      await new Promise((ok) => setTimeout(ok, 230));
      return json({ time: at });
    };
    const hang = (init: RequestInit) => new Promise<Response>((_, no) => (init.mode === 'no-cors' ? setTimeout(() => no(new TypeError('Failed to fetch')), 4_000) : init.signal!.addEventListener('abort', () => no(new DOMException('', 'AbortError')))));
    await fetching((url, init) => (url.startsWith('/api/') ? round() : hang(init)), async () => {
      const read = r.clock('https://api.bybit.com/t', (a) => a.time);
      for (let i = 0; i < 100; i++) await time.tickAsync(100);
      await read;
      assert(r.blocked);
      assertEquals(r.now() - Date.now(), 0);
    });
  } finally {
    time.restore();
  }
});

test('an answer that took seconds says nothing against a clock it fits', async () => {
  const time = new FakeTime();
  try {
    const r = new Reach('Bybit', 'bybit', false);
    const from = Date.now();
    await time.tickAsync(6_000);
    r.set(from + 5_800, from);
    assertEquals(r.now() - Date.now(), 0);
    // And one that does not fit is still put right.
    r.set(from + 60_000, from);
    assertEquals(r.now() - Date.now(), 57_000);
  } finally {
    time.restore();
  }
});

/** A socket of the test's own: what is sent on it, and the exchange's side of it. */
function socket() {
  const sent: any[] = [];
  const ws = { readyState: WebSocket.OPEN as number, onmessage: null as ((e: { data: string }) => void) | null, onclose: null as (() => void) | null, onerror: null, send: (s: string) => void sent.push(s === 'ping' ? s : JSON.parse(s)), close: () => void (ws.readyState = WebSocket.CLOSED) };
  return { ws, sent, say: (m: unknown) => ws.onmessage?.({ data: typeof m === 'string' ? m : JSON.stringify(m) }), drop: () => ((ws.readyState = WebSocket.CLOSED), ws.onclose?.()) };
}
const ping = { every: 15_000, text: 'ping', pong: (raw: string) => raw === 'pong' };
const tick = () => new Promise((r) => setTimeout(r, 0));

test('each answer finds its request, whatever order they come in; the rest is heard', async () => {
  const s = socket();
  const heard: any[] = [];
  const l = new Line({ name: 'OKX', open: async () => s.ws as unknown as WebSocket, ping, id: (m) => m.id, hear: (m) => heard.push(m) });
  l.start();
  assert(await l.soon());
  const [a, b] = [l.ask('1', { id: '1' }), l.ask('2', { id: '2' })];
  s.say('pong');
  s.say({ data: 'a push' });
  s.say({ id: '2', code: '0' });
  s.say({ id: '1', code: '1' });
  assertEquals([(await a).code, (await b).code, heard], ['1', '0', [{ data: 'a push' }]]);
  l.stop();
});

test('a line that closes says so to those waiting, and sends nothing again when it is back', async () => {
  const [one, two] = [socket(), socket()];
  const list = [one, two];
  const l = new Line({ name: 'Bybit', open: async () => list.shift()!.ws as unknown as WebSocket, ping, id: (m) => m.id, hear: () => {} });
  l.start();
  await l.soon();
  const a = l.ask('1', { id: '1', op: 'order' });
  one.drop();
  assertMatch((await a).lost, /line to Bybit closed: check the order/);
  assertEquals(l.live, false);
  await new Promise((r) => setTimeout(r, 1100));
  assert(l.live);
  assertEquals(two.sent.filter((m) => m !== 'ping'), []);
  l.stop();
});

test('a line that is not there is given a tenth of a second, no more', async () => {
  const l = new Line({ name: 'Bybit', open: () => new Promise(() => {}), ping, id: () => undefined, hear: () => {} });
  l.start();
  const t0 = performance.now();
  assertEquals(await l.soon(), false);
  assert(performance.now() - t0 < 400);
  l.stop();
});

test('the line’s time shown is never its opening’s, nor its waking’s', async () => {
  const s = socket();
  const told: number[] = [];
  const f = new Feed({ open: async () => s.ws as unknown as WebSocket, ping, ask: () => ({}), most: 1, always: true, hear: () => {}, rtt: (ms) => told.push(ms) });
  f.start();
  await tick();
  assertEquals(s.sent, ['ping']);
  await new Promise((r) => setTimeout(r, 120));
  s.say('pong');
  assertEquals([told, s.sent], [[], ['ping', 'ping']]);
  s.say('pong');
  assertEquals([told.length, told[0]! < 100, s.sent.length], [1, true, 2]);
  wake();
  await new Promise((r) => setTimeout(r, 120));
  s.say('pong');
  assertEquals([told.length, s.sent.length], [1, 4]);
  s.say('pong');
  assertEquals([told.length, told[1]! < 100], [2, true]);
  f.stop();
});

test('a login refused is said in the exchange’s words, and the socket let go', async () => {
  const s = socket();
  const p = loggedIn(s.ws as unknown as WebSocket, 'OKX', { op: 'login' }, (m) => (m.event === 'login' ? null : m.event === 'error' ? m.msg : undefined));
  s.say({ event: 'notice' });
  s.say({ event: 'error', msg: 'Wrong passphrase' });
  await assertRejects(() => p, Error, 'Wrong passphrase');
  assertEquals(s.ws.readyState, WebSocket.CLOSED);
});

test('a feed asks only for what changed, a few at a time, and for all of it on a new socket', async () => {
  const [one, two] = [socket(), socket()];
  const list = [one, two];
  const f = new Feed({ open: async () => list.shift()!.ws as unknown as WebSocket, ping, hear: () => {}, ask: (on, t) => ({ on, t }), most: 2 });
  f.follow(new Set(['a', 'b', 'c']));
  await tick();
  assertEquals(one.sent.filter((m) => m !== 'ping'), [{ on: true, t: ['a', 'b'] }, { on: true, t: ['c'] }]);
  one.sent.length = 0;
  f.follow(new Set(['b', 'c', 'd']));
  assertEquals(one.sent, [{ on: false, t: ['a'] }, { on: true, t: ['d'] }]);
  one.drop();
  await new Promise((r) => setTimeout(r, 1100));
  assertEquals(two.sent.filter((m) => m !== 'ping'), [{ on: true, t: ['b', 'c'] }, { on: true, t: ['d'] }]);
  f.follow(new Set());
  assertEquals(two.ws.readyState, WebSocket.CLOSED);
});
