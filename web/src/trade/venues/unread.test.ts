/// <reference lib="deno.ns" />
import { assertEquals, assertRejects } from 'jsr:@std/assert';
import type { FromWorker } from '../protocol.ts';
import { rig, type Name } from './cex.harness.ts';
import { Reading } from './common.ts';

const NAMES: Name[] = ['binance', 'bybit', 'okx', 'bingx', 'bitunix'];
const whys = (says: FromWorker[]) => says.flatMap((m) => (m.t === 'unread' ? [m.why] : []));

const reading = () => {
  const said: (string | null)[] = [];
  return { said, r: new Reading((why) => said.push(why)) };
};

Deno.test('an account never read says why at once, once, and again when the reason changes', () => {
  const { said, r } = reading();
  r.failed('bound to another IP');
  r.failed('bound to another IP');
  r.failed('expired');
  r.came();
  r.came();
  assertEquals(said, ['bound to another IP', 'expired', null]);
});

Deno.test('one read before misses two reads in a row unsaid, and the third is said', () => {
  const { said, r } = reading();
  r.came();
  r.failed('no line');
  r.failed('no line');
  r.came();
  r.failed('no line');
  r.failed('no line');
  assertEquals(said, []);
  r.failed('no line');
  assertEquals(said, ['no line']);
});

Deno.test('locked keys are left to the ticket, and a read with no reason still has words', () => {
  const { said, r } = reading();
  r.failed('The keys are locked: unlock them to trade');
  assertEquals(said, []);
  r.failed('');
  assertEquals(said, ['no answer came']);
});

Deno.test("Bybit's key bound to another address: the page is told so, and shown no empty account", async () => {
  const { c, hub, says } = rig('bybit');
  c.loaded = false;
  const real = hub.reach.signed;
  hub.reach.signed = async () => ({ json: { retCode: 10010, retMsg: 'Unmatched IP, please check your API key\'s bound IP addresses.', result: {} }, status: 200, refused: null });
  await c.snapshot();
  await new Promise((r) => setTimeout(r, 80));
  assertEquals(whys(says), ['This API key is bound to another IP address: on Bybit, take its IP addresses off']);
  assertEquals(says.filter((m) => m.t === 'state'), []);
  hub.reach.signed = real;
  await c.snapshot();
  assertEquals(whys(says), ['This API key is bound to another IP address: on Bybit, take its IP addresses off', null]);
  c.unsubscribe();
});

for (const name of NAMES) {
  Deno.test(`${name}: not reached, then read after all`, async () => {
    const { c, hub, says } = rig(name);
    c.loaded = false;
    const real = hub.reach.signed;
    hub.reach.signed = async () => ({ json: null, status: 0, refused: 'could not be reached' });
    await c.snapshot();
    assertEquals(whys(says), ['could not be reached']);
    hub.reach.signed = real;
    await c.snapshot();
    assertEquals(whys(says), ['could not be reached', null]);
    c.unsubscribe();
  });
}

Deno.test('turned away: the user’s own connection is told apart from tradoor’s server', async () => {
  const { hub } = rig('bybit');
  const h = hub as unknown as { read(url: string): Promise<unknown>; reach: { get(url: string): Promise<Response>; blocked: boolean } };
  h.reach.get = async () => new Response('{}', { status: 403 });
  h.reach.blocked = false;
  await assertRejects(() => h.read('https://api.bybit.com/x'), Error, 'Bybit does not serve this network (403)');
  h.reach.blocked = true;
  await assertRejects(() => h.read('https://api.bybit.com/x'), Error, "Bybit refused tradoor's server (403)");
  h.reach.blocked = false;
});

Deno.test('refused for its time, or a network left behind: the clock and the way are read again, and the account at once', async () => {
  for (const no of [{ json: { retCode: 10002, retMsg: 'invalid request', result: {} }, status: 200, refused: null }, { json: null, status: 0, refused: 'Bybit could not be reached' }]) {
    const { c, hub, says } = rig('bybit');
    c.loaded = false;
    const real = hub.reach.signed;
    let asked = 0;
    hub.reach.signed = async () => no;
    (hub as unknown as { setClock(): Promise<void> }).setClock = async () => void (asked++, (hub.reach.signed = real));
    await c.snapshot();
    assertEquals([asked, c.loaded, whys(says)], [1, true, []]);
    c.unsubscribe();
  }
});

Deno.test('put right by nothing: said, and the exchange not asked over and over', async () => {
  const { c, hub, says } = rig('bybit');
  c.loaded = false;
  let asked = 0;
  hub.reach.signed = async () => ({ json: null, status: 0, refused: 'Bybit could not be reached' });
  (hub as unknown as { setClock(): Promise<void> }).setClock = () => (asked++, Promise.reject(new Error('Bybit does not serve this network')));
  await c.snapshot();
  await c.snapshot();
  await c.snapshot();
  assertEquals([asked, whys(says)], [1, ['Bybit does not serve this network']]);
  c.unsubscribe();
});

Deno.test('Bybit from a carrier that lets its name hang: read as from anywhere else', async () => {
  const { c, hub, says } = rig('bybit');
  c.loaded = false;
  const real = hub.reach.signed as unknown as (...a: unknown[]) => Promise<unknown>;
  // Bybit's own rule: a request stamped a second ahead of its clock, or five behind, is refused.
  hub.reach.signed = (async (env: unknown, host: string, req: { headers: Record<string, string> }) => {
    const ahead = Number(req.headers['X-BAPI-TIMESTAMP']) - Date.now();
    return ahead < 1000 && ahead > -5000 ? real(env, host, req) : { json: { retCode: 10002, retMsg: 'invalid request', result: {} }, status: 200, refused: null };
  }) as unknown as typeof hub.reach.signed;
  const was = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit = {}) =>
    String(url).startsWith('/api/')
      ? Promise.resolve(new Response(JSON.stringify({ time: Date.now() })))
      : new Promise((_, no) => (init.mode === 'no-cors' ? no(new TypeError('Failed to fetch')) : init.signal!.addEventListener('abort', () => no(new DOMException('', 'AbortError')))))) as typeof fetch;
  try {
    await (hub as unknown as { setClock(): Promise<void> }).setClock();
    await c.snapshot();
    assertEquals([c.loaded, whys(says)], [true, []]);
  } finally {
    globalThis.fetch = was;
    c.unsubscribe();
  }
});
