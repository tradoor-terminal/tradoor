// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * The page's side of the trade worker: started on first use, then every
 * account it follows as signals for the panels, and the asks to it. Which
 * accounts there are lives in the worker's storage, never in the workspace or
 * on tradoor's server; this browser only counts them, to know whether to
 * start the worker on the next visit. A guest who never had one goes without
 * it until something is asked of it (`openAccounts`).
 */
import { createSignal } from 'solid-js';
// It tells the worker, too, when the page is back in view: its lines are tested then (venues/reach.ts).
import '../engine/reach';
import { mobile, setLiveAccount } from '../app/ui';
import { parseMarket } from '../lib/markets';
import { authHeaders, session } from '../lib/owner';
import { readJson, writePref } from '../lib/prefs';
import { toast } from '../lib/toasts';
import { tl, tlf } from '../lib/i18n';
import lighterUrl from '../wasm/lighter/lighter.wasm?url';
import signerUrl from '../wasm/trade/trade.wasm?url';
import { approveAgent, splitSignature } from './hyperliquid';
import { setTradeOn } from './present';
import { settle } from './settle';
import './keypad';
import { mayHold } from './holder';
import { cutShort, watchLeaving } from './algo-notice';
import { noteFills } from './fill-notify';
import { coinOfMarket, spotOfMarket } from './names';
import { createPicks } from './picks';
import { liqIn } from './liq';
import { mmrOf, type Mmr } from './mmr';
import { turnRound } from './reverse';
import { HALTED, unanswered as noAnswer } from './venues/common';
import type { ProtectRules } from './protector';
import type { BybitSite } from './bybit-sites';
import { DEFAULT_GUARDS, isSpot, isUsdc, PAPER_ID, spotOn, spotPair, VENUE_INFO, type AccountRef, type AccountState, type Activity, type AlgoSpec, type AlgoState, type Books, type FromWorker, type FundingPay, type Guards, type Link, type MarketInfo, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Position, type ProtectAsk, type ToWorker, type VaultState, type Venue } from './protocol';
import { personalSign, signTyped, walletAccount, walletById, walletError } from './wallet';

/** Which account each Trade and Positions panel is on. */
export const { pickedAccount, pickAccount } = createPicks(mobile);

const COUNT_KEY = 'tradeAccounts';
/** Read by components/AnnouncementPopup, which loads none of this. */
const LIVE_KEY = 'tradeLiveAccounts';
const GUARDS_KEY = 'tradeGuards';

/** A venue on a network: `lighter:testnet`. */
export type Place = `${Venue}:${Network}`;
export const placeOf = (a: { venue: Venue; network: Network }): Place => `${a.venue}:${a.network}`;

const [accounts, setAccounts] = createSignal<AccountRef[]>([]);
const [states, setStates] = createSignal<Record<string, AccountState>>({});
const [links, setLinks] = createSignal<Partial<Record<Place, Link>>>({});
const [books, setBooks] = createSignal<Partial<Record<Place, Books>>>({});
const [markets, setMarkets] = createSignal<Partial<Record<Place, Map<string, MarketInfo>>>>({});
/** Why an exchange's markets have not come, by place, while it will not start. */
const [down, setDown] = createSignal<Partial<Record<Place, string>>>({});
/** Why an account could not be read, by its id, while it is so. */
const [unread, setUnread] = createSignal<Record<string, string>>({});
/** The same for the page to say: a key for spot alone is refused the futures, and its spot is read all the same. */
export const whyUnread = (id: string): string | undefined => {
  const a = accounts().find((x) => x.id === id);
  // An exchange that will not start has none of its accounts attached: its reason is theirs.
  const why = unread()[id] ?? (a && down()[placeOf(a)]);
  return why && states()[id]?.holdings && /futures/.test(why) ? undefined : why;
};
/** The exchange turns this connection's country away: a VPN's, more often than not, which is the user's to switch off. */
export const turnedAway = (why: string | undefined): boolean => /does not serve this network/.test(why ?? '');
/** Whether an account's figures are known: until it is read, and where it cannot be, they are zeros, which is not what it holds. */
export const isRead = (id: string): boolean => {
  const s = states()[id];
  return !!s?.at && !(whyUnread(id) && !s.value);
};
/** The last ping to each exchange's socket, ms. */
const [rtts, setRtts] = createSignal<Partial<Record<Place, { ms: number; relayed: boolean }>>>({});
const [activity, setActivity] = createSignal<Activity[]>([]);
const [vault, setVault] = createSignal<VaultState>({ kind: 'device', locked: false, autoLock: 0 });
const [guards, setGuardsSignal] = createSignal<Guards>(readGuards());
const [ready, setReady] = createSignal(false);
/** tradoor's server is not answering, so whose accounts to open is not known: asked again until it does. */
const [unanswered, setUnanswered] = createSignal(false);
const [algos, setAlgos] = createSignal<AlgoState[]>([]);
/** Algos the last tab cut short by closing or reloading: shown stopped beside this worker's own. */
let cut: AlgoState[] = [];
/** Each ladder's book: its top levels, by place and coin. */
export type Depth = { bids: [number, number][]; asks: [number, number][] };
const [depths, setDepths] = createSignal<Partial<Record<Place, Record<string, Depth>>>>({});

