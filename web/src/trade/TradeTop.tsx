/**
 * The order system's buttons in the top bar, there while a Trade panel is open
 * (loaded then, not at start): amounts hidden or shown, and the circuit
 * breaker, which cancels one account's orders and closes all its positions at
 * the market after one confirm. The breaker can be turned off in Settings ›
 * Trading › Closing.
 */
import { createMemo, createSignal, For, Show } from 'solid-js';
import { Icon } from '../lib/icons';
import { useDismiss } from '../lib/dismiss';
import { toast } from '../lib/toasts';
import { tl, tlf } from '../lib/i18n';
import { doc } from '../workspace/store';
import { chartPrefs, closePrefs, flatten, openAccounts, pickedAccount, setChartPrefs, trade } from './client';
import { netName, VENUE_NAME } from './protocol';
import './trade.css';

export default function TradeTop() {
  openAccounts();
  const [open, setOpen] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  useDismiss(open, () => setOpen(false));
  const trading = createMemo(() => trade.accounts().filter((a) => a.mode === 'trade'));
  // The account the first Trade panel trades with, first in the list.
  const panelAccount = () => {
    const panel = Object.values(doc.panels).find((p) => p.type === 'trade');
    return panel ? pickedAccount(panel.id) : '';
  };
  const [chosen, setChosen] = createSignal('');
  const account = () => trading().find((a) => a.id === chosen()) ?? trading().find((a) => a.id === panelAccount()) ?? trading()[0];
  const held = (id: string) => (trade.states()[id]?.positions ?? []).filter((p) => p.size !== 0).length;
  const orders = (id: string) => (trade.states()[id]?.orders ?? []).length;

  const trip = async () => {
    const a = account();
    if (!a) return;
    setBusy(true);
    const no = await flatten(a.id, null);
    setBusy(false);
    setOpen(false);
    toast(no ? { tone: 'warn', title: tl('Circuit breaker: not all closed'), body: no } : { tone: 'info', title: tl('Circuit breaker'), body: tlf('{0}: every order cancelled, every position closed', a.label) }, no ? 12_000 : 6_000);
  };

  return (
    <>
      <button class="item icon om-eye" classList={{ hiding: chartPrefs().hide }} aria-pressed={chartPrefs().hide} data-tip={chartPrefs().hide ? 'Show amounts: balances, sizes and P&L' : 'Hide amounts as ★★★ on the chart and in the Trade and Positions panels: for a stream or a screenshot'} onClick={() => setChartPrefs({ hide: !chartPrefs().hide })}>
        <Icon name={chartPrefs().hide ? 'eyeOff' : 'eye'} size={13} />
      </button>
      <Show when={closePrefs().breaker && trading().length}>
        <span class="layout-at end">
          <button class="item om-breaker" classList={{ on: open() }} data-tip="Circuit breaker: cancel one account's orders and close all its positions at the market" onPointerDown={(e) => e.stopPropagation()} onClick={() => setOpen(!open())}>
            <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
              <path d="M12 3v8M6.3 6.3a8 8 0 1 0 11.4 0" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" />
            </svg>
            <span>{tl('Breaker')}</span>
          </button>
          <Show when={open()}>
            <div class="menu om-breaker-menu" onPointerDown={(e) => e.stopPropagation()}>
              <div class="cap">{tl('Close everything on')}</div>
              <For each={trading()}>
                {(a) => (
                  <button classList={{ cur: account()?.id === a.id }} onClick={() => setChosen(a.id)}>
                    <span class="grow">
                      {a.label} <span class="dim">· {VENUE_NAME[a.venue]}{a.network === 'testnet' ? ` ${netName(a.venue, a.network).toLowerCase()}` : ''}</span>
                    </span>
                    <span class="dim num">{tlf('{0} pos · {1} orders', held(a.id), orders(a.id))}</span>
                  </button>
                )}
              </For>
              <hr />
              <button class="om-breaker-go" disabled={busy() || !account() || (!held(account()!.id) && !orders(account()!.id))} onClick={() => void trip()}>
                {busy() ? tl('Closing…') : account() && (held(account()!.id) || orders(account()!.id)) ? tlf('Close {0} positions, cancel {1} orders', held(account()!.id), orders(account()!.id)) : tl('Nothing open')}
              </button>
            </div>
          </Show>
        </span>
      </Show>
    </>
  );
}
