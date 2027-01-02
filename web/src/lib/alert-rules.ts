// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * When a price alert fires, and how it is named — the usual conditions and
 * wording: `ETHFIUSDT.P Crossing 0.6223`.
 */
import type { AlertCondition, AlertKind, AlertRule } from './api';
import { formatPrice } from './format';
import { isPerp, symbolOf } from './markets';

const SIDES: { value: AlertCondition; label: string }[] = [
  { value: 'greater', label: 'Greater Than' },
  { value: 'less', label: 'Less Than' },
];
export const CONDITIONS: { value: AlertCondition; label: string }[] = [
  { value: 'crossing', label: 'Crossing' },
  { value: 'crossing_up', label: 'Crossing Up' },
  { value: 'crossing_down', label: 'Crossing Down' },
  ...SIDES,
];
/** Of a band between two edges: a zone's, a channel's. */
export const BAND_CONDITIONS: typeof CONDITIONS = [
  { value: 'entering', label: 'Entering' },
  { value: 'exiting', label: 'Exiting' },
  { value: 'inside', label: 'Inside' },
  { value: 'outside', label: 'Outside' },
  ...SIDES,
];

export const conditionLabel = (c: AlertKind): string => (c === 'rule' ? 'Rule' : c === 'script' ? 'Script' : ([...CONDITIONS, ...BAND_CONDITIONS].find((x) => x.value === c)?.label ?? c));

/** Whether an alert is weighed at bar closes, a rule's or a script's, rather than on a price. */
export const onClose = (c: AlertKind): boolean => c === 'rule' || c === 'script';

/** What an alert watches: a level, or the two edges of a band, `line` the slanted one of a drawing it is on (`[t1, p1, t2, p2, log]`). */
interface Watched {
  price: number;
  price2?: number | null;
  line?: readonly number[] | null;
}
export type Edges = readonly [low: number, high: number];

/** Its edges at a time, one and the same for a level or a line: as the server has them (alert_shape::edges). */
export function edges({ price, price2, line }: Watched, time: number): Edges {
  if (!line) return [price, price2 ?? price];
  const [t1, p1, t2, p2, log] = line as [number, number, number, number, number];
  const share = (time - t1) / (t2 - t1);
  const low = log ? p1 * (p2 / p1) ** share : p1 + (p2 - p1) * share;
  return [low, price2 == null ? low : log ? (low * price2) / price : low + price2 - price];
}

/**
 * Whether a move from `prev` to `cur` fires an alert at a level, or a band's
 * edges. A cross needs a price on each side, so the first price seen (`prev`
 * null) only arms it; reaching the level exactly counts. A band jumped over
 * whole was come into and left. The server's rule (alert_watch::fires).
 */
export function fires(condition: AlertCondition, [low, high]: Edges, prev: number | null, cur: number): boolean {
  switch (condition) {
    case 'greater':
      return cur > high;
    case 'less':
      return cur < low;
    case 'inside':
      return cur >= low && cur <= high;
    case 'outside':
      return cur < low || cur > high;
  }
  if (prev === null) return false;
  const [up, down] = [prev < low && cur >= low, prev > low && cur <= low];
  switch (condition) {
    case 'crossing_up':
      return up;
    case 'crossing_down':
      return down;
    case 'crossing':
      return up || down;
    case 'entering':
      return up || (prev > high && cur <= high);
    case 'exiting':
      return (prev <= high && cur > high) || (prev >= low && cur < low);
  }
}

/** Whether the move between two prices, each with its time, meets an alert: a slanted line has moved between them too. */
export function met(a: Watched & { condition: AlertKind }, before: readonly [price: number, time: number] | undefined, [cur, now]: readonly [price: number, time: number]): boolean {
  const on = edges(a, now);
  const prev = !before ? null : a.line ? before[0] - edges(a, before[1])[0] + on[0] : before[0];
  return fires(a.condition as AlertCondition, on, prev, cur);
}

/** How far back from its level, as a share of it, the price goes before an alert firing every time is armed again (alert_watch REARM). */
export const REARM = 0.002;
/** Firings of one alert every time are at least this far apart (alerts EVERY_TIME_GAP_MS). */
export const EVERY_TIME_GAP_MS = 60_000;

/** Whether `cur` has gone far enough back from a level, or a band's edges, to arm an alert firing every time again: the server's rule (alert_watch::rearms). */
export function rearms(condition: AlertCondition, [low, high]: Edges, cur: number): boolean {
  const band = Math.abs(low) * REARM;
  const [under, over] = [cur <= low - band, cur >= high + band];
  switch (condition) {
    case 'greater':
    case 'crossing_up':
      return cur <= high - band;
    case 'less':
    case 'crossing_down':
      return cur >= low + band;
    case 'exiting':
    case 'outside': {
      const within = Math.min(band, (high - low) / 4);
      return cur >= low + within && cur <= high - within;
    }
    default:
      return under || over;
  }
}

/**
 * Which way the price came to the level: true it rose to it, false it fell,
 * null when nothing says. The price the level was set from decides it — set it
 * above the market and reaching it is a rise — and without that the condition
 * does, leaving a bare crossing with nothing to say.
 */
export function rose(condition: AlertKind, level: number, startPrice: number | null): boolean | null {
  if (onClose(condition)) return null;
  if (startPrice !== null && startPrice !== level) return startPrice < level;
  if (condition === 'greater' || condition === 'crossing_up') return true;
  if (condition === 'less' || condition === 'crossing_down') return false;
  return null;
}

/** What an alert or its log line is named by. */
export type Titled = { market: string; condition: AlertKind; markets?: string[] | null; slanted?: boolean } & Watched & AlertRule;

/** Which way the price came: to a zone's edge or a line that moves, its own way from where it was; else to the level. */
export const wayOf = (a: Titled, value: number | null, start: number | null): boolean | null =>
  a.price2 != null || a.line || a.slanted ? rose(a.condition, value ?? 0, value === null ? null : start) : rose(a.condition, a.price, start);

/** A market as traders write it: `BTCUSDT.P` for a perpetual. */
export const tvName = (market: string): string => (isPerp(market) ? `${symbolOf(market)}.P` : symbolOf(market));

/** `BTCUSDT.P Crossing 75000`, on a zone `… Entering 63000 – 65000`, on a line `… Crossing Trendline`; a rule alert `BTCUSDT.P 4h · RSI 14 Crossing Down 30`, one on a watchlist `12 markets 4h · …`. */
export function alertTitle(a: Titled, digits?: number): string {
  if (onClose(a.condition)) return `${a.markets ? `${a.markets.length} markets` : tvName(a.market)} ${a.timeframe ?? ''} · ${a.title ?? a.rule ?? ''}`;
  const on = a.slanted || a.line ? (a.price2 == null ? 'Trendline' : 'Channel') : [a.price, a.price2].flatMap((p) => (p == null ? [] : formatPrice(p, digits))).join(' – ');
  return `${tvName(a.market)} ${conditionLabel(a.condition)} ${on}`;
}
