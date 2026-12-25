/**
 * A chart's seconds, built from the market's trades as they stream. No exchange
 * keeps one-second bars for long — Binance spot alone serves them back, and its
 * markets read them like any other length (history.ts). The markets the server
 * records footprints of (BTC and ETH) it keeps a month of seconds for too
 * (bins/server/src/seconds.rs): those are read back first and the live ones
 * joined on. Anywhere else they start when a seconds chart first opens on the
 * market. Either way they are kept while any chart reads them and a quarter of
 * an hour after, so a 1s chart switched to 5s, or to 1m and back, keeps them.
 * The trades are read and folded in a worker of their own (seconds-worker),
 * started with the first seconds chart; this file too is fetched only then.
 * Ticks and ranges (`BarSeries`) are cut there from the same trades: from
 * the server's last day of them first, on the markets it keeps one of.
 */
import type { CandleSeries, Cols } from './history';
import type { SecondBar, SecondsIn, SecondsOut } from './seconds-worker';
import type { SocketState, StreamListener } from './streams';
import { KEYS } from './cols';
import { decimalsOf, mostDecimals } from '../lib/format';
import { MAX_BARS } from '../lib/tape';

/** Seconds held per market at most: about two days. Past it the oldest go. */
const MAX_HELD = 172_800;
/** One page of the server's seconds: the hour it answers at most. */
const HOUR = 3_600_000;
/** The server writes its seconds down this often: the gap before the live ones is asked for again once it has. */
const SERVER_LAG_MS = 15_000;

const registry = new Map<string, { hear(m: SecondsOut): void }>();
let worker: Worker | null = null;

function send(m: SecondsIn): void {
  if (!worker) {
    worker = new Worker(new URL('./seconds-worker.ts', import.meta.url), { type: 'module', name: 'tradoor-seconds' });
    worker.onmessage = (e: MessageEvent<SecondsOut>) => registry.get(e.data.key)?.hear(e.data);
  }
  worker.postMessage(m);
}

const make = (size: number): Cols => Object.fromEntries(KEYS.map((k) => [k, new Float64Array(size)])) as unknown as Cols;
const view = (store: Cols, from: number, to: number): Cols => Object.fromEntries(KEYS.map((k) => [k, store[k].subarray(from, to)])) as unknown as Cols;