function readGuards(): Guards {
  const g = readJson(GUARDS_KEY) as Partial<Guards> | null;
  const n = (v: unknown, d: number, max: number) => (typeof v === 'number' && v >= 0 && v <= max ? v : d);
  return { maxUsd: n(g?.maxUsd, DEFAULT_GUARDS.maxUsd, 1e9), band: n(g?.band, DEFAULT_GUARDS.band, 1), slippage: n(g?.slippage, DEFAULT_GUARDS.slippage, 0.5) };
}

let worker: Worker | null = null;
/** Whether an account is run by the order core in Rust: every one but training's. */
export const onCore = (a: AccountRef): boolean => a.venue !== 'paper';
let replyId = 0;
const replies = new Map<number, (r: { error: string | null; data?: unknown }) => void>();

/** Who hears what the order core says of the protection: `trade/protect`, once it is loaded. */
type Protecting = Extract<FromWorker, { t: 'protect' | 'guarded' }>;
let onProtect: ((m: Protecting) => void) | null = null;
export const hearProtect = (hear: (m: Protecting) => void) => void (onProtect = hear);

function post(m: ToWorker) {
  start().postMessage(m);
}

/** Training's account on, once the browser has signed in (Training's own sign-in), or off. */
export function setPaper(on: boolean): void {
  post({ t: 'paper', on, auth: authHeaders() });
}

