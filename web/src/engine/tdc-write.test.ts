/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { encodeTdc, scaleOf, type Bars } from './tdc-write.ts';
import { decode_partition, initSync } from '../wasm/pkg/tradoor_wasm.js';

initSync({ module: await Deno.readFile(new URL('../wasm/pkg/tradoor_wasm_bg.wasm', import.meta.url)) });

type Cols = Record<keyof Bars, number[]>;
const emptyCols = (): Cols => ({ time: [], open: [], high: [], low: [], close: [], volume: [], buy: [] });

/** The partition read back, as crates/codec decodes it. */
function decode(b: Uint8Array): { interval: number; scales: number[]; flags: number; cols: Cols } {
  let at = 0;
  const u = (): number => {
    let v = 0;
    let f = 1;
    for (;;) {
      const x = b[at++]!;
      v += (x & 127) * f;
      if (x < 128) return v;
      f *= 128;
    }
  };
  const i = (): number => {
    const z = u();
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  };
  assertEquals(String.fromCharCode(...b.subarray(0, 4)), 'TDC1');
  const [interval, ps, vs, qs, flags] = b.subarray(4, 9);
  const view = new DataView(b.buffer, b.byteOffset);
  const n = view.getUint32(9, true);
  const first = Number(view.getBigInt64(13, true));
  at = 21;
  const step = 60_000;
  const time = [first];
  for (let k = 1; k < n; k++) time.push(time[k - 1]! + u() * step);
  const col = (f: () => number) => Array.from({ length: n }, f);
  const [od, hd, ld, cd] = [col(i), col(i), col(i), col(i)];
  const open: number[] = [];
  const close: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  for (let k = 0; k < n; k++) {
    const o = od[k]! + (k === 0 ? 0 : close[k - 1]!);
    const c = o + cd[k]!;
    open.push(o);
    close.push(c);
    high.push(hd[k]! + Math.max(o, c));
    low.push(Math.min(o, c) - ld[k]!);
  }
  const volume = col(u);
  const buy = flags! & 2 ? col(u) : col(() => -1);
  assertEquals(at, b.length, 'no bytes left over');
  const p = (x: number) => x / 10 ** ps!;
  const v = (x: number) => (x < 0 ? -1 : x / 10 ** vs!);
  const cols = emptyCols();
  Object.assign(cols, { time, open: open.map(p), high: high.map(p), low: low.map(p), close: close.map(p), volume: volume.map(v), buy: buy.map(v) });
  return { interval: interval!, scales: [ps!, vs!, qs!], flags: flags!, cols };
}

const bars = (rows: number[][]): Cols => {
  const c = emptyCols();
  const at = (k: number) => rows.map((r) => r[k]!);
  Object.assign(c, { time: at(0), open: at(1), high: at(2), low: at(3), close: at(4), volume: at(5), buy: at(6) });
  return c;
};

Deno.test('the fewest decimals that hold every value whole', () => {
  assertEquals(scaleOf([70_000.5, 70_001]), 1);
  assertEquals(scaleOf([70_000.12]), 2, 'a cent is not rounded away');
  assertEquals(scaleOf([0.00001234]), 8);
  assertEquals(scaleOf([1, 2], [0.5]), 1, 'every column counts');
});

Deno.test('a price of many zeros is kept, never as 0', () => {
  assertEquals(scaleOf([6.13e-9, 6.15e-9]), 11);
  assertEquals(scaleOf([5.49e-8], [5.51e-8]), 10);
  assertEquals(scaleOf([2.2631e-10]), 14);
  assertEquals(scaleOf([4.0077e-6, 4.007215e-6]), 12);
  const t = Date.UTC(2026, 10, 1);
  const c = bars([[t, 6.13e-9, 6.2e-9, 6.11e-9, 6.151e-9, 1e9, 5e8], [t + 60_000, 6.151e-9, 6.16e-9, 6.1e-9, 6.12e-9, 2e9, 1e9]]);
  const back = decode(encodeTdc('1m', c)!).cols;
  assertEquals([back.open, back.high, back.low, back.close].map((k) => k.map((v) => Number(v.toPrecision(8)))), [c.open, c.high, c.low, c.close]);
});

Deno.test('candles written as the codec writes them read back to the same figures', () => {
  const t = Date.UTC(2026, 10, 1);
  const c = bars([
    [t, 70_000.5, 70_010.25, 69_990, 70_005, 12.345, 6.1],
    [t + 60_000, 70_005, 70_006, 69_999.75, 70_000, 3.2, 1.6],
    // A minute with no trades is a gap: the step carries it.
    [t + 180_000, 70_000, 70_000, 70_000, 70_000, 0, 0],
  ]);
  const out = decode(encodeTdc('1m', c)!);
  assertEquals(out.interval, 0, '1m is the codec first interval');
  assertEquals(out.flags, 2, 'taker buy volume, no quote volume, no trade count');
  for (const key of ['time', 'open', 'high', 'low', 'close', 'volume', 'buy'] as const) assertEquals([...out.cols[key]], [...c[key]], key);
});

Deno.test('a bar without taker volume leaves the column out', () => {
  const t = Date.UTC(2026, 10, 1);
  const out = decode(encodeTdc('1m', bars([[t, 1.5, 2, 1, 1.75, 100, -1], [t + 60_000, 1.75, 1.8, 1.7, 1.8, 50, 20]]))!);
  assertEquals(out.flags, 0);
  assertEquals([...out.cols.buy], [-1, -1]);
  assertEquals([...out.cols.close], [1.75, 1.8]);
});

Deno.test('nothing to write, or a length with no code', () => {
  assertEquals(encodeTdc('1m', emptyCols()), null);
  assertEquals(encodeTdc('3m', bars([[0, 1, 1, 1, 1, 1, 1]])), null);
});

Deno.test("the chart's own decoder reads what is written", () => {
  const t = Date.UTC(2026, 10, 1);
  const c = bars([
    [t, 0.04217, 0.0425, 0.0421, 0.04231, 152_340.5, 80_000.25],
    [t + 60_000, 0.04231, 0.04231, 0.0419, 0.042, 99_000, 12_000],
  ]);
  const out = decode_partition(encodeTdc('1m', c)!) as unknown as Record<string, ArrayLike<number> | string>;
  assertEquals(out.interval, '1m');
  for (const key of ['time', 'open', 'high', 'low', 'close', 'volume', 'buy'] as const) assertEquals(Array.from(out[key] as ArrayLike<number>), c[key], key);
});
