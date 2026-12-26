/**
 * Every trading account in this browser, and how to add one: on Hyperliquid or
 * Lighter, by the owner's wallet approving a key made here, by pasting a key
 * made on the exchange, or by watching an address. And how the keys are kept:
 * a passphrase on top of this device's own encryption, a lock after a while
 * without an order, and a way to remove every key at once.
 */
import { createEffect, createSignal, For, type JSX, Show } from 'solid-js';
import { addWatch, clearPassphrase, connectApiKey, connectBitgetOauth, connectBybitOauth, connectHyperliquid, connectLighter, importKey, isRead, KEY_DAYS, lock, makeKeyPair, remove, removeAll, rename, setGuards, setPassphrase, trade, unlock } from './client';
import { walletChoices, type WalletChoice } from './wallet';
import { bitgetConsent, bitgetOauthOpen } from './bitget-oauth';
import { consent, oauthSetup } from './bybit-oauth';
import { short } from './format';
import { EXCHANGES, ExchangeLogo } from '../lib/exchanges';
import { VenueLogo } from './venue-logo';
import { API } from './hyperliquid';
import { addable, netName, TRIED_VENUES, VENUE_INFO, VENUE_LIST, VENUE_NAME, type AccountRef, type Network, type Venue } from './protocol';
import { LIGHTER, TRADOOR_KEY_INDEX } from './venues/lighter';
import { tl, tlf, tlx } from '../lib/i18n';
import { everyExchange, trying } from './present';
import { closeOverlay, setJournalOpen, setTrainingOpen } from '../app/ui';
import { Icon } from '../lib/icons';
import { Group, Line } from './rows';

const isAddress = (v: string) => /^0x[0-9a-fA-F]{40}$/.test(v.trim());

/** A translated sentence with elements in it, written {0}, {1}… in the catalog. */
const rich = (s: string, ...parts: JSX.Element[]) => tl(s).split(/(\{\d\})/).map((p) => (/^\{\d\}$/.test(p) ? parts[+p[1]!] : p));