/** The worker, started the first time anything asks. */
export function start(): Worker {
  if (worker) return worker;
  // Opened without it, its accounts were none; now they are its to say.
  setReady(false);
  watchLeaving(algos);
  cut = cutShort();
  if (cut.length) {
    setAlgos(cut);
    const names = cut.map((a) => `${a.spec.kind === 'twap' ? 'TWAP' : `${a.spec.kind[0]!.toUpperCase()}${a.spec.kind.slice(1)}`} ${a.spec.coin}`).join(', ');
    toast({ tone: 'warn', title: tlf('Stopped by closing the tab: {0}', names), body: tl('What filled stays; the rest was never sent. The Algos tab shows how far each got.') }, 15_000);
  }
  worker = new Worker(new URL('./trade-worker.ts', import.meta.url), { type: 'module', name: 'tradoor-trade' });
  // Keys bound to trading lines listen while the order system runs.
  if ((readJson('tradeBinds') as object | null) && Object.keys(readJson('tradeBinds') as object).length) void import('./hotkeys');
  // Its orders, positions and algorithms on the charts of their own exchange and coin.
  void import('./chart-live').then((m) => m.startChartLive());
  void import('./protect').then((m) => m.startProtect());
  // Their trades in the journal, for a browser signed in with Telegram.
  void import('./journal-sync').then((m) => m.startJournalSync());
  // Its use counted for the owner's status page: accounts and tradoor's own fills.
  void import('./trade-counts').then((m) => m.startTradeCounts());
  const abs = (u: string) => new URL(u, location.href).href;
  worker.postMessage({ t: 'start', signers: { hyperliquid: abs(signerUrl), lighter: abs(lighterUrl) }, auth: authHeaders() } satisfies ToWorker);
  // Training's account, for a browser signed in: tradoor's server keeps it.
  if (session()) worker.postMessage({ t: 'paper', on: true, auth: authHeaders() } satisfies ToWorker);
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data;
    switch (m.t) {
      case 'accounts':
        setAccounts(m.accounts);
        setUnanswered(m.held === 'unanswered');
        setReady(!m.held);
        // Not known yet is not none: the count kept for the next visit stays as it was.
        if (m.held) return;
        // Counted without Training's: it alone starts nothing on the next visit, and opens no trading menus.
        writePref(COUNT_KEY, String(m.accounts.filter((a) => a.venue !== 'paper').length));
        // Real money alone (no testnet, demo or Training): the announcement popup leaves these readers be.
        const real = m.accounts.filter((a) => a.venue !== 'paper' && a.network === 'mainnet').length;
        writePref(LIVE_KEY, String(real));
        setLiveAccount(real > 0);
        setTradeOn(m.accounts.some((a) => a.venue !== 'paper'));
        sendFollow();
        return;
      case 'state': {
        const held = (st: AccountState | undefined) => followedOf(st).join();
        const before = held(states()[m.account]);
        // A spot fill opens and closes nothing, which is what its sounds and messages tell of.
        noteFills(accounts().find((a) => a.id === m.account), states()[m.account], m.state.fills.some((f) => isSpot(f.coin)) ? { ...m.state, fills: m.state.fills.filter((f) => !isSpot(f.coin)) } : m.state);
        setStates((s) => {
          const next = settle(s[m.account], m.state, m.sameFills);
          return next === s[m.account] ? s : { ...s, [m.account]: next };
        });
        // A coin newly held is followed for its price, as its row's mark; the positions come after the accounts.
        if (held(m.state) !== before) sendFollow();
        return;
      }
      case 'unread':
        setUnread(({ [m.account]: _, ...rest }) => (m.why ? { ...rest, [m.account]: m.why } : rest));
        return;
      case 'link':
        setLinks((l) => ({ ...l, [`${m.venue}:${m.network}`]: m.link }));
        return;
      case 'rtt':
        setRtts((r) => ({ ...r, [`${m.venue}:${m.network}`]: { ms: m.ms, relayed: !!m.relayed } }));
        return;
      case 'books':
        setBooks((b) => ({ ...b, [`${m.venue}:${m.network}`]: { ...m.books } }));
        return;
      case 'depth': {
        const p: Place = `${m.venue}:${m.network}`;
        setDepths((d) => ({ ...d, [p]: { ...d[p], [m.coin]: { bids: m.bids, asks: m.asks } } }));
        return;
      }
      case 'venueDown':
        setDown((d) => {
          const next = { ...d };
          if (m.error) next[`${m.venue}:${m.network}`] = m.error;
          else delete next[`${m.venue}:${m.network}`];
          return next;
        });
        return;
      case 'markets':
        setMarkets((x) => ({ ...x, [`${m.venue}:${m.network}`]: new Map(m.markets.map((mk) => [mk.coin, mk])) }));
        sendFollow();
        return;
      case 'activity':
        setActivity((list) => [m.activity, ...list.filter((a) => a.id !== m.activity.id)].slice(0, 200));
        if (m.activity.late) toast({ tone: 'warn', title: m.activity.what, body: m.activity.detail }, 8_000);
        return;
      case 'vault':
        setVault(m.vault);
        return;
      case 'algos': {
        // One that fails is said aloud: the ticket said it started, and the reason is only on its card.
        const was = new Map(algos().map((a) => [a.id, a.status]));
        for (const a of m.algos) if (a.status === 'failed' && was.get(a.id) !== 'failed') toast({ tone: 'warn', title: `${a.spec.kind[0]!.toUpperCase()}${a.spec.kind.slice(1)} failed`, body: a.detail }, 10_000);
        setAlgos(cut.length ? [...m.algos, ...cut] : m.algos);
        return;
      }
      case 'protect':
      case 'guarded':
        return onProtect?.(m);
      case 'reply':
        replies.get(m.id)?.({ error: m.error, data: m.data });
        replies.delete(m.id);
        return;
      case 'error':
        console.error('trade worker:', m.message);
        return;
    }
  };
  return worker;
}

/** Starts the worker on a visit when this browser has accounts. */
export function resume(): void {
  if (Number(readJson(COUNT_KEY)) > 0) start();
}

/**
 * What shows the accounts asks for them as it opens. Only a browser signed in has any (holder.ts:
 * no session, no holder), and signing in loads the page again: a guest's are none at once, without a
 * worker started to say so. One counted before is still looked for, which sets the count right.
 */
