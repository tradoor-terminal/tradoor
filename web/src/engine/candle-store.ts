/**
 * Candle history kept in this browser, for the markets the server keeps no
 * files of: closed months of one market at one length, each a TDC1 partition
 * gzipped as the server's files are (docs/format.md) — so the chart worker
 * reads them with the decoder it already has — holding taker buy volume and
 * neither quote volume nor trade count, which no chart reads (46% smaller).
 *
 * `held` says, a market and length, which months are kept: one unbroken run
 * [from, to), whether it reaches the market's listing, its bytes, and when a
 * chart last read it (the cap lets go of the longest unread first). Where the
 * browser keeps no database — a private window may not — nothing is kept and
 * nothing breaks. The history fill (fill-worker) writes it; charts read it.
 */

/** Where the page's settings are kept for the chart worker, which cannot read them (history-settings): not a market. */
export const SETTINGS = '~settings';

/** What is kept of one market at one length. */
export interface Held {
  key: string;
  market: string;
  interval: string;
  /** The oldest month kept, and the month after the newest: [from, to). */
  from: number;
  to: number;
  /** `from` is the market's first month: there is nothing older to fetch. */
  listed: boolean;
  bytes: number;
  usedAt: number;
}

export interface MonthRecord {
  key: string;
  month: number;
  /** A gzipped TDC1 partition. */
  data: Uint8Array;
}

/** Lengths kept: the server's partition format has a code for each. */
export const STORABLE = new Set(['1m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '12h', '1d']);

export const keyOf = (market: string, interval: string): string => `${market}|${interval}`;

/** The UTC month holding `t`, and the one after or before `month`. */
export const monthOf = (t: number): number => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
};
export const monthAfter = (month: number, by = 1): number => {
  const d = new Date(month);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + by, 1);
};

let opened: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  opened ??= new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const req = indexedDB.open('tradoor-candles', 2);
    req.onupgradeneeded = (e) => {
      const db = req.result;
      if (e.oldVersion < 1) {
        db.createObjectStore('held', { keyPath: 'key' });
        db.createObjectStore('months', { keyPath: ['key', 'month'] });
        return;
      }
      // What was kept of these up to 2026-12-25 lacks a bar where two pages met, KuCoin's three in five: fetched again.
      for (const venue of ['bitget-spot', 'bitget-perp', 'bingx-perp', 'kucoin-perp']) {
        const [from, to] = [`${venue}:`, `${venue};`];
        req.transaction!.objectStore('held').delete(IDBKeyRange.bound(from, to));
        req.transaction!.objectStore('months').delete(IDBKeyRange.bound([from], [to]));
      }
    };
    req.onsuccess = () => {
      // Not in the way of a newer page's next change to it.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return opened;
}

const done = <T>(req: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => ((req.onsuccess = () => resolve(req.result)), (req.onerror = () => reject(req.error))));

/** What is kept of `key`, or null. */
export async function held(key: string): Promise<Held | null> {
  const db = await open();
  if (!db) return null;
  try {
    return ((await done(db.transaction('held').objectStore('held').get(key))) as Held | undefined) ?? null;
  } catch {
    return null;
  }
}

/** Every market and length kept. */
export async function allHeld(): Promise<Held[]> {
  const db = await open();
  if (!db) return [];
  try {
    return ((await done(db.transaction('held').objectStore('held').getAll())) as Held[]).filter((h) => h.key !== SETTINGS);
  } catch {
    return [];
  }
}

/** `key`'s months from `from` to `to`, both included, oldest first. */
export async function months(key: string, from: number, to: number): Promise<MonthRecord[]> {
  const db = await open();
  if (!db) return [];
  try {
    return (await done(db.transaction('months').objectStore('months').getAll(IDBKeyRange.bound([key, from], [key, to])))) as MonthRecord[];
  } catch {
    return [];
  }
}

/** A month and what is now held, together: never a month that `held` does not count. */
export async function keep(record: MonthRecord, next: Held): Promise<boolean> {
  const db = await open();
  if (!db) return false;
  try {
    const tx = db.transaction(['months', 'held'], 'readwrite');
    tx.objectStore('months').put(record);
    tx.objectStore('held').put(next);
    await new Promise<void>((resolve, reject) => ((tx.oncomplete = () => resolve()), (tx.onerror = tx.onabort = () => reject(tx.error))));
    return true;
  } catch {
    // Full, or gone: the chart still has what the exchange sent.
    return false;
  }
}

/** What is held, with no month to add: the listing reached. */
export async function mark(next: Held): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    await done(db.transaction('held', 'readwrite').objectStore('held').put(next));
  } catch {
    // Nothing kept.
  }
}

/** A chart read `key` now: the cap lets go of it last. */
export async function touch(key: string): Promise<void> {
  const h = await held(key);
  const db = await open();
  if (!h || !db) return;
  try {
    await done(db.transaction('held', 'readwrite').objectStore('held').put({ ...h, usedAt: Date.now() }));
  } catch {
    // Nothing kept.
  }
}

/** One market's history, every length, or every market's: gone. */
export async function forget(market?: string): Promise<void> {
  const db = await open();
  if (!db) return;
  try {
    const gone = (await allHeld()).filter((h) => market === undefined || h.market === market);
    const tx = db.transaction(['months', 'held'], 'readwrite');
    for (const h of gone) {
      tx.objectStore('held').delete(h.key);
      tx.objectStore('months').delete(IDBKeyRange.bound([h.key, -Infinity], [h.key, Infinity]));
    }
    await new Promise<void>((resolve, reject) => ((tx.oncomplete = () => resolve()), (tx.onerror = tx.onabort = () => reject(tx.error))));
  } catch {
    // Nothing kept.
  }
}
