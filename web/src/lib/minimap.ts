/**
 * The minimap's arithmetic, apart from its drawing (workspace/Minimap): which
 * stretch of a market's history the strip shows, where the chart's window
 * stands on it, what a press on it takes hold of and where a drag leaves it.
 * Times are UTC milliseconds.
 */
import { tfCompare, tfMs } from './timeframes';

export interface Span {
  from: number;
  to: number;
}

/** Closes against time, oldest first. */
export interface Line {
  time: Float64Array;
  close: Float64Array;
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

/** What the strip's menu offers: all there is, then the time about the chart's window. */
export const SPANS: readonly { label: string; ms: number }[] = [
  { label: 'All', ms: Number.POSITIVE_INFINITY },
  { label: '1Y', ms: 365 * DAY },
  { label: '3M', ms: 91 * DAY },
  { label: '1M', ms: 30 * DAY },
  { label: '1W', ms: 7 * DAY },
  { label: '3D', ms: 3 * DAY },
  { label: '1D', ms: DAY },
  { label: '12H', ms: 12 * HOUR },
  { label: '4H', ms: 4 * HOUR },
];

/** The closest the strip is zoomed in, and the fewest bars its window is dragged to. */
const MIN_VIEW = HOUR;
export const MIN_BARS = 10;
/** The window is drawn no narrower than this, and has its handles on its edges from this on: a narrower one has them beside it. */
export const MIN_WINDOW = 7;
export const HANDLES_FROM = 18;
/** How near a handle a press takes it, and how far beside a narrow window. */
const NEAR = 6;
const BESIDE = 10;

const length = (s: Span): number => s.to - s.from;

/** The least of the history the strip shows of a chart: its window with room beside it to be moved in and held by. */
export const leastFor = (window: Span): number => Math.max(MIN_VIEW, 1.1 * length(window));

/** A length of history in a word: the step it is, else in years, months, days or hours. */
export function spanWord(ms: number): string {
  const step = SPANS.find((o) => Math.abs(ms / o.ms - 1) < 0.02);
  if (step) return step.label;
  const n = ms / DAY;
  return n >= 360 ? `${(n / 365).toFixed(1).replace('.0', '')}Y` : n >= 45 ? `${Math.round(n / 30.4)}M` : n >= 2 ? `${Math.round(n)}D` : `${Math.round(n * 24)}H`;
}

/** How much of the history the strip opens on for a chart of `barMs` bars, until its reader asks for another length: 1,440 of them. A day of minutes, five of 5m, two weeks of 15m, two months of hours, four years of days: what a trade at that timeframe is judged by. */
export const opensAt = (barMs: number): number => Math.max(MIN_VIEW, 1_440 * barMs);

/** `ms` of the history about `at`, within it. */
export function viewAt(whole: Span, ms: number, at: number): Span {
  if (!(ms < length(whole))) return whole;
  const from = Math.min(whole.to - ms, Math.max(whole.from, at - ms / 2));
  return { from, to: from + ms };
}

/**
 * The history the strip can stand in: `usual`, what a press takes the chart through, and once its
 * reader has scrolled the chart on past that, half as much again beyond the oldest time seen (`past`):
 * room for the window in the middle of the strip, and to be taken on back. What was seen stays in it
 * as the chart comes forward again. Not before the market's `first`, though a window may stand partly there.
 */
export function beyond(usual: Span, first: number, past: number, window: Span): Span {
  // A window at the end of it hangs over by a bar or so, and by an hour with each that passes.
  const on = past < usual.from - length(window) / 2;
  const from = Math.max(first, on ? past - length(usual) / 2 : Math.min(usual.from, past));
  return { from: Math.min(from, window.from), to: Math.max(usual.to, window.to) };
}

/** Zoomed by `factor` (above 1: closer), to `least` at the closest and `most` at the widest, with the time under the pointer held there. */
export function zoomed(whole: Span, view: Span, at: number, factor: number, least = MIN_VIEW, most = Number.POSITIVE_INFINITY): Span {
  const ms = Math.min(Math.max(most, length(view)), Math.max(Math.min(least, length(view)), length(view) / factor));
  if (!(ms < length(whole))) return whole;
  const from = Math.min(whole.to - ms, Math.max(whole.from, at - ((at - view.from) / length(view)) * ms));
  return { from, to: from + ms };
}

/** The view kept while the chart's window stands in it, else moved to have it in the middle; within the history, which loses its oldest hour as each new one comes. */
export function followed(whole: Span, view: Span, window: Span): Span {
  if (view.from < whole.from) return viewAt(whole, length(view), (view.from + view.to) / 2);
  const middle = (window.from + window.to) / 2;
  const edge = length(view) * 0.03;
  const [least, most] = [view.from <= whole.from ? view.from : view.from + edge, view.to >= whole.to ? view.to : view.to - edge];
  return middle >= least && middle <= most ? view : viewAt(whole, length(view), middle);
}

export const xOf = (view: Span, width: number, t: number): number => ((t - view.from) / length(view)) * width;
export const timeAt = (view: Span, width: number, x: number): number => view.from + (x / width) * length(view);

/** Where the window is drawn: its true place, widened about its middle to be seen and held. */
export function windowBox(view: Span, width: number, window: Span): { left: number; right: number; handles: boolean } {
  const [a, b] = [xOf(view, width, window.from), xOf(view, width, window.to)];
  if (b - a >= MIN_WINDOW) return { left: a, right: b, handles: b - a >= HANDLES_FROM };
  const middle = Math.min(width - MIN_WINDOW / 2, Math.max(MIN_WINDOW / 2, (a + b) / 2));
  return { left: middle - MIN_WINDOW / 2, right: middle + MIN_WINDOW / 2, handles: false };
}

/** What a press at `x` takes: an edge of the window, the window, or (null) the strip beside it. */
export type Grip = 'from' | 'to' | 'move';
export function gripAt(box: { left: number; right: number; handles: boolean }, x: number): Grip | null {
  const [out, within] = box.handles ? [NEAR, NEAR] : [BESIDE, -1];
  if (x >= box.left - out && x <= box.left + within) return 'from';
  if (x <= box.right + out && x >= box.right - within) return 'to';
  return x >= box.left - 1 && x <= box.right + 1 ? 'move' : null;
}

/** The window dragged by `ms`: moved whole at its own length, or by one edge, no nearer the other than `least`; within `bounds`. */
export function dragged(grip: Grip, window: Span, ms: number, bounds: Span, least: number): Span {
  if (grip === 'from') return { from: Math.min(window.to - least, Math.max(bounds.from, window.from + ms)), to: window.to };
  if (grip === 'to') return { from: window.from, to: Math.max(window.from + least, Math.min(bounds.to, window.to + ms)) };
  const from = Math.max(bounds.from, Math.min(bounds.to - length(window), window.from + ms));
  return { from, to: from + length(window) };
}

/** The bars a chart is asked to show at once: past them a longer timeframe reads better, and a short one shows no more. */
const MAX_BARS = 1_500;
const GOOD_BARS = 750;

/** The timeframe for a window stretched to `ms`: the chart's own while it can show it (`most` bars), else the first longer one that shows it well. */
export function timeframeFor(ms: number, timeframe: string, list: readonly string[], most = MAX_BARS): string {
  if (ms / tfMs(timeframe) <= most) return timeframe;
  const longer = [...list].sort(tfCompare).filter((tf) => tfMs(tf) > tfMs(timeframe));
  return longer.find((tf) => ms / tfMs(tf) <= GOOD_BARS) ?? longer.at(-1) ?? timeframe;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The dates marked along a view, `most` at the most: years, then months, then days. */
export function dateMarks(at: Span, most: number, offset = 0): { time: number; label: string }[] {
  if (!(length(at) > 0) || most < 1) return [];
  const view = { from: at.from + offset, to: at.to + offset };
  const start = new Date(view.from);
  const [y, m] = [start.getUTCFullYear(), start.getUTCMonth()];
  const days = length(view) / DAY;
  const months = [1, 2, 3, 6, 12, 24, 36, 60, 120].find((n) => days / (n * 30.4) <= most) ?? 240;
  const step = [1, 2, 5, 10].find((n) => days / n <= most);
  const out: { time: number; label: string }[] = [];
  const add = (time: number, label: string) => {
    if (time > view.from && time < view.to) out.push({ time: time - offset, label });
  };
  const named = (d: Date) => (d.getUTCMonth() === 0 ? String(d.getUTCFullYear()) : MONTHS[d.getUTCMonth()]!);
  const hours = days <= 3 && [1, 2, 3, 6, 12].find((n) => (days * 24) / n <= most);
  if (hours) {
    for (let t = Math.ceil(view.from / (hours * HOUR)) * hours * HOUR; t < view.to; t += hours * HOUR) {
      const d = new Date(t);
      add(t, d.getUTCHours() ? `${String(d.getUTCHours()).padStart(2, '0')}:00` : d.getUTCDate() === 1 ? named(d) : String(d.getUTCDate()));
    }
    return out;
  }
  if (step !== undefined && days < 75) {
    // Days counted within each month, so the first of one is always marked.
    for (let t = Date.UTC(y, m, start.getUTCDate() + 1); t < view.to; t += DAY) {
      const d = new Date(t);
      const n = d.getUTCDate();
      if (n === 1) add(t, named(d));
      else if ((n - 1) % step === 0 && n <= 31 - step / 2) add(t, String(n));
    }
    return out;
  }
  for (let i = Math.ceil((y * 12 + m) / months) * months; ; i += months) {
    const t = Date.UTC(Math.floor(i / 12), i % 12);
    if (t >= view.to) return out;
    add(t, named(new Date(t)));
  }
}

/** The first of `times` at or after `t`. */
export function firstFrom(times: Float64Array, t: number): number {
  let [lo, hi] = [0, times.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The days with a stretch of finer bars in their place, where there are any. */
export function withDetail(days: Line, fine: Line | null): Line {
  const n = fine?.time.length ?? 0;
  if (!fine || n === 0) return days;
  const [a, b] = [firstFrom(days.time, fine.time[0]!), firstFrom(days.time, fine.time[n - 1]!)];
  const join = (d: Float64Array, f: Float64Array) => {
    const out = new Float64Array(a + n + d.length - b);
    out.set(d.subarray(0, a));
    out.set(f, a);
    out.set(d.subarray(b), a + n);
    return out;
  };
  return { time: join(days.time, fine.time), close: join(days.close, fine.close) };
}

/** The bars a view is read again in, finer than days: enough for a line, and one request of an exchange. */
export function detailFor(view: Span): string | null {
  const days = length(view) / DAY;
  return days <= 0.25 ? '1m' : days <= 1.5 ? '5m' : days <= 5 ? '15m' : days <= 45 ? '1h' : days <= 200 ? '4h' : null;
}

/** What is read for a view in finer bars: a short one with half as much again on either side, so that the chart can go on a way before more is read. Nothing after `now`. */
export function readFor(view: Span, now: number): Span {
  const more = length(view) <= 5 * DAY ? length(view) / 2 : 0;
  return { from: view.from - more, to: Math.max(view.to, Math.min(view.to + more, now)) };
}

/** A stretch's closes, asked for again where an exchange sends fewer bars at a time than it holds: the newest of them or the oldest, as it does. */
export async function readAll(ask: (span: Span) => Promise<Line | null>, span: Span, barMs: number): Promise<Line | null> {
  const parts: Line[] = [];
  let { from, to } = span;
  for (let i = 0; i < 5 && to - from > 2 * barMs; i++) {
    const got = await ask({ from, to });
    const n = got?.time.length ?? 0;
    if (!got || n === 0) break;
    parts.push(got);
    if (got.time[0]! - from > 2 * barMs) to = got.time[0]!;
    else from = got.time[n - 1]! + barMs;
  }
  if (parts.length < 2) return parts[0] ?? null;
  parts.sort((a, b) => a.time[0]! - b.time[0]!);
  const all = (of: 'time' | 'close') => Float64Array.from(parts.flatMap((p) => [...p[of]]));
  return { time: all('time'), close: all('close') };
}

/** A price's height up the strip, 0 to 1: by its logarithm, so a coin's first years are not a flat line. */
export function heights(least: number, most: number): (price: number) => number {
  const f = least > 0 ? Math.log : (v: number) => v;
  const [a, b] = [f(least), f(most)];
  return (price) => (b > a ? (f(price) - a) / (b - a) : 0.5);
}

/** How tall a strip stands until it is dragged, and the least and most it can be. */
export const HEIGHT = 37;
const HEIGHTS = [28, 200] as const;
/** A height that may be: as dragged or as kept, the usual one where it is no number. */
export const heightOf = (px: number): number => (Number.isFinite(px) ? Math.min(HEIGHTS[1], Math.max(HEIGHTS[0], Math.round(px))) : HEIGHT);
