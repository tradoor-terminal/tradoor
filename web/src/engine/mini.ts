/**
 * The engine's side of the minimaps: each told what its chart shows after
 * each frame, and the chart taken where its minimap is moved to, older bars
 * read for it. A file of its own, loaded by the chart worker with the first
 * minimap shown — every visitor's worker would carry it otherwise.
 */
import type { CandleSeries, Cols } from './history';
import { emptyCols, KEYS } from './cols';
import type { MiniView, ToWorker } from './protocol';
import type { ChartEngine } from '../wasm/pkg/tradoor_wasm';

/**
 * Further back than so many of its bars, a chart holds no longer all of them up to now
 * but those about where it stands (`Stretch`): every bar held is worked over again as one
 * closes, half a second at half a million, and all of BTC's minutes are four million.
 */
const FAR_BARS = 40_000;
/** The same where every bar is asked of the exchange, a page at a time. */
const FAR_REST = 8_000;
/** And in the stored bars a longer one is folded from: 30m of thirty each. */
const FAR_ROWS = 200_000;
/** Bars held older than the place gone to, so scrolling on from it has some. */
const SPARE_BARS = 4_000;
/** Of a stretch: the bars read after what the chart shows, and before it at the least (a week for its levels, where that is more), and read on at once as it is scrolled; so many times that are kept to either side of it. */
const AFTER = 1_500;
const BEFORE = 1_500;
const STEP = 4_000;
const STEP_REST = 2_000;
const KEEP = 3.5;
/** It is read on once the chart stands this near its end. */
const NEAR = 600;
/** Where nothing far back is to be had (seconds built from trades, an exchange that keeps few bars), a move goes so far, and not at all past the last of them. */
const MAX_GO_BARS = 200_000;
const MAX_GO_ROWS = 500_000;
const MAX_GO_REST = 30_000;
const WEEK = 7 * 864e5;

/** What of a chart's slot (worker.ts) this reads and does. */
export interface MiniSlot {
  readonly id: string;
  readonly engine: ChartEngine;
  readonly series: CandleSeries | null;
  readonly market: string;
  readonly timeframe: string;
  readonly gen: number;
  readonly candlesIn: boolean;
  readonly replayAt: number | null;
  window: number;
  readonly far: CandleSeries | null;
  /** Its strategy tester is open: it has every bar up to now. */
  readonly watching: boolean;
  readonly studies: string;
  /** The bars it has: the engine is given the last `window` of them. */
  readonly closed: Cols;
  edge: number | undefined;
  stand(far: CandleSeries | null): void;
  size(): { width: number };
  readOlder(series: CandleSeries, ask: () => Promise<unknown>): Promise<void>;
  refold(): void;
  afterInput(): void;
}

/** `by`: not the strip's own word but the chart itself, come `back` to the newest bars, or another it is `linked` in time with. */
type Go = Pick<Extract<ToWorker, { t: 'go' }>, 'to' | 'from'> & { by?: 'back' | 'linked' };

/** Each minimap on show, by its number: the chart it is of, where that is told of, and what it was last told. */
const strips = new Map<number, { chart: string | null; port: MessagePort; told?: string }>();
/** The worker's own sums, handed over rather than carried twice. */
let info: (timeframe: string) => { barMs: number };
let intervalMs: (interval: string) => number;
let barStart: (timeframe: string, t: number) => number;
/** A chart being moved: several may be at once. */
interface Move {
  /** The last one asked for while the bars for it are still coming: made once they are in, in another timeframe too if the chart was given one meanwhile. */
  due: { msg: Go; market: string } | null;
  /** The chart's `gen` whose older bars are being read (another timeframe's may be of the same series), and back to when: a drag's later moves put that on, for each reading of its own would fetch one file more. */
  reading: number | null;
  aim: number;
  /** When the last one was asked for: soon after another, it is a drag's. */
  at: number;
}
const moves = new WeakMap<MiniSlot, Move>();
function moveOf(slot: MiniSlot): Move {
  let m = moves.get(slot);
  if (!m) moves.set(slot, (m = { due: null, reading: null, aim: 0, at: 0 }));
  return m;
}
function hear(msg: Extract<ToWorker, { t: 'mini' | 'go' }>, slots: ReadonlyMap<string, MiniSlot>, ...sums: [typeof info, typeof intervalMs, typeof barStart]): void {
  [info, intervalMs, barStart] = sums;
  if (msg.t === 'mini') {
    const port = msg.port ?? strips.get(msg.strip)?.port;
    if (msg.gone) strips.delete(msg.strip);
    else if (port) strips.set(msg.strip, { chart: msg.id, port });
  }
  const slot = msg.id === null ? undefined : slots.get(msg.id);
  if (!slot) return;
  if (msg.t === 'go') void go(slot, msg);
  else tell(slot);
}