export class TradeSeries implements CandleSeries {
  /** Nothing older to read: true once the server has no more, or does not record the market. */
  exhausted = false;
  readonly interval = '1s';
  readonly source = 'trades';
  /** Backing arrays the columns are views of, with room after them, so a second closing copies nothing. */
  private store = make(4_096);
  private held = 0;
  cols = view(this.store, 0, 0);
  private bar: SecondBar | null = null;
  /** The first second the stream closed: the server's own is taken up to it, the stream's from the next. */
  private firstLive = Number.POSITIVE_INFINITY;
  /** Where the server's pages have reached back to. */
  private back = Date.now();
  /** The server does not keep this market's seconds: nothing is asked of it again. */
  private unrecorded = false;
  private chain: Promise<unknown> = Promise.resolve();
  /** Counts the updates, standing in for a trade id: the newest kline always wins. */
  private seq = 0;
  private state: SocketState = 'connecting';
  private readonly changed = new Set<() => void>();
  private readonly lives = new Set<StreamListener>();
  private evict: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly market: string) {
    send({ t: 'open', key: market });
    // The seconds between the server's last write and the stream's first, once it has written them.
    setTimeout(() => void this.run(() => this.page(Date.now() - HOUR, Date.now())), SERVER_LAG_MS);
  }

  private hold<T>(set: Set<T>, item: T): () => void {
    clearTimeout(this.evict);
    set.add(item);
    return () => {
      set.delete(item);
      // Nobody reading: the trades stop a quarter of an hour on, unless a chart comes back.
      if (this.changed.size + this.lives.size === 0) {
        this.evict = setTimeout(() => {
          registry.delete(this.market);
          send({ t: 'close', key: this.market });
        }, 900_000);
      }
    };
  }

  subscribe(listener: () => void): () => void {
    return this.hold(this.changed, listener);
  }

  /** The forming second as a kline, each time trades move it, and the socket's state. */
  listen(listener: StreamListener): () => void {
    listener.state(this.state, false);
    if (this.bar) this.tell(listener, this.bar, false);
    return this.hold(this.lives, listener);
  }

  /** One server request at a time. */
  private run(task: () => Promise<unknown>): Promise<void> {
    const next = this.chain.then(task).catch(() => undefined);
    this.chain = next;
    return next.then(() => undefined);
  }

  /** At least `bars` seconds held, or all the server has: an hour at a time, a few at once. */
  ensure(bars: number): Promise<void> {
    return this.run(async () => {
      while (!this.exhausted && this.held < bars) {
        const hours = Math.min(4, Math.ceil((bars - this.held) / 3_600));
        const to = this.back;
        const got = await Promise.all(Array.from({ length: hours }, (_, i) => this.page(to - (i + 1) * HOUR, to - i * HOUR)));
        this.back = to - hours * HOUR;
        if (got.every((n) => n < 0)) this.exhausted = true;
      }
    });
  }

  older(): Promise<boolean> {
    const before = this.held;
    return this.ensure(this.held + 3_600).then(() => this.held > before);
  }

  async refreshTail(): Promise<void> {}

  /**
   * The server's seconds from `from` to `to`, merged in. Answers the count
   * read, or -1 when there are none that far back or the server does not
   * record this market — the chart pages back no further then.
   */
  private async page(from: number, to: number): Promise<number> {
    if (this.unrecorded) return -1;
    const res = await fetch(`/api/seconds?market=${encodeURIComponent(this.market)}&from=${Math.ceil(from) + 1}&to=${Math.floor(to)}`);
    if (res.status === 400) {
      this.unrecorded = this.exhausted = true;
      return -1;
    }
    if (!res.ok) throw new Error(`seconds answered ${res.status}`);
    const body = (await res.json()) as { kept: number; bars: number[][] };
    if (body.bars.length === 0) return to <= body.kept ? -1 : 0;
    this.merge(body.bars);
    return body.bars.length;
  }

  /** Rows of the server's, oldest first, merged with what is held: up to the stream's first second the server's win, after it the stream's. */
  private merge(rows: number[][]): void {
    const n = this.held;
    const mine = this.store;
    const out = make(Math.max(4_096, Math.ceil((n + rows.length) * 1.25) + 3_600));
    let [i, j, k] = [0, 0, 0];
    const put = (from: Cols | number[], at: number): void => {
      KEYS.forEach((key, c) => (out[key][k] = Array.isArray(from) ? from[c]! : from[key][at]!));
      k += 1;
    };
    while (i < n || j < rows.length) {
      const a = i < n ? mine.time[i]! : Infinity;
      const b = j < rows.length ? rows[j]![0]! : Infinity;
      // The server's seconds fill what the stream missed; past the newest held they are the stream's to give, whole.
      if (b < a) {
        if (b <= this.firstLive || a !== Infinity) put(rows[j]!, 0);
        j += 1;
      } else if (a < b) put(mine, i++);
      else {
        if (a <= this.firstLive) put(rows[j]!, 0);
        else put(mine, i);
        i += 1;
        j += 1;
      }
    }
    this.store = out;
    this.held = k;
    this.trim();
  }

  private tell(l: StreamListener, b: SecondBar, closed: boolean): void {
    l.message({ kind: 'kline', openTime: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5], buy: b[6], lastTradeId: this.seq, closed });
  }

  hear(m: SecondsOut): void {
    if (m.t === 'state') {
      this.state = m.state;
      for (const l of this.lives) l.state(m.state, false);
      return;
    }
    if (m.t !== 'bar') return;
    const b = m.bar;
    this.seq += 1;
    this.bar = m.closed ? null : b;
    for (const l of this.lives) this.tell(l, b, m.closed);
    if (!m.closed) return;
    if (this.firstLive === Infinity) this.firstLive = b[0];
    // A second the server's pages already brought: the stream's own wins, but for its first, which it heard only part of.
    const last = this.held > 0 ? this.store.time[this.held - 1]! : -Infinity;
    if (last > b[0] || (last === b[0] && b[0] === this.firstLive)) return;
    if (last === b[0]) this.held -= 1;
    if (this.held === this.store.time.length) {
      const grown = make(this.held * 2);
      for (const k of KEYS) grown[k].set(this.store[k]);
      this.store = grown;
    }
    KEYS.forEach((k, i) => (this.store[k][this.held] = b[i]!));
    this.held += 1;
    this.trim();
  }

  /** The columns anew, the oldest let go past MAX_HELD, and every chart told. */
  private trim(): void {
    if (this.held > MAX_HELD + 3_600) {
      const drop = this.held - MAX_HELD;
      for (const k of KEYS) this.store[k].copyWithin(0, drop, this.held);
      this.held = MAX_HELD;
      this.back = this.store.time[0]!;
      this.exhausted = false;
    }
    this.cols = view(this.store, 0, this.held);
    for (const l of [...this.changed]) l();
  }
}

/** The market's seconds, shared by every chart on it. */
export function openTrades(market: string): TradeSeries {
  let series = registry.get(market) as TradeSeries | undefined;
  if (!series) registry.set(market, (series = new TradeSeries(market)));
  return series;
}

/** The server's day of trades is waited on this long at most before a chart of ticks shows what it has. */
const REPLAY_MS = 20_000;

/**
 * A market's ticks or ranges (`100T`, `10R`), cut from its trades as they
 * stream (seconds-worker). The exchanges keep too few trades to rebuild
 * them: on the markets the server keeps a day of trades of (BTC, ETH, SOL,
 * gold on Binance futures) the bars start a day back, anywhere else when
 * the first chart of them opens. Kept while one reads them and a quarter of
 * an hour after; nothing older is asked for.
 */
