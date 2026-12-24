/**
 * Candle history for one market at one interval, shared by every chart that
 * reads it.
 *
 * Stored partitions come first: immutable files under /data that the browser
 * caches for a year. The exchange's REST API then fills whatever is newer than
 * the last stored period — and everything, for a market nobody archived. Only
 * closed bars are held; the forming one comes from the stream.
 */
import { decode_partition } from '../wasm/pkg/tradoor_wasm.js';
import { parseMarket, type MarketRef } from '../lib/markets';
import { emptyCols, KEYS } from './cols';
import { INTERVALS, lacksUtc, marketInterval } from './intervals';
import { fetchExchange, getJson, intervalEnd, intervalMs, MINUTE, pageLimit, rowsIn, type Range, type Row } from './exchange-rest';
import { nativeOf } from '../lib/native';

export { getJson, intervalEnd, intervalMs, type Range, type Row };

export interface Cols {
  time: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  /** What market buyers took, in coins; -1 where the exchange does not say. */
  buy: Float64Array;
}

export { emptyCols };

/** Whether two runs of bars are the same bars, to the last figure. */
export function sameCols(a: Cols, b: Cols): boolean {
  if (a.time.length !== b.time.length) return false;
  for (const key of KEYS) {
    const x = a[key];
    const y = b[key];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  }
  return true;
}

export function concatCols(parts: readonly Cols[]): Cols {
  if (parts.length === 1) return parts[0]!;
  const n = parts.reduce((sum, p) => sum + p.time.length, 0);
  const out = emptyCols();
  for (const key of KEYS) {
    const column = new Float64Array(n);
    let offset = 0;
    for (const p of parts) {
      column.set(p[key], offset);
      offset += p[key].length;
    }
    out[key] = column;
  }
  return out;
}

export function sliceCols(c: Cols, from: number, to: number = c.time.length): Cols {
  const out = emptyCols();
  for (const key of KEYS) out[key] = c[key].subarray(from, to);
  return out;
}

/**
 * The closed ones of these bars, where they are of a chart's length already, as a minute chart's
 * are: folding 200,000 of them into themselves takes the engine longer than all it works out of
 * them. Null: to be folded. Seconds are, for theirs are written over as trades come.
 */
export function unfolded(c: Cols, barMs: number, now: number): Cols | null {
  const { time } = c;
  // Lengths that fill a day, whose bars open on their own multiples whatever the day (core `align`).
  if (barMs < 60_000 || 864e5 % barMs || !time.every((t, i) => t % barMs === 0 && !(t <= time[i - 1]!))) return null;
  return sliceCols(c, 0, lowerBound(time, now - barMs + 1));
}

