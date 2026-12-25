/**
 * The chart's reader of the candles this browser keeps (candle-store): a file
 * of its own, loaded by the chart worker the first time a chart pages back
 * through an exchange — every visitor's worker would carry it otherwise.
 */
import { forget, held, months, monthAfter, monthOf, STORABLE, touch, type Held } from './candle-store';
import { keepSettings, makeRoom, storeMonth } from './candle-keep';
import type { Cols } from './history';

const inflate = async (bytes: Uint8Array): Promise<Uint8Array> => new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());

/** Each market's oldest month a chart has fetched only part of so far: the rest comes with its next page. */
const partial = new Map<string, number[][]>();
let saving: Promise<unknown> = Promise.resolve();

/**
 * The bars a chart fetched back from the exchange before `before`, each once,
 * newest first: their whole closed months
 * kept beside the history fill's (fill-worker), where they join what is kept
 * already. A market looked at once opens from this browser next time, instead
 * of being fetched again by the chart, and once more by the fill.
 */
function told(key: string, before: number, cols: Cols): null {
  const open = monthOf(Date.now());
  const rows: number[][] = [];
  for (let i = 0; i < cols.time.length && cols.time[i]! < before; i++) {
    if (cols.time[i]! < open) rows.push([cols.time[i]!, cols.open[i]!, cols.high[i]!, cols.low[i]!, cols.close[i]!, cols.volume[i]!, cols.buy[i]!]);
  }
  saving = saving.then(() => keepFetched(key, rows)).catch(() => undefined);
  return null;
}

async function keepFetched(key: string, fetched: number[][]): Promise<void> {
  const [market, interval] = key.split('|') as [string, string];
  const { on, cap } = await keepSettings();
  if (!on || !STORABLE.has(interval)) return;
  const rows = [...fetched, ...(partial.get(key) ?? []).filter((r) => r[0]! > (fetched[fetched.length - 1]?.[0] ?? -Infinity))];
  if (rows.length === 0) return;
  // The oldest month is never taken as whole, even where the chart says the
  // market starts in it: a short page has read as the listing (Bitget's days,
  // 90 to a request). The fill asks again before it says so (fill-worker).
  const whole = monthAfter(monthOf(rows[0]![0]!));
  partial.set(key, rows.filter((r) => r[0]! < whole));
  const open = monthOf(Date.now());
  let h: Held = (await held(key)) ?? { key, market, interval, from: Infinity, to: -Infinity, listed: false, bytes: 0, usedAt: Date.now() };
  const save = async (m: number) => {
    const bars = rows.filter((r) => r[0]! >= m && r[0]! < monthAfter(m));
    if (bars.length === 0 || !(await makeRoom(key, bars.length * 10, cap))) return false;
    const out = await storeMonth(h, m, bars);
    h = out.held;
    return out.ok;
  };
  // On from what is kept, then back from it: one unbroken run.
  if (Number.isFinite(h.to)) for (let m = h.to; m < open && m >= whole; m = monthAfter(m)) if (!(await save(m))) return;
  for (let m = Number.isFinite(h.from) ? monthAfter(h.from, -1) : monthAfter(open, -1); m >= whole; m = monthAfter(m, -1)) if (!(await save(m))) return;
}

/** See history.ts `readKept`: `decode` is the chart's own partition decoder; a `want` below zero, `told`. */
export async function read(key: string, before: number, want: number, decode: (bytes: Uint8Array) => Cols, fetched?: Cols) {
  if (want < 0) return fetched ? told(key, before, fetched) : null;
  const h = await held(key);
  // Kept, and reaching up to the chart's oldest bar: nothing left between them.
  if (!h || before > h.to || before <= h.from) return null;
  void touch(key);
  const last = monthOf(before - 1);
  const parts: Cols[] = [];
  let rows = 0;
  let first = last;
  for (let m = last; m >= h.from && rows < want; m = monthAfter(m, -1)) {
    const [record] = await months(key, m, m);
    if (!record) break;
    const cols = decode(await inflate(record.data));
    // Up to 2026-12-25 a price under 0.0000001 was kept as 0 (tdc-write scaleOf): let go of, and fetched again.
    if (cols.close[0] === 0) {
      await forget(h.market);
      return null;
    }
    parts.unshift(cols);
    rows += cols.time.length;
    first = m;
  }
  return parts.length === 0 ? null : { parts, all: h.listed && first <= h.from };
}

// Bundled as a file of its own (worker.ts), which keeps no exports: the engine finds it here.
(self as unknown as { tradoorKept: typeof read }).tradoorKept = read;
