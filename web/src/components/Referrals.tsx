// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * The partners to sign up with through tradoor's referral links: a
 * dialog anyone can open from the top bar or the phone's menu, and the card
 * that offers them once (lib/referral). A link opens the exchange's own page in
 * a new tab, carrying the referral code and nothing about the visitor.
 */
import { createSignal, For, onCleanup, Show, type Component } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import { EXCHANGES, ExchangeLogo } from '../lib/exchanges';
import { Icon } from '../lib/icons';
import { dismissReferralCard } from '../lib/referral';
import { SPONSORS } from '../lib/sponsors';
import { BITGET_JOIN } from '../lib/join';
import { tl, tlf } from '../lib/i18n';
import kofiCup from '../assets/kofi-cup.png';
import { Dialog } from './Dialog';

interface Partner {
  name: string;
  Logo: Component<{ size?: number }>;
  url: string;
  /** What it is, under its name; the exchanges known by name alone have none. */
  offer?: string;
  /** A second line, for the partner the card leads with. */
  more?: string;
  /** Led with, on its own row above the rest. */
  lead?: boolean;
  /** A word on the badge beside its name. */
  badge?: string;
}

/** Nado's mark, from its site, on the black disc every exchange's mark sits on. tradoor does not chart Nado, so it is not among EXCHANGES. */
function NadoLogo(props: { size?: number }) {
  return (
    <svg class="xlogo" width={props.size ?? 14} height={props.size ?? 14} viewBox="0 0 256 256" aria-hidden="true">
      <circle cx="128" cy="128" r="128" fill="#000" />
      <path
        transform="translate(28 28) scale(0.78)"
        fill="#fff"
        d="M94.28 145.77L160.64 219.18L165.81 222H181.58L184.87 218.71V192.35L182.52 186.94L142.29 141.53C132.17 130.23 124.41 119.88 109.58 117.06L111.46 110.7L101.58 111.88L92.63 140.59L94.28 145.76V145.77ZM144.88 65.3L47.94 85.77L42.76 88.83L35 102.71L36.41 107.18L59.23 120.36L64.88 121.07L124.41 108.83C139.24 105.77 152.17 104.13 162.06 92.83L167.23 98.24L171.23 89.07L150.05 66.48L144.88 65.3V65.3ZM189.82 148.82L220.4 54.7V48.59L212.4 34.94L207.7 34L184.87 47.18L181.34 51.65L162.28 109.3C157.58 123.66 152.4 135.65 157.34 150L150.05 151.65L155.93 159.66L186.04 152.83L189.81 148.83Z"
      />
    </svg>
  );
}

const exchangeLogo =
  (id: 'lighter' | 'bybit' | 'okx' | 'bitget' | 'gate' | 'blofin' | 'bingx' | 'bitunix'): Component<{ size?: number }> =>
  (p) => <ExchangeLogo exchange={EXCHANGES[id]} size={p.size} />;

const PARTNERS: readonly Partner[] = [
  { name: 'Bitunix', Logo: exchangeLogo('bitunix'), url: 'https://www.bitunix.com/register?vipCode=tradoor', lead: true },
  { name: 'Bitget', Logo: exchangeLogo('bitget'), url: BITGET_JOIN },
  { name: 'Gate', Logo: exchangeLogo('gate'), url: 'https://www.gate.com/signup?ref=SFNBQMGEFT&invite_uid=63950620' },
  { name: 'BingX', Logo: exchangeLogo('bingx'), url: 'https://bingxdao.com/partner/TRADOOR/' },
  { name: 'BloFin', Logo: exchangeLogo('blofin'), url: 'https://blofin.com/register?referral_code=4CYzt5' },
  {
    name: 'Lighter',
    Logo: exchangeLogo('lighter'),
    url: 'https://app.lighter.xyz/?referral=TRADOOR&source=tradoor',
  },
  {
    name: 'Nado',
    Logo: NadoLogo,
    url: 'https://app.nado.xyz?join=tradoor',
  },
  { name: 'Bybit', Logo: exchangeLogo('bybit'), url: 'https://www.bybit.com/invite?ref=EWPZAPL' },
  { name: 'OKX', Logo: exchangeLogo('okx'), url: 'https://www.okx.com/join/XVG7SEEM' },
];

/** The marks in the ways to give: one stroke, one size, so none outweighs the others. */
const GIFT_MARKS = {
  heart: 'M12 19.5s-7-4.3-7-9.6A3.9 3.9 0 0 1 12 7.6a3.9 3.9 0 0 1 7 2.3c0 5.3-7 9.6-7 9.6z',
  coin: 'M8 6h5.5a2.75 2.75 0 0 1 0 5.5H8zM8 11.5h6.25a3 3 0 0 1 0 6H8zM8 6v11.5M10 4v2M13 4v2M10 17.5v2M13 17.5v2',
} as const;
const GiftMark = (props: { name: keyof typeof GIFT_MARKS }) => (
  <span class="heart" aria-hidden="true">
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
      <path d={GIFT_MARKS[props.name]} />
    </svg>
  </span>
);

