/**
 * Fills made into trades: a trade runs from a coin's position leaving zero to its coming back (or turning
 * round), one row however many fills it took. Pure, so it is tested apart from the panel.
 *
 * The position before each fill is worked back from the one held now, newest fill first, so a trade
 * opened before the oldest fill kept is still closed right. Its entry is then worked from what the
 * closing fills made (the exchange's closed PnL); a trade opened within the fills takes its opening
 * fills' average.
 */
import { isSpot, type Fill } from './protocol';

export interface Trip {
  coin: string;
  long: boolean;
  /** The most it held, in coins. */
  size: number;
  entry: number;
  exit: number;
  opened: number;
  closed: number;
  pnl: number;
  fee: number;
  /** The fills it took, oldest first. */
  fills: Fill[];
}

interface Run {
  long: boolean;
  /** Seen from flat: its opening fills' average is the entry. */
  fromFlat: boolean;
  size: number;
  openQty: number;
  openCost: number;
  closeQty: number;
  closeValue: number;
  pnl: number;
  fee: number;
  opened: number;
  fills: Fill[];
}

const EPS = 1e-9;

/** Each coin's fills, newest first, and the position before each, worked back from the one held now. */
function* walked(fills: readonly Fill[], held: (coin: string) => number): Generator<{ coin: string; newest: Fill[]; before: Map<Fill, number> }> {
  const byCoin = new Map<string, Fill[]>();
  for (const f of fills) byCoin.get(f.coin)?.push(f) ?? byCoin.set(f.coin, [f]);
  for (const [coin, newest] of byCoin) {
    newest.sort((a, b) => b.time - a.time || b.tid - a.tid);
    const before = new Map<Fill, number>();
    let pos = held(coin);
    for (const f of newest) {
      pos -= f.buy ? f.size : -f.size;
      before.set(f, pos);
    }
    yield { coin, newest, before };
  }
}

/**
 * What each perpetual fill did, by its `tid`, where the exchange told only that it bought or sold: closed, when it
 * made or lost money or the position before it was the other way, else opened. Held both ways at once
 * (`twoSided`) a coin has no one position to work back from.
 */
export function fillNames(fills: readonly Fill[], held: (coin: string) => number, twoSided = false): Map<number, string> {
  const out = new Map<number, string>();
  const plain = fills.filter((f) => (f.dir === 'Buy' || f.dir === 'Sell') && !isSpot(f.coin));
  if (!plain.length) return out;
  const coins = new Set(plain.map((f) => f.coin));
  for (const { newest, before } of walked(fills.filter((f) => coins.has(f.coin)), held))
    for (const f of newest) {
      if (f.dir !== 'Buy' && f.dir !== 'Sell') continue;
      const p = twoSided ? 0 : before.get(f)!;
      const closes = f.pnl !== 0 || (f.buy ? -p : p) > f.size * 1e-6;
      out.set(f.tid, `${closes ? 'Close' : 'Open'} ${closes === f.buy ? 'Short' : 'Long'}`);
    }
  return out;
}

/** Each coin's closed trades, newest first. `held` is the position now, signed, by coin. */
export function roundTrips(fills: readonly Fill[], held: (coin: string) => number): Trip[] {
  const out: Trip[] = [];
  for (const { coin, newest, before } of walked(fills, held)) {
    let run: Run | null = null;
    const start = (long: boolean, fromFlat: boolean, at: number): Run => ({ long, fromFlat, size: 0, openQty: 0, openCost: 0, closeQty: 0, closeValue: 0, pnl: 0, fee: 0, opened: at, fills: [] });
    const finish = (r: Run, at: number) => {
      if (!(r.closeQty > EPS)) return;
      const exit = r.closeValue / r.closeQty;
      // From the closed PnL: a long made (exit − entry) a coin, a short (entry − exit).
      const worked = r.long ? exit - r.pnl / r.closeQty : exit + r.pnl / r.closeQty;
      const entry = r.fromFlat && r.openQty > EPS ? r.openCost / r.openQty : worked;
      out.push({ coin, long: r.long, size: r.size, entry, exit, opened: r.opened, closed: at, pnl: r.pnl, fee: r.fee, fills: r.fills });
    };
    for (const f of [...newest].reverse()) {
      let p = before.get(f)!;
      const d = f.buy ? f.size : -f.size;
      if (Math.abs(p) < EPS) p = 0;
      // A position held from before the oldest fill: a trade already under way.
      if (!run && p !== 0) run = start(p > 0, false, f.time);
      const closing = p !== 0 && d > 0 !== p > 0 ? Math.min(Math.abs(d), Math.abs(p)) : 0;
      const opening = Math.abs(d) - closing;
      if (closing > EPS && run) {
        run.fills.push(f);
        run.closeQty += closing;
        run.closeValue += closing * f.price;
        run.pnl += f.pnl;
        run.fee += (f.fee * closing) / Math.abs(d);
        if (Math.abs(p + d) < EPS || opening > EPS) {
          finish(run, f.time);
          run = null;
        }
      }
      if (opening > EPS) {
        if (!run) run = start(d > 0, true, f.time);
        if (!run.fills.includes(f)) run.fills.push(f);
        run.openQty += opening;
        run.openCost += opening * f.price;
        run.fee += (f.fee * opening) / Math.abs(d);
      }
      if (run) run.size = Math.max(run.size, Math.abs(p + d));
    }
  }
  return out.sort((a, b) => b.closed - a.closed);
}

/** A trade's move on its price, its own way: +1% where a long's exit is 1% over its entry. */
export const moveOf = (t: { long: boolean; entry: number; exit: number }): number => (t.entry > 0 ? ((t.exit - t.entry) / t.entry) * (t.long ? 1 : -1) : 0);