/** Wallet apps with a browser of their own, and the link that opens a page in it. */
const WALLET_APPS: { name: string; link: (hostPath: string) => string }[] = [
  { name: 'MetaMask', link: (p) => `https://metamask.app.link/dapp/${p}` },
  { name: 'Coinbase Wallet', link: (p) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(`https://${p}`)}` },
  { name: 'Trust Wallet', link: (p) => `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(`https://${p}`)}` },
];

export function AccountsView(props: { onPick?: (id: string) => void }) {
  return (
    <div class="om-connect">
      <Show when={trade.accounts().length}>
        <h3>{tl('Accounts')}</h3>
        <div class="om-accounts">
          <For each={trade.accounts()}>{(a) => <AccountRow a={a} onPick={props.onPick} />}</For>
        </div>
      </Show>
      <AddAccount />
      <Vault />
      <GuardsBox />
    </div>
  );
}

/** Training, offered beside adding an account: the same order system on paper money, to learn it before real money. */
export function TryTraining() {
  return (
    <button class="dbtn om-try" data-tip="The same order system on paper money at live Binance prices: nothing at risk" onClick={() => (closeOverlay(), setJournalOpen(false), setTrainingOpen(true))}>
      <Icon name="indicators" size={13} />
      <span>{tl('Try it in Training')}</span>
    </button>
  );
}

export function AccountRow(props: { a: AccountRef; onPick?: (id: string) => void }) {
  const a = () => props.a;
  const [editing, setEditing] = createSignal(false);
  const [sure, setSure] = createSignal(false);
  const state = () => trade.states()[a().id];
  const expires = () => (a().validUntil ? new Date(a().validUntil).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  return (
    <div class="om-acc">
      <span class="om-acc-logo">
        <VenueLogo venue={a().venue} size={28} />
      </span>
      <div class="om-acc-main">
        <div class="om-acc-top">
          <Show
            when={editing()}
            fallback={
              <button class="om-acc-name" data-tip="Trade with this account" onClick={() => props.onPick?.(a().id)}>
                {a().label}
              </button>
            }
          >
            <input class="om-input" value={a().label} maxlength="40" onKeyDown={(e) => e.key === 'Enter' && (rename(a().id, e.currentTarget.value), setEditing(false))} onBlur={(e) => (rename(a().id, e.currentTarget.value), setEditing(false))} ref={(el) => setTimeout(() => el.focus())} />
          </Show>
          {a().network === 'testnet' ? <span class="om-testnet">{netName(a().venue, a().network)}</span> : <span class="om-livetag">{tl('Live')}</span>}
          <Show when={a().mode === 'watch'}>
            <span class="badge">{tl('watch')}</span>
          </Show>
        </div>
        <div class="om-acc-sub">
          <span>{VENUE_NAME[a().venue]}</span>
          <Show when={VENUE_INFO[a().venue].connect === 'wallet'}>
            <span class="num">
              {short(a().owner)}
              {a().accountIndex ? ` #${a().accountIndex}` : ''}
            </span>
          </Show>
          <Show when={a().mode === 'watch' || a().venue === 'lighter' || expires()}>
            <span>{a().mode === 'watch' ? tl('watch only') : a().venue === 'lighter' ? tlf('API key {0}', a().apiKeyIndex) : tlf('key until {0}', expires())}</span>
          </Show>
        </div>
      </div>
      <span class="om-acc-val num">{isRead(a().id) ? `$${state()!.value.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : '—'}</span>
      <div class="om-acc-acts">
        <Show
          when={sure()}
          fallback={
            <>
              <button class="tb" onClick={() => setEditing(true)}>
                <span>{tl('Rename')}</span>
              </button>
              <button class="tb" data-tip="Remove the account and its key from this browser" onClick={() => setSure(true)}>
                <span>{tl('Remove')}</span>
              </button>
            </>
          }
        >
          <button class="tb om-kill on" onClick={() => remove(a().id)}>
            <span>{tl(a().mode === 'trade' ? 'Remove it and its key?' : 'Remove it?')}</span>
          </button>
          <button class="tb" onClick={() => setSure(false)}>
            <span>{tl('No')}</span>
          </button>
        </Show>
      </div>
    </div>
  );
}

/** Live or its test network, for an exchange that has both open. */
function NetworkPick(props: { venue: Venue; network: Network; onPick: (n: Network) => void }) {
  return (
    <Show when={VENUE_INFO[props.venue].networks.length > 1}>
      <div class="om-seg" role="radiogroup" aria-label={tl('Network')}>
        <For each={VENUE_INFO[props.venue].networks}>
          {(n) => (
            <button role="radio" aria-checked={props.network === n} classList={{ on: props.network === n }} onClick={() => props.onPick(n)}>
              <span>{n === 'testnet' ? tl(VENUE_INFO[props.venue].test) : tl('Live')}</span>
            </button>
          )}
        </For>
      </div>
    </Show>
  );
}

const NetworkNote = (props: { venue: Venue; network: Network }) => <p class="om-testnote">{props.network === 'testnet' ? tlf('{0}: test money, nothing real.', tl(VENUE_INFO[props.venue].test)) : tl('Live: real money and real orders.')}</p>;

/** Adding an account: on one exchange when `venue` is given (Settings' second step), else with a choice of both. */
/** The network the form will add to, told to Settings' heading: real money (live) or a test one, by its name. */
export type NetTag = { live: boolean; name: string };

/** onDone: called once an account is added, so the page can go back to the list. */
export function AddAccount(props: { venue?: Venue; onNetwork?: (n: NetTag) => void; onDone?: () => void } = {}) {
  const [venue, setVenue] = createSignal<Venue>(props.venue ?? addable(everyExchange(), trying())[0] ?? 'bitget');
  const [network, setNetwork] = createSignal<Network>(VENUE_INFO[venue()].networks[0] ?? 'testnet');
  const [label, setLabel] = createSignal('');
  const [days, setDays] = createSignal(30);
  const [keyIndex, setKeyIndex] = createSignal(TRADOOR_KEY_INDEX);
  const [accountIndex, setAccountIndex] = createSignal('');
  const [owner, setOwner] = createSignal('');
  const [key, setKey] = createSignal('');
  const [watched, setWatched] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [done, setDone] = createSignal('');
  /** The wallets found, once "Connect a wallet" asks; null before. */
  const [choices, setChoices] = createSignal<WalletChoice[] | null>(null);
  /** A phone with no wallet in its browser: the wallet apps that open this page in theirs. */
  const [noWallet, setNoWallet] = createSignal(false);
  const name = () => label().trim() || `${VENUE_NAME[venue()]} ${trade.accounts().filter((a) => a.venue === venue()).length + 1}`;
  const idx = () => (Number(accountIndex()) > 0 ? Number(accountIndex()) : undefined);
  const run = async (f: () => Promise<string | null>, ok: string) => {
    setBusy(true);
    setError('');
    setDone('');
    const no = await f();
    setBusy(false);
    if (no) setError(no);
    else (setDone(ok), setKey(''), setLabel(''), props.onDone?.());
  };
  const app = () => (venue() === 'hyperliquid' ? API[network()].app : LIGHTER[network()].app);
  createEffect(() => VENUE_INFO[venue()].connect === 'wallet' && props.onNetwork?.({ live: network() !== 'testnet', name: network() === 'testnet' ? tl(VENUE_INFO[venue()].test) : tl('Live') }));
  return (
    <section class="om-add">
      <Show when={!props.venue}>
        <h3>{tl('Add an account')}</h3>
      </Show>
      <Show when={!props.venue}>
        <div class="om-seg" role="radiogroup" aria-label={tl('Exchange')}>
          <For each={addable(everyExchange(), trying())}>
            {(v) => (
              <button classList={{ on: venue() === v }} onClick={() => (setVenue(v), setNetwork(VENUE_INFO[v].networks[0] ?? 'testnet'))}>
                {VENUE_NAME[v]}
              </button>
            )}
          </For>
        </div>
      </Show>
      {/* One being tried out has no guide yet. */}
      <Show when={!TRIED_VENUES.includes(venue())}>
        <a class="om-guide" href={`/doc.html#${venue()}`} target="_blank" rel="noopener">
          <span>{tlf('The full guide to connecting {0}', VENUE_NAME[venue()])}</span>
          <span aria-hidden="true">↗</span>
        </a>
      </Show>
      <Show when={VENUE_INFO[venue()].connect === 'wallet'} fallback={<ApiKeyAccount venue={venue()} onNetwork={props.onNetwork} onDone={props.onDone} />}>
      <NetworkPick venue={venue()} network={network()} onPick={setNetwork} />
      <Show when={!props.onNetwork}>
        <NetworkNote venue={venue()} network={network()} />
      </Show>
      <label class="om-field">
        <span>{tl('Name')}</span>
        <input class="om-input" placeholder={name()} maxlength="40" value={label()} onInput={(e) => setLabel(e.currentTarget.value)} />
      </label>
      <Show when={venue() === 'lighter'}>
        <label class="om-field" data-tip="The API key's place on the account, 4 to 254. tradoor takes its own so it replaces no other app's key">
          <span>{tl('Key index')}</span>
          <input class="om-input num" type="number" min="4" max="254" value={keyIndex()} onInput={(e) => setKeyIndex(Math.min(254, Math.max(4, Number(e.currentTarget.value) || TRADOOR_KEY_INDEX)))} />
        </label>
        <label class="om-field" data-tip="Blank for the main account; a sub-account's index for that one">
          <span>{tl('Account #')}</span>
          <input class="om-input num" inputmode="numeric" placeholder={tl('main account')} value={accountIndex()} onInput={(e) => setAccountIndex(e.currentTarget.value)} />
        </label>
      </Show>
      <div class="om-row">
        <button
          class="om-primary"
          disabled={busy()}
          onClick={async () => {
            setError('');
            const found = await walletChoices();
            if (!found.length) {
              // A phone's browser has no wallet: the wallet app's own browser does, opened here.
              if (matchMedia('(pointer: coarse)').matches) return setNoWallet(true);
              return setError('No browser wallet found: install MetaMask, Phantom or Rabby, or paste a key below');
            }
            setChoices(found);
          }}
        >
          {tl('Connect a wallet')}
        </button>
        <Show when={venue() === 'hyperliquid'}>
          <select data-tip="How long the trading key is approved for; connect again to renew it" value={days()} onChange={(e) => setDays(Number(e.currentTarget.value))}>
            <For each={KEY_DAYS}>{(d) => <option value={d}>{tlf('{0} days', d)}</option>}</For>
          </select>
        </Show>
      </div>
      <Show when={noWallet()}>
        <div class="om-wallets" role="list" aria-label={tl('Open in a wallet app')}>
          <span class="dim">{tl("This browser has no wallet. Open tradoor in your wallet app's browser, then connect there:")}</span>
          <For each={WALLET_APPS}>
            {(w) => (
              <a class="om-wallet" href={w.link(location.host + location.pathname)} rel="noopener">
                <span>{w.name}</span>
              </a>
            )}
          </For>
          <button class="tb" onClick={() => setNoWallet(false)}>
            <span>{tl('Cancel')}</span>
          </button>
        </div>
      </Show>
      <Show when={choices()}>
        {(list) => (
          <div class="om-wallets" role="list" aria-label={tl('Wallets in this browser')}>
            <span class="dim">{tl('Which wallet?')}</span>
            <For each={list()}>
              {(w) => (
                <button
                  class="om-wallet"
                  disabled={busy()}
                  onClick={() => {
                    setChoices(null);
                    void run(() => (venue() === 'hyperliquid' ? connectHyperliquid(network(), days(), name(), w.id) : connectLighter(network(), name(), keyIndex(), idx(), w.id)), tlf('Connected with {0}', w.name));
                  }}
                >
                  <Show when={w.icon} fallback={<span class="om-wallet-blank" />}>
                    <img src={w.icon} alt="" width="20" height="20" />
                  </Show>
                  {w.name}
                </button>
              )}
            </For>
            <button class="tb" onClick={() => setChoices(null)}>
              {tl('Cancel')}
            </button>
          </div>
        )}
      </Show>
      <p class="dim om-note">
        {venue() === 'hyperliquid'
          ? tl('Your wallet signs once to approve a key made here: it places and cancels orders, it cannot withdraw. Nothing is moved.')
          : tl("Your wallet signs once to register an API key made here. Lighter lets an API key withdraw only back to your own address, and tradoor's signer cannot sign a withdrawal or transfer at all. Nothing is moved.")}
      </p>
      <details>
        <summary>{tlf('Paste a key made on {0}', VENUE_NAME[venue()])}</summary>
        <p class="dim om-note">
          {rich(
            "From {0}: your account's address and the {1}.",
            <a href={`${app()}${venue() === 'hyperliquid' ? '/API' : '/apikeys'}`} target="_blank" rel="noopener">
              {tlf("{0}'s API page", VENUE_NAME[venue()])}
            </a>,
            tl(venue() === 'hyperliquid' ? "API wallet's private key" : "API key's private key, at the key index above"),
          )}
        </p>
        <input class="om-input num" placeholder={tl('Account address, 0x…')} value={owner()} onInput={(e) => setOwner(e.currentTarget.value)} />
        <input class="om-input num" type="password" autocomplete="off" placeholder={tl('Private key')} value={key()} onInput={(e) => setKey(e.currentTarget.value)} />
        <button class="dbtn" disabled={busy() || !isAddress(owner()) || key().length < 64} onClick={() => void run(() => importKey({ venue: venue(), network: network(), owner: owner(), label: name(), key: key(), accountIndex: idx(), apiKeyIndex: keyIndex() }), 'Key connected')}>
          {tl('Connect the key')}
        </button>
      </details>
      <details>
        <summary>{tl('Watch an address')}</summary>
        <p class="dim om-note">{tlf('Its positions and fills, read only{0}.', tl(venue() === 'lighter' ? ' (Lighter shows orders to a key only)' : ', and its orders'))}</p>
        <input class="om-input num" placeholder={tl('Address, 0x…')} value={watched()} onInput={(e) => setWatched(e.currentTarget.value)} />
        <button class="dbtn" disabled={busy() || !isAddress(watched())} onClick={() => void run(() => addWatch({ venue: venue(), network: network(), owner: watched(), label: name(), accountIndex: idx() }), 'Watching')}>
          {tl('Watch')}
        </button>
      </details>
      <Show when={error()}>
        <p class="warn om-note">▲ {tl(error())}</p>
      </Show>
      <Show when={done()}>
        <p class="dim om-note">✓ {done()}</p>
      </Show>
      </Show>
    </section>
  );
}