/** Where a gift in crypto can go: one address serves the three EVM chains. */
const WALLETS: readonly (readonly [chains: string, takes: string, address: string])[] = [
  ['Ethereum · Arbitrum · BNB Chain', 'USDT · USDC · ETH · BNB', '0xd0A0953a68180A431414bC43232ed71b46d59315'],
  ['Bitcoin', 'BTC', 'bc1q4rzuamflj8nxzn440n2karp029nncj4txfn02z'],
  ['Solana', 'USDT · USDC · SOL', 'CVeHrXfs5KM6bQhQmtMfnmJgssekpYNt2WpTxowbbUbx'],
  ['Tron', 'USDT · TRX', 'TSVsgZxNjoAx8DKhtpQKpfxKKcpRuBhJcr'],
];

/** The ways to give, in the dialog and on the card alike; the card's lines are shorter. */
function Gifts(props: { card?: boolean }) {
  const go = (word: string) => (props.card ? <Icon name="external" size={10} stroke={2} /> : <span class="go">{tl(word)} <Icon name="external" size={11} stroke={2} /></span>);
  return (
    <>
      <a class="ref-sponsor kofi" href="https://ko-fi.com/rsalianto" target="_blank" rel="noopener" onClick={() => props.card && dismissReferralCard()}>
        <span class="heart" aria-hidden="true">
          <img src={kofiCup} alt="" width="16" height="13" />
        </span>
        <span class="who">
          <b>{tl(props.card ? 'Support on Ko-fi' : 'Support tradoor on Ko-fi')}</b>
          <span>{tl(props.card ? 'A one-off tip, for servers, market data and tools' : 'A one-off tip, any amount. It pays for servers, market data, tools and development time.')}</span>
        </span>
        {go('Support')}
      </a>
      <a class="ref-sponsor" href="https://github.com/sponsors/rsalianto" target="_blank" rel="noopener" onClick={() => props.card && dismissReferralCard()}>
        <GiftMark name="heart" />
        <span class="who">
          <b>{tl(props.card ? 'Support on GitHub' : 'Support tradoor on GitHub')}</b>
          <span>
            {tl(props.card ? 'Monthly or one-time, for the same' : 'Monthly or one-time. Free and open source, with nothing behind a paywall. Sponsors help cover servers, tools and development time, and keep tradoor moving.')}
          </span>
        </span>
        {go('Support')}
      </a>
      <Crypto card={props.card} />
    </>
  );
}