/** First index whose time is at or after `t`. */
export function lowerBound(times: Float64Array, t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (times[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Older bars followed by newer ones; where they overlap the newer copy wins. */
export function joinCols(older: Cols, newer: Cols): Cols {
  if (newer.time.length === 0) return older;
  if (older.time.length === 0) return newer;
  return concatCols([sliceCols(older, 0, lowerBound(older.time, newer.time[0]!)), newer]);
}

interface Page {
  cols: Cols;
  /** Rows the exchange sent in the range, before the forming bar was dropped. */
  raw: number;
}

/** Klines opening inside the range, oldest first, closed bars only. */
async function klines(ref: MarketRef, interval: string, range: Range, limit = pageLimit(ref)): Promise<Page> {
  const rows = await rowsIn(ref, interval, range, limit);
  const now = Date.now();
  const closed = rows.filter((r) => Number.isFinite(r[4]) && intervalEnd(interval, r[0]!) <= now);
  const cols = emptyCols();
  for (const [i, key] of KEYS.entries()) cols[key] = Float64Array.from(closed, (r) => r[i] ?? -1);
  return { cols, raw: rows.length };
}

/**
 * A market's closed bars of `interval` from `start` to `end`, as the exchange
 * has them, in one request: a backtest's look inside one bar.
 */
export async function rangeCols(market: string, interval: string, start: number, end: number): Promise<Cols> {
  const ref = parseMarket(market);
  if (!ref || ref.venue === 'index') return emptyCols();
  // Rows past the bar, where an exchange sends them, are passed over by the backtest's own look up.
  return (await klines(ref, interval, { start, end: end - 1 }, Math.min(pageLimit(ref), Math.max(2, Math.ceil((end - start) / intervalMs(interval)))))).cols;
}

/**
 * The bars of `interval` from `start` until now, the forming one with them —
 * what a chart draws its forming bar from until its stream's first word. Asked
 * for as few rows as that takes: the exchanges weigh a request by its limit.
 */
export async function formingRows(market: string, interval: string, start: number): Promise<Row[]> {
  const ref = parseMarket(market);
  if (!ref) return [];
  const wanted = Math.ceil((Date.now() - start) / intervalMs(interval)) + 1;
  const rows = await rowsIn(ref, interval, { start }, Math.min(pageLimit(ref), Math.max(2, wanted)));
  return rows.filter((r) => r[0]! >= start && r.slice(1, 5).every(Number.isFinite));
}

// ---------------------------------------------------------------- stored partitions

interface PartitionInfo {
  period: string;
  /** Its contents' hash: files are cached for a year, so a rebuilt one needs a new address. */
  sha256?: string;
  rows: number;
  firstOpen: number;
  lastOpen: number;
}

interface Manifest {
  market: string;
  updatedAt: number;
  bases: Record<string, PartitionInfo[] | undefined>;
}

/** A manifest changes whenever the recorder writes a period; re-read it now and then. */
const MANIFEST_TTL_MS = 10 * MINUTE;
const manifests = new Map<string, { at: number; value: Promise<Manifest | null> }>();

function manifest(ref: MarketRef): Promise<Manifest | null> {
  const key = `${ref.venue}/${ref.symbol}`;
  const hit = manifests.get(key);
  if (hit && Date.now() - hit.at < MANIFEST_TTL_MS) return hit.value;
  // Anything but a manifest — a 404, a proxy error, an HTML fallback page —
  // means the market is not archived here, not that the chart is broken.
  const value = fetch(`/data/${key}/manifest.json`, { cache: 'no-cache' })
    .then((r) => (r.ok ? (r.json() as Promise<Manifest>) : null))
    .catch(() => null);
  manifests.set(key, { at: Date.now(), value });
  return value;
}

async function fetchPartition(ref: MarketRef, base: string, { period, sha256 }: PartitionInfo): Promise<Cols> {
  const res = await fetch(`/data/${ref.venue}/${ref.symbol}/${base}/${period}.tdc.gz?v=${sha256?.slice(0, 12) ?? ''}`);
  if (!res.ok) throw new Error(`history file ${base}/${period} answered ${res.status}`);
  let bytes = new Uint8Array(await res.arrayBuffer());
  // Still gzip unless a server in between set Content-Encoding and the browser inflated it.
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const inflated = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(inflated).arrayBuffer());
  }
  return decode_partition(bytes) as unknown as Cols;
}

/** Oldest first, skipping any file that overlaps one before it. */
function disjoint(list: readonly PartitionInfo[]): PartitionInfo[] {
  const out: PartitionInfo[] = [];
  for (const p of [...list].sort((a, b) => a.firstOpen - b.firstOpen)) {
    if (out.length === 0 || p.firstOpen > out.at(-1)!.lastOpen) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- series

/**
 * The months this browser keeps of a market (candle-store), before `before`,
 * newest last, enough for `want` bars; `all` when the oldest is the market's
 * listing. Null when nothing kept reaches back from `before`. The worker sets
 * it, loading the reader as a file of its own. A `want` below zero tells it
 * instead the bars a chart fetched before `before`, to keep (kept.ts `told`).
 */
type Kept = (key: string, before: number, want: number, fetched?: Cols) => Promise<{ parts: Cols[]; all: boolean } | null>;
let kept: Kept | null = null;
export const readKept = (read: Kept): void => void (kept = read);

/** `ratio`: one market priced in another, its two sides each archive or exchange. `trades`: seconds built from the market's trades, `bars`: ticks and ranges built from them (seconds.ts). */
export type SeriesSource = 'archive' | 'exchange' | 'ratio' | 'trades' | 'bars';

/** What a chart reads its candles from: one market's series, or one market
 *  priced in another (see ratio.ts). */
export interface CandleSeries {
  readonly cols: Cols;
  readonly exhausted: boolean;
  readonly interval: string;
  readonly source: SeriesSource;
  subscribe(listener: () => void): () => void;
  ensure(bars: number): Promise<void>;
  older(want?: number): Promise<boolean>;
  refreshTail(force?: boolean): Promise<void>;
  /** The closed bars opening from `from` and before `to`, read apart from those held: for a chart taken far back (mini.ts). None where a market's bars are built from its live trades. */
  between?(from: number, to: number): Promise<Cols>;
  /** Where its stored files begin; 0 where the exchange is asked, and only it knows. */
  readonly first?: number;
  /** The most bars `between` should be asked for at once, where an exchange answers a page at a time. */
  readonly most?: number;
}

/** Base bars fetched per scroll past the oldest one held. */
const OLDER_BARS = 5_000;
/** Enough to draw a chart with at once: a screenful, and EMA 200 warmed. */
const FIRST_BARS = 600;
/** Intervals of a fixed length, whose pages can be worked out in advance. */
const EXACT_INTERVALS = new Set(['1s', '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w']);
const MAX_TAIL_PAGES = 12;
/** Between the chunks of history loaded behind a chart's first screen. */
const BACKFILL_PAUSE_MS = 500;
const TAIL_THROTTLE_MS = 30_000;
/** A bar closed this recently is read again: the exchange may not have had it final. */
const YOUNG_BAR_MS = 10_000;
/** A series nobody reads is dropped after this long — a deep 1m history is large. */
/** How long a series with no chart on it is kept: long enough that going back
 *  to a market, or to a tab left open, costs nothing. */
const EVICT_MS = 15 * MINUTE;

const registry = new Map<string, Series>();

export class Series {
  cols: Cols = emptyCols();
  exhausted = false;
  /**
   * Older bars held apart from `cols`, a stretch between them not read yet:
   * the pages since them ran out first (`tailFrom`), as where the server's
   * files stopped weeks ago. Joined at once, a chart drew the two as
   * neighbours, a jump in price that never was. Scrolling back reads the
   * stretch first (`olderChunk`), and they are joined once it is whole. With
   * them, when the first bar after them opens.
   */
  private behind: [Cols, number] | null = null;
  private readonly listeners = new Set<() => void>();
  private chain: Promise<unknown> = Promise.resolve();
  private tailAt = 0;
  private evictTimer: ReturnType<typeof setTimeout> | undefined;
  readonly first: number;
  readonly most: number;
  /** The files `between` read last: a chart scrolled on takes a month a piece at a time. */
  private readonly files = new Map<string, Promise<Cols>>();

  constructor(
    private readonly key: string,
    readonly ref: MarketRef,
    readonly interval: string,
    readonly source: SeriesSource,
    /** Stored files not loaded yet, oldest first. */
    private readonly partitions: PartitionInfo[],
  ) {
    this.first = partitions[0]?.firstOpen ?? 0;
    this.most = source === 'archive' ? Number.POSITIVE_INFINITY : MAX_TAIL_PAGES * pageLimit(ref);
  }

  subscribe(listener: () => void): () => void {
    clearTimeout(this.evictTimer);
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      clearTimeout(this.evictTimer);
      this.evictTimer = setTimeout(() => {
        if (this.listeners.size === 0 && registry.get(this.key) === this) registry.delete(this.key);
        this.files.clear();
      }, EVICT_MS);
    };
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** One load at a time, so two charts on one market cannot fetch a file twice. */
  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /**
   * Hold at least `bars` of the newest bars, or all there are — resolving as
   * soon as there is enough to draw with. A chart shows a screenful and warms
   * an EMA on a few hundred bars; the rest is for scrolling back, and arrives
   * behind it. Waiting for all of it means waiting for every page in turn.
   */
  ensure(bars: number): Promise<void> {
    const first = Math.min(bars, FIRST_BARS);
    const ready = this.run(async () => {
      const held = this.cols.time.length > 0;
      await this.fill(first);
      // Held from before — by a chart once shown, a call, a row looked at —
      // its newest bars may have closed since. Drawn from those, a chart
      // jumped to the bar forming now, the ones between missing until the
      // next one closed: an hour on an hour's bars. Nothing closed, nothing
      // is asked; the exchange not answering leaves what is held.
      if (held) {
        const was = this.cols;
        await this.tail().catch(() => undefined);
        if (this.cols !== was) this.emit();
      }
    });
    // The rest a chunk at a time, each queued anew behind whatever was asked
    // meanwhile: in one piece, a second chart on these bars waited on all of
    // it for its first screen — sixty of Bitget's 200-bar pages, twenty
    // seconds. A pause between chunks keeps under the exchanges' rates.
    // A chunk the exchange refused is asked again 2, 8 and 32 s later: given
    // up, the chart kept its first screen and never scrolled further back.
    let failures = 0;
    const more = async () => {
      if (this.cols.time.length >= bars || this.exhausted) return;
      const before = this.cols.time.length;
      try {
        if ((await this.olderChunk(bars - before)) === 0) this.exhausted = true;
        failures = 0;
      } catch {
        if (++failures > 3) return;
      }
      if (this.cols.time.length !== before) this.emit();
      if (this.cols.time.length < bars && !this.exhausted) setTimeout(() => void this.run(more), BACKFILL_PAUSE_MS * 4 ** failures);
    };
    // The first chunk waits too, so another chart's first screen asked in the
    // same moment — the Values panel's, a second chart's — goes ahead of it.
    if (bars > first) setTimeout(() => void this.run(more), BACKFILL_PAUSE_MS);
    return ready;
  }

  private async fill(bars: number): Promise<void> {
    if (this.cols.time.length === 0 && this.source === 'archive') {
      // The stored files and the bars since them are fetched together: the
      // manifest already says where the newest file ends.
      const newest = this.partitions.at(-1)?.lastOpen ?? 0;
      const [, tail] = await Promise.all([this.loadPartitions(bars), this.tailFrom(intervalEnd(this.interval, newest))]);
      const held = this.cols.time;
      this.addTail(tail, held.length > 0 ? intervalEnd(this.interval, held.at(-1)!) : 0);
    }
    while (this.cols.time.length < bars && !this.exhausted) {
      if ((await this.olderChunk(bars - this.cols.time.length)) === 0) this.exhausted = true;
    }
  }

  /** Load bars older than the oldest held, `want` or a few more. Resolves false once there are none. */
  older(want = OLDER_BARS): Promise<boolean> {
    return this.run(async () => {
      if (this.exhausted) return false;
      const added = await this.olderChunk(want);
      if (added === 0) this.exhausted = true;
      else this.emit();
      return added > 0;
    });
  }

  /** Append bars that closed since the newest held. */
  /** Bars newer than the last one held. `force` skips the throttle, for a
   *  chart confirming a bar it has just watched close. */
  refreshTail(force = false): Promise<void> {
    if (!force && Date.now() - this.tailAt < TAIL_THROTTLE_MS) return Promise.resolve();
    this.tailAt = Date.now();
    return this.run(async () => {
      const was = this.cols;
      await this.tail();
      if (this.cols !== was) this.emit();
    });
  }

  /** Add the bars read since `from`, or start from them where they do not reach back that far. */
  private addTail([cols, whole]: [Cols, boolean], from: number): void {
    if (whole) this.cols = joinCols(this.cols, sliceCols(cols, lowerBound(cols.time, from)));
    else {
      // Already apart from older bars: those between the two holes are read again with them.
      this.behind ??= [this.cols, from];
      this.cols = cols;
      this.exhausted = false;
    }
  }

  private async olderChunk(want: number): Promise<number> {
    if (this.behind) {
      const [older, from] = this.behind;
      const added = await this.pageBack(Math.min(want, Math.ceil((this.cols.time[0]! - from) / intervalMs(this.interval))));
      // The exchange having no more before they are reached leaves nothing to wait for.
      if (this.cols.time[0]! > from && !this.exhausted) return added;
      this.behind = null;
      this.exhausted = false;
      this.cols = joinCols(older, this.cols);
      return 1;
    }
    if (this.source === 'archive' && this.partitions.length > 0) return this.loadPartitions(want);
    const end = this.cols.time[0];
    const got = this.source === 'exchange' && kept && end !== undefined ? await kept(this.key, end, want) : null;
    if (got) {
      const all = concatCols(got.parts);
      const loaded = sliceCols(all, 0, lowerBound(all.time, end!));
      this.cols = joinCols(loaded, this.cols);
      this.exhausted = got.all;
      if (loaded.time.length > 0 || got.all) return loaded.time.length;
    }
    // Before the first stored file, or a market with none: page back through the exchange.
    const added = await this.pageBack(want);
    // What was fetched, to be kept for next time (kept.ts `told`).
    if (added > 0 && this.source === 'exchange') void kept?.(this.key, end ?? 1e15, -1, this.cols);
    return added;
  }

  async between(from: number, to: number): Promise<Cols> {
    const parts: Promise<Cols>[] = [];
    let at = from;
    if (this.source === 'archive') {
      for (const p of disjoint((await manifest(this.ref))?.bases[this.interval] ?? [])) {
        if (p.lastOpen < from || p.firstOpen >= to) continue;
        let file = this.files.get(p.period);
        if (!file) {
          this.files.set(p.period, (file = fetchPartition(this.ref, this.interval, p)));
          file.catch(() => this.files.delete(p.period));
          if (this.files.size > 4) this.files.delete(this.files.keys().next().value!);
        }
        parts.push(file);
        at = intervalEnd(this.interval, p.lastOpen);
      }
    }
    // Past its files, or with none, the exchange's pages: where each ends is known, as in `pagesAtOnce`.
    // Each ends on the bar the next begins with, for some send the last bar of a range and some the first.
    const page = pageLimit(this.ref) * intervalMs(this.interval);
    if (at < to) at -= intervalMs(this.interval);
    for (let i = 0; i <= MAX_TAIL_PAGES && at < to; i += 1, at += page) parts.push(klines(this.ref, this.interval, { start: at, end: Math.min(to, at + page) }).then((p) => p.cols));
    const all = (await Promise.all(parts)).reduce(joinCols, emptyCols());
    return sliceCols(all, lowerBound(all.time, from), lowerBound(all.time, to));
  }

  private async loadPartitions(want: number): Promise<number> {
    let take = 0;
    let rows = 0;
    while (take < this.partitions.length && (rows < want || take === 0)) {
      rows += this.partitions[this.partitions.length - 1 - take]!.rows;
      take += 1;
    }
    const chosen = this.partitions.slice(this.partitions.length - take);
    const parts = await Promise.all(chosen.map((p) => fetchPartition(this.ref, this.interval, p)));
    this.partitions.splice(this.partitions.length - take, take);
    const loaded = concatCols(parts);
    this.cols = joinCols(loaded, this.cols);
    return loaded.time.length;
  }

  private async pageBack(want: number): Promise<number> {
    const limit = pageLimit(this.ref);
    const end0 = this.cols.time.length > 0 ? this.cols.time[0]! - 1 : Date.now();
    // Bars are evenly spaced, so where each page ends is known before any of
    // them answers: asking in turn would be one round trip per page, and an
    // exchange that gives a hundred at a time would take fifteen of them.
    const parallel = await this.pagesAtOnce(want, limit, end0);
    if (parallel > 0) return parallel;

    const pages: Cols[] = [];
    let added = 0;
    let end = end0;
    while (added < want) {
      // No more than is wanted, and the forming bar: a chart's first page is
      // a screenful, and a full page is several times the bytes to wait on.
      const ask = Math.min(limit, want - added + 1);
      const page = await klines(this.ref, this.interval, { end }, ask);
      if (page.cols.time.length > 0) {
        pages.unshift(page.cols);
        added += page.cols.time.length;
        end = page.cols.time[0]! - 1;
      }
      if (page.raw < ask) {
        this.exhausted = true;
        break;
      }
    }
    if (pages.length > 0) this.cols = joinCols(concatCols(pages), this.cols);
    return added;
  }

  /**
   * The pages a `want` needs, fetched together. Zero when that cannot be
   * counted on — a month's bars are not a fixed length, and one page is no
   * faster in parallel — and the caller walks them in turn instead.
   */
  private async pagesAtOnce(want: number, limit: number, end: number): Promise<number> {
    const step = EXACT_INTERVALS.has(this.interval) ? intervalMs(this.interval) : 0;
    const count = Math.ceil(want / limit);
    if (step <= 0 || count < 2) return 0;
    const windows = Array.from({ length: Math.min(count, MAX_TAIL_PAGES) }, (_, k) => ({ start: end - (k + 1) * limit * step, end: end - k * limit * step }));
    const pages = await Promise.all(windows.map((w) => klines(this.ref, this.interval, w)));
    const cols = pages.map((p) => p.cols).filter((c) => c.time.length > 0).sort((a, b) => a.time[0]! - b.time[0]!);
    if (cols.length === 0) {
      this.exhausted = true;
      return 0;
    }
    const loaded = concatCols(cols);
    const before = this.cols.time.length;
    this.cols = joinCols(loaded, this.cols);
    // The oldest window coming back empty is the start of the market.
    if (pages.at(-1)!.cols.time.length === 0) this.exhausted = true;
    return this.cols.time.length - before;
  }

  private async tail(): Promise<void> {
    const times = this.cols.time;
    if (times.length === 0) return;
    const last = times.at(-1)!;
    // A bar that closed seconds ago may have been read before the exchange had it
    // final: asked for again, the newer copy wins (joinCols).
    const from = Date.now() - intervalEnd(this.interval, last) < YOUNG_BAR_MS ? last : intervalEnd(this.interval, last);
    this.addTail(await this.tailFrom(from), from);
  }

  /** The bars that closed since `from`, without touching what is held, and whether they reach back to it. */
  private async tailFrom(from: number): Promise<[Cols, boolean]> {
    this.tailAt = Date.now();
    const now = Date.now();
    if (from <= 0 || intervalEnd(this.interval, from) > now) return [emptyCols(), true]; // the next bar has not closed yet
    const limit = pageLimit(this.ref);
    const pages: Cols[] = [];
    let whole = true;
    if ((now - from) / intervalMs(this.interval) < limit - 1) {
      pages.push((await klines(this.ref, this.interval, { start: from, end: now })).cols);
    } else {
      // A long gap — the recorder has not run for a while. Newest first, so the
      // chart is current even if the pages run out before the gap is closed.
      let end = now;
      whole = false;
      for (let i = 0; i < MAX_TAIL_PAGES && !whole; i += 1) {
        const page = await klines(this.ref, this.interval, { end });
        pages.unshift(page.cols);
        // A page not full, an empty one too, is all the exchange has.
        whole = page.raw < limit || page.cols.time[0]! <= from;
        end = page.cols.time[0]! - 1;
      }
    }
    return [concatCols(pages), whole];
  }
}

const probes = new Map<string, Promise<void>>();

/**
 * Whether a Bitget market takes its UTC day, week and month: asked once, of
 * one bar, whatever the chart's length. Its stock tokens answer 400, code
 * 48001 — and their live candles at those lengths say nothing — so theirs are
 * read and streamed shorter, and their quiet hours are not taken for a dead
 * socket. A probe that could not be made is forgotten, to be made again.
 */
function probeUtc(market: string, ref: MarketRef): Promise<void> {
  const name = INTERVALS[ref.venue]?.['1d'];
  if (!ref.venue.startsWith('bitget') || !name) return Promise.resolve();
  let probe = probes.get(market);
  if (!probe) {
    probe = (async () => {
      const native = await nativeOf(market);
      const path = ref.venue === 'bitget-perp' ? 'mix/market/candles?productType=usdt-futures&' : 'spot/market/candles?';
      const res = await fetchExchange(`https://api.bitget.com/api/v2/${path}symbol=${native}&granularity=${name}&limit=1`);
      const body = (await res.json().catch(() => null)) as { code?: string } | null;
      if (body?.code === '48001') lacksUtc(market);
    })().catch(() => void probes.delete(market));
    probes.set(market, probe);
  }
  return probe;
}

/**
 * The series behind a chart: stored partitions at `interval`, or at `base`,
 * when the market has them, the exchange at `interval` when it does not.
 */
export async function openSeries(market: string, base: string, interval: string): Promise<Series> {
  const ref = parseMarket(market);
  if (!ref) throw new Error(`not a market: ${market}`);
  const bases = (await manifest(ref))?.bases;
  // The chart's own length where it is kept (an exchange that keeps few bars of each: Hyperliquid), else the base.
  const kept = bases?.[interval]?.length ? interval : base;
  const stored = bases?.[kept] ?? [];
  const source: SeriesSource = stored.length > 0 ? 'archive' : 'exchange';
  if (source === 'exchange') await probeUtc(market, ref);
  // A length the exchange lacks is fetched shorter and folded by the chart.
  const at = source === 'archive' ? kept : marketInterval(market, ref.venue, interval);
  const key = `${market}|${at}`;
  let series = registry.get(key);
  // One that came back with no bars at all is asked again, not kept: an empty
  // first answer of the exchange's left a chart blank for the quarter hour it is kept.
  if (!series || (series.exhausted && series.cols.time.length === 0)) {
    series = new Series(key, ref, at, source, disjoint(stored));
    registry.set(key, series);
  }
  return series;
}
