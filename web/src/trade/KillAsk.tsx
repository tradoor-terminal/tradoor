/**
 * The kill switch asked in a popup: what it does and to which accounts, each with what it holds. In the toolbar
 * itself the question ran past the panel's edge, its No out of reach.
 */
import { createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import { tl } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { isRead, trade } from './client';
import { VENUE_NAME, type AccountRef } from './protocol';
import { VenueLogo } from './venue-logo';

/** Deaf this long after it opens, in ms: a double tap on the button that opened it is not a yes. */
const DEAF = 500;

/** `one`: a single account's alone; without it `accounts` are all that trade. */
export function KillAsk(props: { accounts: AccountRef[]; one: boolean; busy: boolean; onYes(): void; onNo(): void }) {
  const [deaf, setDeaf] = createSignal(true);
  const no = () => !props.busy && props.onNo();
  onMount(() => {
    const t = setTimeout(() => setDeaf(false), DEAF);
    const key = (e: KeyboardEvent) => e.key === 'Escape' && no();
    addEventListener('keydown', key);
    onCleanup(() => (clearTimeout(t), removeEventListener('keydown', key)));
  });
  const held = (a: AccountRef) => {
    const s = trade.states()[a.id];
    return `${tl('Positions')} ${s?.positions.length ?? 0} · ${tl('Orders')} ${s?.orders.length ?? 0}`;
  };
  return (
    <Portal>
      <div class="backdrop om-killback" onPointerDown={() => !deaf() && no()}>
        <div class="dialog om-killask" role="alertdialog" aria-modal="true" aria-label={tl('Kill switch')} onPointerDown={(e) => e.stopPropagation()}>
          <div class="om-killask-h">
            <Icon name="warn" size={22} />
            <b>{tl('Kill switch')}</b>
          </div>
          <p>{tl(props.one ? "Cancel this account's orders and close its positions at the market" : 'Cancel every order and close every position, in every account that trades')}</p>
          <ul>
            <For each={props.accounts}>
              {(a) => (
                <li>
                  <VenueLogo venue={a.venue} size={16} />
                  <span class="who">
                    {VENUE_NAME[a.venue]} · {a.label}
                  </span>
                  <span class="num dim">
                    <Show when={isRead(a.id)} fallback={tl('Reading…')}>
                      {held(a)}
                    </Show>
                  </span>
                </li>
              )}
            </For>
          </ul>
          <div class="om-killask-acts">
            <button class="dbtn" disabled={props.busy} onClick={no}>
              <span>{tl('No')}</span>
            </button>
            <button class="dbtn om-killask-yes" disabled={props.busy || deaf()} onClick={() => props.onYes()}>
              <span>{tl('Kill switch')}</span>
            </button>
          </div>
        </div>
      </div>
    </Portal>
  );
}
