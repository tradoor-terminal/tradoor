/// <reference lib="deno.ns" />
/**
 * The server's day of trades is cut in Rust (crates/tape-wasm), the live trades
 * after it here (tape-cut.ts): the two must make the same bars to the last
 * digit, or a chart's bars would change where the day meets the live trades.
 */
import { assertEquals } from 'jsr:@std/assert@1';
import { Cutter, type SecondBar } from './tape-cut.ts';
import { readTape } from './tape.ts';

interface TapeCut {
  memory: WebAssembly.Memory;
  tp_start(ranges: number, count: number, step: number, scale: number, max: number): void;
  tp_alloc(len: number): number;
  tp_free(ptr: number, len: number): void;
  tp_add(ptr: number, len: number, start: number): number;
  tp_trades(ptr: number, count: number): void;
  tp_closed(): number;
  tp_column(k: number): number;
  tp_state(): number;
  tp_clear(): void;
}

const { instance } = await WebAssembly.instantiate(await Deno.readFile(new URL('../wasm/tape/tape.wasm', import.meta.url)), {});
const x = instance.exports as unknown as TapeCut;

type Trade = [number, number, number, boolean];

/** An hour's file as tape.rs writes it, before the gzip. */
function file(pd: number, qd: number, trades: Trade[], start: number): Uint8Array {
  const out = [...'TDT1'].map((c) => c.charCodeAt(0));
  out.push(pd, qd);
  const u = (n: number): void => {
    while (n >= 0x80) {
      out.push((n % 0x80) | 0x80);
      n = Math.floor(n / 0x80);
    }
    out.push(n);
  };
  const i = (n: number): void => u(n < 0 ? -n * 2 - 1 : n * 2);
  let [at, price] = [start, 0];
  for (const [t, p, q, buy] of trades) {
    const steps = Math.round(p * 10 ** pd);
    i(t - at);
    i(steps - price);
    u(Math.round(q * 10 ** qd) * 2 + (buy ? 1 : 0));
    [at, price] = [t, steps];
  }
  return new Uint8Array(out);
}