// ------------------------------------------------------------ far back

/** Up to when an exchange had nothing for a series: it keeps so few of its bars, or listed the market then. */
const gone = new WeakMap<CandleSeries, number>();
const goes = (slot: MiniSlot, series: CandleSeries): boolean => !!series.between && !slot.watching;
/** The oldest there may be of a series: its first stored bar, or what the exchange is not known to lack. */
const oldest = (series: CandleSeries): number => Math.max(series.first!, gone.get(series) ?? 0);

/**
 * How a slot's series is read, in time: `most` at once, `step` as it is scrolled on, `need` held before
 * what is shown and `keep` either side at the most. Of the exchange itself, some answering two hundred
 * bars at a time, no more is asked than the chart is to draw.
 */
function reading(slot: MiniSlot) {
  const series = slot.series!;
  const { barMs } = info(slot.timeframe);
  const row = intervalMs(series.interval);
  const most = series.most! * row;
  const rest = most < Number.POSITIVE_INFINITY;
  const step = Math.min((rest ? STEP_REST : STEP) * barMs, (FAR_ROWS / 3) * row, most);
  // Levels and a week's VWAP want its open; seconds keep none (worker.ts `restWindow`).
  const need = Math.max(BEFORE * barMs, barMs < 6e4 || (rest && !/(^|,)vwap:1/.test(slot.studies)) ? 0 : WEEK);
  return { barMs, most, rest, step, need, keep: Math.max(KEEP * step, need + step), far: Math.min((rest ? FAR_REST : FAR_BARS) * barMs, FAR_ROWS * row) };
}

/** Whether a chart showing `t` holds a stretch of its history alone; one that does goes on to half as near, not to change back and forth. */
function far(slot: MiniSlot, t: number): boolean {
  const { series } = slot;
  if (!series || !t || !goes(slot, series) || t <= oldest(series)) return false;
  return Date.now() - t > reading(slot).far / (slot.far ? 2 : 1);
}

