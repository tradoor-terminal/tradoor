/// <reference lib="deno.ns" />
/**
 * A phone locked and opened again: every exchange's line from before is asked
 * whether it is there. One that answers is kept; a dead one is replaced in
 * seconds, its old price dropped, and an order waiting on it is told to be
 * checked, never sent again.
 */
import './alone.ts';
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { FakeTime } from 'jsr:@std/testing@1/time';
import { wake } from '../../engine/reach.ts';
import type { AccountRef } from '../protocol.ts';
import { alive, WAKE_MS } from './alive.ts';
import { BitgetConn, BitgetHub } from './bitget.ts';
import { GateConn, GateHub } from './gate.ts';
import { HlHub } from './hl.ts';
import { LighterHub } from './lighter.ts';
import { Feed, Line } from './reach.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `alive: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });

/** A socket whose other end may be gone: `close` then is never heard back, as on a phone. */
class Sock {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static opened: Sock[] = [];
  /** Answers what is sent on it, while the other end is there. */
  static answer: (m: string) => unknown = () => undefined;
  readyState = 1;
  dead = false;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners: Record<string, ((e: any) => void)[]> = {};

  constructor(readonly url = '') {
    Sock.opened.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  addEventListener(type: string, fn: (e: any) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  say(m: unknown) {
    const e = { data: typeof m === 'string' ? m : JSON.stringify(m) };
    this.onmessage?.(e);
    for (const fn of this.listeners.message ?? []) fn(e);
  }
  send(s: string) {
    this.sent.push(s);
    if (this.dead) return;
    const back = Sock.answer(s);
    if (back !== undefined) queueMicrotask(() => this.readyState === 1 && this.say(back));
  }
  close() {
    if (this.readyState >= 2) return;
    this.readyState = this.dead ? 2 : 3;
    if (this.dead) return;
    this.onclose?.();
    for (const fn of this.listeners.close ?? []) fn({});
  }
}

/** Runs with every socket a `Sock`, answered by `answer`. */
async function on(answer: (m: string) => unknown, run: () => Promise<void>) {
  const real = globalThis.WebSocket;
  (globalThis as any).WebSocket = Sock;
  Sock.opened = [];
  Sock.answer = answer;
  try {
    await run();
  } finally {
    globalThis.WebSocket = real;
  }
}
/** Time going by a little at a time, so what was sent is answered as it goes. */
async function pass(time: FakeTime, ms: number) {
  for (let left = ms; left > 0; left -= 100) await time.tickAsync(Math.min(100, left));
}
const PONG = (m: string) => (m === 'ping' ? 'pong' : undefined);

test('a line that answers as the page wakes is kept, one that does not has its close run at once', async () => {
  const time = new FakeTime();
  try {
    await on(PONG, async () => {
      const s = new Sock();
      let ended = 0;
      s.onclose = () => ended++;
      alive(s as unknown as WebSocket, 5_000, () => s.send('ping'), (raw) => raw === 'pong');
      wake();
      await pass(time, WAKE_MS + 100);
      assertEquals([s.readyState, ended], [1, 0]);
      s.dead = true;
      wake();
      // What waited here since before the page slept is no answer.
      s.say({ price: 'old' });
      await pass(time, WAKE_MS - 100);
      assertEquals(ended, 0);
      await pass(time, 200);
      assertEquals([s.readyState, ended], [2, 1]);
      const sent = s.sent.length;
      wake();
      await pass(time, 60_000);
      assertEquals([s.sent.length, ended], [sent, 1], 'an ended line is asked nothing more');
    });
  } finally {
    time.restore();
  }
});

test('a line gone silent with nobody waking is ended too; a quiet one that answers its pings is not', async () => {
  const time = new FakeTime();
  try {
    await on(PONG, async () => {
      const s = new Sock();
      let ended = 0;
      s.onclose = () => ended++;
      alive(s as unknown as WebSocket, 5_000, () => s.send('ping'), (raw) => raw === 'pong');
      await pass(time, 120_000);
      assertEquals(ended, 0);
      s.dead = true;
      await pass(time, 20_000);
      assertEquals(ended, 1);
    });
  } finally {
    time.restore();
  }
});

const env = { say() {}, auth: () => ({}), activity: () => () => {}, secret: async () => new TextEncoder().encode('{"k":"k","s":"s","p":"p"}') } as any;
const HUBS: [string, () => any, (m: string) => unknown][] = [
  ['Bitget', () => new BitgetHub('mainnet', env), PONG],
  ['Gate', () => new GateHub('mainnet', env), (m) => (m.includes('futures.ping') ? { channel: 'futures.pong' } : undefined)],
  ["Gate's spot", () => { const h = new GateHub('mainnet', env) as any; h.spot.followed = new Set(['BTC']); h.spot.books = h.books; return h.spot; }, (m) => (m.includes('spot.ping') ? { channel: 'spot.pong' } : undefined)],
  ['Hyperliquid', () => new HlHub('mainnet', env, async () => null as never), (m) => (m.includes('"ping"') ? { channel: 'pong' } : undefined)],
  ['Lighter', () => new LighterHub('mainnet', env, () => ''), (m) => (m.includes('"ping"') ? { type: 'pong' } : undefined)],
];
for (const [name, make, answer] of HUBS)
  test(`${name}: prices from a dead line are dropped and a new one opened; a live one stays`, async () => {
    const time = new FakeTime();
    try {
      await on(answer, async () => {
        const hub = make();
        void hub.connect();
        await time.tickAsync(1);
        assertEquals(Sock.opened.length, 1);
        hub.books.BTC = { bid: 49_660.1, ask: 49_660.2 };
        wake();
        await pass(time, WAKE_MS + 100);
        assertEquals([Sock.opened.length, hub.books.BTC?.bid], [1, 49_660.1], 'it answered: kept');
        Sock.opened[0]!.dead = true;
        wake();
        await pass(time, WAKE_MS + 100);
        assertEquals(hub.books.BTC, undefined, 'an old price is none');
        await pass(time, 1_100);
        assertEquals(Sock.opened.length, 2);
        // The dead one's own close, whenever the browser gets to it, ends nothing of the new.
        Sock.opened[0]!.onclose?.();
        await pass(time, 30_000);
        assertEquals([Sock.opened.length, hub.ws === Sock.opened[1]], [2, true]);
        hub.closed = true;
      });
    } finally {
      time.restore();
    }
  });

const REF = { id: 'a', network: 'mainnet', owner: 'k', label: 'One', mode: 'trade', agent: 'k' };
const ACCOUNTS: [string, () => any, (m: string) => unknown][] = [
  ['Bitget', () => new BitgetConn({ ...REF, venue: 'bitget' } as unknown as AccountRef, Object.assign(new BitgetHub('mainnet', env), { usdc: 'none' }) as never), (m) => (m === 'ping' ? 'pong' : m.includes('"login"') ? { event: 'login', code: '0' } : undefined)],
  ['Gate', () => new GateConn({ ...REF, venue: 'gate' } as unknown as AccountRef, new GateHub('mainnet', env) as never), (m) => (m.includes('futures.ping') ? { channel: 'futures.pong' } : m.includes('futures.login') ? { header: { channel: 'futures.login', status: '200' }, data: { result: { uid: '1' } } } : undefined)],
];
for (const [name, make, answer] of ACCOUNTS)
  test(`${name}: an order waiting on an account's dead line is told to be checked, and the line opened again`, () =>
    on(answer, async () => {
      const c = make();
      c.stopped = false;
      c.rest = async () => ({ error: null, data: [] });
      await c.connect();
      const [one] = Sock.opened;
      assert(c.ws === one);
      const time = new FakeTime();
      try {
        const told: any[] = [];
        c.waiting.set('1', (m: any) => told.push(m));
        wake();
        await pass(time, WAKE_MS + 100);
        assertEquals([told.length, c.ws === one], [0, true]);
        one!.dead = true;
        wake();
        await pass(time, WAKE_MS + 100);
        assertEquals([told.length, c.ws, c.waiting.size], [1, null, 0]);
        assertMatch(JSON.stringify(told[0]), /check the order before sending it again/);
      } finally {
        c.stopped = true;
        time.restore();
      }
    }));

const ping = { every: 15_000, text: 'ping', pong: (raw: string) => raw === 'pong' };

test('Binance, Bybit, OKX, BingX, Bitunix: a line that answers is kept, a dead one opened again and its order told', async () => {
  const time = new FakeTime();
  try {
    await on(PONG, async () => {
      const links: string[] = [];
      const l = new Line({ name: 'Bybit', open: async () => new Sock() as unknown as WebSocket, ping, id: (m) => m.id, hear: () => {}, link: (s) => links.push(s) });
      l.start();
      await time.tickAsync(1);
      wake();
      await pass(time, WAKE_MS + 100);
      assertEquals([Sock.opened.length, links], [1, ['connecting', 'open']]);
      Sock.opened[0]!.dead = true;
      const a = l.ask('1', { id: '1' });
      wake();
      Sock.opened[0]!.say({ data: 'old' });
      await pass(time, WAKE_MS + 100);
      assertMatch((await a).lost, /check the order before sending it again/);
      assertEquals([Sock.opened.length, l.live, links.slice(2)], [2, true, ['closed', 'connecting', 'open']]);
      assertEquals(Sock.opened[1]!.sent.filter((m) => m !== 'ping'), [], 'and never sent again');
      l.stop();
      wake();
      await pass(time, 60_000);
      assertEquals(Sock.opened.length, 2, 'one stopped stays so');
    });
  } finally {
    time.restore();
  }
});

test('a feed waiting for its next try goes as the page wakes, once', async () => {
  const time = new FakeTime();
  try {
    let tries = 0;
    const f = new Feed({ open: () => (tries++, Promise.reject(new Error('no answer'))), ping, hear: () => {}, ask: () => ({}), most: 1, always: true });
    f.start();
    await time.tickAsync(1);
    await pass(time, 3_100);
    assertEquals(tries, 3);
    // The next is five seconds off.
    wake();
    await time.tickAsync(1);
    assertEquals(tries, 4);
    await pass(time, 4_900);
    assertEquals(tries, 4, 'the wait it replaced is gone');
    f.stop();
  } finally {
    time.restore();
  }
});
