/**
 * What an exchange is asked for when a tab opens (past orders, funding), kept for the page's life:
 * a tab opened again shows at once what was read last, and is read again behind it when that is no
 * longer fresh. Each account's rows come as its own exchange answers, not when the slowest has.
 */
import { createSignal } from 'solid-js';
import { keepItems } from './settle';

export interface KeptReads<T> {
  /** What was last read of an account; none if it never was. */
  of(account: string): T[];
  /** Whether any of them is being read now. */
  reading(accounts: string[]): boolean;
  /** Reads those not fresh, or all of them when `now`. One being read already is not asked again. */
  read(accounts: string[], now?: boolean): void;
}

/** `ask` gives null for no answer: what was read before stays. `fresh` in ms; `key` tells one row from another; `empties`: an account whose past may be wiped (Training's, begun again). */
export function keptReads<T extends object>(ask: (account: string) => Promise<T[] | null>, key: (row: T) => string, fresh: number, empties: (account: string) => boolean = () => false, clock: () => number = Date.now): KeptReads<T> {
  const none: T[] = [];
  const [rows, setRows] = createSignal<Record<string, T[]>>({});
  const [busy, setBusy] = createSignal<ReadonlySet<string>>(new Set());
  const at = new Map<string, number>();
  const one = async (account: string) => {
    setBusy((b) => new Set(b).add(account));
    const got = await ask(account).catch(() => null);
    // Nothing where there was something: an exchange that did not answer, for a past does not empty itself.
    const lost = !!got && !got.length && !empties(account) && (rows()[account]?.length ?? 0) > 0;
    if (got && !lost) {
      // An empty answer is trusted less long: some exchanges' failures come as one.
      at.set(account, got.length ? clock() : clock() - Math.max(0, fresh - 5_000));
      // A row that did not change keeps its object, so its line in a table is left as it is.
      setRows((r) => {
        const next = keepItems(r[account] ?? none, got, key);
        return next === r[account] ? r : { ...r, [account]: next };
      });
    }
    setBusy((b) => new Set([...b].filter((x) => x !== account)));
  };
  return {
    of: (account) => rows()[account] ?? none,
    reading: (accounts) => accounts.some((a) => busy().has(a)),
    read: (accounts, now = false) => {
      for (const a of accounts) if (!busy().has(a) && (now || clock() - (at.get(a) ?? -Infinity) >= fresh)) void one(a);
    },
  };
}
