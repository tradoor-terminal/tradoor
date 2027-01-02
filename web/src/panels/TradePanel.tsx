// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * The order ticket for the panel's market, on the account chosen in its
 * toolbar — any of this browser's accounts, on Hyperliquid or Lighter, testnet
 * for now. Binance's BTC chart trades the account's BTC. Market, limit and stop
 * orders, sized in dollars or coins or by a share of what the account can buy,
 * with reduce-only, post-only, and a take profit and stop that go live once
 * the entry fills.
 *
 * With no account yet, or from the toolbar's Accounts, it shows the accounts:
 * adding one, naming, removing, and how their keys are kept.
 */
import { chartPrefs, setChartPrefs } from '../app/ui';
import { authHeaders, session } from '../lib/owner';
import { EXCHANGES, ExchangeLogo } from '../lib/exchanges';
import { VenueLogo } from '../trade/venue-logo';
import { Icon } from '../lib/icons';
import { setDraft, type DraftLine } from '../trade/chart-live';
import { pickPrice, pricePick, setOverlay, setPricePick, setSettingsSection } from '../app/ui';
import { Amount } from '../trade/Amount';
import { inFull, unread } from '../trade/price-text';
import { roeOf } from '../trade/roi';
import { OrderBoxes } from '../trade/OrderBoxes';
import { boxFits, boxStop, boxWorth, limitFill, type BoxOn, type OrderBox } from '../trade/order-boxes';
import { createEffect, createMemo, createSignal, For, lazy, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { Portal } from 'solid-js/web';
import { catalog } from '../lib/api';
import { isTestnetMarket, symbolOf } from '../lib/markets';
import { readJson, writePref } from '../lib/prefs';
import { toast } from '../lib/toasts';
import { AccountsView, TryTraining } from '../trade/AccountsView';
import { AccountSwitcher, manageAccounts } from '../trade/AccountSwitcher';
import { ALGO_KINDS, AlgoForm, type AlgoKind } from '../trade/AlgoForm';
import { Basket, Hedge } from '../trade/Basket';
import { Scaler } from '../trade/Scaler';
import { ConditionsEditor, useConditions } from '../trade/Conditions';
import { formatPrice } from '../lib/format';
import { coinOfMarket, follow, leverage, openAccounts, order, pickAccount, pickedAccount, placeOf, runAlgo, spotMarket, spotOfMarket, spotRead, trade, turnedAway, unlock, whyUnread } from '../trade/client';
import { coins, liqPrice, pct, price, rate, short, usd } from '../trade/format';
import { fillEstimate } from '../trade/fill-estimate';
import { countdown, fundingNow, type FundingNow } from '../trade/funding-now';
import { Slider } from '../trade/Slider';
import { downTo, minimumCoins, sharesCoin, ticketAmount, ticketSize, type TicketUnit } from '../trade/ticket-size';
import { orderLiq } from '../trade/liq';
import { baseOf, feeOf, freeFor, isSpot, isUsdc, netName, PAPER_ID, PARTNER_VENUES, spotOn, SPOT_QUOTE, VENUE_INFO, VENUE_NAME, type AccountRef, type Network, type Venue, type AlgoSpec, type Kind, type OrderRequest } from '../trade/protocol';
import { chartFor, elsewhere, pricesOf, productFor, tickerOf } from '../trade/names';
import { Opening } from '../trade/Opening';
import type { GuideKind } from '../trade/OrderGuide';
import '../trade/trade.css';
import { activate, addPanel, newPanel, tabsOf, type Panel, type TradePanelState } from '../workspace/model';
import { doc, focusPanel, marketOf, setPanelMarket, update, setDockOpen } from '../workspace/store';
import { MarketButton } from './common';
import { tl, tlf, tlx } from '../lib/i18n';

/** The ticket's "Only when…": off until the conditions wait on the server, not in an open tab. */
const ONLY_WHEN = false;

/** Training's panels: they trade its account and no other. */
export const isTrainingPanel = (panelId: string): boolean => panelId.startsWith('training-');

/** The account a panel trades with, or shows (trade/picks). One since removed is none. */
export function useAccount(panelId: string, onlyTrading = false) {
  const fixed = isTrainingPanel(panelId) ? PAPER_ID : null;
  // A workspace panel never trades training's account, even one that picked it before training kept to itself.
  const chosen = createMemo(() => {
    const id = fixed ?? pickedAccount(panelId);
    return !fixed && trade.ready() && !trade.accounts().some((a) => a.id === id) ? '' : id;
  });
  /** `alone`: for this panel, the ticket left as it is. */
  const pick = (id: string, alone = false) => {
    if (fixed) return;
    const panels = Object.values(doc.panels).filter((p) => p.type === 'trade' || p.type === 'positions');
    pickAccount(panelId, id, panels.map((p) => p.id), !alone && trade.accounts().find((a) => a.id === id)?.mode === 'trade');
  };
  const account = createMemo<AccountRef | undefined>(() => {
    const list = trade.accounts();
    if (fixed) return list.find((a) => a.id === fixed);
    const real = list.filter((a) => a.venue !== 'paper');
    return real.find((a) => a.id === chosen()) ?? real.find((a) => a.mode === 'trade') ?? (onlyTrading ? undefined : real[0]);
  });
  return { account, pick, chosen };
}

export default function TradePanel(props: { panel: TradePanelState }) {
  onMount(openAccounts);
  const market = () => marketOf(props.panel);
  const { account, pick } = useAccount(props.panel.id);
  // Training picks its coin on its chart, and has its one account.
  const training = isTrainingPanel(props.panel.id);
  return (
    <div class="panelcol tradepanel">
      <Show when={!training}>
        <div class="toolbar">
          {/* The account's own exchange: its search lists the markets it can trade. */}
          <MarketButton panelId={props.panel.id} market={market()} exchange={account()?.venue} />
          <span class="spacer" />
          <Show when={trade.accounts().length}>
            <AccountSwitcher value={account()} onPick={pick} />
          </Show>
        </div>
      </Show>
      <Show when={trade.ready() || (training && trade.accounts().length > 0)} fallback={<Opening />}>
        <Show
          when={account()}
          fallback={
            <div class="om-start">
              <div class="om-partners">
                <span class="om-partner-marks" aria-hidden="true">
                  <For each={PARTNER_VENUES}>{(v) => <VenueLogo venue={v} size={28} />}</For>
                </span>
                <b>{tlf('Trade on {0}, {1} and {2}', ...PARTNER_VENUES.map((v) => VENUE_NAME[v]))}</b>
                <span>{tl('Trading partners of tradoor')}</span>
              </div>
              {/* Signed in, an account added on another device is not here: said, as its key is kept in that browser alone. */}
              <Show when={session() || import.meta.env.DEV}>
                <p>{tl('No trading account in this browser yet.')}</p>
              </Show>
              <div class="om-start-acts">
                <button class="dbtn primary" onClick={() => (session() || import.meta.env.DEV ? manageAccounts(true) : (setSettingsSection('account'), setOverlay({ kind: 'settings' })))}>
                  <span>{session() || import.meta.env.DEV ? tl('Add an account') : tl('Sign in with Telegram')}</span>
                </button>
                <TryTraining />
              </div>
              {/* While there is nothing to trade with, what each order type does, one after another. */}
              <GuideCarousel />
            </div>
          }
        >
          {(a) => <Ticket panel={props.panel} account={a()} market={market()} />}
        </Show>
      </Show>
    </div>
  );
}

/** An account picked for a panel (Positions), or all of them: the Trade panel's switcher, "All accounts" first. */
export function AccountPicker(props: { value: string; onPick: (id: string) => void; all?: boolean }) {
  return <AccountSwitcher all={props.all} tip="Which account's positions and orders show" value={trade.accounts().find((a) => a.id === props.value)} onPick={props.onPick} />;
}

/** Where the account stands: its exchange, the line to it, and whether it only watches. In the quote's row
 * (`inline`) the exchange, network and wallet are left to the panel's title and account picker. An API key's
 * id is never shown. */
function AccountLine(props: { account: AccountRef; inline?: boolean }) {
  const a = () => props.account;
  const link = () => trade.links()[placeOf(a())] ?? 'closed';
  return (
    <div class="om-acctline" classList={{ inline: props.inline }}>
      <span class={`om-dot ${link()}`} data-tip={tlf('The line to {0}: {1}', VENUE_NAME[a().venue], tl(link()))} />
      <Show when={!props.inline}>
        <span>{VENUE_NAME[a().venue]}</span>
      </Show>
      <Show when={(!props.inline || a().venue === 'paper') && a().network === 'testnet'}>
        <span class="om-testnet">{netName(a().venue, a().network)}</span>
      </Show>
      <Show when={link() === 'open' && trade.rtts()[placeOf(a())]}>
        {(rtt) => {
          const ms = () => rtt().ms;
          const relayed = () => tlf("A ping to {0} and back through tradoor's server, as this network does not reach {0} itself. It is tried again in the background, and the line goes direct once it answers", VENUE_NAME[a().venue]);
          const relay = () => tl('relay');
          return (
            <>
              <span
                class="om-ping num"
                classList={{ slow: ms() >= 150, bad: ms() >= 400 }}
                data-tip={rtt().relayed ? relayed() : tlf('A ping to {0} and back, every 5 seconds: an order takes about this plus the signing', VENUE_NAME[a().venue])}
              >
                {ms() < 1000 ? ms() : (ms() / 1000).toFixed(1)}
                <span class="om-unit">{ms() < 1000 ? ' ms' : ' s'}</span>
              </span>
              <Show when={rtt().relayed}>
                <button type="button" class="om-relay" data-tap data-tip={`${relay().charAt(0).toUpperCase()}${relay().slice(1)}. ${relayed()}`}>
                  <Icon name="relay" size={16} stroke={2} />
                </button>
              </Show>
            </>
          );
        }}
      </Show>
      <Show when={!props.inline && a().venue !== 'paper' && VENUE_INFO[a().venue].connect === 'wallet'}>
        <span class="num dim">{short(a().owner)}</span>
      </Show>
      <Show when={a().mode === 'watch'}>
        <span class="badge">{tl('watch')}</span>
      </Show>
    </div>
  );
}

/** Why an account is not to be seen: without it, its zeros read as an empty account. */
export function Unread(props: { account: AccountRef }) {
  // Two accounts may go by one name: with its exchange's, where the name does not say it.
  const name = () => (props.account.label.includes(VENUE_NAME[props.account.venue]) ? props.account.label : `${VENUE_NAME[props.account.venue]} · ${props.account.label}`);
  return (
    <Show when={whyUnread(props.account.id)}>
      {(why) => (
        <div class="om-unread" role="status">
          <VenueLogo venue={props.account.venue} size={14} />
          <span>{turnedAway(why()) ? tlf('{0} does not serve the country this connection comes from. If a VPN is on, turn it off.', VENUE_NAME[props.account.venue]) : tlf('{0} did not load: {1}', name(), tl(why()))}</span>
        </div>
      )}
    </Show>
  );
}

export function Unlock() {
  const [pass, setPass] = createSignal('');
  const [error, setError] = createSignal('');
  const go = async () => {
    const no = await unlock(pass());
    setPass('');
    setError(no ?? '');
  };
  return (
    <div class="om-unlock">
      <span>{tl('The keys are locked.')}</span>
      <input class="om-input" type="password" placeholder={tl('Lock password')} value={pass()} onInput={(e) => setPass(e.currentTarget.value)} onKeyDown={(e) => e.key === 'Enter' && void go()} />
      <button class="dbtn" onClick={() => void go()}>
        {tl('Unlock')}
      </button>
      <Show when={error()}>
        <span class="warn">{tl(error())}</span>
      </Show>
    </div>
  );
}

const OrderGuide = lazy(() => import('../trade/OrderGuide'));
const GuideCarousel = lazy(() => import('../trade/OrderGuide').then((m) => ({ default: m.GuideCarousel })));

/** A kind tab's corner "?", seen on hover: opens the guide at that kind without picking it. */
const GuideCorner = (props: { kind: GuideKind; open: (k: GuideKind) => void }) => (
  <span class="om-q" data-tip="What is this order type?" onClick={(e) => (e.stopPropagation(), props.open(props.kind))}>
    ?
  </span>
);

function Ticket(props: { panel: TradePanelState; account: AccountRef; market: string }) {
  const a = () => props.account;
  const place = () => placeOf(a());
  const known = () => trade.markets()[place()];
  // Where tradoor trades an exchange's spot too, the ticket takes the one the chart shows, until the other is picked
  // here; a new market goes by its chart again. A pair is `BTC/USDT`, a perpetual `BTC`.
  const hasSpot = () => !!spotOn(a());
  const [product, setProduct] = createSignal<{ market: string; spot: boolean } | null>(null);
  const chosen = () => (product()?.market === props.market ? product()!.spot : null);
  const wantsSpot = () => hasSpot() && (chosen() ?? spotMarket(props.market));
  const perpCoin = createMemo(() => coinOfMarket(props.market, known()));
  const spotCoin = createMemo(() => (hasSpot() ? spotOfMarket(props.market, known()) : null));
  /** Spot's markets come after the perpetuals': until then a spot chart's ticket waits, never a perpetual's in its place. */
  const spotComing = () => wantsSpot() && !!known() && !spotRead(known());
  const coin = createMemo(() => (wantsSpot() ? (spotCoin() ?? (spotComing() || chosen() !== null ? null : perpCoin())) : (perpCoin() ?? (chosen() !== null ? null : spotCoin()))));
  const spot = () => !!coin() && isSpot(coin()!);
  const owner = `trade:${props.panel.id}`;
  // A market order's book too, for what it would fill at.
  createEffect(() => follow(owner, coin() ? { place: place(), coins: [coin()!], tickets: [{ account: a().id, coin: coin()! }], ladders: marketing() ? [coin()!] : [] } : null));
  // The account's DOM, opened from here as a tab of its own, follows the ticket's coin on the account's exchange.
  createEffect(
    on(coin, (c) => {
      const held = domOf(a().id);
      if (c && held) void venueMarket(a(), c).then((m) => m && marketOf(held) !== m && setPanelMarket(held.id, m));
    }, { defer: true }),
  );
  const openDom = async () => {
    const c = coin();
    if (!c) return;
    const m = await venueMarket(a(), c);
    if (!m) return toast({ tone: 'warn', title: 'No DOM for it', body: tlf('tradoor has no {0} {1} market to draw', VENUE_NAME[a().venue], c) });
    const held = domOf(a().id);
    if (held) {
      setPanelMarket(held.id, m);
      update((d) => {
        const tabs = tabsOf(d.root, held.id);
        if (tabs) activate(d, tabs.id, held.id);
        if (tabs?.dock) setDockOpen(tabs.id);
      });
      return focusPanel(held.id);
    }
    // Not linked: it stays on the account's exchange whatever the chart beside it shows.
    const panel = newPanel('dom', { link: null, market: m });
    writePref(`domAccount:${panel.id}`, JSON.stringify({ account: a().id, testnet: a().network === 'testnet' }));
    update((d) => addPanel(d, panel, tabsOf(d.root, props.panel.id)?.id ?? null, 'center'));
    focusPanel(panel.id);
  };
  onCleanup(() => follow(owner, null));

  // The ticket's kind — a plain order's, an algorithm's, or the basket — kept in this browser, not in the
  // workspace: what loads first carries none of the order system.
  const algoKey = `tradeKind:${props.panel.id}`;
  const stored = readJson(algoKey);
  // The Scale tab is the Scaler; the scale algorithm stays for commands. A ticket left on it opens the Scaler.
  // On spot there is no stop and no basket: a ticket left on one waits for the next perpetual.
  const [algo, setAlgo] = createSignal<AlgoKind | null>((ALGO_KINDS.find((k) => k.id === stored && k.id !== 'scale')?.id as AlgoKind) ?? null);
  const [plain, setPlain] = createSignal<PlainKind>(PLAIN.includes(stored as PlainKind) ? (stored as PlainKind) : 'limit');
  const kind = (): PlainKind => (spot() && plain() === 'stop' ? 'limit' : plain());
  const [basketOn, setBasket] = createSignal(stored === 'basket');
  const basket = () => !spot() && basketOn();
  const [guide, setGuide] = createSignal<GuideKind | null>(null);
  const [scaler, setScaler] = createSignal(stored === 'scaler' || stored === 'scale');
  const [hedge, setHedge] = createSignal(false);
  const setKind = (k: PlainKind) => (setAlgo(null), setBasket(false), setScaler(false), setPlain(k), writePref(algoKey, JSON.stringify(k)));
  const pickAlgo = (k: AlgoKind) => (setAlgo(k), setBasket(false), setScaler(false), writePref(algoKey, JSON.stringify(k)));
  const pickBasket = () => (setAlgo(null), setBasket(true), setScaler(false), writePref(algoKey, JSON.stringify('basket')));
  const pickScaler = () => (setAlgo(null), setBasket(false), setScaler(true), writePref(algoKey, JSON.stringify('scaler')));
  const info = () => (coin() ? known()?.get(coin()!) : undefined);
  const fixPx = (p: number) => inFull(Number(p.toFixed(info()?.pxDecimals ?? 4)));
  /** An order book or a DOM of this coin's gives it prices as a chart does; testnet's book, a testnet account alone. */
  const fits = (market: string, testnet = false) => !!coin() && (!testnet || a().network === 'testnet') && pricesOf(market, coin()!, known());
  /** A price clicked on the chart, an order book or a DOM, to the decimals the coin takes. */
  const picked = (set: (v: string) => void) => pickPrice((p) => set(fixPx(p)), fits);
  const dec = () => info()?.szDecimals ?? 4;
  /** Spot's ticks are finer than the six digits prices show in, and its best bid and ask read as one: to the tick here. */
  const quoted = (v: number | undefined) => (spot() && v ? formatPrice(v, info()?.pxDecimals) : price(v));
  const book = () => (coin() ? trade.books()[place()]?.[coin()!] : undefined);
  const mid = () => {
    const b = book();
    return b && b.bid > 0 && b.ask > 0 ? (b.bid + b.ask) / 2 : 0;
  };
  const state = () => trade.states()[a().id];
  const data = () => (coin() ? state()?.assetData[coin()!] : undefined);
  const position = () => state()?.positions.find((p) => p.coin === coin() && p.size !== 0);

  const [unit, setUnit] = createSignal<TicketUnit>('usd');
  const [amount, setAmount] = createSignal('');
  const [limitPx, setLimitPx] = createSignal('');
  const [trigger, setTrigger] = createSignal('');
  const [stopLimit, setStopLimit] = createSignal(false);
  const [reduceOn, setReduce] = createSignal(false);
  const reduce = () => !spot() && reduceOn();
  const [post, setPost] = createSignal(false);
  const [ioc, setIoc] = createSignal(false);
  const [exitsSet, setExitsOn] = createSignal(false);
  const exitsOn = () => !spot() && exitsSet();
  const [tp, setTp] = createSignal('');
  const [sl, setSl] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [last, setLast] = createSignal<{ ok: boolean; text: string } | null>(null);
  const [levOpen, setLevOpen] = createSignal(false);
  const [levValue, setLevValue] = createSignal(10);
  const [levCross, setLevCross] = createSignal(true);
  const when = useConditions(() => coin() ?? '');
  /** An order or an algorithm held until the ticket's conditions are met, when it has any. */
  const held = (base: { coin: string; buy: boolean; size: number; reduceOnly: boolean }, then: Extract<AlgoSpec, { kind: 'when' }>['then']): AlgoSpec | string | null => {
    const w = spot() ? null : when.value();
    if (w === null) return null;
    if (typeof w === 'string') return w;
    return { kind: 'when', account: a().id, ...base, conditions: w.conditions, join: w.join, then };
  };

  /** The price the size is worked out at: the limit's, the stop's, or the middle of the book. */
  const refPrice = () => {
    // An algorithm works from the book: a price left in the Limit tab is not its own.
    if (algo()) return mid();
    if (kind() === 'limit' && Number(limitPx()) > 0) return Number(limitPx());
    if (kind() === 'stop' && Number(trigger()) > 0) return stopLimit() && Number(limitPx()) > 0 ? Number(limitPx()) : Number(trigger());
    return mid();
  };
  /** The leverage margin is counted with: 0 till the exchange has said it, as a guess would size a real order. */
  const coinLev = () => spot() || data()?.guess ? 0 : data()?.leverage ?? 0;
  /** The saved order in the ticket (trade/OrderBoxes): its size filled in, its stop set by the side pressed. A size
   *  put in by hand lets it go, its stop with it. */
  const [box, setBox] = createSignal<OrderBox | null>(null);
  /** The leverage and margin mode that order brings, set on the exchange as it is sent: not where the ticket only reduces. */
  const levered = () => {
    const l = algo() || spot() || reduce() || basket() || scaler() ? undefined : box()?.lever;
    return l && { cross: l.cross, leverage: Math.min(l.x, info()?.maxLeverage || l.x) };
  };
  const lev = () => levered()?.leverage ?? coinLev();
  const gear = () => levered() ?? data();
  const size = () => ticketSize(Number(amount()), unit(), refPrice(), lev());
  const minimum = () => info() ? minimumCoins(refPrice(), dec(), info()!.minUsd, reduce()) : 0;
  // A margin amount belongs to this account and contract. Never carry it to spot or another account.
  const contract = createMemo(() => `${a().id}|${coin()}`);
  createEffect(on(contract, () => {
    if (unit() === 'margin') {
      setAmount('');
      setUnit('usd');
    }
    // Nor a share of one coin owned to another.
    if (sells()) setAmount('');
    setSells(null);
  }, { defer: true }));
  const worth = () => size() * refPrice();
  /** The size as sent: down to the coin's decimals, as every venue rounds it. */
  const sent = () => downTo(size(), dec());
  const tooSmall = () => size() > 0 && sent() < minimum();
  const marketing = () => kind() === 'market' && !algo() && !basket() && !scaler();
  /** What a market order of this size would fill at, each way, from the book's top levels. */
  const estimate = createMemo(() => {
    const c = coin();
    const d = c ? trade.depths()[place()]?.[c] : undefined;
    if (!marketing() || !d || !(size() > 0)) return null;
    const g = trade.guards().slippage;
    const buy = fillEstimate(d.asks, size(), true, g);
    const sell = fillEstimate(d.bids, size(), false, g);
    return buy || sell ? { buy, sell, guard: g } : null;
  });

  /** A share of the margin available, as exchanges count it: 10% of $9,860 at 50× is an order
   *  worth $49,300 that takes $986 of margin; never more than the most a buy can be. */
  /** The most an order could be worth: the margin available times the leverage, or less where the exchange caps it. */
  const topWorth = (own: { leverage: number } | null = levered() ?? null) => {
    const px = refPrice();
    // Spot: the coin free to sell, or the USDT free, less what a market order or an algorithm holds back for the slippage it may take.
    if (spot()) return selling() ? owned() * px : free('USDT') / (kind() === 'market' || algo() ? (1 + Math.min(0.05, Math.max(0.001, trade.guards().slippage))) * Math.max(1, (book()?.ask ?? 0) / px || 1) : 1);
    if (own) return freeFor(state(), coin()) * own.leverage;
    return px > 0 ? Math.min(freeFor(state(), coin()) * (data()?.leverage || 1), data()?.maxBuy ? data()!.maxBuy * px : Infinity) : 0;
  };
  /** What is owned on spot and free to trade, of a coin. */
  const free = (asset: string) => state()?.holdings?.find((h) => h.asset === asset)?.available ?? 0;
  /** The ticket's coin that can be sold, down to the size step the market takes. */
  const owned = () => downTo(free(baseOf(coin()!)), dec());
  /** Whether a side has enough for the smallest order: the coin owned to sell, or the USDT to buy with. */
  const enough = (sell: boolean) => {
    const worth = sell ? owned() * Math.max(refPrice(), mid()) : free('USDT');
    return worth > 0 && worth >= (info()?.minUsd ?? 0);
  };
  /** The side picked for the slider on spot, true to sell; none until one is. */
  const [sells, setSells] = createSignal<boolean | null>(null);
  /** The slider is a share of the coin owned, not of the USDT. */
  const selling = () => spot() && sharesCoin(sells(), enough(false), enough(true));
  /** All there is of a side, as the size; the slider is a share of it from here. */
  const sizeAll = (sell: boolean) => (setSells(sell), share(1));
  /** The size as a share of that: the slider's place. The slider sets it on the same scale, so the two agree. */
  const shareNow = () => (topWorth() > 0 ? Math.min(1, worth() / topWorth()) : 0);
  /** Where the order would be liquidated, bought or sold: a price, "none" where its margin covers a fall to 0, or a dash. */
  const liqText = (long: boolean) => {
    const lev = gear()?.leverage ?? 0;
    if (!(size() > 0) || !(lev > 0)) return '—';
    const at = orderLiq({ entry: refPrice(), size: size(), long, leverage: lev, maxLeverage: info()?.maxLeverage ?? 0, cross: gear()?.cross ?? true, free: freeFor(state(), coin()) });
    if (chartPrefs().hide) return liqPrice(at);
    // A short's on a big cross account can come out at 1000× the price (46,711,900): as out of reach as a long's
    // fall past 0, and as wide as the box, so past ten times the price it is "none" too.
    if (at !== null && !long && at > refPrice() * 10) return tl('none');
    return at === null ? (long && (info()?.maxLeverage ?? 0) > 0 ? tl('none') : '—') : price(at);
  };
  /** Convert the current value before switching, so choosing margin never multiplies an existing order. */
  const switchUnit = (to: TicketUnit) => {
    const value = ticketAmount(worth(), to, refPrice(), lev(), dec());
    setAmount(value > 0 ? inFull(value) : '');
    setUnit(to);
  };
  const boxOn = (): BoxOn => ({ account: state()?.value ?? 0, free: freeFor(state(), coin()), leverage: coinLev(), cross: data()?.cross ?? true, most: info()?.maxLeverage ?? 0, held: !!state()?.positions.some((p) => p.coin === coin() && p.size !== 0), coin: baseOf(coin() ?? ''), price: refPrice() });
  const pickBox = (to: OrderBox | null) => {
    const b = to && boxFits(to, baseOf(coin() ?? '')) ? to : null;
    // In the unit it was saved in, which the ticket works out itself as the price or the leverage moves.
    const own = b?.by === 'margin' || b?.by === 'coin' ? b.by : null;
    const worth = b && !own ? boxWorth(b, boxOn()) : 0;
    setBox(b);
    setUnit(own ?? 'usd');
    setAmount(own ? inFull(b!.amount) : worth > 0 ? String(Math.floor(worth * 100) / 100) : '');
    // The stop is the box's from here; one typed after it is the ticket's own again.
    if (b) setSl('');
  };
  // Another coin, another account, or the account's value come at last: the same box, sized again.
  // A memo, as the account's state is new many times a second: only a change of these sizes it, or a stop typed
  // in would be wiped by the next tick.
  const boxFor = createMemo(() => `${coin()}|${a().id}|${(state()?.value ?? 0) > 0}`);
  // A spot pair takes no stop, which every saved order has: there the box is let go.
  createEffect(on(boxFor, () => box() && (spot() ? setBox(null) : pickBox(box())), { defer: true }));
  /** The box's stop is the order's: not where the ticket only reduces, or has a stop typed in. */
  const boxed = () => (algo() || spot() || reduce() || (exitsOn() && sl().trim()) ? null : box());
  /** Where an order of this side would fill, for its stop to be measured from. */
  const entryOf = (buy: boolean) => {
    const best = (buy ? book()?.ask : book()?.bid) ?? 0;
    if (kind() === 'market') return (buy ? estimate()?.buy?.avg : estimate()?.sell?.avg) ?? best;
    if (kind() === 'stop') return Number(stopLimit() ? limitPx() : trigger()) || 0;
    return Number(limitPx()) > 0 ? limitFill(buy, Number(limitPx()), best) : 0;
  };
  const boxSl = (buy: boolean) => {
    const b = boxed();
    const at = entryOf(buy);
    return b && at > 0 ? Number(boxStop(b, buy, at).toFixed(info()?.pxDecimals ?? 4)) : 0;
  };
  const share = (f: number) => {
    setBox(null);
    const px = refPrice();
    const top = topWorth();
    if (!(top > 0) || !(px > 0)) return;
    // In the coin itself: a size in dollars would ask for more than is owned once the price falls.
    if (selling()) return void (setSells(true), setUnit('coin'), setAmount(inFull(downTo(owned() * f, dec()))));
    const worth = top * f;
    if (unit() === 'margin') return setAmount(lev() > 0 ? inFull(Math.floor((worth / lev()) * 100) / 100) : '');
    setAmount(unit() === 'coin' ? inFull(spot() ? downTo(worth / px, dec()) : Number((worth / px).toFixed(dec()))) : String(Math.floor(worth * 100) / 100));
  };

  // A limit's price is set once, when the tab or the coin changes, to the middle of the book, and then
  // left alone: a limit waits at its price, it does not follow the book (the Mid button sets it again).
  let filledFor = '';
  createEffect(() => {
    const at = `${kind()}|${coin() ?? ''}`;
    if (at === filledFor || (kind() !== 'limit' && !(kind() === 'stop' && stopLimit()))) return;
    const m = mid();
    if (!(m > 0)) return;
    filledFor = at;
    setLimitPx(inFull(Number(m.toPrecision(6))));
  });

  // What the ticket would place, previewed on the coin's chart while it is filled in: its entry,
  // and its take profit and stop with what each makes or loses. A line dragged moves its field.
  createEffect(() => {
    const c = coin();
    const lines: DraftLine[] = [];
    if (c && !algo() && !basket() && !scaler()) {
      const k = kind();
      const entry = k === 'limit' || (k === 'stop' && stopLimit()) ? Number(limitPx()) : k === 'stop' ? Number(trigger()) : mid();
      const sz = size();
      const what = sz > 0 ? ` ${coins(sz, dec())}` : '';
      if (k === 'limit' && entry > 0) lines.push({ price: entry, label: `Limit${what}`, tone: 'entry', field: 'limit' });
      if (k === 'stop' && Number(trigger()) > 0) lines.push({ price: Number(trigger()), label: `Stop${what}`, tone: 'entry', field: 'trigger' });
      if (k === 'stop' && stopLimit() && Number(limitPx()) > 0) lines.push({ price: Number(limitPx()), label: 'Limit once triggered', tone: 'entry', field: 'limit' });
      // A market order: where a long and a short would fill, walked down the book for this size, and how
      // far that is from the middle. A buy takes the asks above it, a sell the bids below: that, and the
      // levels a large order eats through, is why a market order fills off the price on the chart.
      if (k === 'market' && chartPrefs().marketLines) {
        const e = estimate();
        const m = mid();
        const off = (px: number) => (m > 0 ? ` · ${px >= m ? '+' : '−'}${((Math.abs(px - m) / m) * 100).toFixed(3)}%` : '');
        const part = (f: { filled: number }) => (f.filled < 1 ? ` · ${Math.round(f.filled * 100)}% fills` : '');
        const b = book();
        if (e?.buy) lines.push({ price: e.buy.avg, label: `▲ Market${what}${off(e.buy.avg)}${part(e.buy)}`, tone: 'buy' });
        else if (b?.ask) lines.push({ price: b.ask, label: `▲ Market at ask${off(b.ask)}`, tone: 'buy' });
        if (e?.sell) lines.push({ price: e.sell.avg, label: `▼ Market${what}${off(e.sell.avg)}${part(e.sell)}`, tone: 'sell' });
        else if (b?.bid) lines.push({ price: b.bid, label: `▼ Market at bid${off(b.bid)}`, tone: 'sell' });
      }
      // What it makes at the take profit, what it loses at the stop: the size, either way from the entry.
      const at = (px: number, sign: string) => (sz > 0 && entry > 0 ? ` ${sign}${usd(Math.abs(px - entry) * sz)} (${sign}${((Math.abs(px - entry) / entry) * 100).toFixed(2)}%)` : '');
      if (exitsOn() && !reduce() && Number(tp()) > 0) lines.push({ price: Number(tp()), label: `TP${at(Number(tp()), '+')}`, tone: 'tp', field: 'tp' });
      if (exitsOn() && !reduce() && Number(sl()) > 0) lines.push({ price: Number(sl()), label: `SL${at(Number(sl()), '−')}`, tone: 'sl', field: 'sl' });
      // A saved order's stop, on the side a resting limit is for: under the price a buy, over it a sell.
      if (k === 'limit' && boxed() && entry > 0 && mid() > 0) {
        const px = boxSl(entry < mid());
        if (px > 0) lines.push({ price: px, label: `SL${at(px, '−')}`, tone: 'sl' });
      }
    }
    setDraft(`ticket:${props.panel.id}`, c ? { account: a(), coin: c, lines, move: (f, p) => ({ limit: setLimitPx, trigger: setTrigger, tp: setTp, sl: setSl } as Record<string, (v: string) => void>)[f]?.(fixPx(p)) } : null);
  });
  onCleanup(() => setDraft(`ticket:${props.panel.id}`, null));

  // On the Limit and Stop tabs a click on a chart, an order book or a DOM sets the price (a drag still pans): no field to
  // focus first. A TP or SL field focused takes the next click instead, then this comes back.
  const chartPick = { set: (p: number) => (kind() === 'stop' ? setTrigger : setLimitPx)(fixPx(p)), clear: () => {
      const [value, set] = kind() === 'stop' ? [trigger(), setTrigger] : [limitPx(), setLimitPx];
      if (!value) return false;
      set('');
      return true;
    },
    fits,
    sticky: true,
  };
  createEffect(() => {
    const wants = !!coin() && !algo() && !basket() && !scaler() && (kind() === 'limit' || kind() === 'stop');
    const now = pricePick();
    if (wants && !now) setPricePick(chartPick);
    else if (!wants && now === chartPick) setPricePick(null);
  });
  onCleanup(() => pricePick() === chartPick && setPricePick(null));
  // Another tab, or TP / SL off: the field chosen before takes no more clicks. Safari moves no focus to a button or a tick
  // pressed, which is what lets go of it elsewhere.
  createEffect(on([kind, algo, basket, scaler, exitsOn], () => pricePick()?.at && setPricePick(null), { defer: true }));

  const send = async (buy: boolean) => {
    const c = coin();
    const sz = size();
    // The account as it was pressed: a leverage set first leaves time to pick another.
    const id = a().id;
    if (!c) return;
    const why = tl('Not a number: write it as 0.0002');
    if (unread(amount())) return setLast({ ok: false, text: `${tl('Size')}: ${why}` });
    if (!(sz > 0)) return setLast({ ok: false, text: 'Enter a size' });
    // Nor an order whose own price cannot be read, or is not there.
    if ((kind() === 'limit' || (kind() === 'stop' && stopLimit())) && !(Number(limitPx()) > 0)) return setLast({ ok: false, text: `${tl('Price')}: ${limitPx().trim() ? why : tl('Enter a price')}` });
    if (kind() === 'stop' && !(Number(trigger()) > 0)) return setLast({ ok: false, text: `${tl('Trigger')}: ${trigger().trim() ? why : tl('Enter a price')}` });
    // A take profit or stop that cannot be read stops the order: it never goes out without the one asked for.
    if (exitsOn() && !reduce() && (unread(tp()) || unread(sl()))) return setLast({ ok: false, text: `${unread(tp()) ? 'TP' : 'SL'}: ${tl('Not a price: write it as 44500.5')}` });
    // A saved order goes with its stop or not at all.
    const stopAt = boxSl(buy);
    if (boxed() && !(stopAt > 0 && stopAt < entryOf(buy) === buy)) return setLast({ ok: false, text: tl("The saved order's stop has no price yet") });
    const k: Kind = kind() === 'stop' ? (stopLimit() ? 'stopLimit' : 'stop') : kind();
    const req: Omit<OrderRequest, 'guards'> = {
      coin: c,
      buy,
      size: sz,
      kind: k,
      ...(k === 'limit' || k === 'stopLimit' ? { price: Number(limitPx()) } : {}),
      ...(k === 'stop' || k === 'stopLimit' ? { trigger: Number(trigger()) } : {}),
      tif: k === 'limit' ? (post() ? 'Alo' : ioc() ? 'Ioc' : 'Gtc') : undefined,
      reduceOnly: reduce(),
      ...(exitsOn() && !reduce() && Number(tp()) > 0 ? { tp: Number(tp()) } : {}),
      ...(exitsOn() && !reduce() && Number(sl()) > 0 ? { sl: Number(sl()) } : {}),
      ...(boxed() ? { sl: stopAt } : {}),
    };
    const wrapped = held({ coin: c, buy, size: sz, reduceOnly: reduce() }, { kind: 'order', req });
    if (typeof wrapped === 'string') return setLast({ ok: false, text: wrapped });
    setBusy(true);
    // The saved order's own leverage first: refused, nothing is sent.
    const g = levered();
    if (g && (g.leverage !== coinLev() || g.cross !== data()?.cross)) {
      const not = await leverage(id, c, g.leverage, g.cross);
      if (not) {
        setBusy(false);
        setLast({ ok: false, text: not });
        return toast({ title: 'Order refused', body: not, tone: 'warn' });
      }
    }
    // A spot sell of more than is owned says so beside the exchange's own words, which name no figure.
    const over = spot() && !buy && state()?.holdings && sent() > owned() ? tlf('Sells {0} {2}, {1} free to sell', coins(sent(), dec()), coins(owned(), dec()), baseOf(c)) : '';
    const said = wrapped ? await runAlgo(wrapped) : await order(id, req);
    const no = said && over ? `${tl(said)} · ${over}` : said;
    if (wrapped && !no) {
      setBusy(false);
      return setLast({ ok: true, text: 'Held: it goes out once its conditions are met (Positions → Algos)' });
    }
    setBusy(false);
    const done = trade.activity().find((x) => x.account === id);
    setLast(no ? { ok: false, text: no } : { ok: true, text: done ? `${done.what}${done.detail ? ` · ${done.detail}` : ''} · ${done.ms} ms` : 'Sent' });
    if (no) toast({ title: 'Order refused', body: no, tone: 'warn' });
  };

  const watching = () => a().mode !== 'trade';
  /** The most leverage this coin takes: the leverage slider's far end. */
  const levTop = () => Math.max(2, info()?.maxLeverage ?? 20);
  const locked = () => !watching() && trade.vault().locked;

  /** Spot or the perpetual, where the exchange has both for this coin. */
  const ProductPick = () => (
    <Show when={hasSpot() && (perpCoin() || spotCoin() || spotComing())}>
      <div class="om-seg om-product" role="tablist" aria-label={tl('Spot or perpetual')}>
        <For each={[true, false]}>
          {(s) => (
            <button
              role="tab"
              aria-selected={(coin() ? spot() : wantsSpot()) === s}
              classList={{ on: (coin() ? spot() : wantsSpot()) === s }}
              disabled={s ? !spotCoin() && !spotComing() : !perpCoin()}
              data-tip={s ? 'Buy and own the coin itself: no leverage, no liquidation' : 'The perpetual: long or short, with leverage'}
              onClick={() => (setProduct({ market: props.market, spot: s }), setAmount(''))}
            >
              <span>{s ? tl('Spot') : tl('Perp')}</span>
            </button>
          )}
        </For>
      </div>
    </Show>
  );

  return (
    <div class="om-ticket">
      <div class="om-form">
      <Show when={!coin()}>
        <AccountLine account={a()} />
        <ProductPick />
      </Show>
      <Show when={locked()}>
        <Unlock />
      </Show>
      <Show when={!trade.down()[placeOf(a())]}>
        <Unread account={a()} />
      </Show>
      <Show when={coin()} fallback={<p class="empty">{known() && !spotComing() ? tlf(wantsSpot() ? '{0} has no {1} spot market to trade.' : '{0} has no {1} perpetual to trade.', VENUE_NAME[a().venue], symbolOf(props.market)) : turnedAway(trade.down()[placeOf(a())]) ? tlf('{0} does not serve the country this connection comes from. If a VPN is on, turn it off.', VENUE_NAME[a().venue]) : trade.down()[placeOf(a())] ? tlf('{0} is not answering ({1}). Trying again every 15 seconds…', `${VENUE_NAME[a().venue]}${a().network === 'testnet' ? ' testnet' : ''}`, trade.down()[placeOf(a())]) : tlf("Reading {0}'s markets…", VENUE_NAME[a().venue])}</p>}>
        <div class="om-quote">
          <AccountLine account={a()} inline />
          <ProductPick />
          <span class="om-coin">{tickerOf(a().venue, coin()!)}</span>
          <span class="num bull" data-tip="Best bid">
            {quoted(book()?.bid)}
          </span>
          <span class="num bear" data-tip="Best ask">
            {quoted(book()?.ask)}
          </span>
          <span class="spacer" />
          <Show when={!isTrainingPanel(props.panel.id)}>
            <button class="tb om-dom-open" data-tip={tlf(a().network === 'testnet' ? "A DOM of {0}'s own testnet book for this coin, in a tab of its own: click a bid to buy, an ask to sell" : "A DOM of {0}'s own book for this coin, in a tab of its own: click a bid to buy, an ask to sell", VENUE_NAME[a().venue])} onClick={() => void openDom()}>
              DOM
            </button>
          </Show>
          <Show when={!spot()}>
          <button class="tb om-lever" disabled={watching()} data-tip="Leverage for this coin, and cross or isolated margin" onClick={() => (setLevValue(data()?.leverage || 10), setLevCross(data()?.cross ?? true), setLevOpen(!levOpen()))}>
            <span class="om-mode">{tl(!data()?.leverage ? 'Leverage' : data()!.cross ? 'Cross' : 'Isolated')}</span>
            <Show when={data()?.leverage}>{(x) => <span>{x()}×</span>}</Show>
          </button>
          </Show>
        </div>
        {/* The chart is of a market this exchange does not trade: said, as its orders go to the coin's other one. */}
        <Show when={elsewhere(props.market, a().venue, coin())}>{(m) => <p class="om-note warn">{tlf('This chart is priced in USDC. Your orders go to {0} on {1}.', m(), VENUE_NAME[a().venue])}</p>}</Show>
        <Show when={!spot()}>
          <Funding venue={a().venue} network={a().network} coin={coin()!} />
        </Show>
        <Show when={levOpen() && !spot()}>
          <div class="om-lev">
            <Slider
              value={(levValue() - 1) / (levTop() - 1)}
              set={(f) => setLevValue(Math.round(1 + f * (levTop() - 1)))}
              step={(dir, big) => setLevValue(Math.min(levTop(), Math.max(1, levValue() + dir * (big ? 5 : 1))))}
              text={`${levValue()}×`}
              marks
              always
              tip="Leverage: drag, click, or the mouse wheel, 1× a notch (Shift 5×)"
            />
            <select value={levCross() ? 'cross' : 'isolated'} onChange={(e) => setLevCross(e.currentTarget.value === 'cross')}>
              <option value="cross">{tl('Cross')}</option>
              <option value="isolated">{tl('Isolated')}</option>
            </select>
            <button
              class="dbtn"
              disabled={busy()}
              onClick={async () => {
                setBusy(true);
                const no = await leverage(a().id, coin()!, levValue(), levCross());
                setBusy(false);
                setLast(no ? { ok: false, text: no } : { ok: true, text: `${levCross() ? 'Cross' : 'Isolated'} ${levValue()}×` });
                if (!no) setLevOpen(false);
              }}
            >
              {tlx('button', 'Set')}
            </button>
          </div>
        </Show>
        <div class="om-seg om-kinds" role="tablist" aria-label={tl('Order kind')}>
          <For each={spot() ? (['market', 'limit'] as const) : (['market', 'limit', 'stop'] as const)}>
            {(k) => (
              <button role="tab" aria-selected={!algo() && !basket() && !scaler() && kind() === k} classList={{ on: !algo() && !basket() && !scaler() && kind() === k }} onClick={() => setKind(k)}>
                {k === 'market' ? tl('Market') : k === 'limit' ? tl('Limit') : tlx('order', 'Stop')}
                <GuideCorner kind={k} open={setGuide} />
              </button>
            )}
          </For>
          <For each={ALGO_KINDS}>
            {(k) =>
              k.id === 'scale' ? (
                <button role="tab" aria-selected={scaler()} classList={{ on: scaler(), algo: true }} data-tip="Ladders of limit orders by mouse: click the chart for each order, Scaled fills in a ladder, every field turns with the wheel; each order with its stop, the risk worked out" onClick={pickScaler}>
                  {tl('Scale')}
                  <GuideCorner kind="scale" open={setGuide} />
                </button>
              ) : (
                <button role="tab" aria-selected={algo() === k.id} classList={{ on: algo() === k.id, algo: true }} data-tip={k.tip} onClick={() => pickAlgo(k.id)}>
                  {tl(k.label)}
                  <GuideCorner kind={k.id} open={setGuide} />
                </button>
              )
            }
          </For>
          <Show when={!spot()}>
          <button role="tab" aria-selected={basket()} classList={{ on: basket(), algo: true }} data-tip="Several coins at once, long and short, each with its share of one size" onClick={pickBasket}>
            {tl('Basket')}
            <GuideCorner kind="basket" open={setGuide} />
          </button>
          </Show>
        </div>
        <Show when={guide()}>
          {(k) => (
            <Portal>
              <OrderGuide kind={k()} onClose={() => setGuide(null)} />
            </Portal>
          )}
        </Show>
        <Show when={!basket() && !scaler()} fallback={scaler() ? <Scaler account={a()} coin={coin()!} info={info()} book={book} fits={fits} watching={watching()} locked={locked()} /> : <Basket account={a()} coin={coin()!} />}>
        <Show when={!algo() && kind() === 'stop'}>
          <label class="om-field">
            <span>{tlx('order', 'Trigger')}</span>
            <input class="om-input num" inputmode="decimal" placeholder={price(mid())} value={trigger()} onInput={(e) => setTrigger(e.currentTarget.value)} {...picked(setTrigger)} data-tip="Type it, or click a price on the chart or the order book" />
          </label>
          <label class="om-check">
            <input type="checkbox" checked={stopLimit()} onChange={(e) => setStopLimit(e.currentTarget.checked)} /> {tl('A limit once triggered')}
          </label>
        </Show>
        <Show when={!algo() && (kind() === 'limit' || (kind() === 'stop' && stopLimit()))}>
          <label class="om-field">
            <span>{tl('Price')}</span>
            <input class="om-input num" inputmode="decimal" placeholder={tl('Price')} value={limitPx()} onInput={(e) => setLimitPx(e.currentTarget.value)} {...picked(setLimitPx)} data-tip="Type it, or click a price on the chart or the order book" />
            <button class="tb" data-tip="The middle of the book" onClick={() => mid() > 0 && setLimitPx(inFull(Number(mid().toPrecision(6))))}>
              {tl('Mid')}
            </button>
          </label>
        </Show>
        <label class="om-field">
          <span>{unit() === 'margin' ? tl('Margin') : unit() === 'usd' ? tl('Order value') : tl('Qty')}</span>
          <input class="om-input num" inputmode="decimal" placeholder="0" value={amount()} onInput={(e) => (setBox(null), setAmount(e.currentTarget.value))} />
          <select aria-label={tl('Size')} value={unit()} onChange={(e) => switchUnit(e.currentTarget.value as TicketUnit)}>
            <option value="usd">USD</option>
            <Show when={!spot()}>
              <option value="margin" disabled={!(lev() > 0)}>{tl('Margin')} · {isUsdc(coin()!) ? 'USDC' : a().venue === 'binance' ? 'USDT' : 'USD'}</option>
            </Show>
            <option value="coin">{baseOf(coin()!)}</option>
          </select>
        </label>
        {/* Spot: what there is to buy with and to sell, the one the slider is a share of lit. */}
        <Show when={spot()}>
          <div class="om-funds num" role="group" aria-label={tl('Available')}>
            <For each={[false, true]}>
              {(sell) => (
                <button
                  classList={{ on: selling() === sell, sell }}
                  aria-pressed={selling() === sell}
                  disabled={!enough(sell)}
                  data-tip={sell ? (enough(true) ? 'What you own of the coin and can sell. Click it to fill in all of it: nothing is sent until you press Sell' : 'Too little to sell: below the smallest order the exchange takes') : enough(false) ? 'Your USDT free to buy with. Click it to use all of it' : 'Too little to buy with: below the smallest order the exchange takes'}
                  onClick={() => sizeAll(sell)}
                >
                  <span>{sell ? tl('To sell') : tl('To buy with')}</span>
                  <b>{!state()?.holdings ? '—' : sell ? <Amount n={coins(owned(), dec())} of={baseOf(coin()!)} /> : <Amount n={coins(downTo(free('USDT'), 2), 2)} of="USDT" />}</b>
                  <small>{sell && state()?.holdings && owned() > 0 && mid() > 0 ? usd(owned() * mid()) : ''}</small>
                </button>
              )}
            </For>
          </div>
        </Show>
        {/* Half the slider, half what the size comes to: always there, so nothing moves in as the size is set. */}
        <div class="om-sizing" classList={{ boxed: !algo() && !spot() }}>
          <Slider value={shareNow()} set={share} disabled={spot() ? !(topWorth() > 0) : !freeFor(state(), coin())} marks always tip={selling() ? 'Of the coin you own and can sell: drag, click, or the mouse wheel (Shift 5%)' : spot() ? 'Of the USDT you have free to buy with: drag, click, or the mouse wheel (Shift 5%)' : 'Of the margin available, times the leverage: drag, click, or the mouse wheel (Shift 5%)'} />
          <dl class="om-sized num">
            <div>
              <dt>{tl('Qty')}</dt>
              <dd>{size() > 0 ? <Amount n={coins(sent(), dec())} of={baseOf(coin()!)} /> : '—'}</dd>
            </div>
            <div>
              <dt>{tl('Value')}</dt>
              <dd>{size() > 0 ? usd(sent() * refPrice()) : '—'}</dd>
            </div>
            <Show when={!spot()}>
            <div>
              <dt data-tip="What the order holds of your account: its value over the leverage">{tl('Margin')}</dt>
              <dd>{size() > 0 && (gear()?.leverage ?? 0) > 0 ? usd((sent() * refPrice()) / gear()!.leverage) : '—'}</dd>
            </div>
            <div>
              <dt data-tip="Where this order would be liquidated, opened alone at its price, with the margin mode and leverage set here. Your other positions on the account move it, so it is an estimate">
                {tl('Est. liq. long')}
              </dt>
              <dd class="om-liq">{liqText(true)}</dd>
            </div>
            <div>
              <dt data-tip="Where this order would be liquidated, opened alone at its price, with the margin mode and leverage set here. Your other positions on the account move it, so it is an estimate">
                {tl('Est. liq. short')}
              </dt>
              <dd class="om-liq">{liqText(false)}</dd>
            </div>
            {/* Where tradoor has a fee of its own in it: all of it, as if the order took, unless it can only rest. */}
            <Show when={a().partner}>
              {(p) => {
                const share = () => feeOf(a())[!algo() && kind() === 'limit' && post() ? 'maker' : 'taker'];
                return (
                  <div>
                    <dt data-tip={tlf("{0} as a taker, {1} as a maker: {2}'s own fee plus tradoor's {3}", rate(feeOf(a()).taker), rate(feeOf(a()).maker), VENUE_NAME[a().venue], rate(p().fee / 1e6))}>{tl('Fee')}</dt>
                    <dd>{size() > 0 ? `${usd(sent() * refPrice() * share())} · ` : ''}{rate(share())}</dd>
                  </div>
                );
              }}
            </Show>
            </Show>
          </dl>
          <Show when={!algo() && !spot()}>
            <OrderBoxes picked={box()} pick={pickBox} on={boxOn()} top={topWorth(null)} stopOff={!!box() && !boxed()} levered={!!levered()} />
          </Show>
        </div>
        <Show when={unit() === 'margin' && !(lev() > 0)}>
          <p class="om-note warn">{tl('Waiting for account leverage')}</p>
        </Show>
        <Show when={minimum() > 0 && !algo() && (tooSmall() || unit() === 'margin')}>
          <p class="om-note num" classList={{ warn: tooSmall(), dim: !tooSmall() }}
            data-tip="Estimated from the reference price, quantity precision and minimum order value. The exchange checks the final size.">
            {tl('Est. minimum')} · {coins(minimum(), dec())} {baseOf(coin()!)} · {usd(minimum() * refPrice())}
            <Show when={unit() === 'margin' && lev() > 0}> · {tl('Margin')} {usd(minimum() * refPrice() / lev())}</Show>
          </p>
        </Show>
        <Show when={estimate()}>
          {(e) => (
            <div class="om-est num" data-tip={tlf(a().network === 'testnet' ? "Walked down {0}'s testnet book, level by level, for this size. Past your {1} slippage guard the rest is cancelled." : "Walked down {0}'s book, level by level, for this size. Past your {1} slippage guard the rest is cancelled.", VENUE_NAME[a().venue], pct(e().guard, false))}>
              <span class="om-est-k">{tl('Est. fill')}</span>
              <For each={[['Buy', e().buy], ['Sell', e().sell]] as const}>
                {([side, f]) => (
                  <span class="om-est-side" classList={{ warn: !!f && (f.capped || f.filled < 1 || f.slip > 0.0025) }}>
                    <span class={side === 'Buy' ? 'bull' : 'bear'}>{tl(side)}</span> {f ? price(f.avg) : '—'}
                    <Show when={f}>
                      {(x) => (
                        <span class="dim">
                          {' '}
                          {side === 'Buy' ? '+' : '−'}
                          {(x().slip * 100).toFixed(2)}%{x().filled < 1 ? ` · ${tlf('{0}% fills', Math.round(x().filled * 100))}` : ''}
                        </span>
                      )}
                    </Show>
                  </span>
                )}
              </For>
            </div>
          )}
        </Show>
        <div class="om-opts">
          <Show when={!spot()}>
            <label class="om-check" data-tip="Only makes the position smaller: never opens or adds">
              <input type="checkbox" checked={reduce()} onChange={(e) => setReduce(e.currentTarget.checked)} /> {tl('Reduce only')}
            </label>
          </Show>
          <Show when={!algo() && kind() === 'limit'}>
            <label class="om-check" data-tip="Rests on the book or is cancelled: never takes, so it pays the maker fee">
              <input type="checkbox" checked={post()} onChange={(e) => (setPost(e.currentTarget.checked), e.currentTarget.checked && setIoc(false))} /> {tl('Post only')}
            </label>
            <label class="om-check" data-tip="Immediate or cancel: what does not fill at once is cancelled">
              <input type="checkbox" checked={ioc()} onChange={(e) => (setIoc(e.currentTarget.checked), e.currentTarget.checked && setPost(false))} /> IOC
            </label>
          </Show>
          <Show when={!algo() && kind() === 'market'}>
            <label class="om-check" data-tip="Where a long and a short would fill, as lines on the chart">
              <input type="checkbox" checked={chartPrefs().marketLines} onChange={(e) => setChartPrefs({ marketLines: e.currentTarget.checked })} /> {tl('Preview')}
            </label>
          </Show>
          {/* "Only when…" is hidden until the server holds the conditions: in the page, a closed tab drops them unsaid. */}
          <Show when={ONLY_WHEN && !spot()}>
            <label class="om-check" data-tip="Held until a price, a ratio, a candle or a time says so">
              <input type="checkbox" checked={when.on()} onChange={(e) => when.setOn(e.currentTarget.checked)} /> {tl('Only when…')}
            </label>
          </Show>
          <Show when={!algo() && !reduce() && !spot()}>
            <label class="om-check" data-tip="A take profit and a stop, live once the entry fills">
              <input type="checkbox" checked={exitsOn()} onChange={(e) => setExitsOn(e.currentTarget.checked)} /> TP / SL
            </label>
          </Show>
        </div>
        <Show when={when.on() && !spot()}>
          <ConditionsEditor state={when} coins={[...(known()?.keys() ?? [])].filter((c) => !isSpot(c)).sort()} />
        </Show>
        <Show when={!algo() && exitsOn() && !reduce()}>
          <div class="om-exits">
            <label class="om-field" data-tip="Type it, or click a price on the chart or the order book">
              <span class="bull">TP</span>
              <input class="om-input num" inputmode="decimal" placeholder={tl('Take profit')} value={tp()} onInput={(e) => setTp(e.currentTarget.value)} {...picked(setTp)} />
            </label>
            <label class="om-field" data-tip="Type it, or click a price on the chart or the order book">
              <span class="bear">SL</span>
              <input class="om-input num" inputmode="decimal" placeholder={tl('Stop loss')} value={sl()} onInput={(e) => setSl(e.currentTarget.value)} {...picked(setSl)} />
            </label>
          </div>
        </Show>
        <Show
          when={algo()}
          fallback={
            <div class="om-sides">
              <button class="om-buy" disabled={busy() || watching() || locked()} onClick={() => void send(true)}>
                <span>{spot() ? tl('Buy') : tl('Buy / Long')}</span>
                <Show when={boxSl(true)}>{(x) => <small class="num">SL {price(x())}</small>}</Show>
              </button>
              <button class="om-sell" disabled={busy() || watching() || locked()} onClick={() => void send(false)}>
                <span>{spot() ? tl('Sell') : tl('Sell / Short')}</span>
                <Show when={boxSl(false)}>{(x) => <small class="num">SL {price(x())}</small>}</Show>
              </button>
            </div>
          }
        >
          {(k) => <AlgoForm kind={k()} account={a().id} coin={coin()!} pick={picked} size={size} reduce={reduce} book={book} watching={watching()} locked={locked()} szDecimals={dec()} wrap={(spec) => held({ coin: spec.coin, buy: spec.buy, size: spec.size, reduceOnly: spec.reduceOnly }, { kind: 'algo', spec: spec as Exclude<AlgoSpec, { kind: 'when' }> })} />}
        </Show>
        </Show>
        <Show when={watching()}>
          <p class="dim om-note">{tl('Watching only: this account has no key to send orders with.')}</p>
        </Show>
        <Show when={last()}>{(l) => <p class={`om-note ${l().ok ? 'dim' : 'warn'}`}>{l().ok ? '✓' : '▲'} {tl(l().text)}</p>}</Show>
        <Show when={position()}>
          {(p) => (
            <div class="om-pos num">
              <span classList={{ bull: p().size > 0, bear: p().size < 0 }}>{p().size > 0 ? tl('Long') : tl('Short')}</span> {coins(p().size, dec())} @ {price(p().entry)}
              <span classList={{ bull: p().pnl > 0, bear: p().pnl < 0 }}>
                {usd(p().pnl, true)} ({pct(roeOf(a().venue, p()))})
              </span>
              <Show when={p().liquidation}>
                <span class="dim">{tl('liq')} {liqPrice(p().liquidation)}</span>
              </Show>
              <Show when={!watching()}>
                <span class="spacer" />
                <button class="tb" classList={{ on: hedge() }} data-tip="Cover it with the other side of another coin" onClick={() => setHedge(!hedge())}>
                  <span>{tl('Hedge')}</span>
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={hedge() && !watching() && position()}>{(p) => <Hedge account={a()} position={p()} />}</Show>
      </Show>
      <Show when={!spot() && state()}>
        {(s) => (
          <dl class="om-summary num">
            <dt>{tl('Account')}</dt>
            <dd>{usd(s().value)}</dd>
            <dt>{tl('Margin used')}</dt>
            <dd>{usd(s().marginUsed)}</dd>
            <dt>{tl('Available')}</dt>
            {/* Two dollars kept apart: what is free for this market, and which it is. */}
            <dd>{usd(freeFor(s(), coin()))}{s().usdcFree === undefined || s().usdcFree === s().withdrawable ? '' : coin() && isUsdc(coin()!) ? ' USDC' : s().usdcFree ? ' USDT' : ''}</dd>
          </dl>
        )}
      </Show>
      </div>
    </div>
  );
}

/** The DOM opened for an account, if one still is: kept in this browser, never in the workspace. */
function domOf(account: string): Panel | undefined {
  return Object.values(doc.panels).find((p) => p.type === 'dom' && (readJson(`domAccount:${p.id}`) as { account?: string } | null)?.account === account);
}

/** The account's exchange's own market for a coin, as the catalog names it: the DOM draws that one, not the chart's exchange. */
export async function venueMarket(a: AccountRef, coin: string): Promise<string | null> {
  return (await venueProduct(a, coin))?.market ?? null;
}

/** That market and its name in full, base and quote (BTCUSDT, BTCUSD): a coin alone says neither. */
export async function venueProduct(a: AccountRef, coin: string): Promise<{ market: string; symbol: string } | null> {
  // Training trades Binance's USDT perpetuals, its own chart's markets.
  if (a.venue === 'paper') return { market: `binance-perp:${coin}USDT`, symbol: `${coin}USDT` };
  if (isSpot(coin)) {
    const p = (await catalog()).products.find((p) => p.venue === spotOn(a) && p.quote === SPOT_QUOTE && p.base === baseOf(coin));
    return p ? { market: p.market, symbol: coin } : null;
  }
  const venue = `${a.venue}-perp`;
  const all = (await catalog()).products.filter((p) => p.venue === venue);
  // A testnet account opens the testnet market where there is one (BTC), so testnet orders are
  // never read against mainnet prices; a mainnet account never opens it.
  const test = all.filter((p) => isTestnetMarket(p.market));
  const live = all.filter((p) => !isTestnetMarket(p.market));
  const p = (a.network === 'testnet' ? productFor(test, coin) : undefined) ?? productFor(live, coin);
  return p ? { market: p.market, symbol: p.base + p.quote } : null;
}

/** The chart a coin of an account is shown on: that market's; else, priced in USDC with no chart of its own, another exchange's in USDC. */
export async function chartMarket(a: AccountRef, coin: string): Promise<string | null> {
  return (await venueMarket(a, coin)) ?? chartFor((await catalog()).products, a.venue, coin)?.market ?? null;
}

type PlainKind = 'market' | 'limit' | 'stop';
const PLAIN: PlainKind[] = ['market', 'limit', 'stop'];

/** The coin's funding: the rate the next settlement pays, and the time to it. */
function Funding(props: { venue: Venue; network: Network; coin: string }) {
  const [funding, setFunding] = createSignal<FundingNow | null>(null);
  const [now, setNow] = createSignal(Date.now());
  const read = () => void fundingNow(props.venue, props.network, props.coin, authHeaders).then(setFunding);
  createEffect(on(() => [props.venue, props.network, props.coin], () => (setFunding(null), read())));
  let minute = Math.floor(Date.now() / 60_000);
  const timer = setInterval(() => {
    setNow(Date.now());
    // Read again each minute, and so just after each settlement.
    if (Math.floor(Date.now() / 60_000) !== minute) (minute = Math.floor(Date.now() / 60_000)), read();
  }, 1000);
  onCleanup(() => clearInterval(timer));
  return (
    <Show when={funding()}>
      <div class="om-funding" data-tip="What the next funding pays. Above zero, longs pay shorts; below zero, shorts pay longs. The countdown is to that payment">
        <span class="dim">{tl('Funding rate / Countdown')}</span>
        <span class="num">
          {(funding()!.rate * 100).toFixed(4)}% / {countdown(funding()!.next - now())}
        </span>
      </div>
    </Show>
  );
}
