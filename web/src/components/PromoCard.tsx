// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * A sponsor's card in the bottom-right corner (lib/promo): picture, title, a
 * few lines of its caption and one button; the picture opens the link too. It
 * can be closed after the seconds its owner set (five unless told), a ring
 * round the close button counting them down. On a phone it is a strip
 * above the bottom bar that opens to the whole card when tapped.
 */
import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import { Icon } from '../lib/icons';
import { tl } from '../lib/i18n';
import { closePromo, promoSeen, setPromoVisible, type Promo } from '../lib/promo';
import { caption } from '../lib/promo-pick';

const WAIT_S = 5;

export function PromoCard(props: { promo: Promo }) {
  const wait = Math.max(0, props.promo.closeAfter ?? WAIT_S);
  const [canClose, setCanClose] = createSignal(wait === 0);
  const [more, setMore] = createSignal(false);
  const [open, setOpen] = createSignal(false);
  /** The picture's width over its height, known once it loads: the card takes its shape. */
  const [ratio, setRatio] = createSignal(1);
  const text = () => caption(props.promo.body);
  onMount(() => {
    setPromoVisible(true);
    promoSeen(props.promo);
    const t = setTimeout(() => setCanClose(true), wait * 1000);
    onCleanup(() => clearTimeout(t));
  });
  onCleanup(() => setPromoVisible(false));
  return (
    <aside class="promo-card" classList={{ open: open() }} style={{ '--ar': ratio() }} aria-label={`${tl('Sponsored')}: ${props.promo.sponsor}`}>
      <header>
        <span class="eyebrow">
          {tl('Sponsored')} · {props.promo.sponsor}
        </span>
        <button class="x" classList={{ wait: !canClose() }} disabled={!canClose()} aria-label={tl('Close')} data-tip="Close for now. Connect an exchange to hide it for good" onClick={() => closePromo()}>
          <Show when={!canClose()}>
            <svg class="ring" viewBox="0 0 20 20" aria-hidden="true" style={{ 'animation-duration': `${wait}s` }}>
              <circle cx="10" cy="10" r="8.5" />
            </svg>
          </Show>
          <Icon name="close" size={10} stroke={2.4} />
        </button>
      </header>
      {/* On a phone the strip opens to the whole card. */}
      <div class="body" onClick={() => setOpen(true)}>
        <Show when={props.promo.image}>{(src) => (
            <a class="pic" href={props.promo.link} target="_blank" rel="sponsored noopener" tabIndex={-1} onClick={(e) => (e.stopPropagation(), closePromo(true))}>
              <img src={src()} alt="" decoding="async" onLoad={(e) => e.currentTarget.naturalHeight && setRatio(e.currentTarget.naturalWidth / e.currentTarget.naturalHeight)} />
            </a>
          )}</Show>
        <div class="words">
          <b class="title">{props.promo.title}</b>
          <Show when={text()}>
            <p classList={{ more: more() }}>{text()}</p>
            <button class="toggle" onClick={(e) => (e.stopPropagation(), setMore(!more()))}>
              {more() ? tl('Less') : tl('More')}
            </button>
          </Show>
        </div>
      </div>
      <a class="go" href={props.promo.link} target="_blank" rel="sponsored noopener" onClick={() => closePromo(true)}>
        {props.promo.cta || props.promo.sponsor}
        <Icon name="external" size={11} />
      </a>
      {/* Nothing pops up once an exchange is connected (`liveAccount`): said, with the way there. */}
      <button class="stop" onClick={() => (closePromo(), void import('../trade/AccountSwitcher').then((m) => m.manageAccounts(true)))}>
        {tl('Connect an exchange to hide this')}
      </button>
    </aside>
  );
}