/** Where each API-key exchange makes its keys, and what the key must be allowed. */
const KEY_PAGE: Partial<Record<Venue, { url: string; /** Said where there are no steps. */ needs?: string; steps?: string[]; /** What to know of the key besides. */ note?: string }>> = {
  bitget: {
    url: 'https://www.bitget.com/account/newapi',
    needs: 'Make it on a unified trading account (UTA), with Futures orders, holdings and UTA management read-write (and Spot trade, to trade spot), and withdrawals off.',
    steps: [
      'Your Bitget account must be a unified trading account (UTA). Upgrade a classic one on Bitget first.',
      'Click Create API key and choose the system-generated key.',
      'Give it a note and a passphrase. Keep the passphrase: Bitget cannot show it again.',
      'Permissions: read-write. Tick Futures orders, Futures holdings and UTA management, and Spot trade if you trade spot.',
      'Leave Withdrawals off. tradoor never needs it.',
      'Confirm with your 2FA code, then copy the API key, secret key and passphrase into the fields below. The secret is shown only once.',
    ],
  },
  binance: {
    url: 'https://www.binance.com/en/my/settings/api-management',
    steps: [
      'Open your Futures account on Binance first: a key made before it cannot trade futures.',
      'Press Make a key pair below and copy the public key.',
      'On Binance, choose Create API, then Self-generated, and paste the public key there.',
      'Edit its restrictions: tick Enable Futures, and Enable Spot & Margin Trading if you trade spot. Then save.',
      'Leave Enable Withdrawals off. tradoor never needs it.',
      'Copy the API key Binance shows into the field below. The private half is in this browser already.',
    ],
    note: 'A system-generated key and its secret work too, but Binance lets one trade only when it is bound to IP addresses you choose.',
  },
  bybit: {
    url: 'https://www.bybit.com/app/user/api-management',
    steps: [
      'Your Bybit account must be a unified trading account (UTA). Upgrade a classic one on Bybit first.',
      'Click Create New Key and choose System-generated API Keys. Do not pick a third-party application: tradoor is not on that list.',
      'Permissions: read-write. Under Unified Trading, tick Orders and Positions, and Spot trade if you trade spot.',
      'Leave Withdrawal off. tradoor never needs it, and refuses a key that has it.',
      'Confirm with your 2FA code, then copy the API key and its secret into the fields below. The secret is shown only once.',
    ],
    note: 'Bound to no IP address, the key lasts 90 days. Renew it on Bybit before then and it keeps working here.',
  },
  okx: {
    url: 'https://www.okx.com/account/my-api',
    steps: [
      'To trade perpetuals, your OKX account must be in Futures mode or above, not Spot mode. Change it under Account mode, in the menu of OKX’s trading page.',
      'Click Create API key. For its purpose, keep API trading.',
      'Give it a name and a passphrase. Keep the passphrase: OKX cannot show it again.',
      'Permissions: Read and Trade. Leave Withdraw off: tradoor never needs it, and refuses a key that has it.',
      'Confirm with your 2FA code, then copy the API key, secret key and passphrase into the fields below. The secret is shown only once.',
    ],
    note: 'Bound to no IP address, OKX removes the key after 14 days without use.',
  },
  bingx: {
    url: 'https://bingx.com/en/accounts/api',
    steps: [
      'If you have never traded Perpetual Futures on BingX, open it there first and accept its terms.',
      'Click Create API and give the key a name.',
      'A new key can only read. Edit it: tick Perpetual Futures Trading, and Spot Trading if you trade spot. Then save.',
      'Leave withdrawals and transfers off. tradoor never needs them, and refuses a key that can withdraw.',
      'Leave its IP addresses empty: requests pass through tradoor’s server, so a key bound to your own address would be refused.',
      'Copy the API key and its secret into the fields below. The secret is shown only once.',
    ],
    note: 'Bound to no IP address, BingX deletes the key after 14 days without use.',
  },
  bitunix: {
    url: 'https://www.bitunix.com/account/api-management',
    steps: [
      'Verify your identity on Bitunix first: its API is for verified accounts only.',
      'Click Create API and give the key a name.',
      'For its purpose choose Trading API, and for its permission Trade.',
      'Leave its IP addresses empty: requests pass through tradoor’s server, so a key bound to your own address would be refused.',
      'Confirm with the code Bitunix sends you, then copy the API key and its secret into the fields below.',
    ],
    note: 'Perpetuals only: Bitunix’s spot API lacks what tradoor needs. It takes no stop that opens a position either; stops that close one work.',
  },
  gate: { url: 'https://www.gate.com/myaccount/apikeys', needs: 'Give it Perpetual Futures read and trade (and Spot read and trade, to trade spot), and nothing for withdrawals.' },
};

