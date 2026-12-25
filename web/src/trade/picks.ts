/**
 * The account each Trade and Positions panel is on, kept in this browser as
 * the accounts are. The two go together: picked in one, the other shows it
 * too, but a Positions panel on every account stays on every one, and where
 * several Trade panels stand each keeps its own.
 *
 * A panel's id is not enough to keep it by. The layout is shared between a
 * person's devices, and a copy from another one brings panels of its own: so
 * the last account picked on each side is kept as well. A phone, which shows
 * one ticket and one list, goes by that alone.
 *
 * Read once a page: another tab's pick never moves a ticket here.
 */
import { createSignal } from 'solid-js';
import { readJson, writePref } from '../lib/prefs';
import { PAPER_ID } from './protocol';

type Side = 'trade' | 'positions';
const LAST_KEY = 'tradePicks';
const keyOf = (panelId: string) => `tradePanel:${panelId}`;
const sideOf = (panelId: string): Side => (panelId.startsWith('positions') ? 'positions' : 'trade');
const lasts = () => (readJson(LAST_KEY) ?? {}) as Partial<Record<Side, string>>;

/** What is picked, for one page; `phone`: whether it is a phone's now. */
export function createPicks(phone: () => boolean) {
  const held = new Map<string, string>();
  const slotOf = (panelId: string) => (phone() ? sideOf(panelId) : panelId);
  const [picks, setPicks] = createSignal(0);

  /** The account picked in a Trade or Positions panel; '' for none, or for all of them. Training's own is no workspace panel's to pick. */
  function pickedAccount(panelId: string): string {
    picks();
    const slot = slotOf(panelId);
    let id = held.get(slot);
    if (id === undefined) {
      const own = (readJson(keyOf(panelId)) as { account?: string } | null)?.account;
      const last = lasts()[sideOf(panelId)];
      id = String((phone() ? (last ?? own) : (own ?? last)) ?? '');
      held.set(slot, id);
    }
    return id === PAPER_ID ? '' : id;
  }

  /**
   * An account picked in a panel, '' for all of them, and shown by the other side's too. `panels`: the ids of those in
   * the layout; `ticket`: whether it may move the ticket, which an account only watched, or a fill looked up, does not.
   */
  function pickAccount(panelId: string, id: string, panels: string[], ticket = true): void {
    const last = lasts();
    const put = (p: string) => (held.set(slotOf(p), id), writePref(keyOf(p), JSON.stringify({ account: id })));
    put(panelId);
    const side = sideOf(panelId);
    last[side] = id;
    const others = panels.filter((p) => sideOf(p) !== side);
    if (side === 'trade') {
      for (const p of others) if (pickedAccount(p)) put(p);
      if (last.positions) last.positions = id;
    } else if (id && ticket && (phone() || others.length < 2)) {
      others.forEach(put);
      last.trade = id;
    }
    writePref(LAST_KEY, JSON.stringify(last));
    setPicks((n) => n + 1);
  }

  return { pickedAccount, pickAccount };
}