/** A seeded walk: trades often sharing a millisecond, the price wandering a few steps a trade and jumping now and then. */
function tape(seed: number, n: number, pd: number, start: number): Trade[] {
  let s = seed;
  const r = (): number => ((s = (s * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
  let [t, p] = [start, 84_000 * 10 ** pd];
  return Array.from({ length: n }, () => {
    t += r() < 0.4 ? 0 : Math.floor(r() * 400);
    p += Math.round((r() - 0.5) * 8) + (r() < 0.01 ? Math.round((r() - 0.5) * 400) : 0);
    return [t, p / 10 ** pd, Math.ceil(r() * 5_000) / 1_000, r() < 0.5] as Trade;
  });
}

/** Cut here, as the worker did before the module: with the same keeping of the newest `max`. */
function cutHere(c: Cutter, files: [number, Uint8Array][], live: Trade[], max: number): SecondBar[] {
  let done: SecondBar[] = [];
  const take = (t: number, p: number, q: number, b: boolean): void => {
    const closed = c.cut(t, p, q, b);
    if (closed) done.push(closed);
    if (done.length > 2 * max) done = done.slice(done.length - max);
  };
  let until = Number.NEGATIVE_INFINITY;
  for (const [start, raw] of files) readTape(start, raw, (t, p, q, b) => {
    take(t, p, q, b);
    until = t;
  });
  for (const [t, p, q, b] of live) if (t > until) take(t, p, q, b);
  return done.slice(Math.max(0, done.length - max));
}

/** Cut by the module, and the cutter left where it left it. */
function cutThere(c: Cutter, files: [number, Uint8Array][], live: Trade[], max: number): SecondBar[] {
  x.tp_start(c.ranges ? 1 : 0, c.count, c.step, c.scale, max);
  for (const [start, raw] of files) {
    const p = x.tp_alloc(raw.length);
    new Uint8Array(x.memory.buffer, p, raw.length).set(raw);
    x.tp_add(p, raw.length, start);
    x.tp_free(p, raw.length);
  }
  const until = new Float64Array(x.memory.buffer, x.tp_state(), 10)[9]!;
  const after = live.filter(([t]) => t > until).flatMap(([t, p, q, b]) => [t, p, q, b ? 1 : 0]);
  const p = x.tp_alloc(after.length * 8);
  new Float64Array(x.memory.buffer, p, after.length).set(after);
  x.tp_trades(p, after.length);
  x.tp_free(p, after.length * 8);
  const n = x.tp_closed();
  const cols = Array.from({ length: 7 }, (_, k) => new Float64Array(x.memory.buffer, x.tp_column(k), n).slice());
  const s = new Float64Array(x.memory.buffer, x.tp_state(), 10);
  c.bar = Number.isNaN(s[0]) ? null : [s[0]!, s[1]!, s[2]!, s[3]!, s[4]!, s[5]!, s[6]!];
  [c.trades, c.last] = [s[7]!, s[8]!];
  x.tp_clear();
  return Array.from({ length: n }, (_, i) => cols.map((col) => col[i]!) as SecondBar);
}

const HOUR = 3_600_000;
const START = 1_800_000_000_000 - (1_800_000_000_000 % HOUR);

for (const [name, pd, make] of [
  ['1T', 1, () => new Cutter(false, 1)],
  ['7T', 1, () => new Cutter(false, 7)],
  ['100T', 1, () => new Cutter(false, 100)],
  ['10R of 0.1', 1, () => new Cutter(true, 10, 0.1)],
  ['5R of 0.01', 2, () => new Cutter(true, 5, 0.01)],
  ['3R of 1', 0, () => new Cutter(true, 3, 1)],
] as const) {
  Deno.test(`${name}: the module cuts the day and the live trades after it as the worker does`, () => {
    for (const seed of [1, 2, 3]) {
      const files: [number, Uint8Array][] = [0, 1, 2].map((h) => [START + h * HOUR, file(pd, 3, tape(seed * 10 + h, 4_000, pd, START + h * HOUR), START + h * HOUR)]);
      // Live trades heard while the day was read: some already in it, the rest after.
      const live = tape(seed + 100, 300, pd, START + 3 * HOUR - 20_000);
      for (const max of [50, 100_000]) {
        const [here, there] = [make(), make()];
        assertEquals(cutThere(there, files, live, max), cutHere(here, files, live, max), `seed ${seed}, max ${max}`);
        assertEquals([there.bar, there.trades, there.last], [here.bar, here.trades, here.last], 'the cut goes on alike');
        const more = tape(seed + 200, 500, pd, START + 4 * HOUR);
        assertEquals(more.map(([t, p, q, b]) => there.cut(t, p, q, b)), more.map(([t, p, q, b]) => here.cut(t, p, q, b)));
      }
    }
  });
}

Deno.test('a file that is not the tape adds nothing, and one cut short keeps the trades before the cut', () => {
  const good = file(1, 3, tape(9, 50, 1, START), START);
  const [here, there] = [new Cutter(false, 3), new Cutter(false, 3)];
  const files: [number, Uint8Array][] = [[START, new TextEncoder().encode('<html>nope</html>')], [START, good.subarray(0, good.length - 2)]];
  assertEquals(cutThere(there, files, [], 100), cutHere(here, files, [], 100));
  assertEquals([there.bar, there.trades, there.last], [here.bar, here.trades, here.last]);
});

Deno.test('a range price is its steps over a power of ten: what toFixed made of it, to the bit', () => {
  for (const d of [0, 1, 2, 3, 5, 8]) {
    const step = 10 ** -d;
    for (const at of [0, 1, 7, 99, 840_001, 8_400_017, 123_456_789, 9_999_999_999]) assertEquals(at / 10 ** d, Number((at * step).toFixed(d)), `${at} steps of ${step}`);
  }
});