/** An account added with an exchange's own API key, its secret and (Bitget's, OKX's) passphrase; or, on Binance, by a key pair made here. */
function ApiKeyAccount(props: { venue: Venue; onNetwork?: (n: NetTag) => void; onDone?: () => void }) {
  const info = () => VENUE_INFO[props.venue];
  const [network, setNetwork] = createSignal<Network>(info().networks[0] ?? 'testnet');
  createEffect(() => props.onNetwork?.({ live: network() !== 'testnet', name: network() === 'testnet' ? tl(info().test) : tl('Live') }));
  const [label, setLabel] = createSignal('');
  const [apiKey, setApiKey] = createSignal('');
  const [secret, setSecret] = createSignal('');
  const [passphrase, setPassphrase] = createSignal('');
  /** The public half of a key pair made here; the trade worker holds the other. */
  const [shared, setShared] = createSignal('');
  const [copied, setCopied] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal('');
  const [done, setDone] = createSignal('');
  const name = () => label().trim() || `${info().name} ${trade.accounts().filter((a) => a.venue === props.venue).length + 1}`;
  const page = () => KEY_PAGE[props.venue];
  /** Connect with Bybit or Bitget, where this server has it set up for this account: what a press does, and why it failed. */
  const [oauth, setOauth] = createSignal<(() => Promise<string | null>) | null>(null);
  const why = (e: Error) => e.message;
  if (props.venue === 'bybit') void oauthSetup().then((s) => s && setOauth(() => () => consent(s).then((code) => connectBybitOauth(name(), code), why)));
  if (props.venue === 'bitget') void bitgetOauthOpen().then((open) => open && setOauth(() => () => bitgetConsent().then((serial) => connectBitgetOauth(name(), serial), why)));
  const [waiting, setWaiting] = createSignal(false);
  const viaOauth = async (press: () => Promise<string | null>) => {
    setError('');
    setDone('');
    setWaiting(true);
    // The window opens in the press itself, before anything is waited for.
    const no = await press();
    setWaiting(false);
    if (no) return setError(no);
    setDone(`Connected with ${info().name}`);
    setLabel('');
    props.onDone?.();
  };
  const pair = async () => {
    setError('');
    setCopied(false);
    const r = await makeKeyPair();
    if (r.error || !r.data) return setError(r.error ?? '');
    setSecret('');
    setShared(r.data);
  };
  const copy = () => void navigator.clipboard.writeText(shared()).then(() => setCopied(true), () => setError(tl('This browser would not copy it: select the key and copy it by hand')));
  const connect = async () => {
    setBusy(true);
    setError('');
    setDone('');
    const no = await connectApiKey({ venue: props.venue, network: network(), label: name(), apiKey: apiKey(), secret: secret(), passphrase: passphrase() });
    setBusy(false);
    if (no) return setError(no);
    setDone('Key connected');
    setSecret('');
    setPassphrase('');
    setApiKey('');
    setShared('');
    setLabel('');
    props.onDone?.();
  };
  return (
    <>
      <NetworkPick venue={props.venue} network={network()} onPick={setNetwork} />
      {/* In Settings the heading carries it, as a tag by the exchange's name. */}
      <Show when={!props.onNetwork}>
        <NetworkNote venue={props.venue} network={network()} />
      </Show>
      <label class="om-field">
        <span>{tl('Name')}</span>
        <input class="om-input" placeholder={name()} maxlength="40" value={label()} onInput={(e) => setLabel(e.currentTarget.value)} />
      </label>
      <Show when={network() === 'mainnet' && oauth()}>
        {(press) => (
          <>
            <button class="om-primary om-oauth" disabled={waiting() || busy()} onClick={() => void viaOauth(press())}>
              <span>{waiting() ? tlf('Waiting for {0}…', info().name) : tlf('Connect with {0}', info().name)}</span>
            </button>
            <p class="dim om-note">{tl(props.venue === 'bitget' ? "Bitget asks you to agree, then makes a key for tradoor that trades and cannot withdraw. Bitget hands it to tradoor's server once, which passes it to this browser and keeps nothing; its requests go through tradoor's server." : "Bybit asks you to agree, then makes a key for tradoor. It is kept only if it trades and cannot withdraw. Bybit hands it to tradoor's server once, which passes it to this browser and keeps nothing; its requests go through tradoor's server.")}</p>
            <p class="dim om-note">{tlf('Or paste a key you made on {0}:', info().name)}</p>
          </>
        )}
      </Show>
      <Show when={page()?.steps}>
        {(steps) => (
          <details class="om-howto">
            <summary>
              <span>{tlf('How to make the key on {0}', info().name)}</span>
            </summary>
            <ol>
              <li>{tl(steps()[0])}</li>
              <li>
                {rich(
                  'Open {0} (signed in).',
                  <a href={page()!.url} target="_blank" rel="noopener">
                    {tlf("{0}'s API page", info().name)}
                  </a>,
                )}
              </li>
              <For each={steps().slice(1)}>{(s) => <li>{tl(s)}</li>}</For>
            </ol>
            <Show when={page()!.note}>{(note) => <p class="om-note">{tl(note())}</p>}</Show>
          </details>
        )}
      </Show>
      <Show when={page() && !page()!.steps}>
        <p class="dim om-note">
          {rich(
            'From {0}: {1}',
            <a href={page()!.url} target="_blank" rel="noopener">
              {tlf("{0}'s API page", info().name)}
            </a>,
            tl(page()!.needs ?? ''),
          )}
        </p>
      </Show>
      <Show when={info().keyPair}>
        <Show
          when={shared()}
          fallback={
            <button class="dbtn om-mkpair" onClick={() => void pair()}>
              <span>{tl('Make a key pair')}</span>
            </button>
          }
        >
          <div class="om-pair">
            <pre class="num">{shared()}</pre>
            <div class="om-pactions">
              <button class="dbtn primary" onClick={copy}>
                <span>{tl(copied() ? 'Copied' : 'Copy the public key')}</span>
              </button>
              <button class="tb" onClick={() => setShared('')}>
                <span>{tl('Use a secret key instead')}</span>
              </button>
            </div>
          </div>
          <p class="dim om-note">{tlf('Paste it on {0}, then put the API key you get below. Keep this page open until then: the private half is kept once the key is connected.', info().name)}</p>
        </Show>
      </Show>
      <input class="om-input num" autocomplete="off" placeholder={tl('API key')} value={apiKey()} onInput={(e) => setApiKey(e.currentTarget.value)} />
      <Show when={!shared()}>
        <input class="om-input num" type="password" autocomplete="off" placeholder={tl('Secret key')} value={secret()} onInput={(e) => setSecret(e.currentTarget.value)} />
      </Show>
      <Show when={info().passphrase}>
        <input class="om-input num" type="password" autocomplete="off" placeholder={tl('API passphrase')} value={passphrase()} onInput={(e) => setPassphrase(e.currentTarget.value)} />
        <p class="dim om-note">{tlf('Required: the API passphrase you set when you made the key on {0}.', info().name)}</p>
      </Show>
      <button class="om-primary" disabled={busy() || !apiKey().trim() || (!secret().trim() && !shared()) || (!!info().passphrase && !passphrase())} onClick={() => void connect()}>
        {busy() ? tl('Checking the key…') : tl('Connect the key')}
      </button>
      <Show when={info().direct}>
        <p class="dim om-note">
          {tlf("The secret key stays sealed in this browser and is never sent to tradoor. Requests go from this browser straight to {0}. Only where a network blocks {0} do they pass through tradoor's server, which then sees the {1} and keeps nothing. tradoor places, changes and cancels orders with the key, and has no way to withdraw.", info().name, info().passphrase ? tl('API key and its passphrase') : tlx('sent', 'API key'))}
        </p>
      </Show>
      <Show when={!info().direct}>
      <p class="dim om-note">{tl("The secret key stays sealed in this browser and is never sent to tradoor. The API key (for Bitget, its passphrase too) goes with each request through tradoor's server, which keeps neither. tradoor places, changes and cancels orders with the key, and has no way to move funds.")}</p>
      </Show>
      <Show when={error()}>
        <p class="warn om-note">▲ {error()}</p>
      </Show>
      <Show when={done()}>
        <p class="dim om-note">✓ {done()}</p>
      </Show>
    </>
  );
}

