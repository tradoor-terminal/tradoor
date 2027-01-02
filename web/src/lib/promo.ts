// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * The sponsors' cards (bins/server promos), set on the status page: one shown
 * at a time in the bottom-right corner, each in turn. First ten minutes into
 * a visit, then two hours after the last was closed or used; never while the
 * support card is up (whichever came first stays, the other waits), never in a
 * hidden tab, never where the owner switched the support card off
 * (`?noreferral`). The card itself loads only when shown (components/PromoCard).
 */
import { createSignal } from 'solid-js';
import { readPref, writePref } from './prefs';
import { nextPromo, type Promo } from './promo-pick';

export type { Promo };

const KEY = 'promo';
const LAST = 'promoLast';
const FIRST_MS = 10 * 60_000;
const AGAIN_MS = 2 * 3_600_000;

const [promo, setPromo] = createSignal<Promo | null>(null);
/** The card on screen now: while it is, the support card waits. */
const [promoVisible, setPromoVisible] = createSignal(false);
export { promo, promoVisible, setPromoVisible };

let timer: ReturnType<typeof setTimeout> | undefined;

async function due(): Promise<void> {
  if (document.hidden) {
    document.addEventListener('visibilitychange', () => void due(), { once: true });
    return;
  }
  try {
    const res = await fetch('/api/promos');
    const { promos } = (await res.json()) as { promos?: Promo[] };
    const next = nextPromo(promos ?? [], Number(readPref(LAST)) || 0);
    if (next) return void setPromo(next);
  } catch {
    // Out of reach: asked again at the next turn.
  }
  offer(AGAIN_MS);
}

function offer(ms: number): void {
  clearTimeout(timer);
  if (readPref('referral') === 'off') return;
  const at = Number(readPref(KEY)) || 0;
  timer = setTimeout(() => void due(), Math.max(ms, at + AGAIN_MS - Date.now()));
}

export function startPromos(): void {
  offer(import.meta.env.DEV && new URL(location.href).searchParams.has('promo') ? 500 : FIRST_MS);
}

/** Shown: counted once, and the next visit's turn moves on. */
export function promoSeen(p: Promo): void {
  writePref(LAST, `${p.id}`);
  navigator.sendBeacon?.(`/api/promos/${p.id}/seen`);
}

/** Closed, or its link used: the next in two hours. */
export function closePromo(clicked = false): void {
  const p = promo();
  if (p && clicked) navigator.sendBeacon?.(`/api/promos/${p.id}/click`);
  setPromo(null);
  setPromoVisible(false);
  writePref(KEY, `${Date.now()}`);
  offer(0);
}
