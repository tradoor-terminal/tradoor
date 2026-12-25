/**
 * The account menu: each account under its exchange, with the exchange's own mark. The Trade and Positions panels
 * pick theirs from it, and a basket's leg the one it trades on.
 */
import { createSignal, For, type JSX, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import { setOverlay, setSettingsSection } from '../app/ui';
import { useDismiss } from '../lib/dismiss';
import { tl } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { session } from '../lib/owner';
import { askAddAccount, isRead, trade, whyUnread } from './client';
import { fromRight } from './dialog-fit';
import { usd } from './format';
import { netName, VENUE_LIST, VENUE_NAME, type AccountRef } from './protocol';
import { VenueLogo } from './venue-logo';

/** The menu's width at most, as trade.css has it. */
const MENU = 300;

/** Settings, open on the trading accounts — or on the account, to sign in first. */
export const manageAccounts = (signIn = false, add = false) => {
  if (add && !signIn) askAddAccount(true);
  setSettingsSection(signIn ? 'account' : 'trading');
  setOverlay({ kind: 'settings' });
};

/** The account a ticket trades with: its exchange's mark and its name, and a list of them all by exchange.
 *  `all`: "All accounts" first in the list, and the button says so while none is picked (Positions).
 *  `among`: these alone, with no way to Settings under them (a basket's leg, on an account that trades). */
export function AccountSwitcher(props: { value: AccountRef | undefined; onPick(id: string): void; all?: boolean; tip?: string; among?: AccountRef[] }) {
  // Where the menu opens: under the button, or over it where the page has more room there, its right edge on the
  // button's while all of it fits. Out of the panel (a portal), as the toolbar clips what goes below it and the
  // menu was cut away.
  const [open, setOpen] = createSignal<JSX.CSSProperties | null>(null);
  useDismiss(open, () => setOpen(null));
  const toggle = (b: HTMLElement) => {
    const r = b.getBoundingClientRect();
    const [under, over] = [innerHeight - r.bottom - 12, r.top - 12];
    const place = under >= 260 || under >= over ? { top: `${r.bottom + 4}px`, 'max-height': `${under}px` } : { bottom: `${innerHeight - r.top + 4}px`, 'max-height': `${over}px` };
    setOpen(open() ? null : { ...place, right: `${fromRight(r.right, innerWidth, MENU)}px` });
  };
  // Training's account is training's alone: never offered in the workspace.
  const listed = () => props.among ?? trade.accounts().filter((a) => a.venue !== 'paper');
  const venues = () => VENUE_LIST.filter((v) => listed().some((a) => a.venue === v));
  return (
    <span class="om-switch">
      <button class="om-switch-btn" aria-haspopup="listbox" aria-expanded={!!open()} data-tip={props.tip ?? 'Which account this ticket trades with'} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => toggle(e.currentTarget)}>
        <Show when={props.value} fallback={<span class="om-switch-name">{tl('All accounts')}</span>}>
          {(a) => (
            <>
              <VenueLogo venue={a().venue} size={15} />
              <span class="om-switch-name">{a().label}</span>
              <Show when={a().network === 'testnet'}>
                <span class="om-testnet">{netName(a().venue, a().network)}</span>
              </Show>
            </>
          )}
        </Show>
        <Icon name="chevron" size={10} />
      </button>
      <Show when={open()}>
        {(at) => (
          <Portal>
            <div class="menu om-switch-menu" role="listbox" style={{ position: 'fixed', 'overflow-y': 'auto', ...at() }} onPointerDown={(e) => e.stopPropagation()}>
              <Show when={props.all}>
                <button role="option" aria-selected={!props.value} classList={{ cur: !props.value }} onClick={() => (props.onPick(''), setOpen(null))}>
                  {tl('All accounts')}
                </button>
              </Show>
              <For each={venues()}>
                {(v) => (
                  <div class="om-switch-group">
                    <div class="cap">
                      <VenueLogo venue={v} size={12} />
                      <span>{VENUE_NAME[v]}</span>
                    </div>
                    <For each={listed().filter((a) => a.venue === v)}>
                      {(a) => (
                        <button role="option" aria-selected={props.value?.id === a.id} classList={{ cur: props.value?.id === a.id }} onClick={() => (props.onPick(a.id), setOpen(null))}>
                          <span class="grow">{a.label}</span>
                          <span class="dim num">{isRead(a.id) ? usd(trade.states()[a.id]!.value) : whyUnread(a.id) ? tl('not loaded') : a.mode === 'watch' ? tl('watch') : '…'}</span>
                        </button>
                      )}
                    </For>
                  </div>
                )}
              </For>
              <Show when={!props.among}>
                <hr />
                <button onClick={() => (setOpen(null), manageAccounts(!(session() || import.meta.env.DEV), true))}>+ {tl('Add account')}</button>
                <button onClick={() => (setOpen(null), manageAccounts())}>{tl('Manage accounts…')}</button>
              </Show>
            </div>
          </Portal>
        )}
      </Show>
    </span>
  );
}