export function Vault() {
  const v = trade.vault;
  const [pass, setPass] = createSignal('');
  const [again, setAgain] = createSignal('');
  const [minutes, setMinutes] = createSignal(15);
  const [error, setError] = createSignal('');
  const [sureAll, setSureAll] = createSignal(false);
  const act = async (f: () => Promise<string | null>) => {
    setError('');
    const no = await f();
    if (no) setError(no);
    else (setPass(''), setAgain(''));
  };
  return (
    <div class="om-set">
      <Group title="How the keys are kept">
      <Line title="In this browser only" desc={trying() ? "Every secret key and wallet key stays in this browser; tradoor's server never receives one. Requests signed here go straight to the exchange, except to Bitget, Gate, BingX and Bitunix, which take none from a web page, and to Binance, Bybit or OKX where a network blocks them: those pass through tradoor's server with the API key and, for Bitget and OKX, its passphrase, and it keeps neither. Each key is kept here under layers of encryption:" : "Every secret key and wallet key stays in this browser; tradoor's server never receives one. Bitget and Gate take no orders straight from a web page, so requests signed here pass through tradoor's server with the API key and, for Bitget, its passphrase; it keeps neither. Each key is kept here under layers of encryption:"} stack>
      <ol class="om-layers">
        <li class="on">
          <b>{tl('Its own key')}</b> — {tl('AES-256-GCM, made for that key alone')}
        </li>
        <li class="on">
          <b>{tl("This browser's key")}</b> — {tl('AES-256-GCM that cannot leave this browser: copied elsewhere, the keys are unreadable')}
        </li>
        <li classList={{ on: v().kind === 'passphrase' }}>
          <b>{tl('Your lock password')}</b> — {tl('PBKDF2-SHA-256, 600,000 rounds')}{tl(v().kind === 'passphrase' ? (v().locked ? ' · locked' : ' · unlocked') : ' · add one below for the third layer')}
        </li>
      </ol>
      </Line>
      </Group>
      <Group
        title="Lock password · the third layer"
        aside={
          <span class="om-chip" classList={{ on: v().kind === 'passphrase' && !v().locked, lock: v().kind === 'passphrase' && v().locked }}>
            {v().kind !== 'passphrase' ? tl('Off') : v().locked ? tl('Locked') : tl('On · unlocked')}
          </span>
        }
      >
      <div class="om-pass" classList={{ on: v().kind === 'passphrase' }}>
        <Show
          when={v().kind === 'passphrase' && v().locked}
          fallback={
            <>
              <p class="dim om-note">
                {v().kind === 'passphrase'
                  ? tl('Change it, lock the keys now, or take it off.')
                  : tl('Optional, and kept in this browser only: not the API passphrase from your exchange. Asked once a session before the first order: nothing trades from this browser without it, even with the browser’s files copied. Forgotten, it cannot be recovered — the accounts are then removed and connected again.')}
              </p>
              <label class="om-pfield">
                <span>{v().kind === 'passphrase' ? tl('New lock password') : tl('Lock password')}</span>
                <input class="om-input" type="password" autocomplete="new-password" placeholder={tl('8 characters at least')} value={pass()} onInput={(e) => setPass(e.currentTarget.value)} />
              </label>
              <label class="om-pfield">
                <span>{tl('Repeat it')}</span>
                <input class="om-input" type="password" autocomplete="new-password" placeholder={tl('The same again')} value={again()} onInput={(e) => setAgain(e.currentTarget.value)} />
              </label>
              <p class="om-pcheck">
                <span classList={{ ok: pass().length >= 8 }}>{pass().length >= 8 ? '✓' : '○'} {tl('8 characters or more')}</span>
                <span classList={{ ok: pass().length > 0 && pass() === again() }}>{pass().length > 0 && pass() === again() ? '✓' : '○'} {tl('Both the same')}</span>
              </p>
              <div class="om-pfield">
                <span>{tl('Lock after')}</span>
                <div class="om-seg om-seg-sm" role="radiogroup" aria-label={tl('Lock after')}>
                  <For each={[0, 5, 15, 30, 60]}>
                    {(m) => (
                      <button role="radio" aria-checked={minutes() === m} classList={{ on: minutes() === m }} onClick={() => setMinutes(m)}>
                        {m === 0 ? tl('Never') : `${m} min`}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <div class="om-pactions">
                <button class="dbtn primary" disabled={pass().length < 8 || pass() !== again()} onClick={() => void act(() => setPassphrase(pass(), minutes()))}>
                  {v().kind === 'passphrase' ? tl('Change the lock password') : tl('Turn on the third layer')}
                </button>
                <Show when={v().kind === 'passphrase'}>
                  <button class="tb" onClick={() => void act(lock)}>
                    {tl('Lock now')}
                  </button>
                  <button class="tb" onClick={() => void act(clearPassphrase)}>
                    {tl('Take it off')}
                  </button>
                </Show>
              </div>
            </>
          }
        >
          <p class="dim om-note">{tl('The keys are locked. The lock password opens them for this session.')}</p>
          <div class="om-pactions">
            <input class="om-input" type="password" placeholder={tl('Lock password')} value={pass()} onInput={(e) => setPass(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && void act(() => unlock(pass()))} />
            <button class="dbtn primary" onClick={() => void act(() => unlock(pass()))}>
              {tl('Unlock')}
            </button>
          </div>
        </Show>
      </div>
      </Group>
      <details class="om-verify">
        <summary>{tl('Check it yourself')}</summary>
        <ol>
          <li>
            {rich('Press {0}, open {1}, then {2}.', <kbd>F12</kbd>, <b>Application</b>, <b>IndexedDB → tradoor-trade</b>)}
          </li>
          <li>
            {rich('{0} holds each key as encrypted bytes only: {1} the key under its own key, {2} that one under this browser’s{3}.', <b>secrets</b>, <code>inner</code>, <code>key</code>, v().kind === 'passphrase' ? tl(' and your lock password') : '')}
          </li>
          <li>
            {rich('{0} holds this browser’s key as a locked {1}: not even DevTools can show its bytes.', <b>wrap</b>, <code>CryptoKey</code>)}
          </li>
          <li>{tl(trying() ? 'None of these keys is kept on tradoor’s server. The Network tab shows what is sent: signed requests, which carry the API key and, for Bitget and OKX, its passphrase, but never a secret or wallet key.' : 'None of these keys is kept on tradoor’s server. The Network tab shows what is sent: signed requests, which carry the API key and, for Bitget, its passphrase, but never a secret or wallet key.')}</li>
        </ol>
        <p class="warn">{rich('Delete nothing there: without {0}, every key kept here is gone for good. Remove accounts from this page instead.', <b>wrap</b>)}</p>
      </details>
      <Show when={error()}>
        <p class="warn om-note">▲ {tl(error())}</p>
      </Show>
      <Show when={trade.accounts().length}>
        <Group title="Remove everything">
          <Line title="Every account and key" desc="Taken out of this browser at once. It cannot be undone: the accounts are then connected again.">
            <Show
              when={sureAll()}
              fallback={
                <button class="tb danger" onClick={() => setSureAll(true)}>
                  {tl('Remove all')}
                </button>
              }
            >
              <button class="tb om-kill on" onClick={() => (removeAll(), setSureAll(false))}>
                {tlf('Remove all {0}? It cannot be undone', trade.accounts().length)}
              </button>
              <button class="tb" onClick={() => setSureAll(false)}>
                {tl('No')}
              </button>
            </Show>
          </Line>
        </Group>
      </Show>
    </div>
  );
}

export function GuardsBox() {
  const g = trade.guards;
  const field = (label: string, tip: string, value: number, set: (v: number) => void, unit: string) => (
    <Line title={label} desc={tip}>
      <input class="om-input num" type="number" min="0" step="any" aria-label={tl(label)} value={value} onChange={(e) => Number(e.currentTarget.value) >= 0 && set(Number(e.currentTarget.value))} />
      <span class="unit">{tl(unit)}</span>
    </Line>
  );
  return (
    <div class="om-set">
      <Group title="Guards on every order">
        {field('At most', 'The most one order may be worth; 0 for no limit.', g().maxUsd, (v) => setGuards({ ...g(), maxUsd: v }), 'USD')}
        {field('Price band', 'A limit this far past the best price is refused: a slip of the finger.', +(g().band * 100).toFixed(2), (v) => setGuards({ ...g(), band: v / 100 }), '%')}
        {field('Slippage', 'The worst a market order may fill at, past the best price.', +(g().slippage * 100).toFixed(2), (v) => setGuards({ ...g(), slippage: Math.min(v, 50) / 100 }), '%')}
      </Group>
    </div>
  );
}