export function openAccounts(): void {
  if (worker) return;
  if (mayHold(session() !== null || import.meta.env.DEV, readJson(COUNT_KEY))) start();
  else setReady(true);
}

function ask<T = unknown>(make: (id: number) => ToWorker): Promise<{ error: string | null; data?: T }> {
  const id = ++replyId;
  return new Promise((resolve) => {
    replies.set(id, resolve as (r: { error: string | null; data?: unknown }) => void);
    post(make(id));
  });
}
const err = async (p: Promise<{ error: string | null }>) => (await p).error;

/** Settings asked to open on adding an account (a Trade panel's account menu), not on the list. */
export const [addAccountAsked, askAddAccount] = createSignal(false);
/** Why an account may not be added on that network, or null: each venue's own are in `VENUE_INFO`. */
const notOpen = (venue: Venue, n: Network) => (VENUE_INFO[venue].networks.includes(n) ? null : `${VENUE_INFO[venue].name}: not open on this network yet`);

/** How long a Hyperliquid trading key is approved for, in days. */
export const KEY_DAYS = [7, 30, 90, 180] as const;

// ---- connecting -------------------------------------------------------------

export async function connectHyperliquid(network: Network, days: number, label: string, walletId?: string): Promise<string | null> {
  const no = notOpen('hyperliquid', network);
  if (no) return no;
  const w = await walletById(walletId);
  if (!w) return 'No browser wallet found: install MetaMask or Rabby, or paste an API wallet key';
  try {
    const { owner, chain } = await walletAccount(w.provider);
    const made = await ask<{ agent: string }>((id) => ({ t: 'newAgent', id, network, owner, validUntil: 0 }));
    if (made.error || !made.data) return made.error ?? 'No key was made';
    const validUntil = Date.now() + days * 86_400_000;
    const nonce = Date.now();
    const { typed, action } = approveAgent({ network, walletChain: chain, agent: made.data.agent, name: 'tradoor', validUntil, nonce });
    const sig = splitSignature(await signTyped(w.provider, owner, typed));
    return await err(ask((id) => ({ t: 'approveAgent', id, network, owner, label, agent: made.data!.agent, action, nonce, signature: sig.hex })));
  } catch (e) {
    return walletError(e);
  }
}

/** A Lighter API key made in this browser and registered with a signature of the owner's wallet, and a second one for tradoor's fee where there is one: declined, nothing was sent. */
export async function connectLighter(network: Network, label: string, apiKeyIndex: number, accountIndex = 0, walletId?: string): Promise<string | null> {
  const no = notOpen('lighter', network);
  if (no) return no;
  const w = await walletById(walletId);
  if (!w) return 'No browser wallet found: install MetaMask or Rabby, or paste an API key';
  try {
    const { owner } = await walletAccount(w.provider);
    const made = await ask<{ messageToSign: string; feeToSign?: string; accountIndex: number }>((id) => ({ t: 'lighterKey', id, network, owner, accountIndex, apiKeyIndex }));
    if (made.error || !made.data) return made.error ?? 'No key was made';
    const l1Sig = await personalSign(w.provider, owner, made.data.messageToSign);
    const feeSig = made.data.feeToSign && (await personalSign(w.provider, owner, made.data.feeToSign));
    return await err(ask((id) => ({ t: 'lighterRegister', id, network, owner, label, accountIndex: made.data!.accountIndex, apiKeyIndex, l1Sig, feeSig })));
  } catch (e) {
    return walletError(e);
  }
}

/** An exchange's own API key, pasted with its secret and passphrase (Bitget). */
/** A key pair made in the worker for an exchange that takes one: its public half, to paste there. */
export const makeKeyPair = () => ask<string>((id) => ({ t: 'keyPair', id }));
export const connectBybitOauth = async (label: string, code: string) => notOpen('bybit', 'mainnet') ?? err(ask((id) => ({ t: 'bybitOauth', id, label, code })));
export const connectBitgetOauth = async (label: string, serial: string) => notOpen('bitget', 'mainnet') ?? err(ask((id) => ({ t: 'bitgetOauth', id, label, serial })));
export const connectApiKey = async (o: { venue: Venue; network: Network; label: string; apiKey: string; secret: string; passphrase: string; site?: BybitSite }) => notOpen(o.venue, o.network) ?? err(ask((id) => ({ t: 'apiKey', id, ...o })));

