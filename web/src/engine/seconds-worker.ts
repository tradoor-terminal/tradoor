/**
 * Seconds built from trades, in a worker of their own: the engine worker
 * starts it with the first seconds chart, so the trade sockets and this code
 * cost nothing to anyone who never opens one, and a busy tape never takes a
 * moment from the charts' frames. Each market's trades are folded into
 * one-second bars here; the forming one goes to the engine at most ten times a
 * second, a closed one at once.
 *
 * Ticks and ranges (`100T`, `10R`) are cut from the same trades: a bar every
 * hundred of them, or each time the price has spanned ten price steps. Each
 * opens at its first trade's time, a millisecond on from the last bar at
 * least, so no two share a time on the chart. Where the server keeps the
 * market's last day of trades (bins/server/src/tape.rs), they are cut from
 * that day first, then the live trades go on from where it ends.
 */
import tapeUrl from '../wasm/tape/tape.wasm?url';
import { listenPrints } from '../lib/orderflow';
import { MAX_BARS, readTape, TAPE_HOUR, TAPE_HOURS } from '../lib/tape';
import { addTrade, Cutter, type SecondBar } from '../lib/tape-cut';
import { loadWasm } from '../lib/wasm-load';
import { KEYS } from './cols';
import type { Cols } from './history';
import type { SocketState } from './streams';

const SECOND = 1_000;
/** A second's bar is closed this long after it ends with no trade of the next one: a print can arrive a moment late. */
const GRACE_MS = 600;
/** The forming bar goes to the engine no more often than this. */
const SEND_MS = 100;
/** The server's hour filling is asked for once the stream has begun, so the two overlap; a quiet one is not waited on longer. */
const FIRST_PRINT_MS = 3_000;

export type { SecondBar };
/** `key`: the market, or `market|100T` for ticks and ranges; `step`: a range's price step. */
export type SecondsIn = { t: 'open' | 'close'; key: string; step?: number };
export type SecondsOut =
  | { t: 'bar'; key: string; bar: SecondBar; closed: boolean }
  /** Ticks and ranges closed since the last word, oldest first, as columns, and the one forming. */
  | { t: 'cut'; key: string; closed: Cols; bar: SecondBar | null }
  | { t: 'state'; key: string; state: SocketState };

const post = (m: SecondsOut, transfer: Transferable[] = []): void => self.postMessage(m, transfer);

/** crates/tape-wasm: the server's day of trades cut into ticks or ranges. */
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

let tapeCut: Promise<TapeCut | null> | null = null;
const loadTapeCut = (): Promise<TapeCut | null> => (tapeCut ??= loadWasm<TapeCut>(tapeUrl).catch(() => null));

class Builder {
  protected bar: SecondBar | null = null;
  /** The newest second sent closed: a print older than it is too late for any bar. */
  protected last = Number.NEGATIVE_INFINITY;
  protected due: ReturnType<typeof setTimeout> | undefined;
  readonly off: () => void;

  constructor(protected readonly key: string) {
    this.off = listenPrints(key.split('|')[0]!, {
      print: (time, price, qty, buy) => this.print(time, price, qty, buy),
      state: (state) => post({ t: 'state', key, state }),
    });
  }

  protected print(time: number, price: number, qty: number, buy: boolean): void {
    const at = time - (time % SECOND);
    let b = this.bar;
    if (at <= this.last || (b && at < b[0])) return;
    if (b && at > b[0]) {
      this.close();
      b = null;
    }
    if (!b) this.bar = [at, price, price, price, price, qty, buy ? qty : 0];
    else addTrade(b, price, qty, buy);
    this.send();
  }

  /** The forming bar to the engine, ten times a second at most. */
  protected send(): void {
    this.due ??= setTimeout(() => {
      this.due = undefined;
      this.flush();
    }, SEND_MS);
  }

  protected flush(): void {
    if (this.bar) post({ t: 'bar', key: this.key, bar: this.bar, closed: false });
  }

  /** The bar whose second is over, closed if no trade of the next one closed it. */
  tick(now: number): void {
    if (this.bar && now >= this.bar[0] + SECOND + GRACE_MS) this.close();
  }

  protected close(): void {
    const b = this.bar;
    if (!b) return;
    clearTimeout(this.due);
    this.due = undefined;
    this.bar = null;
    this.last = b[0];
    post({ t: 'bar', key: this.key, bar: b, closed: true });
  }

}

/**
 * Bars cut by the tape (lib/tape-cut.ts). On a busy one they close many times
 * a second: they go to the engine together with the forming one, ten times a
 * second at most, so the chart works its studies out again once for all of
 * them.
 */
class Cut extends Builder {
  private done: SecondBar[] = [];
  /** The server's day, cut into columns, until it is sent. */
  private replayed: Cols | null = null;
  /** Live trades heard while the server's day is read, cut after it; null once it has been. */
  private waiting: [number, number, number, boolean][] | null = [];
  private heard: (() => void) | undefined;

  constructor(
    key: string,
    private readonly cutter: Cutter,
  ) {
    super(key);
    void this.replay();
  }

  protected override print(time: number, price: number, qty: number, buy: boolean): void {
    if (!this.waiting) return this.take(time, price, qty, buy);
    this.waiting.push([time, price, qty, buy]);
    this.heard?.();
  }

  private take(time: number, price: number, qty: number, buy: boolean): void {
    const closed = this.cutter.cut(time, price, qty, buy);
    if (closed) {
      this.done.push(closed);
      // A day of ones (1T) is millions of bars: only the newest are kept.
      if (this.done.length > 2 * MAX_BARS) this.done.splice(0, this.done.length - MAX_BARS);
    }
    if (!this.waiting) this.send();
  }