export class BarSeries implements CandleSeries {
  readonly exhausted = true;
  readonly interval = '1s';
  readonly source = 'bars';
  private store = make(4_096);
  private held = 0;
  cols = view(this.store, 0, 0);
  private bar: SecondBar | null = null;
  private seq = 0;
  private state: SocketState = 'connecting';
  private readonly changed = new Set<() => void>();
  private readonly lives = new Set<StreamListener>();
  private evict: ReturnType<typeof setTimeout> | undefined;
  /** The worker's first word: the day replayed, or none to replay. */
  private readonly loaded: Promise<void>;
  private settle!: () => void;

  constructor(private readonly key: string, step: number) {
    this.loaded = new Promise((done) => (this.settle = done));
    send({ t: 'open', key, step });
  }

  private hold<T>(set: Set<T>, item: T): () => void {
    clearTimeout(this.evict);
    set.add(item);
    return () => {
      set.delete(item);
      if (this.changed.size + this.lives.size === 0) {
        this.evict = setTimeout(() => {
          registry.delete(this.key);
          send({ t: 'close', key: this.key });
        }, 900_000);
      }
    };
  }

  subscribe(listener: () => void): () => void {
    return this.hold(this.changed, listener);
  }

  listen(listener: StreamListener): () => void {
    listener.state(this.state, false);
    if (this.bar) this.tell(listener, this.bar, false);
    return this.hold(this.lives, listener);
  }

  ensure(): Promise<void> {
    return Promise.race([this.loaded, new Promise<void>((done) => setTimeout(done, REPLAY_MS))]);
  }

  async older(): Promise<boolean> {
    return false;
  }

  async refreshTail(): Promise<void> {}

  private tell(l: StreamListener, b: SecondBar, closed: boolean): void {
    l.message({ kind: 'kline', openTime: b[0], open: b[1], high: b[2], low: b[3], close: b[4], volume: b[5], buy: b[6], lastTradeId: this.seq, closed });
  }

  hear(m: SecondsOut): void {
    if (m.t === 'state') {
      this.state = m.state;
      for (const l of this.lives) l.state(m.state, false);
      return;
    }
    if (m.t !== 'cut') return;
    this.settle();
    // The closed ones in first: the forming bar then follows the newest of them, which the chart already holds.
    if (m.closed.time.length > 0) {
      this.append(m.closed);
      if (this.held > MAX_BARS + 1_000) {
        const drop = this.held - MAX_BARS;
        for (const k of KEYS) this.store[k].copyWithin(0, drop, this.held);
        this.held = MAX_BARS;
      }
      this.cols = view(this.store, 0, this.held);
      for (const l of [...this.changed]) l();
    }
    this.bar = m.bar;
    if (!m.bar) return;
    this.seq += 1;
    for (const l of this.lives) this.tell(l, m.bar, false);
  }

  private append(c: Cols): void {
    const n = c.time.length;
    if (this.held + n > this.store.time.length) {
      const grown = make(Math.max(this.held * 2, this.held + n));
      for (const k of KEYS) grown[k].set(this.store[k].subarray(0, this.held));
      this.store = grown;
    }
    for (const k of KEYS) this.store[k].set(c[k], this.held);
    this.held += n;
  }
}

/** The market's price step, as fine as its recent minute prices are written: what a range bar counts in. */
async function priceStep(minutes: CandleSeries): Promise<number> {
  await minutes.ensure(500);
  const c = minutes.cols;
  let digits = 0;
  for (let i = Math.max(0, c.time.length - 500); i < c.time.length; i += 1) {
    digits = Math.max(digits, decimalsOf(c.open[i]!), decimalsOf(c.high[i]!), decimalsOf(c.low[i]!), decimalsOf(c.close[i]!));
  }
  return 10 ** -Math.min(digits, mostDecimals(c.close[c.time.length - 1] ?? 0));
}

/** A market's ticks or ranges, shared by every chart of the same ones. `minutes`: its minute bars, which a range's price step is read off. */
export async function openBars(market: string, timeframe: string, minutes: () => Promise<CandleSeries>): Promise<BarSeries> {
  const key = `${market}|${timeframe}`;
  const step = timeframe.endsWith('R') && !registry.has(key) ? await priceStep(await minutes()) : 0;
  let series = registry.get(key) as BarSeries | undefined;
  if (!series) registry.set(key, (series = new BarSeries(key, step)));
  return series;
}

// Bundled as a file of its own (worker.ts), which keeps no exports: the engine finds it here.
(self as unknown as { tradoorSeconds: typeof openTrades }).tradoorSeconds = openTrades;
(self as unknown as { tradoorBars: typeof openBars }).tradoorBars = openBars;