export const importKey = async (o: { venue: Venue; network: Network; owner: string; label: string; key: string; accountIndex?: number; apiKeyIndex?: number }) =>
  notOpen(o.venue, o.network) ?? err(ask((id) => ({ t: 'importKey', id, ...o, owner: o.owner.trim().toLowerCase() })));

export const addWatch = async (o: { venue: Venue; network: Network; owner: string; label: string; accountIndex?: number }) => notOpen(o.venue, o.network) ?? err(ask((id) => ({ t: 'addWatch', id, ...o })));

export const rename = (account: string, label: string) => post({ t: 'rename', account, label });
export const remove = (account: string) => post({ t: 'remove', account });
export const removeAll = () => post({ t: 'removeAll' });

// ---- the vault --------------------------------------------------------------

export const unlock = (passphrase: string) => err(ask((id) => ({ t: 'vault', id, op: 'unlock', passphrase })));
export const lock = () => err(ask((id) => ({ t: 'vault', id, op: 'lock' })));
export const setPassphrase = (passphrase: string, autoLock: number) => err(ask((id) => ({ t: 'vault', id, op: 'set', passphrase, autoLock })));
export const clearPassphrase = () => err(ask((id) => ({ t: 'vault', id, op: 'clear' })));

export function setGuards(g: Guards): void {
  setGuardsSignal(g);
  writePref(GUARDS_KEY, JSON.stringify(g));
}

// ---- trading ----------------------------------------------------------------

export const order = (account: string, req: Omit<OrderRequest, 'guards'>) => err(ask((id) => ({ t: 'order', id, account, req: { ...req, guards: guards() } })));
export const cancel = (account: string, orders: { coin: string; oid: number }[]) => err(ask((id) => ({ t: 'cancel', id, account, orders })));
export const move = (account: string, o: OpenOrder, price: number) => err(ask((id) => ({ t: 'move', id, account, order: o, price })));
export const leverage = (account: string, coin: string, lev: number, cross: boolean) => err(ask((id) => ({ t: 'leverage', id, account, coin, leverage: lev, cross })));
export const exits = (account: string, coin: string, tp: number | null, sl: number | null, share = 1) => err(ask((id) => ({ t: 'exits', id, account, coin, tp, sl, share })));
export const addMargin = (account: string, coin: string, usd: number) => err(ask((id) => ({ t: 'margin', id, account, coin, usd })));
/**
 * One account's coin, one account, or with `account` null the kill switch: every account.
 * `long`: the side to close where a coin is held both ways (hedge mode); without it, both.
 */
export const flatten = async (account: string | null, coin: string | null, long?: boolean): Promise<string | null> => {
  if (coin === null) kills++;
  // A server starting again, or a line lost, takes a while to be known of: the buttons alone would look stuck.
  const slow = setTimeout(() => toast({ tone: 'info', title: tl('Waiting for an answer'), body: tl('What became of the close is checked as soon as one comes: no need to press again.') }), SLOW_MS);
  try {
    return await err(ask((id) => ({ t: 'flatten', id, account, coin, long, guards: guards() })));
  } finally {
    clearTimeout(slow);
  }
};
/** A close not answered for so long is said to be on its way. */
const SLOW_MS = 4_000;
/** Why a close did not go, or that nobody knows whether it did, as a message's title. */
export const notClosed = (coin: string, no: string): string => (noAnswer(no) ? tlf('{0}: check the position', coin) : tlf('{0} not closed', coin));
/** Kill switches pressed so far: a reverse under way opens nothing after one. */
let kills = 0;
/** A coin's long or short closed, and as much opened the other way, at the market (reverse.ts); why not, or null. */
export const reverse = (a: AccountRef, coin: string, long: boolean): Promise<string | null> => {
  const before = kills;
  return turnRound(
    states()[a.id]?.positions.find((p) => p.coin === coin && (long ? p.size > 0 : p.size < 0)),
    { market: markets()[placeOf(a)]?.get(coin), book: books()[placeOf(a)]?.[coin], guards: guardsFor(a) },
    () => flatten(a.id, coin, long),
    (req) => (kills === before ? order(a.id, req) : Promise.resolve(HALTED)),
  );
};
/** Starts an algorithm; the reason it may not, or null. */
export const runAlgo = (spec: AlgoSpec) => err(ask((id) => ({ t: 'algo', id, spec, guards: guards() })));
/** How the accounts on the order core are protected from liquidation: it does that itself. */
export const protectCore = (ask: ProtectAsk) => post({ t: 'protect', ask });
export const stopAlgo = (algo: string) => post({ t: 'algoStop', algo });
export const history = async (account: string): Promise<PastOrder[] | null> => (await ask<PastOrder[]>((id) => ({ t: 'history', id, account }))).data ?? null;
/** Funding paid and taken since a time, newest first, as the account's exchange keeps it. */
export const fundingHistory = async (account: string, since: number): Promise<FundingPay[] | null> => (await ask<FundingPay[]>((id) => ({ t: 'funding', id, account, since }))).data ?? null;