  /** The server's last day of the market's trades cut first, where it keeps one, then the live ones heard meanwhile. */
  private async replay(): Promise<void> {
    const market = this.key.split('|')[0]!;
    const module = loadTapeCut();
    await new Promise<void>((done) => {
      this.heard = done;
      setTimeout(done, FIRST_PRINT_MS);
    });
    this.heard = undefined;
    const now = Date.now();
    const filling = now - (now % TAPE_HOUR);
    const hours = Array.from({ length: TAPE_HOURS }, (_, i) => filling - (TAPE_HOURS - i) * TAPE_HOUR);
    const last = await tapeHour(market, filling);
    const files = last === undefined ? [] : [...(await Promise.all(hours.map((h) => tapeHour(market, h)))), last];
    const x = files.some((f) => f) ? await module : null;
    // From here to the end, no wait: another chart's cut never comes between.
    const live = this.waiting ?? [];
    this.waiting = null;
    const start = (i: number): number => hours[i] ?? filling;
    if (!x || !this.cutIn(x, files, start, live)) {
      let until = Number.NEGATIVE_INFINITY;
      files.forEach((raw, i) => {
        if (raw) readTape(start(i), raw, (time, price, qty, buy) => {
          this.take(time, price, qty, buy);
          until = time;
        });
      });
      for (const [time, price, qty, buy] of live) if (time > until) this.take(time, price, qty, buy);
      if (this.done.length > MAX_BARS) this.done.splice(0, this.done.length - MAX_BARS);
    }
    clearTimeout(this.due);
    this.due = undefined;
    this.flush();
  }

  /** The day and the live trades heard meanwhile cut by crates/tape-wasm, the cut then going on here as it left it. */
  private cutIn(x: TapeCut, files: (Uint8Array | null | undefined)[], start: (i: number) => number, live: [number, number, number, boolean][]): boolean {
    const c = this.cutter;
    try {
      x.tp_start(c.ranges ? 1 : 0, c.count, c.step, c.scale, MAX_BARS);
      files.forEach((raw, i) => {
        if (!raw) return;
        const p = x.tp_alloc(raw.length);
        new Uint8Array(x.memory.buffer, p, raw.length).set(raw);
        x.tp_add(p, raw.length, start(i));
        x.tp_free(p, raw.length);
      });
      const until = new Float64Array(x.memory.buffer, x.tp_state(), 10)[9]!;
      const after = live.filter(([time]) => time > until);
      if (after.length > 0) {
        const p = x.tp_alloc(after.length * 32);
        new Float64Array(x.memory.buffer, p, after.length * 4).set(after.flatMap(([t, price, qty, buy]) => [t, price, qty, buy ? 1 : 0]));
        x.tp_trades(p, after.length * 4);
        x.tp_free(p, after.length * 32);
      }
      const n = x.tp_closed();
      this.replayed = Object.fromEntries(KEYS.map((k, i) => [k, new Float64Array(x.memory.buffer, x.tp_column(i), n).slice()])) as unknown as Cols;
      const s = new Float64Array(x.memory.buffer, x.tp_state(), 10);
      c.bar = Number.isNaN(s[0]) ? null : [s[0]!, s[1]!, s[2]!, s[3]!, s[4]!, s[5]!, s[6]!];
      [c.trades, c.last] = [s[7]!, s[8]!];
      return true;
    } catch {
      return false;
    } finally {
      x.tp_clear();
    }
  }

  protected override flush(): void {
    const closed = joined(this.replayed, this.done);
    post({ t: 'cut', key: this.key, closed, bar: this.cutter.bar }, KEYS.map((k) => closed[k].buffer));
    this.replayed = null;
    this.done = [];
  }

  override tick(): void {}
}

/** Bars as columns: `head`'s, then `bars`. */
function joined(head: Cols | null, bars: SecondBar[]): Cols {
  const n = head?.time.length ?? 0;
  return Object.fromEntries(
    KEYS.map((k, i) => {
      const col = new Float64Array(n + bars.length);
      if (head) col.set(head[k]);
      bars.forEach((b, j) => (col[n + j] = b[i]!));
      return [k, col];
    }),
  ) as unknown as Cols;
}

/**
 * An hour of the server's tape, sent gzip-encoded and so unzipped by the
 * browser; still zipped where a cache holds it as first served (zipped twice)
 * or a proxy passed it on as it came. Null where the server has none for
 * that hour, undefined where it keeps none of the market's at all.
 */
async function tapeHour(market: string, hour: number): Promise<Uint8Array | null | undefined> {
  try {
    const res = await fetch(`/api/tape?market=${encodeURIComponent(market)}&hour=${hour}`);
    if (res.status === 400) return undefined;
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
    return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  } catch {
    return null;
  }
}

const builders = new Map<string, Builder>();
let timer: ReturnType<typeof setInterval> | undefined;

function builder(key: string, step: number): Builder {
  const bars = /\|(\d+)([TR])$/.exec(key);
  if (!bars) return new Builder(key);
  return new Cut(key, new Cutter(bars[2] === 'R', +bars[1]!, step));
}

self.onmessage = (e: MessageEvent<SecondsIn>) => {
  const { t, key, step = 0 } = e.data;
  if (t === 'open' && !builders.has(key)) builders.set(key, builder(key, step));
  if (t === 'close') {
    builders.get(key)?.off();
    builders.delete(key);
  }
  if (builders.size > 0) timer ??= setInterval(() => builders.forEach((b) => b.tick(Date.now())), 250);
  else {
    clearInterval(timer);
    timer = undefined;
  }
};
