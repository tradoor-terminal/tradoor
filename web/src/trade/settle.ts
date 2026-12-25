// An account's state as it comes from the trade worker, settled against the one before: what did
// not change keeps the object it had, so a table drawn from it touches only the rows that changed,
// and a state with nothing new is not taken at all.
import type { AccountState } from './protocol';

/** Plain data (numbers, strings, arrays, objects) alike all the way down. */
export function alike(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return a !== a && b !== b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!alike((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  return true;
}

/** The new list, with each item that did not change the earlier one; the earlier list itself if none did. */
export function keepItems<T extends object>(prev: T[], next: T[], key: (x: T) => string): T[] {
  const had = new Map(prev.map((x) => [key(x), x]));
  let same = prev.length === next.length;
  const out = next.map((x, i) => {
    const old = had.get(key(x));
    if (old && alike(old, x)) return (same &&= prev[i] === old), old;
    same = false;
    return x;
  });
  return same ? prev : out;
}

/** `next` with what is unchanged taken from `prev`; `prev` itself when nothing but the time changed. Read for the first time, an empty account is news: it is known to be empty. */
export function settle(prev: AccountState | undefined, next: AccountState, sameFills = false): AccountState {
  if (!prev || (!prev.at && next.at)) return next;
  const out: AccountState = {
    ...next,
    positions: keepItems(prev.positions, next.positions, (p) => p.coin),
    ...(next.holdings ? { holdings: keepItems(prev.holdings ?? [], next.holdings, (h) => h.asset) } : {}),
    orders: keepItems(prev.orders, next.orders, (o) => String(o.oid)),
    fills: sameFills ? prev.fills : keepItems(prev.fills, next.fills, (f) => `${f.tid}|${f.oid}|${f.time}`),
    assetData: alike(prev.assetData, next.assetData) ? prev.assetData : next.assetData,
  };
  for (const k of Object.keys(out) as (keyof AccountState)[]) if (k !== 'at' && out[k] !== prev[k]) return out;
  return prev;
}