// ---- following ----------------------------------------------------------------

/** What each panel follows: coins on a venue for their best prices, and an account's coin for its ticket. */
const wanted = new Map<string, { place: Place; coins: string[]; tickets: { account: string; coin: string }[]; ladders: string[] }>();
let followTimer = 0;
/** What an account holds, followed for its price: open positions, and coins owned on spot. */
const followedOf = (st: AccountState | undefined): string[] => [...(st?.positions ?? []).slice(0, 40).map((p) => p.coin), ...(st?.holdings ?? []).flatMap((h) => h.coin ?? []).slice(0, 40)];
function sendFollow() {
  if (!worker) return;
  clearTimeout(followTimer);
  followTimer = setTimeout(() => {
    const byPlace = new Map<Place, { coins: Set<string>; tickets: { account: string; coin: string }[]; ladders: Set<string> }>();
    const at = (p: Place) => byPlace.get(p) ?? (byPlace.set(p, { coins: new Set(), tickets: [], ladders: new Set() }), byPlace.get(p)!);
    for (const w of wanted.values()) {
      const x = at(w.place);
      for (const c of w.coins) x.coins.add(c);
      for (const c of w.ladders) x.ladders.add(c);
      x.tickets.push(...w.tickets);
    }
    // Every account's open positions and spot coins too, the first forty of each: a mark for each row.
    for (const a of accounts()) {
      const x = at(placeOf(a));
      for (const c of followedOf(states()[a.id])) x.coins.add(c);
    }
    for (const p of Object.keys(markets()) as Place[]) at(p);
    for (const [p, x] of byPlace) {
      const [venue, network] = p.split(':') as [Venue, Network];
      post({ t: 'follow', venue, network, coins: [...x.coins], tickets: x.tickets.slice(0, 16), ladders: [...x.ladders].slice(0, 6) });
    }
  }, 30) as unknown as number;
}

/** What one panel follows, replacing what it followed; `null` lets go. */
export function follow(owner: string, what: { place: Place; coins: string[]; tickets?: { account: string; coin: string }[]; ladders?: string[] } | null): void {
  if (what) wanted.set(owner, { ...what, tickets: what.tickets ?? [], ladders: what.ladders ?? [] });
  else wanted.delete(owner);
  sendFollow();
}

export { coinOfMarket, spotOfMarket };

/** Whether a chart's market is a spot one. */
export const spotMarket = (market: string): boolean => parseMarket(market)?.venue.endsWith('-spot') ?? false;
/** Whether an exchange's spot markets are among those read. */
export const spotRead = (known: Map<string, MarketInfo> | undefined): boolean => !!known?.has('BTC/USDT');

/** What a chart's market trades as on an account's exchange: a spot chart's its spot pair, where tradoor trades it. */
export const coinOnChart = (market: string, a: AccountRef): string | null => (spotMarket(market) && spotOn(a) ? spotOfMarket : coinOfMarket)(market, markets()[placeOf(a)]);

export const trade = { accounts, states, links, books, markets, down, activity, vault, guards, ready, unanswered, algos, depths, rtts };

/** The guards an account's orders are held to: its venue's rules on the person's own (training's: no cap). */
export const guardsFor = (a: AccountRef): Guards => (VENUE_INFO[a.venue].uncapped ? { ...guards(), maxUsd: 0 } : guards());

