/**
 * The trading accounts' trades kept in the journal: each account's fills
 * worked into round trips — a position from flat back to flat, or still
 * open — and written to the journal, by where each came from, whenever they
 * change: their fills, and an open one's take profit and stop. Only for a
 * browser signed in with Telegram: the journal is an account's. Fills,
 * prices and sizes go to tradoor's server for the journal; no key ever does.
 */
import { createEffect, createMemo, createRoot } from 'solid-js';
import { catalog, json, type Product } from '../lib/api';
import { session } from '../lib/owner';
import { journalSync, trade } from './client';
import { type AccountRef, isExit } from './protocol';
import { keepSent } from './keep-sent';
import { tradesOf } from './trips';

/** After a change, for the rest of what came with it: a position and the fill that made it, a TWAP's slices. */
const SETTLE_MS = 2_000;
const RETRY_MS = 30_000;

let started = false;

export function startJournalSync(): void {
  if (started || !session()) return;
  started = true;
  let markets: Promise<Product[]> | undefined;
  const sent = new Map<string, string>();
  const later = keepSent(push, SETTLE_MS, RETRY_MS);
  // A phone locked just after a trade is closed sends nothing more: what waits goes now.
  document.addEventListener('visibilitychange', () => document.hidden && later.now());
  createRoot(() => {
    // What a trip is made of: each account's fills, the size it holds of each coin, and its take profits and
    // stops. Not its PnL, which moves with every tick of the price and would hold the push off for ever.
    const made = createMemo(() =>
      trade
        .accounts()
        .map((a) => {
          const s = trade.states()[a.id];
          return `${a.id}:${s?.fills.length ?? 0}:${s?.fills[0]?.tid ?? ''}:${s?.uid ?? ''}:${s?.positions.map((p) => `${p.coin}${p.size}`).join() ?? ''}:${s?.orders.filter(isExit).map((o) => `${o.oid}${o.trigger}`).join() ?? ''}`;
        })
        .join('|'),
    );
    createEffect(() => {
      // Read here so the effect runs again when any of them changes.
      void [made(), journalSync()];
      later.changed();
    });
  });

  /** False when an account's trades did not get there. */
  async function push(): Promise<boolean> {
    if (!session() || !journalSync()) return true;
    let all = true;
    // Not read (the server away as the page opened), it is asked for again with the next try.
    const products = await (markets ??= catalog().then((c) => c.products)).catch(() => (markets = undefined));
    if (!products) return false;
    const marketOf = (a: AccountRef, coin: string) => {
      const list = products.filter((p) => p.venue === `${a.venue}-perp`);
      const plain = coin.replace(/^k(?=[A-Z])/, '');
      return (list.find((p) => p.base === coin) ?? list.find((p) => p.base.toUpperCase() === plain.toUpperCase()))?.market ?? null;
    };
    // Training's trades are its own statistics, never the journal's.
    for (const a of trade.accounts().filter((x) => x.venue !== 'paper')) {
      const s = trade.states()[a.id];
      if (!s) continue;
      const trips = tradesOf(a, s, (coin) => marketOf(a, coin));
      // Sent again only when they changed.
      const body = JSON.stringify(trips);
      if (!trips.length || sent.get(a.id) === body) continue;
      try {
        await json('/api/journal/sync', { method: 'POST', body: { trades: trips.slice(-2000) } });
        sent.set(a.id, body);
      } catch {
        // Not now (offline, the server away): tried again in a while, or with the next change.
        all = false;
      }
    }
    return all;
  }
}