const cut = (c: Cols, from: number, to: number): Cols => {
  const at = (t: number) => {
    let [lo, hi] = [0, c.time.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (c.time[mid]! < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const out = emptyCols();
  const [a, b] = [at(from), at(to)];
  for (const key of KEYS) out[key] = c[key].slice(a, b);
  return out;
};
const joined = (a: Cols, b: Cols): Cols => {
  const out = emptyCols();
  for (const key of KEYS) {
    out[key] = new Float64Array(a[key].length + b[key].length);
    out[key].set(a[key]);
    out[key].set(b[key], a[key].length);
  }
  return out;
};

/** A stretch of a market's history, in place of the series it is of while a chart stands in it: all there is `from` one time `to` another. */
class Stretch implements CandleSeries {
  exhausted = false;
  /** Nothing more after it, short of now: the market was taken off, or a hole in what is stored. */
  ended = false;
  readonly interval: string;
  readonly source: CandleSeries['source'];
  constructor(
    readonly of: CandleSeries,
    public cols: Cols,
    public from: number,
    public to: number,
  ) {
    [this.interval, this.source] = [of.interval, of.source];
    this.keep(from, to);
  }
  /** No more of it than that. */
  keep(from: number, to: number): void {
    if (to < this.to) this.ended = false;
    [this.from, this.to] = [Math.max(this.from, from), Math.min(this.to, to)];
    this.cols = cut(this.cols, this.from, this.to);
    this.exhausted = this.from <= oldest(this.of);
  }
  // It is read on by `more`, and nothing in it changes with time.
  subscribe = () => () => {};
  ensure = async () => {};
  older = async () => false;
  refreshTail = async () => {};
}

/** `change` made to the bars a chart holds, what it shows staying where it is: its place is counted from the newest of them. */
function holding(slot: MiniSlot, edge: number, change: () => void): void {
  const e = slot.engine;
  if (slot.replayAt !== null) return change();
  // To the pixel at the next frame, and near enough at once: a chart linked in time is told of it before that.
  e.pin_view(edge);
  change();
  e.set_edge_time(edge);
}

/** The time a chart shows now: by its width where it stands at the market's first bars, with room before them, and until a frame of the bars just given it is drawn, for till then it goes by those before. */
function lengthOf(slot: MiniSlot): number {
  const e = slot.engine;
  // Its price axis is a tenth of it at the most.
  const wide = (slot.size().width / e.bar_spacing()) * info(slot.timeframe).barMs * 0.9;
  const [left, right] = [e.bar_time_at(0), e.edge_time()];
  return left && right && right - left > wide && right - left < 3 * wide + WEEK ? right - left : wide;
}
/** What a move asks to be shown, no older than the market's first bar. */
function spanOf(slot: MiniSlot, { to, from }: Go): [left: number, to: number] {
  // Zoomed out past what an exchange answers at once, its older part follows as any scrolled to.
  const long = Math.min(from === undefined ? lengthOf(slot) : to - from, reading(slot).most * 0.6);
  const left = Math.max(oldest(slot.series!), to - long);
  return [left, Math.max(to, left + long)];
}

/** Whether a stretch has what a chart is to show, and some before it for its studies. */
const covers = (slot: MiniSlot, s: Stretch | null, [left, to]: [number, number]): boolean => !!s && (s.exhausted || s.from <= left - 100 * info(slot.timeframe).barMs) && s.to >= to;

/** From when to when bars are read for a chart to show so much. */
function about(slot: MiniSlot, [left, to]: [number, number]): [from: number, to: number] {
  const { barMs, most, rest, need } = reading(slot);
  // As much again after it: where the market begins later, that is what is shown.
  const [before, after] = rest ? [Math.min(NEAR * barMs, most / 5), Math.min(Math.max(NEAR * barMs, to - left), most / 5)] : [need + NEAR * barMs, AFTER * barMs];
  return [barStart(slot.timeframe, Math.max(oldest(slot.series!), left - before)), barStart(slot.timeframe, to + after)];
}

/**
 * A chart given another market or timeframe in a replay far back stands among the bars about its
 * cursor: all from there to now would be millions. What is left to go to once its newest bars are in:
 * `at`, in no replay; nowhere, there already or the replay left meanwhile.
 */
async function apart(slot: MiniSlot, at: number): Promise<number> {
  if (slot.replayAt === null) return at;
  const { gen } = slot;
  const series = slot.series!;
  const [a, b] = about(slot, spanOf(slot, { to: at }));
  const cols = await series.between!(a, b);
  if (gen === slot.gen && slot.replayAt === at) slot.stand(new Stretch(series, cols, a, b));
  return 0;
}

/** The stretch a move is to is read, and the chart stands in it. */
async function take(slot: MiniSlot, move: Move, dragged: boolean): Promise<void> {
  const { gen } = slot;
  const series = slot.series!;
  move.reading = gen;
  let tried: Go | undefined;
  await slot.readOlder(series, async () => {
    // Taken back near to now meanwhile, it has no more use for one.
    while (gen === slot.gen && move.due && far(slot, move.due.msg.to)) {
      const { msg } = move.due;
      if (tried && covers(slot, slot.far as Stretch | null, spanOf(slot, msg))) return;
      // Dragged through years, it is read where the hand rests, not at each month on the way.
      if (dragged) {
        await new Promise((r) => setTimeout(r, 90));
        if (move.due?.msg !== msg) continue;
      }
      dragged = true;
      tried = msg;
      const [left, to] = spanOf(slot, msg);
      const [a, b] = about(slot, [left, to]);
      const cols = await series.between!(a, b);
      if (gen !== slot.gen || !move.due || !far(slot, move.due.msg.to)) return;
      if (cols.time.length > 0) {
        slot.stand(new Stretch(series, cols, a, b));
        slot.engine.set_edge_time(to);
      }
      // Not in its stored files, that is a hole in them; not at an exchange, there is none so old.
      else if (reading(slot).rest) gone.set(series, b);
      if (move.due.msg === msg) return;
    }
  });
  if (move.reading === gen) move.reading = null;
  // Asked for and not had, it is not asked for again.
  if (gen === slot.gen) loaded(slot, !!tried && move.due?.msg === tried && far(slot, tried.to));
}

/** A chart far back scrolled near an end of its stretch: read on that way, and let go of far behind it. */
async function more(slot: MiniSlot, back: boolean): Promise<void> {
  const [s, move, { step, keep }] = [slot.far as Stretch, moveOf(slot), reading(slot)];
  if (move.reading || (back ? s.exhausted : s.ended)) return;
  const { gen } = slot;
  move.reading = gen;
  const [a, b] = back ? [barStart(slot.timeframe, Math.max(oldest(s.of), s.from - step)), s.from] : [s.to, barStart(slot.timeframe, s.to + step)];
  await slot.readOlder(s, async () => {
    const got = await s.of.between!(a, b);
    if (slot.far !== s) return;
    if (got.time.length === 0) {
      if (!back) s.ended = true;
      else s.exhausted = true;
      if (back && s.source !== 'archive') gone.set(s.of, s.cols.time[0] ?? s.from);
      return;
    }
    const e = slot.engine;
    const edge = slot.replayAt ?? e.edge_time() ?? s.to;
    const left = Math.min(e.bar_time_at(0) ?? edge, edge);
    s.cols = back ? joined(got, s.cols) : joined(s.cols, got);
    [s.from, s.to] = [Math.min(a, s.from), Math.max(b, s.to)];
    s.keep(barStart(slot.timeframe, left - keep), barStart(slot.timeframe, edge + keep));
    holding(slot, edge, () => slot.refold());
  });
  if (move.reading === gen) move.reading = null;
  if (gen === slot.gen && move.due) loaded(slot);
}

/** After a frame: whether the chart, scrolled by hand, has come far enough to stand apart, near an end of its stretch, or back. */
function keepUp(slot: MiniSlot): void {
  const e = slot.engine;
  const move = moveOf(slot);
  const edge = slot.replayAt ?? e.edge_time();
  if (!edge || !slot.series || move.reading || move.due) return;
  const away = far(slot, edge);
  const s = slot.far as Stretch | null;
  const live = slot.replayAt === null;
  if (!s && !(away && live)) return;
  const { barMs, step, need, keep } = reading(slot);
  const left = Math.min(e.bar_time_at(0) ?? edge, edge);
  if (!s) {
    // Cut from the bars it holds: nothing is read.
    const [from, to] = [Math.max(slot.series.cols.time[0]!, barStart(slot.timeframe, left - keep)), barStart(slot.timeframe, edge + step)];
    holding(slot, edge, () => slot.stand(new Stretch(slot.series!, slot.series!.cols, from, to)));
  } else if (!away && live) void go(slot, { to: edge, by: 'back' });
  else if (edge > s.to - NEAR * barMs && !s.ended) void more(slot, false);
  else if (left - s.from < need) void more(slot, true);
}

/** A chart linked in time with others is taken where they stand, if that is far back or before the bars it has; false: it is near enough to be scrolled there. */
function follow(slot: MiniSlot, to: number): boolean {
  const { time } = slot.closed;
  if (slot.replayAt !== null || (!slot.far && !far(slot, to) && to >= (time[Math.max(0, time.length - slot.window)] ?? 0))) return false;
  void go(slot, { to, by: 'linked' });
  return true;
}

// ------------------------------------------------------------ its strip, and where it is moved

/** So far back of now all bars up to now are held; by the hour, for by the millisecond it would be news each frame. */
const held = (slot: MiniSlot, series: CandleSeries): number =>
  Math.ceil((Date.now() - Math.min(MAX_GO_BARS * info(slot.timeframe).barMs, (series.source === 'archive' ? MAX_GO_ROWS : MAX_GO_REST) * intervalMs(series.interval))) / 3.6e6) * 3.6e6;

/** The oldest time the chart can be taken to: its market's first, or what the exchange still has. */
function reach(slot: MiniSlot, series: CandleSeries): number {
  const first = series.exhausted ? (series.cols.time[0] ?? 0) : 0;
  return Math.max(first, goes(slot, series) ? oldest(series) : held(slot, series));
}

/** How far back a move goes that is to have every bar up to now: there, or, the chart scrolled on past that by hand, half as far again beyond the oldest bar held, as its strip then stands (lib/minimap `beyond`). */
function limit(slot: MiniSlot, series: CandleSeries): number {
  const [usual, first] = [Math.max(reach(slot, series), held(slot, series)), series.cols.time[0]!];
  return first < usual ? first - (series.exhausted ? 0 : (Date.now() - usual) / 2) : usual;
}

/** After a frame of the chart, and at the end of a move. */
function tell(slot: MiniSlot, done = false): void {
  if (!slot.series || !slot.candlesIn) return;
  if (!done) keepUp(slot);
  let view: MiniView | undefined;
  for (const strip of strips.values()) {
    if (strip.chart !== slot.id) continue;
    const e = slot.engine;
    view ??= [e.bar_time_at(0) ?? 0, e.edge_time() ?? 0, reach(slot, slot.series), slot.replayAt ?? 0, done, slot.timeframe];
    // A chart is drawn ten times a second for its last price alone. Not the same news once it has been
    // given another market or timeframe (`gen`): the page has let go of what it was told before.
    const news = `${slot.gen} ${view}`;
    if (done || news !== strip.told) strip.port.postMessage(view);
    strip.told = news;
  }
}

/** The chart's bars are in: the move that waited for them is made, with what there is once older ones were asked for. */
function loaded(slot: MiniSlot, read = false, back = 0): void {
  const move = moveOf(slot);
  // `back`: where the chart stood in another timeframe, too far for this one to hold all up to now.
  const { due } = move;
  move.due = null;
  const msg = due?.market === slot.market ? due.msg : back ? { to: back } : null;
  if (msg) void go(slot, msg, read);
}

async function go(slot: MiniSlot, msg: Go, read = false): Promise<void> {
  const { gen, market, series, engine: e } = slot;
  const move = moveOf(slot);
  const now = performance.now();
  const dragged = now - move.at < 300;
  if (!read) move.at = now;
  move.due = slot.candlesIn ? null : { msg, market };
  if (move.due || !series || slot.replayAt !== null) return;
  if (far(slot, msg.to)) {
    const [left, to] = spanOf(slot, msg);
    const s = slot.far as Stretch | null;
    if (covers(slot, s, [left, to])) {
      // Listed later than was asked for, its first bars are shown whole.
      const { time } = s!.cols;
      const first = Math.max(left, time[0] ?? 0);
      return show(slot, msg, first, Math.max(to, Math.min(time.at(-1) ?? 0, first + to - left)));
    }
    // Not to be had now (offline): where it was.
    if (read) return tell(slot, true);
    move.due = { msg, market };
    if (move.reading !== gen) await take(slot, move, dragged);
    return;
  }
  const barMs = info(slot.timeframe).barMs;
  // Scrolled there by hand, it is on its way still.
  const end = msg.by === 'back' ? (e.edge_time() ?? msg.to) : msg.to;
  const long = msg.from === undefined ? lengthOf(slot) : end - msg.from;
  const left = (move.aim = Math.max(limit(slot, series), end - long));
  if (series.cols.time[0]! > left && !read) {
    move.due = { msg, market };
    if (move.reading === gen) return;
    move.reading = gen;
    // Asked for far back meanwhile, which these are not on the way to: that is read next, not taken as tried.
    const beyond = () => !!move.due && far(slot, move.due.msg.to);
    await slot.readOlder(series, async () => {
      // Stored files all at once; an exchange's pages in turns, for others wait on them.
      const more = () => series.older(series.source === 'archive' ? (series.cols.time[0]! - move.aim) / intervalMs(series.interval) : undefined);
      while (gen === slot.gen && !beyond() && series.cols.time[0]! > move.aim && (await more()));
    });
    if (move.reading === gen) move.reading = null;
    // Given another timeframe meanwhile, the move is made with that one's bars.
    if (gen === slot.gen) loaded(slot, !beyond());
    return;
  }
  // A quarter more than asked for: dragged on back, every step would have them all worked over again.
  const bars = (Date.now() - left) / barMs;
  const wider = bars + SPARE_BARS / 4 > slot.window;
  if (wider) slot.window = Math.max(bars, Math.min(bars * 1.25, (Date.now() - limit(slot, series)) / barMs)) + SPARE_BARS;
  if (slot.far) slot.stand(null);
  else if (wider) slot.refold();
  // Asked for older than it goes, it shows the first it has whole.
  show(slot, msg, left, Math.max(end, left + long));
}

/** The chart's bars are in: it is put where the move goes. */
function show(slot: MiniSlot, { from, by }: Go, left: number, to: number): void {
  const e = slot.engine;
  const barMs = info(slot.timeframe).barMs;
  // Its own way there, by hand or with another: its price axis is left as it was.
  if (by) {
    e.set_edge_time(to);
    slot.edge = e.edge_time();
    return;
  }
  const zoom = e.bar_spacing();
  // `show_span` leaves three bars of room either side. A move alone starts with it too: it counts
  // the bars just handed over, which `set_edge_time` measures from and would have as they were.
  e.show_span(left + 3 * barMs, to - 3 * barMs);
  // Held as a view: a span would be framed again with each bar that closes.
  e.set_view(from === undefined ? zoom : e.bar_spacing(), e.right_room());
  if (from === undefined) e.set_edge_time(to);
  e.set_auto_scale(true);
  slot.afterInput();
  tell(slot, true);
}

/** Asked for its newest bars some other way: no more of the past, and nothing on its way there. */
function home(slot: MiniSlot): void {
  moveOf(slot).due = null;
  if (slot.far) slot.stand(null);
}

// Bundled as a file of its own (worker.ts), which keeps no exports: the engine finds it here.
export const mini = { hear, tell, loaded, far, apart, more, follow, home };
(self as unknown as { tradoorMini: typeof mini }).tradoorMini = mini;