// How a position closes from the positions list: the parts offered (as percentages of it) and
// whether a close asks first. Kept in this browser.
const JOURNAL_KEY = 'journalSync';
const [journaling, setJournaling] = createSignal(readJson(JOURNAL_KEY) !== false);
/** Whether this browser tells tradoor's server of the accounts' trades: for the journal, and what they were worth and cost for the count (trade-counts.ts). On unless turned off. */
export const journalSync = journaling;
export function setJournalSync(on: boolean): void {
  setJournaling(on);
  writePref(JOURNAL_KEY, JSON.stringify(on));
}
// Turned off in one tab it is off in them all: another would go on sending.
addEventListener('storage', (e: StorageEvent) => e.key === `tradoor:${JOURNAL_KEY}` && setJournaling(readJson(JOURNAL_KEY) !== false));

const CLOSE_KEY = 'closePrefs';
export const DEFAULT_PARTS = [10, 25, 50, 75, 100];

interface ClosePrefs {
  confirm: boolean;
  parts: number[];
  /** The circuit breaker in the top bar. */
  breaker: boolean;
}

/** Whole percentages from 1 to 100, each once, smallest first; the defaults if none are left. */
export function cleanParts(list: unknown): number[] {
  if (!Array.isArray(list)) return DEFAULT_PARTS;
  const out = [...new Set(list.map(Number).filter((v) => Number.isFinite(v)).map((v) => Math.round(v)).filter((v) => v >= 1 && v <= 100))].sort((a, b) => a - b);
  return out.length ? out.slice(0, 6) : DEFAULT_PARTS;
}

const readClose = (): ClosePrefs => {
  const j = readJson(CLOSE_KEY) as Partial<ClosePrefs> | null;
  return { confirm: j?.confirm !== false, parts: cleanParts(j?.parts), breaker: j?.breaker !== false };
};

const [closing, setClosing] = createSignal<ClosePrefs>(readClose());

export const closePrefs = closing;

export function setClosePrefs(p: Partial<ClosePrefs>): void {
  const next = { ...closing(), ...p };
  next.parts = cleanParts(next.parts);
  setClosing(next);
  writePref(CLOSE_KEY, JSON.stringify(next));
}

// How the order system draws on the chart: kept in app/ui, so the chart's menu can switch fills off
// without loading the order system.
export { chartPrefs, setChartPrefs, type ChartPrefs, type FillMarks } from '../app/ui';

// Liquidation protection (trade/protect): off until turned on. Distances and the part closed in percent.
const PROTECT_KEY = 'protect';
export interface ProtectPrefs extends ProtectRules {
  on: boolean;
}
export const DEFAULT_PROTECT: ProtectPrefs = { on: false, buffer: 1, warn: 5, act: 2, action: 'reduce', part: 25, times: 3, addUsd: 50 };
const [protecting, setProtecting] = createSignal<ProtectPrefs>({ ...DEFAULT_PROTECT, ...((readJson(PROTECT_KEY) as Partial<ProtectPrefs> | null) ?? {}) });
export const protectPrefs = protecting;
export function setProtectPrefs(p: Partial<ProtectPrefs>): void {
  const next = { ...protecting(), ...p };
  setProtecting(next);
  writePref(PROTECT_KEY, JSON.stringify(next));
}

/** A position's liquidation price: the exchange's or, where it gives none, worked out (trade/liq); null where neither can say. */
export const liqOf = (a: AccountRef, p: Position): number | null => liqIn(p, trade.states()[a.id], (coin) => markets()[placeOf(a)]?.get(coin)?.maxLeverage ?? 0);

/** A position's margin ratio, Gate's way up on every exchange (trade/mmr); null where nothing can say. */
export function mmrFor(a: AccountRef, p: Position): Mmr | null {
  const st = trade.states()[a.id];
  if (!st) return null;
  const work = () => mmrOf(p, st, (coin) => markets()[placeOf(a)]?.get(coin)?.maxLeverage ?? 0);
  if (!p.cross || p.mmr) return work();
  // One figure for all the cross ones, worked out once a state: an account may hold hundreds.
  const pool = isUsdc(p.coin) ? 'usdc' : 'usdt';
  const known = pools.get(st) ?? {};
  known[pool] ??= work();
  pools.set(st, known);
  return known[pool]!;
}
const pools = new WeakMap<AccountState, Partial<Record<'usdt' | 'usdc', Mmr | null>>>();
