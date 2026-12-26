/**
 * The order system's fills on one chart: each its own mark, stacked up its bar
 * (the chart's right-click menu, "Stack every fill"), or one mark a bar and a
 * side, at their average price, drawn as one fill is. Done per chart, as the bars are
 * its timeframe's: the order system sends each fill alone (trade/chart-live).
 */
import { barStart } from './timeframes';

/** A shape as the chart takes it (app/ui `ShownTrades` parts), what this reads of it. */
type Shape = { kind: string; points: { time: number; price: number }[]; label?: string | null; style: Record<string, string | number | boolean | undefined> };

/** Fills on one bar and one side as one mark, as one fill is drawn: B or S, or their average price; each its own
 *  (`stack`) for the right-click menu's "Stack every fill". Every mark stands over the bar it was in, straight
 *  above or below that candle, not part way along it: a TWAP's fills a minute apart ran across on a slant. A fill
 *  keeps its own time (`style.at`), for its hover box. */
export function collapseFills<T extends Shape>(list: readonly T[], tf: string, stack = false): T[] {
  const groups = new Map<string, T[]>();
  const out: (T | string)[] = [];
  for (const s of list) {
    const side = s.style.fill;
    const at = s.points[0];
    if ((side !== 'b' && side !== 's') || !at) {
      out.push(s);
      continue;
    }
    const time = barStart(at.time, tf);
    const mark = { ...s, points: [{ time, price: at.price }], style: { ...s.style, at: at.time } };
    const key = `${s.style.account ?? ''}|${side}|${time}`;
    const group = groups.get(key);
    if (stack) out.push(mark);
    else if (group) group.push(mark);
    else groups.set(key, [mark]), out.push(key);
  }
  return out.map((x) => (typeof x === 'string' ? merged(groups.get(x)!) : x));
}

/** The marks with one fill's (an account's `tid`) blinked off: not seen, its place kept. Left out, the rest of its bar's column closed
 *  up over it, and the far end of the column blinked whichever fill was picked. */
export const blinkedOff = <T extends Shape>(marks: readonly T[], f: { account: string; tid: string }): T[] =>
  marks.map((s) => (s.style.account === f.account && String(s.style.tid ?? '').split(',').includes(f.tid) ? { ...s, style: { ...s.style, color: CLEAR, textColor: CLEAR } } : s));
const CLEAR = '#00000000';

function merged<T extends Shape>(list: T[]): T {
  const first = list[0]!;
  if (list.length === 1) return first;
  const size = list.reduce((sum, s) => sum + Number(s.style.size ?? 0), 0);
  const avg = size > 0 ? list.reduce((sum, s) => sum + s.points[0]!.price * Number(s.style.size ?? 0), 0) / size : first.points[0]!.price;
  // A price label keeps the price's own decimals; B and S stay B and S.
  const quote = typeof first.label === 'string' && /\d/.test(first.label);
  const digits = quote ? (first.label!.split('.')[1]?.length ?? 0) : 0;
  const name = quote ? avg.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }) : first.style.fill === 'b' ? 'B' : 'S';
  // Every fill in it, so a click on the mark finds them all in the Trades tab.
  const tid = list.map((s) => s.style.tid).filter((t) => t !== undefined).join(',');
  return { ...first, points: [{ time: first.points[0]!.time, price: avg }], label: name, style: { ...first.style, size, n: list.length, ...(tid ? { tid } : {}) } };
}
