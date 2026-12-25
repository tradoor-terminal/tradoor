/**
 * Candles as a TDC1 partition (docs/format.md), as crates/codec writes it: the
 * history fill stores its months in the server's own format, so a chart reads
 * them with the decoder it already has. Prices and volumes become integers at
 * the fewest decimals that hold them exactly; quote volume and trade count are
 * left out, taker buy volume kept where every bar has it.
 */
/** Bars as columns: a chart's `Cols` is one. */
export type Bars = Record<'time' | 'open' | 'high' | 'low' | 'close' | 'volume' | 'buy', ArrayLike<number>>;

/** The codec's interval codes: their place in `Interval::ALL`. */
const CODES = ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d', '1w', '1M', '1s'];
const STEP: Record<string, number> = { '1m': 60e3, '5m': 300e3, '15m': 900e3, '30m': 1_800e3, '1h': 3_600e3, '2h': 7_200e3, '4h': 14_400e3, '6h': 21_600e3, '12h': 43_200e3, '1d': 86_400e3 };

/**
 * The fewest decimals, 12 at most, at which every value is a whole number and
 * the largest still fits a double exactly. What the exchange sent was decimal,
 * so one of them holds it; past 12 the bars are kept to 12. Prices under 0.0001
 * go to 16 and are measured against themselves: one under 0.0000001 is as near
 * to a whole number as float noise is, and was kept as 0.
 */
export function scaleOf(...columns: ArrayLike<number>[]): number {
  let max = 0;
  for (const c of columns) for (let i = 0; i < c.length; i++) max = Math.max(max, Math.abs(c[i]!));
  const tiny = max < 1e-4;
  const most = tiny ? 16 : 12;
  for (let d = 0; d <= most; d++) {
    const f = 10 ** d;
    if (max * f >= Number.MAX_SAFE_INTEGER / 2) return Math.max(0, d - 1);
    let whole = true;
    for (const c of columns) {
      for (let i = 0; i < c.length && whole; i++) {
        const v = c[i]! * f;
        whole = Math.abs(v - Math.round(v)) <= (tiny ? Math.abs(v) * 1e-9 : Math.max(1e-7, Math.abs(v) * 1e-12));
      }
    }
    if (whole) return d;
  }
  return most;
}

class Writer {
  bytes: number[] = [];
  u(v: number): void {
    while (v >= 128) {
      this.bytes.push((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    this.bytes.push(v);
  }
  /** Zigzag, then LEB128. */
  i(v: number): void {
    this.u(v >= 0 ? v * 2 : -v * 2 - 1);
  }
}

/** The partition's bytes, not yet gzipped; null for no bars or a length it has no code for. */
export function encodeTdc(interval: string, c: Bars): Uint8Array | null {
  const n = c.time.length;
  const code = CODES.indexOf(interval);
  const step = STEP[interval];
  if (n === 0 || code < 0 || !step) return null;
  const ps = scaleOf(c.open, c.high, c.low, c.close);
  let taker = true;
  for (let i = 0; i < n && taker; i++) taker = c.buy[i]! >= 0;
  const vs = taker ? scaleOf(c.volume, c.buy) : scaleOf(c.volume);
  const p = (x: number) => Math.round(x * 10 ** ps);
  const v = (x: number) => Math.max(0, Math.round(x * 10 ** vs));
  const w = new Writer();
  for (const ch of 'TDC1') w.bytes.push(ch.charCodeAt(0));
  w.bytes.push(code, ps, vs, 0, taker ? 2 : 0);
  const head = new DataView(new ArrayBuffer(12));
  head.setUint32(0, n, true);
  head.setBigInt64(4, BigInt(c.time[0]!), true);
  w.bytes.push(...new Uint8Array(head.buffer));
  for (let i = 1; i < n; i++) w.u(Math.round((c.time[i]! - c.time[i - 1]!) / step));
  for (let i = 0; i < n; i++) w.i(p(c.open[i]!) - (i === 0 ? 0 : p(c.close[i - 1]!)));
  for (let i = 0; i < n; i++) w.i(p(c.high[i]!) - Math.max(p(c.open[i]!), p(c.close[i]!)));
  for (let i = 0; i < n; i++) w.i(Math.min(p(c.open[i]!), p(c.close[i]!)) - p(c.low[i]!));
  for (let i = 0; i < n; i++) w.i(p(c.close[i]!) - p(c.open[i]!));
  for (let i = 0; i < n; i++) w.u(v(c.volume[i]!));
  if (taker) for (let i = 0; i < n; i++) w.u(v(c.buy[i]!));
  return Uint8Array.from(w.bytes);
}

/** Bytes gzipped, as the browser does it: the chart's reader inflates gzip. */
export const gzip = async (bytes: Uint8Array): Promise<Uint8Array> => new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