/** Send crypto: shut until asked, then each address on one line with its copy button. */
function Crypto(props: { card?: boolean }) {
  const [open, setOpen] = createSignal(false);
  const [copied, setCopied] = createSignal('');
  /** Copied, or where the clipboard is refused, selected for the visitor to copy. */
  const copy = (address: string, code: HTMLElement) =>
    void navigator.clipboard.writeText(address).then(
      () => {
        setCopied(address);
        setTimeout(() => copied() === address && setCopied(''), 1500);
      },
      () => getSelection()?.selectAllChildren(code),
    );
  return (
    <div class="ref-crypto" classList={{ open: open() }}>
      <button class="ref-sponsor crypto" aria-expanded={open()} onClick={() => setOpen(!open())}>
        <GiftMark name="coin" />
        <span class="who">
          <b>{tl('Send crypto')}</b>
          <span>
            {tl(props.card ? 'USDT, USDC or coins, any amount, for the same' : 'USDT, USDC or coins, any amount, on Ethereum, Arbitrum, BNB Chain, Bitcoin, Solana or Tron. It pays for the same as a sponsorship.')}
          </span>
        </span>
        <span class={props.card ? 'chev' : 'go'}>
          {props.card ? '' : tl('Addresses')} <Icon name="chevron" size={11} stroke={2} />
        </span>
      </button>
      <Show when={open()}>
        <div class="ref-wallets">
          <For each={WALLETS}>
            {([chains, takes, address]) => (
              <div class="ref-wallet">
                <span>
                  {chains} <i>{takes}</i>
                </span>
                <button class="tb" aria-label={tl('Copy')} data-tip={tl('Copy')} onClick={(e) => copy(address, e.currentTarget.nextElementSibling as HTMLElement)}>
                  <Show when={copied() === address} fallback={<Icon name="copy" size={15} />}>
                    <Icon name="check" size={15} />
                  </Show>
                </button>
                <code>{address}</code>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

/** The partner exchanges, folded to one that changes every few seconds; a click lists them all. */
function Partners(props: { card?: boolean }) {
  const [open, setOpen] = createSignal(false);
  const [at, setAt] = createSignal(0);
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const t = setInterval(() => !open() && setAt((at() + 1) % PARTNERS.length), 2600);
    onCleanup(() => clearInterval(t));
  }
  const dismiss = () => props.card && dismissReferralCard();
  return (
    <>
      <button class="ref-rotor" classList={{ open: open() }} aria-expanded={open()} onClick={() => setOpen(!open())}>
        <Show when={!open()} fallback={<b class="one">{tl('Partner exchanges')}</b>}>
          <Show when={PARTNERS[at()]} keyed>
            {(p) => (
              <span class="one">
                <Dynamic component={p.Logo} size={22} />
                <b>{p.name}</b>
                {p.badge && <i class="new">{p.badge}</i>}
              </span>
            )}
          </Show>
        </Show>
        <span class="go">
          {open() ? tl('Hide') : tlf('All {0}', PARTNERS.length)} <Icon name="chevron" size={11} stroke={2} />
        </span>
      </button>
      <Show when={open()}>
        <Show
          when={props.card}
          fallback={
            <div class="ref-list">
              <For each={PARTNERS}>
                {(p) => (
                  <a class="ref-row" classList={{ lead: p.lead }} href={p.url} target="_blank" rel="sponsored noopener" onClick={dismissReferralCard}>
                    <Dynamic component={p.Logo} size={28} />
                    <span class="who">
                      <b>
                        {p.name}
                        {p.badge && <i class="new">{p.badge}</i>}
                      </b>
                      {p.offer && <span>{p.offer}</span>}
                      {p.more && <span>{p.more}</span>}
                    </span>
                    <span class="go">
                      {tl('Sign up')} <Icon name="external" size={11} stroke={2} />
                    </span>
                  </a>
                )}
              </For>
            </div>
          }
        >
          <div class="pair">
            <For each={PARTNERS}>
              {(p) => (
                <a href={p.url} target="_blank" rel="sponsored noopener" onClick={dismiss}>
                  <Dynamic component={p.Logo} size={18} />
                  {p.name}
                  <Icon name="external" size={10} stroke={2} />
                </a>
              )}
            </For>
          </div>
        </Show>
      </Show>
    </>
  );
}

export function ReferralDialog(props: { onClose(): void }) {
  return (
    <Dialog class="narrow ref" title={tl('Support Tradoor Terminal')} onClose={() => props.onClose()}>
      <div class="ref-body">
        <Gifts />
        <p class="ref-intro">
          {tl('Sign up through these links and tradoor earns a share, at no extra cost to you — it keeps the charts free. Each exchange adds its new-user rewards.')}
        </p>
        <Partners />
        <Show when={SPONSORS.length > 0}>
          <div class="ref-backers">
            <span>{tl('Supported by')}</span>
            <For each={SPONSORS}>
              {(s) => (
                <a href={s.url} target="_blank" rel="noopener">
                  {s.logo ? <img src={s.logo} alt={s.name} loading="lazy" /> : s.name}
                </a>
              )}
            </For>
          </div>
        </Show>
      </div>
      <footer>
        <span>{tl('Referral links · open in a new tab')}</span>
      </footer>
    </Dialog>
  );
}

export function ReferralCard() {
  return (
    <aside class="ref-card" aria-label={tl('Support Tradoor Terminal')}>
      <header>
        <span class="eyebrow">
          <Icon name="gift" size={12} /> {tl('Support Tradoor Terminal')}
        </span>
        <button class="x" aria-label={tl('Close')} data-tip="Close for now. Connect an exchange to hide it for good" onClick={dismissReferralCard}>
          <Icon name="close" size={10} stroke={2.4} />
        </button>
      </header>
      <p>{tl('tradoor is free and open source, and stays that way thanks to the people who use it.')}</p>
      <Gifts card />
      <p class="or">{tl('Or open an account through our partners: no extra cost, with new-user rewards.')}</p>
      <Partners card />
      <footer>
        {/* Nothing pops up once an exchange is connected (`liveAccount`): said, with the way there. */}
        <button class="stop" onClick={() => (dismissReferralCard(), void import('../trade/AccountSwitcher').then((m) => m.manageAccounts(true)))}>
          {tl('Connect an exchange to hide this')}
        </button>
        <button class="later" onClick={dismissReferralCard}>
          {tl('Maybe later')}
        </button>
      </footer>
    </aside>
  );
}
