// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * Every account's positions, coins owned on spot, open orders, order history,
 * trades and what tradoor did, a tab each — all accounts together, with a column saying
 * whose, or one chosen in the toolbar. A position closes at the market or
 * halves; its take profit and stop are set in place; an order is cancelled
 * with a click; and the kill switch cancels every order and closes every
 * position of every account that trades.
 */
import { type Accessor, createEffect, createMemo, createResource, createSignal, For, type JSXElement, lazy, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { Portal } from 'solid-js/web';
import { formatClock, formatDateTime } from '../lib/timezone';
import { readJson, writePref } from '../lib/prefs';
import { toast } from '../lib/toasts';
import { cancel, chartPrefs, closePrefs, liqOf, flatten, fundingHistory, history, isRead, mmrFor, notClosed, openAccounts, order, placeOf, protectPrefs, reverse, setChartPrefs, trade, whyUnread } from '../trade/client';
import { distance, exitPnl, markOf } from '../trade/liq';
import { MMR_BAD, MMR_WARN, mmrText } from '../trade/mmr';
import { waitingExits } from '../trade/waiting-exits';
import { fundingWhileOpen, realizedOf } from '../trade/realized';
import { coins, liqPrice, pct, price, usd } from '../trade/format';
import { heldDecimals, baseOf, feeOf, futuresMoney, isExit, isSpot, isUsdc, LEFT, PAPER_ID, spotOn, VENUE_INFO, type AccountRef, type Fill, type FundingPay, type Holding, type OpenOrder, type PastOrder, type Position } from '../trade/protocol';
import { tickerOf } from '../trade/names';
import { Opening } from '../trade/Opening';
import '../trade/trade.css';
import type { PositionsPanelState } from '../workspace/model';
import { Amount } from '../trade/Amount';
import { AlgoList } from '../trade/AlgoForm';
import { KillAsk } from '../trade/KillAsk';
import { Icon } from '../lib/icons';
import { closedAnyway } from '../trade/reverse';
import { CloseDialog, TpslDialog, type Anchor } from '../trade/PositionDialogs';
import { AccountPicker, chartMarket, isTrainingPanel, Unread, useAccount, venueMarket, venueProduct } from './TradePanel';
import { lastOf, watchDay } from '../lib/day-feed';
import { isTestnetMarket } from '../lib/markets';
import { reprice } from '../trade/reprice';
import { setPanelMarket, targetChart } from '../workspace/store';
import { fillFocus, idle, mobile, setFillOnChart, setPositionsPanels, TRAINING_CHART } from '../app/ui';
import { tl, tlf, tlx } from '../lib/i18n';
import { EXCHANGES, ExchangeLogo, exchangeOfVenue } from '../lib/exchanges';
import { Owner } from '../trade/owner';
import { returnOf, roeOf, roiMargin } from '../trade/roi';
import { fillNames, moveOf, roundTrips, type Trip } from '../trade/round-trips';
import { keptReads } from '../trade/kept-reads';
import { keepItems } from '../trade/settle';
import { downTo } from '../trade/ticket-size';
import { LazyRows } from './lazy-rows';
import { tableSort, type SortTh } from './sort-table';
import type { Shot } from '../trade/card/shot';

/** The chart a coin of the account is shown on: training's own for training, else the one last used. */
const chartFor = (a: AccountRef): string | undefined => (a.venue === 'paper' ? TRAINING_CHART : targetChart()?.id);

/** A coin shown on the chart, as the account's own exchange lists it: its lines are on that one. */
async function showCoin(a: AccountRef, coin: string): Promise<string | undefined> {
  const chart = chartFor(a);
  const m = await chartMarket(a, coin);
  if (!chart) return void toast({ tone: 'warn', title: 'No chart to show it on', body: 'Open a chart panel first' });
  if (!m) return void toast({ tone: 'warn', title: tlf('No {0} chart', coin), body: tlf('tradoor has no market for {0} on this exchange', coin) });
  setPanelMarket(chart, m);
  return m;
}

/** Each market's name in full, its quote too (BTCUSDT, BTCUSD), looked up once for all the rows it is in: none until the catalog says. */
const marketNames = new Map<string, Accessor<string | undefined>>();
function marketName(a: AccountRef, coin: string): string | undefined {
  const key = `${a.venue}|${a.network}|${coin}`;
  let name = marketNames.get(key);
  if (!name) {
    const [said, say] = createSignal<string>();
    marketNames.set(key, (name = said));
    // Not answered, or not listed yet: the next row drawn asks again.
    const again = () => void marketNames.delete(key);
    venueProduct(a, coin).then((p) => (p ? void say(p.symbol) : again()), again);
  }
  return name();
}

/** A coin in a row: a click shows it on the chart. */
function Coin(props: { a: AccountRef; coin: string; /** Shown for it: the market's name when left out. */ label?: string; children?: JSXElement; /** A position's side: a bar before the coin, green long, red short. */ long?: boolean }) {
  const show = () => showCoin(props.a, props.coin);
  const name = () => marketName(props.a, props.coin) ?? (isUsdc(props.coin) ? tickerOf(props.a.venue, props.coin) : props.coin);
  return (
    <td class="om-coin" classList={{ 'om-long': props.long === true, 'om-short': props.long === false }} title={props.long === undefined ? undefined : tl(props.long ? 'Long' : 'Short')}>
      {/* One line, each part centred on it: the coin, then its side, leverage and owner. */}
      <span class="om-coinline">
        <button class="om-coinlink" data-tip={tlf('Show {0} on the chart', name())} onClick={() => void show()}>
          <span>{props.label ?? name()}</span>
        </button>
        {props.children}
      </span>
    </td>
  );
}

type Tab = 'positions' | 'balances' | 'orders' | 'history' | 'fills' | 'funding' | 'algos' | 'activity' | 'extra';
const PnlCard = lazy(() => import('../trade/PnlCard').then((m) => ({ default: m.PnlCard })));
/** Drawn from what was read of the accounts; the others ask, or tell of tradoor's own. */
const FROM_STATE = new Set<Tab>(['positions', 'balances', 'orders', 'fills']);
const TABS: { id: Tab; label: string }[] = [
  { id: 'positions', label: 'Positions' },
  { id: 'balances', label: 'Balances' },
  { id: 'orders', label: 'Orders' },
  { id: 'history', label: 'Order history' },
  { id: 'fills', label: 'Trades' },
  { id: 'funding', label: 'Funding' },
  { id: 'algos', label: 'Algos' },
  { id: 'activity', label: 'Activity' },
];

const FUNDING_DAYS = 30;
/** Past orders and funding, as last read: a tab opened again shows them at once. */
const pastReads = keptReads<PastOrder>(history, (o) => `${o.coin}|${o.oid}|${o.statusTime}`, 5_000, (a) => a === PAPER_ID);
const fundingReads = keptReads<FundingPay>((a) => fundingHistory(a, Date.now() - FUNDING_DAYS * 86_400_000), (f) => `${f.coin}|${f.time}|${f.amount}`, 60_000, (a) => a === PAPER_ID);
/** Each account's closed trades, worked again only when its fills or a position's size change. */
const tripsMade = new Map<string, { fills: Fill[]; sizes: string; trips: Trip[] }>();

/**
 * `extra`: a tab of the page's own after the panel's (Training's statistics).
 */
/** The tab each panel shows, for the page's life: a phone's panel opens again on what was picked in this visit. */
const visited = new Map<string, Tab>();

export default function PositionsPanel(props: { panel: PositionsPanelState; extra?: { label: string; view: () => JSXElement } }) {
  onMount(openAccounts);
  // The share card's code and artwork, in a quiet moment: it then opens as its button is pressed. Not had now, it is asked for again at the press.
  onMount(() => idle(() => void PnlCard.preload().catch(() => {})));
  // Kept in this browser: what loads first carries none of the order system.
  const tabKey = `positionsTab:${props.panel.id}`;
  const stored = readJson(tabKey) as Tab;
  const every = () => (props.extra ? [...TABS, { id: 'extra' as Tab, label: props.extra.label }] : TABS);
  // A phone opens on Positions after a load, not on the tab last used at the desk: its bottom button says
  // "Positions 5" and showed an empty Algos tab half off the edge. Within a visit it keeps what was picked.
  const first = mobile() ? visited.get(tabKey) ?? 'positions' : stored;
  const [tab, setTab] = createSignal<Tab>(every().some((t) => t.id === first) ? first : 'positions');
  let table: HTMLDivElement | undefined;
  const pickTab = (t: Tab) => {
    // Another tab starts at its top, not as far down as the last was scrolled.
    if (t !== tab() && table) table.scrollTop = 0;
    setTab(t);
    visited.set(tabKey, t);
    writePref(tabKey, JSON.stringify(t));
  };
  const { chosen, pick } = useAccount(props.panel.id);
  // All accounts are the real ones: training's shows where it is picked, and in Training.
  const shown = createMemo(() => trade.accounts().filter((a) => (chosen() ? a.id === chosen() : a.venue !== 'paper')));
  const many = () => !chosen() && shown().length > 1;
  // Balances only where an account shown trades spot in tradoor, or the tab is open already.
  const tabs = createMemo(() => every().filter((t) => t.id !== 'balances' || tab() === 'balances' || shown().some(spotOn)));
  const training = isTrainingPanel(props.panel.id);
  // Each item keeps its row object while the account keeps the item (trade/settle.ts), so a table
  // redraws only the rows that changed, not all of them on every price.
  const wraps = new WeakMap<object, { a: AccountRef; item: unknown }>();
  const same = <T,>(x: T[], y: T[]) => x.length === y.length && x.every((v, i) => v === y[i]);
  const lists = <K extends 'positions' | 'holdings' | 'orders' | 'fills'>(k: K) => createMemo(() => shown().map((a) => trade.states()[a.id]?.[k] ?? []), undefined, { equals: same });
  const rows = <T extends object>(each: T[][]) =>
    shown().flatMap((a, i) =>
      (each[i] ?? []).map((item) => {
        let w = wraps.get(item) as { a: AccountRef; item: T } | undefined;
        if (!w || w.a !== a) wraps.set(item, (w = { a, item }));
        return w;
      }),
    );
  const [posLists, holdingLists, orderLists, fillLists] = [lists('positions'), lists('holdings'), lists('orders'), lists('fills')];
  const holdings = createMemo(() => rows(holdingLists()), undefined, { equals: same });
  /** What each account shown holds: its futures money where that is apart, then its coins. */
  const owned = createMemo((): HoldingRow[] => {
    if (tab() !== 'balances') return [];
    const coins = holdings();
    return shown().flatMap((a) => {
      const item = futuresMoney(a, trade.states()[a.id]);
      return [...(item ? [{ a, item, futures: true }] : []), ...coins.filter((r) => r.a === a)];
    });
  });
  const positions = createMemo(() => rows(posLists()).filter((r) => r.item.size !== 0), undefined, { equals: same });
  const orders = createMemo(() => rows(orderLists()).sort((x, y) => y.item.time - x.item.time), undefined, { equals: same });
  // The Trades tab: a row a trade closed (its fills together), or every fill as the exchange gives it.
  const viewKey = `fillView:${props.panel.id}`;
  const [fillView, setFillViewSignal] = createSignal<'trades' | 'fills'>(readJson(viewKey) === 'fills' ? 'fills' : 'trades');
  const setFillView = (v: 'trades' | 'fills') => (setFillViewSignal(v), writePref(viewKey, JSON.stringify(v)));
  // Thousands of fills: merged and sorted only while their tab is looked at.
  const showing = (v: 'trades' | 'fills') => tab() === 'fills' && fillView() === v;
  const fills = createMemo(() => (showing('fills') ? rows(fillLists()).sort((x, y) => y.item.time - x.item.time).slice(0, 500) : []), undefined, { equals: same });
  // Worked again only when the fills or a position's size change, not on every price.
  const sizesOf = (a: AccountRef) => (trade.states()[a.id]?.positions ?? []).map((p) => `${p.coin}:${p.size}`).join();
  const sizes = createMemo(() => shown().map(sizesOf).join('|'));
  /** What an account holds of a coin now, signed. */
  const heldOf = (a: AccountRef) => (coin: string) => (trade.states()[a.id]?.positions ?? []).filter((p) => p.coin === coin).reduce((s, p) => s + p.size, 0);
  const tripsOf = (a: AccountRef, list: Fill[]): Trip[] => {
    const was = tripsMade.get(a.id), held = sizesOf(a);
    if (was && was.fills === list && was.sizes === held) return was.trips;
    const trips = keepItems(was?.trips ?? [], roundTrips(list.filter((f) => !isSpot(f.coin)), heldOf(a)), (t) => `${t.coin}|${t.opened}|${t.closed}`);
    tripsMade.set(a.id, { fills: list, sizes: held, trips });
    return trips;
  };
  const trips = createMemo(
    () => {
      if (!showing('trades')) return [];
      const each = fillLists();
      sizes();
      return untrack(() => rows(shown().map((a, i) => tripsOf(a, each[i] ?? []))).sort((x, y) => y.item.closed - x.item.closed).slice(0, 500));
    },
    undefined,
    { equals: same },
  );
  // What a fill did, where its exchange says only that it bought or sold: from the position before it.
  const names = createMemo(() => {
    const out = new Map<string, string>();
    if (tab() !== 'fills' || fillView() !== 'fills') return out;
    const each = fillLists();
    sizes();
    untrack(() => shown().forEach((a, i) => fillNames(each[i] ?? [], heldOf(a), trade.states()[a.id]?.twoSided).forEach((dir, tid) => out.set(`${a.id}|${tid}`, dir))));
    return out;
  });
  // Past orders, and funding (its own rows, and each closed trade's share of it; the last 30 days, Bitget keeps no
  // longer a window), read from each exchange when a tab that shows them opens. An account not connected yet
  // answers nothing: asked again once it is read.
  const ids = createMemo(() => shown().map((a) => a.id), undefined, { equals: same });
  const connected = createMemo(() => ids().filter(isRead).length);
  createEffect(() => {
    const t = tab(), of = ids();
    connected();
    untrack(() => (t === 'history' ? pastReads.read(of) : t === 'fills' || t === 'funding' ? fundingReads.read(of) : undefined));
  });
  const past = createMemo(() => (tab() === 'history' ? rows(shown().map((a) => pastReads.of(a.id))).sort((x, y) => y.item.statusTime - x.item.statusTime).slice(0, 1000) : []), undefined, { equals: same });
  const funding = createMemo(() => (tab() === 'fills' || tab() === 'funding' ? rows(shown().map((a) => fundingReads.of(a.id))).sort((x, y) => y.item.time - x.item.time) : []), undefined, { equals: same });
  // A fill's mark clicked on a chart: its trades, here, lit up a moment and brought into view.
  setPositionsPanels((n) => n + 1);
  onCleanup(() => setPositionsPanels((n) => n - 1));
  const [lit, setLit] = createSignal<Set<string>>(new Set());
  let unlight: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(fillFocus, (f) => {
      if (!f) return;
      if (chosen() && chosen() !== f.account) pick(f.account, true);
      pickTab('fills');
      setFillViewSignal('fills');
      setLit(new Set(f.tids.map((t) => `${f.account}|${t}`)));
      clearTimeout(unlight);
      unlight = setTimeout(() => setLit(new Set<string>()), 4_000);
      requestAnimationFrame(() => document.querySelector(`[data-panel="${props.panel.id}"] tr.om-lit, .om-fills tr.om-lit`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    }, { defer: true }),
  );
  onCleanup(() => clearTimeout(unlight));
  const [confirm, setConfirm] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const trading = () => shown().some((a) => a.mode === 'trade');
  const worthOf = (a: AccountRef) => (trade.states()[a.id]?.value ?? 0) + (VENUE_INFO[a.venue].spotApart ? (trade.states()[a.id]?.holdings ?? []).reduce((s, h) => s + h.value, 0) : 0);
  const total = () => shown().reduce((s, a) => s + worthOf(a), 0);
  // Not read, an account holds nothing here: that is not to be taken for an empty one.
  const blank = () => FROM_STATE.has(tab()) && shown().length > 0 && !shown().some((a) => isRead(a.id));
  const running = () => trade.algos().filter((x) => (x.status === 'running' || x.status === 'paused') && shown().some((a) => a.id === x.spec.account)).length;
  const count = (t: Tab) => (t === 'positions' ? positions().length : t === 'orders' ? orders().length : t === 'algos' ? running() : 0);
  // Too narrow for the tabs, a dropdown of them: cut at the edge, Funding and Activity could not be reached.
  // Back to tabs once the width they took is there again, so it never flickers between the two.
  const [folded, setFolded] = createSignal(false);
  let bar!: HTMLDivElement;
  let needs = 0;
  onMount(() => {
    const fit = () => {
      if (!folded() && bar.scrollWidth > bar.clientWidth + 1) (needs = bar.scrollWidth), setFolded(true);
      else if (folded() && bar.clientWidth >= needs) setFolded(false);
    };
    const watch = new ResizeObserver(fit);
    watch.observe(bar);
    onCleanup(() => watch.disconnect());
  });
  createEffect(on([tabs, () => positions().length, () => orders().length], () => folded() || queueMicrotask(() => bar.scrollWidth > bar.clientWidth + 1 && ((needs = bar.scrollWidth), setFolded(true)))));
  /** The accounts the kill switch reaches: the one shown, or every real one that trades. */
  const killed = () => trade.accounts().filter((a) => (chosen() ? a.id === chosen() : a.mode === 'trade' && a.venue !== 'paper'));
  const kill = async () => {
    setBusy(true);
    const no = await flatten(chosen() || null, null);
    setBusy(false);
    setConfirm(false);
    toast(no ? { tone: 'warn', title: 'Not all closed', body: no } : { tone: 'info', title: 'Kill switch', body: 'Every order cancelled, every position closed' }, no ? 12_000 : 5_000);
  };
  const killable = () => trading() && (positions().length > 0 || orders().length > 0);
  // Nothing left to close, and the question goes: it must not come back by itself with the next position.
  createEffect(() => !killable() && setConfirm(false));
  // Whose positions these are, their worth, and the kill switch: at the end of the tabs, or on a phone a row under
  // them. There the tabs scroll, and the account was squeezed to nothing beneath the kill switch, out of view.
  const tools = () => (
    <>
      <Show when={trade.accounts().length && (!training || mobile())}>
        <span class="num dim om-total" data-tip="What the accounts shown are worth together">
          {/* Training's one account has no picker to stand beside: named here, and on a wider screen over the chart. */}
          {training && `${tl('Equity')} `}
          {shown().some((a) => isRead(a.id)) ? usd(total()) : '—'}
        </span>
      </Show>
      <Show when={trade.accounts().length && !training}>
        <AccountPicker all value={chosen()} onPick={pick} />
      </Show>
      {/* A phone has no top bar for the eye (TradeTop): it stands here, beside the kill switch. */}
      <Show when={mobile() && trade.accounts().length}>
        <button class="tb om-eye" classList={{ hiding: chartPrefs().hide }} aria-pressed={chartPrefs().hide} aria-label={tl('Hide amounts')} onClick={() => setChartPrefs({ hide: !chartPrefs().hide })}>
          <Icon name={chartPrefs().hide ? 'eyeOff' : 'eye'} size={18} />
        </button>
      </Show>
      <Show when={killable()}>
        <button class="tb om-kill" data-tip={chosen() ? "Cancel this account's orders and close its positions at the market" : 'Cancel every order and close every position, in every account that trades'} onClick={() => setConfirm(true)}>
          <Icon name="warn" size={mobile() ? 14 : 12} />
          <span>{tl('Kill switch')}</span>
        </button>
        <Show when={confirm()}>
          <KillAsk accounts={killed()} one={!!chosen()} busy={busy()} onYes={() => void kill()} onNo={() => setConfirm(false)} />
        </Show>
      </Show>
    </>
  );
  return (
    <div class="panelcol tradepanel">
      <div class="toolbar" ref={bar}>
        <Show when={folded() && !mobile()}>
          <select class="om-tabsel" aria-label={tl('Tab')} onChange={(e) => pickTab(e.currentTarget.value as Tab)}>
            <For each={tabs()}>
              {(t) => (
                <option value={t.id} selected={tab() === t.id}>
                  {tl(t.label)}
                  {count(t.id) > 0 ? ` (${count(t.id)})` : ''}
                </option>
              )}
            </For>
          </select>
        </Show>
        <For each={folded() && !mobile() ? [] : tabs()}>
          {(t) => (
            <button
              class="tb"
              classList={{ on: tab() === t.id }}
              onClick={() => pickTab(t.id)}
              // The tab shown, whole in view where the row scrolls (a phone's): never cut at the edge.
              ref={(el) => queueMicrotask(() => tab() === t.id && el.scrollIntoView({ block: 'nearest', inline: 'nearest' }))}
            >
              <span>{tl(t.label)}</span>
              <Show when={t.id === 'positions' && positions().length > 0}>
                <span class="om-n">{positions().length}</span>
              </Show>
              <Show when={t.id === 'orders' && orders().length > 0}>
                <span class="om-n">{orders().length}</span>
              </Show>
              <Show when={t.id === 'algos' && running() > 0}>
                <span class="om-n">{running()}</span>
              </Show>
            </button>
          )}
        </For>
        <span class="spacer" />
        <Show when={!mobile()}>{tools()}</Show>
      </div>
      <Show when={mobile() && trade.accounts().length > 0}>
        <div class="om-posbar">{tools()}</div>
      </Show>
      <Show when={trade.ready() || (training && trade.accounts().length > 0)} fallback={<Opening />}>
        <Show when={trade.accounts().length} fallback={<p class="empty">{tl('Add an account in a Trade panel (its Accounts button) to see its positions here.')}</p>}>
          <div class="om-table" ref={table}>
            <For each={shown()}>{(a) => <Unread account={a} />}</For>
            <Show when={blank() && !shown().some((a) => whyUnread(a.id))}>
              <p class="empty">{tl('Reading…')}</p>
            </Show>
            <Show when={tab() === 'positions' && !blank()}>
              <Positions list={positions()} many={many()} />
            </Show>
            <Show when={tab() === 'balances' && !blank()}>
              <Balances list={owned()} many={many()} reading={shown().some((a) => spotOn(a) && a.mode === 'trade' && !trade.states()[a.id]?.holdings)} />
            </Show>
            <Show when={tab() === 'orders' && !blank()}>
              <Orders list={orders()} many={many()} />
            </Show>
            <Show when={tab() === 'history'}>
              <History accounts={shown()} list={past()} reading={pastReads.reading(ids())} many={many()} refetch={() => pastReads.read(ids(), true)} />
            </Show>
            <Show when={tab() === 'fills' && !blank()}>
              <div class="om-fillview" role="tablist">
                <button role="tab" aria-selected={fillView() === 'trades'} classList={{ on: fillView() === 'trades' }} data-tip="A row a trade: from the position opening to its closing, however many fills it took" onClick={() => setFillView('trades')}>
                  <span>{tl('Closed trades')}</span>
                </button>
                <button role="tab" aria-selected={fillView() === 'fills'} classList={{ on: fillView() === 'fills' }} data-tip="Every fill, as the exchange gives it" onClick={() => setFillView('fills')}>
                  <span>{tl('Every fill')}</span>
                </button>
              </div>
              <Show when={fillView() === 'trades'} fallback={<Fills list={fills()} many={many()} lit={lit()} names={names()} />}>
                <Trips list={trips()} many={many()} funding={funding()} />
              </Show>
            </Show>
            <Show when={tab() === 'funding'}>
              <FundingList list={funding()} loading={fundingReads.reading(ids())} many={many()} refetch={() => fundingReads.read(ids(), true)} />
            </Show>
            <Show when={tab() === 'activity'}>
              <Activity accounts={shown()} many={many()} />
            </Show>
            <Show when={tab() === 'extra' && props.extra}>
              {(x) => x().view()}
            </Show>
            <Show when={tab() === 'algos'}>
              <Show when={trade.algos().some((x) => shown().some((a) => a.id === x.spec.account))} fallback={<p class="empty">{tl('Chases, TWAPs, scales and swarms started from a Trade panel show here while they run.')}</p>}>
                <div class="om-algos-tab">
                  <AlgoList account={chosen() || undefined} all many={many()} />
                </div>
              </Show>
            </Show>
          </div>
        </Show>
      </Show>
    </div>
  );
}

const marketOf = (a: AccountRef, coin: string) => trade.markets()[placeOf(a)]?.get(coin);
const dec = (a: AccountRef, coin: string) => heldDecimals(a.venue, coin, marketOf(a, coin));
const mark = (a: AccountRef, coin: string) => {
  const b = trade.books()[placeOf(a)]?.[coin];
  return b && b.bid > 0 && b.ask > 0 ? (b.bid + b.ask) / 2 : null;
};

function Who(props: { a: AccountRef; many: boolean }) {
  return (
    <Show when={props.many}>
      <td class="om-who" data-l={tl('Account')}>
        <Owner a={props.a} />
      </td>
    </Show>
  );
}

type HoldingRow = { a: AccountRef; item: Holding; /** Its futures money, not a coin on spot. */ futures?: boolean };
const holdingKey = (r: HoldingRow) => `${r.a.id}|${r.futures ? 'futures' : r.item.asset}`;

/** The coins owned on spot, each account's, the most worth first; sold at the market with two clicks. */
function Balances(props: { list: HoldingRow[]; many: boolean; reading: boolean }) {
  // At the price now where the pair is followed, else as the exchange last said it.
  const at = (r: HoldingRow) => (r.item.asset === 'USDT' ? 1 : (r.item.coin && mark(r.a, r.item.coin)) || (r.item.amount > 0 ? r.item.value / r.item.amount : 0));
  const worth = (r: HoldingRow) => r.item.amount * at(r);
  const { sorted, Th } = tableSort<HoldingRow>('balances', {
    account: (r) => r.a.label,
    coin: (r) => r.item.asset,
    amount: (r) => r.item.amount,
    available: (r) => r.item.available,
    price: (r) => at(r) || null,
    value: (r) => worth(r) || null,
  });
  // By account and coin, not by row: a balance that moves is a new row object, and a row asked to sell must stay itself.
  const byKey = createMemo(() => new Map(props.list.map((r) => [holdingKey(r), r])));
  const keys = createMemo(() => sorted(props.list).map(holdingKey), undefined, { equals: (x, y) => x.join() === y.join() });
  return (
    <Show when={props.list.length} fallback={<p class="empty">{props.reading ? tl('Reading…') : tl('No coins owned on spot.')}</p>}>
      <table class="om-orders om-balances">
        <thead>
          <tr>
            <Th col="coin">{tl('Coin')}</Th>
            <Show when={props.many}>
              <Th col="account">{tl('Account')}</Th>
            </Show>
            <Th col="amount" num>{tl('Amount')}</Th>
            <Th col="available" num tip={tl('Free to sell: the rest is held by open orders')}>{tl('Available')}</Th>
            <Th col="price" num>{tl('Price')}</Th>
            <Th col="value" num>{tl('Value')}</Th>
            <th />
          </tr>
        </thead>
        <tbody>
          <For each={keys()}>
            {(key) => {
              // The last row said, while the coin is on its way out of the list.
              const r = createMemo<HoldingRow>((was) => byKey().get(key) ?? was!);
              return <BalanceRow r={r()} at={at(r())} worth={worth(r())} many={props.many} />;
            }}
          </For>
        </tbody>
      </table>
    </Show>
  );
}

function BalanceRow(props: { r: HoldingRow; at: number; worth: number; many: boolean }) {
  const h = () => props.r.item;
  const a = () => props.r.a;
  const places = () => (h().coin ? dec(a(), h().coin!) : props.r.futures || h().asset === 'USDT' ? 2 : 8);
  /** What can be sold: what is free, at the size step the market takes. */
  const free = () => downTo(h().available, places());
  /** All of it, the part under that step too: eight digits where there are so many. */
  const whole = () => (h().coin ? Math.max(places(), 8 - String(Math.trunc(h().amount)).length) : places());
  const sells = () => a().mode === 'trade' && !!h().coin;
  const enough = () => free() > 0 && free() * props.at >= (marketOf(a(), h().coin!)?.minUsd ?? 0);
  const [asked, setAsked] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  let forget: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(forget));
  const sell = async () => {
    clearTimeout(forget);
    if (!asked()) return void (setAsked(true), (forget = setTimeout(() => setAsked(false), 4_000)));
    setAsked(false);
    setBusy(true);
    const no = await order(a().id, { coin: h().coin!, buy: false, size: free(), kind: 'market' });
    setBusy(false);
    if (no) toast({ tone: 'warn', title: tlf('{0} not sold', h().asset), body: no }, 10_000);
  };
  return (
    <tr>
      <Show when={h().coin} fallback={<td class="om-coin"><span class="om-coinline"><span>{h().asset}</span><Show when={props.r.futures}><span class="om-part" data-tip={tl('The futures account: its balance with the PnL of what is open')}>{tl('Futures')}</span></Show></span></td>}>
        <Coin a={a()} coin={h().coin!} label={h().asset} />
      </Show>
      <Who a={a()} many={props.many} />
      <td class="num" data-l={tl('Amount')}>{coins(h().amount, whole())}</td>
      <td class="num" data-l={tl('Available')}>{coins(free(), places())}</td>
      <td class="num" data-l={tl('Price')}>{props.at > 0 ? price(props.at) : '—'}</td>
      <td class="num" data-l={tl('Value')}>{props.worth > 0 ? usd(props.worth) : '—'}</td>
      <td class="om-acts" classList={{ 'om-noacts': !sells() }}>
        <Show when={sells()}>
          <button class="tb" classList={{ danger: asked() }} disabled={busy() || !enough()} data-tip={enough() ? 'Sell all of it that is free, at the market. It asks once more' : 'Too little to sell: below the smallest order the exchange takes'} onClick={() => void sell()}>
            <span>{asked() ? tlf('Sell {0} {1}?', coins(free(), places()), h().asset) : tl('Sell')}</span>
          </button>
        </Show>
      </td>
    </tr>
  );
}

type PositionRowData = { a: AccountRef; item: Position };

function Positions(props: { list: PositionRowData[]; many: boolean }) {
  const { sorted, Th } = tableSort<PositionRowData>('positions', {
    market: (r) => r.item.coin,
    size: (r) => Math.abs(r.item.size),
    value: (r) => r.item.value,
    entry: (r) => r.item.entry,
    mark: (r) => (r.item.size && r.item.pnl ? markOf(r.item) : mark(r.a, r.item.coin)),
    pnl: (r) => r.item.pnl,
    realized: (r) => realizedOf(trade.states()[r.a.id]?.fills ?? [], r.item.coin, r.item.size, r.item.funding).total,
    // A cross position no price liquidates sorts as the farthest.
    liq: (r) => liqOf(r.a, r.item) ?? Infinity,
    mmr: (r) => mmrFor(r.a, r.item)?.at ?? Infinity,
    margin: (r) => r.item.margin,
    funding: (r) => r.item.funding,
  });
  const byKey = createMemo(() => new Map(props.list.map((r) => [`${r.a.id}|${r.item.coin}`, r])));
  const keys = createMemo(() => sorted(props.list).map((r) => `${r.a.id}|${r.item.coin}`), undefined, { equals: (x, y) => x.join() === y.join() });
  return (
    <Show when={props.list.length} fallback={<p class="empty">{tl('No open positions.')}</p>}>
      <table class="om-positions">
        <thead>
          <tr>
            <Th col="market">{tl('Market')}</Th>
            <Th col="size" num>{tl('Size')}</Th>
            <Th col="value" num>{tl('Position value')}</Th>
            <Th col="entry" num>{tl('Entry price')}</Th>
            <Th col="mark" num>{tl('Mark price')}</Th>
            <Th col="pnl" num>{tl('PnL (ROE %)')}</Th>
            <Th col="realized" num tip={tl('What the position has made or lost so far: its partial closes, less every fee since it opened, with its funding')}>{tl('Realized PnL')}</Th>
            <Th col="liq" num>{tl('Liq. price')}</Th>
            <Th col="mmr" num tip={tl('Margin ratio: the margin behind the position ÷ the maintenance margin it needs. The lower, the closer to liquidation, which comes at 100%')}>MMR</Th>
            <Th col="margin" num>{tl('Margin')}</Th>
            <Th col="funding" num tip={tl('Funding since the position opened: + taken, − paid')}>{tl('Funding')}</Th>
            <th class="num">TP / SL</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {/* By account and coin, so a new price updates a row in place: an open TP/SL field or Share card stays open. */}
          <For each={keys()}>{(k) => <Show when={byKey().get(k)}>{(r) => <PositionRow a={r().a} p={r().item} many={props.many} />}</Show>}</For>
        </tbody>
      </table>
    </Show>
  );
}

/** The liquidation price, on one line; how far it is, and the guard, in its tip and a shield. */
function Liq(props: { a: AccountRef; p: Position }) {
  const liq = () => liqOf(props.a, props.p);
  const guarded = () => protectPrefs().on && props.a.mode === 'trade';
  const d = () => (liq() ? distance(markOf(props.p), liq()!) : null);
  const tip = () => {
    const how = props.p.liquidation ? tl('Liquidation, as the exchange gives it') : !props.p.cross ? tl('Liquidation, estimated from the leverage') : liq() ? tl('Liquidation, estimated from the whole account: cross margin') : tl('None: on cross margin the whole account holds it, and it covers this one all the way');
    const away = d() === null || chartPrefs().hide ? '' : ` · ${tlf('{0}% away', (d()! * 100).toFixed(1))}`;
    const guard = guarded() && d() !== null ? ` · ${tlf('Protected from liquidation: a guard stop {0}% before it, a warning at {1}%, action at {2}% (Settings › Trading › Protection)', protectPrefs().buffer, protectPrefs().warn, protectPrefs().act)}` : '';
    return how + away + guard;
  };
  return (
    <td class="num om-liq" data-l={tl('Liq. price')} data-tip={tip()}>
      <span class="om-liqline">
        <Show when={guarded() && d() !== null}>
          <svg class="om-shield" classList={{ warn: d()! < protectPrefs().warn / 100, bad: d()! < protectPrefs().act / 100 }} viewBox="0 0 24 24" width="10" height="10" aria-hidden="true">
            <path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" />
          </svg>
        </Show>
        {/* Cross margin the whole account covers all the way: no price liquidates it. */}
        <span>{chartPrefs().hide ? liqPrice(liq()) : props.p.cross && !liq() ? <span class="om-noliq">∞</span> : `${props.p.liquidation || !liq() ? '' : '≈ '}${price(liq())}`}</span>
      </span>
    </td>
  );
}

/** Exchanges whose own app shows the ratio turned over: maintenance over margin, where lower is safer. */
const TURNED: AccountRef['venue'][] = ['binance', 'bybit', 'bitget', 'bingx', 'hyperliquid'];

/** The margin ratio, Gate's way up on every exchange: liquidated at 100%. */
function MmrCell(props: { a: AccountRef; p: Position }) {
  const m = createMemo(() => mmrFor(props.a, props.p));
  const tip = () => {
    const r = m();
    if (!r) return tl('Not known: the exchange has not said its maintenance margin');
    const what = props.p.cross ? tl('One figure for all cross positions of this account: the margin behind them ÷ the maintenance margin they need. Liquidation comes at 100%') : tl('The margin behind this position ÷ the maintenance margin it needs. Liquidation comes at 100%');
    const guess = r.sure ? '' : ` · ${tl('Estimated: the exchange has not said its maintenance margin')}`;
    const there = r.at > 0 && TURNED.includes(props.a.venue) ? ` · ${tlf('{0} itself shows it the other way round: {1}% there, and lower is safer', VENUE_INFO[props.a.venue].name, (100 / r.at).toFixed(2))}` : '';
    return what + guess + there;
  };
  return (
    <td class="num om-mmr" classList={{ warn: !!m() && m()!.at < MMR_WARN, bad: !!m() && m()!.at < MMR_BAD }} data-l="MMR" data-tip={tip()} data-tap="">
      <span class="om-liqline"><span>{m() ? `${m()!.sure || m()!.at >= 1000 ? '' : '≈ '}${mmrText(m()!.at)}` : '—'}</span></span>
    </td>
  );
}

/** The market an account trades a coin on: a testnet's only where it has one there, never mainnet's in its place. */
async function ownMarket(a: AccountRef, coin: string): Promise<string | null> {
  const m = await venueMarket(a, coin);
  return m && (a.venue === 'paper' || a.network === 'mainnet' || isTestnetMarket(m)) ? m : null;
}

function PositionRow(props: { a: AccountRef; p: Position; many: boolean }) {
  const a = () => props.a;
  // Its market's last trade, from the page's own stream: the price the chart and the watchlist show, every
  // trade. The account's stream sends the exchange's mark about once a second, and some only on a change.
  // A testnet account only at its testnet market: a coin with none falls back to mainnet's, another price.
  const [market] = createResource(
    () => (a().venue === 'paper' ? null : `${a().id}|${props.p.coin}`),
    () => ownMarket(a(), props.p.coin),
  );
  createEffect(() => {
    const m = market();
    if (m) onCleanup(watchDay(m, () => {}));
  });
  const last = () => {
    const m = market();
    const l = m ? lastOf(m) : undefined;
    return l?.live ? l.close : 0;
  };
  /** The position at that price: its PnL, return, value and mark; as the exchange said it until the stream speaks. */
  const p = () => reprice(props.p, last()) ?? props.p;
  const trading = () => a().mode === 'trade';
  // A ladder's stops waiting on their buys are not the position's yet (trade/waiting-exits): left out here.
  const exitOrders = () => {
    const all = trade.states()[a().id]?.orders ?? [];
    const waiting = waitingExits(all, p().coin);
    // Its own side's: held both ways (hedge mode), the other side's TP / SL are on the same coin.
    return all.filter((o) => o.coin === p().coin && o.buy === p().size < 0 && isExit(o) && !waiting.has(String(o.oid)));
  };
  /** A closing order for less than the position: one of several take profits or stops. */
  const partial = (o: OpenOrder) => !o.positionTpsl && o.size < Math.abs(p().size) * 0.999;
  const tpNow = () => exitOrders().find((o) => /take profit/i.test(o.kind) && !partial(o))?.trigger ?? null;
  const slNow = () => exitOrders().find((o) => /stop/i.test(o.kind) && !partial(o))?.trigger ?? null;
  /** The partial ones, each its own small line in the card with its share. */
  const partials = (side: 'tp' | 'sl') => exitOrders().filter((o) => partial(o) && (side === 'tp') === /take profit/i.test(o.kind));
  /** The TP / SL dialog and the Close by… one, each opened beside what opened it. */
  const [editing, setEditing] = createSignal<Anchor | null>(null);
  const [closing, setClosing] = createSignal<Anchor | null>(null);
  const anchor = (el: HTMLElement): Anchor => {
    const r = el.getBoundingClientRect();
    return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  };
  /** What the position makes or loses closed at a price, after the taker fee (Hyperliquid's base tier). */
  const at = (px: number) => exitPnl({ entry: p().entry, size: p().size, margin: roiMargin(a().venue, p()), price: px, fee: feeOf(a()).taker });
  /** The mark on the side the position gains (true) or loses (false); null at the entry or unknown. */
  /** The book's middle; with no book followed, the mark the exchange valued the position at (from its PnL). */
  // Worked again only when the fills or the position change, not on every price.
  const real = createMemo(() => realizedOf(trade.states()[a().id]?.fills ?? [], p().coin, p().size, p().funding), undefined, {
    equals: (x, y) => x.total === y.total && x.opened === y.opened,
  });
  const realTip = () => {
    const r = real();
    const sum = `${tl('closes')} ${usd(r.closes, true)} · ${tl('fees')} ${usd(-r.fees, true)} · ${tl('funding')} ${usd(r.funding, true)}`;
    return r.whole ? sum : `${sum} · ${tl('older fills than the exchange gives are not counted')}`;
  };
  // The price its PnL is at (the exchange's mark), so the two always agree; the book's middle where there is none.
  const markNow = () => (p().size && p().pnl ? markOf(p()) : mark(a(), p().coin));
  const gaining = () => {
    const m = markNow();
    return m === null || m === p().entry ? null : m > p().entry === p().size > 0;
  };
  /** An estimate, in the colour of what it does. */
  const Est = (q: { at: number }) => {
    const e = () => at(q.at);
    return (
      <span class="num" classList={{ bull: e().pnl >= 0, bear: e().pnl < 0 }}>
        {usd(e().pnl, true)}
      </span>
    );
  };
  const [busy, setBusy] = createSignal(false);
  const [card, setCard] = createSignal(false);
  /** Close at the market, waiting on a yes when asked to (Close by… has its own dialog). */
  const [asking, setAsking] = createSignal<number | 'reverse' | null>(null);
  const want = (f: number | 'reverse') => {
    if (closePrefs().confirm) setAsking(f);
    else void go(f);
  };
  const go = (f: number | 'reverse') => (f === 'reverse' ? turn() : close(f));
  const close = async (f: number) => {
    // The row goes with its position: its coin is kept for what is said after.
    const { coin } = p();
    setAsking(null);
    setBusy(true);
    const no = f >= 1 ? await flatten(a().id, p().coin, p().size > 0) : await order(a().id, { coin: p().coin, buy: p().size < 0, size: Math.abs(p().size) * f, kind: 'market', reduceOnly: true });
    setBusy(false);
    // Refused, it says so where it was asked: the row alone would look as if nothing happened.
    if (no) toast({ tone: 'warn', title: no.startsWith(LEFT) ? tlf('{0} closed', coin) : notClosed(coin, no), body: no }, 10_000);
  };
  /** Closed, and as much opened the other way. The row goes with its position: its coin is kept for what is said after. */
  const turn = async () => {
    const { coin, size } = p();
    setAsking(null);
    setBusy(true);
    const no = await reverse(a(), coin, size > 0);
    setBusy(false);
    if (no) toast({ tone: 'warn', title: closedAnyway(no) ? tlf('{0} closed', coin) : tlf('{0} not reversed', coin), body: no }, 10_000);
  };
  return (
    // A click anywhere on the row but its buttons shows its coin on the chart, its own exchange's; a finger on what has a tip shows that.
    <tr class="om-posrow" onClick={(e) => !(e.target as HTMLElement).closest(`button, input, a, select${mobile() ? ', [data-tap]' : ''}`) && void showCoin(a(), p().coin)}>
      {/* Two lines a cell: what matters on top, what explains it under. */}
      <Coin a={a()} coin={p().coin} long={p().size > 0}>
        <span class="om-lev-x">{p().leverage}×</span>
        {/* Whose it is, on every row: with several accounts a position says its own. */}
        <Owner a={a()} size={12} />
      </Coin>
      {/* One line a cell, in the exchange's own order: size, value, entry, mark, PnL, liquidation, margin, funding. */}
      <td class="num om-size" data-l={tl('Size')} classList={{ bull: p().size > 0, bear: p().size < 0 }}>
        <Amount n={`${p().size < 0 ? '−' : ''}${coins(Math.abs(p().size), dec(a(), p().coin))}`} of={baseOf(p().coin)} />
      </td>
      <td class="num" data-l={tl('Position value')}><span>{usd(p().value)}</span></td>
      <td class="num" data-l={tl('Entry price')}><span>{price(p().entry)}</span></td>
      <td class="num" data-l={tl('Mark price')} classList={{ bull: gaining() === true, bear: gaining() === false }}>
        <span>{price(markNow())}</span>
      </td>
      <td class="num om-pnl" classList={{ bull: p().pnl > 0, bear: p().pnl < 0 }}>
        <span>
          <b>{usd(p().pnl, true)}</b> ({pct(roeOf(a().venue, p()))})
        </span>
      </td>
      <td class="num" data-l={tl('Realized PnL')} classList={{ bull: real().total >= 0.005, bear: real().total <= -0.005 }} data-tip={realTip()}>
        <span>{usd(Math.abs(real().total) < 0.005 ? 0 : real().total, true)}</span>
      </td>
      <Liq a={a()} p={p()} />
      <MmrCell a={a()} p={p()} />
      <td class="num" data-l={tl('Margin')}>
        <span>
          {usd(p().margin)} <span class="dim">({p().cross ? tl('Cross') : tl('Isolated')})</span>
        </span>
      </td>
      {/* Under a cent, nothing yet: no sign. */}
      <td class="num" data-l={tl('Funding')} classList={{ bull: p().funding >= 0.005, bear: p().funding <= -0.005 }}>
        <span>{usd(Math.abs(p().funding) < 0.005 ? 0 : p().funding, true)}</span>
      </td>
      <td class="om-tpsl-cell">
        {/* What is set, each with what it makes or loses: clicked, a card to set them. */}
        <button class="om-tpsl" disabled={!trading()} data-tip="Set the position's take profit and stop" onClick={(e) => setEditing(editing() ? null : anchor(e.currentTarget))}>
          {/* A grid of three columns (name, price, estimate): TP and SL line up even when one is not set. */}
          <b class="bull">TP</b>
          <span class="num">
            {tpNow() ? price(tpNow()) : '—'}
            <Show when={partials('tp').length}>{(n) => <span class="dim"> +{n()}</span>}</Show>
          </span>
          <Show when={tpNow()} fallback={<span />}>
            {(x) => <Est at={x()} />}
          </Show>
          <b class="bear">SL</b>
          <span class="num">
            {slNow() ? price(slNow()) : '—'}
            <Show when={partials('sl').length}>{(n) => <span class="dim"> +{n()}</span>}</Show>
          </span>
          <Show when={slNow()} fallback={<span />}>
            {(x) => <Est at={x()} />}
          </Show>
        </button>
        <Show when={editing()}>
          {(at) => <TpslDialog a={a()} p={p()} mark={mark(a(), p().coin) ?? 0} liq={liqOf(a(), p())} dec={dec(a(), p().coin)} orders={exitOrders()} at={at()} onClose={() => setEditing(null)} />}
        </Show>
      </td>
      <td class="om-acts">
        <button class="tb" data-tip="A picture of the position, to share" onClick={() => setCard(true)}>
          <span>{tl('Share')}</span>
        </button>
        <Show when={card()}>
          <Portal>
            <PnlCard shot={{ coin: p().coin, long: p().size > 0, leverage: p().leverage || null, pct: roeOf(a().venue, p()), pnl: p().pnl, entry: p().entry, last: markNow(), closed: false, venue: a().venue, opened: real().opened }} market={() => ownMarket(a(), p().coin)} onClose={() => setCard(false)} />
          </Portal>
        </Show>
        <Show when={trading()}>
          <Show
            when={asking()}
            fallback={
              <span class="om-parts-wrap">
                <button class="tb" disabled={busy()} data-tip="Close it and open as much the other way, at the market" onClick={() => want('reverse')}>
                  <span>{tl('Reverse')}</span>
                </button>
                <button class="tb om-part-btn" classList={{ on: !!closing() }} disabled={busy()} data-tip="Close all or part of it, at the market or a limit price" onClick={(e) => setClosing(closing() ? null : anchor(e.currentTarget))}>
                  <span>{tl('Close by…')}</span>
                </button>
                <Show when={closing()}>
                  {(at) => <CloseDialog a={a()} p={p()} mark={mark(a(), p().coin) ?? 0} liq={liqOf(a(), p())} dec={dec(a(), p().coin)} at={at()} onClose={() => setClosing(null)} />}
                </Show>
                <button class="tb om-close-btn" disabled={busy()} data-tip="Close at the market, and cancel this coin's orders" onClick={() => want(1)}>
                  <span>{tlx('position', 'Close')}</span>
                </button>
              </span>
            }
          >
            {(f) => (
              <span class="om-ask">
                <span>
                  {f() === 'reverse'
                    ? tlf(p().size > 0 ? 'Close the {0} long, open as much short?' : 'Close the {0} short, open as much long?', p().coin)
                    : Number(f()) >= 1
                      ? tlf('Close all of {0}?', p().coin)
                      : tlf('Close {0}% of {1}?', Math.round(Number(f()) * 100), p().coin)}
                </span>
                <button class="tb om-yes" disabled={busy()} onClick={() => void go(f())}>
                  <span>{tl('Yes')}</span>
                </button>
                <button class="tb" onClick={() => setAsking(null)}>
                  <span>{tl('No')}</span>
                </button>
              </span>
            )}
          </Show>
        </Show>
      </td>
    </tr>
  );
}

function OrderCells(props: { a: AccountRef; o: OpenOrder }) {
  const o = () => props.o;
  return (
    <>
      <Coin a={props.a} coin={o().coin} />
      <td class="om-kind" data-l={tl('Kind')}>
        <span>
          {o().kind}
          {o().reduceOnly ? <span class="dim"> · {tl('reduce')}</span> : ''}
          {o().tif === 'Alo' ? <span class="dim"> · {tl('post')}</span> : ''}
        </span>
      </td>
      <td data-l={tl('Side')} classList={{ bull: o().buy, bear: !o().buy }}>{o().buy ? tl('Buy') : tl('Sell')}</td>
      <td class="num" data-l={tl('Price')}>{/market/i.test(o().kind) ? tl('Market') : price(o().price)}</td>
      <td class="num" data-l={tlx('order', 'Trigger')}>{o().trigger ? `${/above/i.test(o().triggerCondition) ? '≥ ' : /below/i.test(o().triggerCondition) ? '≤ ' : ''}${price(o().trigger)}` : '—'}</td>
      <td class="num" data-l={tl('Size')}>{coins(o().origSize || o().size, dec(props.a, o().coin))}</td>
    </>
  );
}

/** The columns open and past orders share, as sort keys. */
const orderCols = <O extends OpenOrder>() => ({
  account: (r: { a: AccountRef; item: O }) => r.a.label,
  coin: (r: { a: AccountRef; item: O }) => r.item.coin,
  kind: (r: { a: AccountRef; item: O }) => r.item.kind,
  side: (r: { a: AccountRef; item: O }) => (r.item.buy ? 'Buy' : 'Sell'),
  price: (r: { a: AccountRef; item: O }) => (/market/i.test(r.item.kind) ? null : r.item.price),
  trigger: (r: { a: AccountRef; item: O }) => r.item.trigger || null,
  size: (r: { a: AccountRef; item: O }) => r.item.origSize || r.item.size,
});

/** The headers over OrderCells, in its order. */
function OrderHeads(props: { Th: SortTh }) {
  const Th = props.Th;
  return (
    <>
      <Th col="coin">{tl('Coin')}</Th>
      <Th col="kind">{tl('Kind')}</Th>
      <Th col="side">{tl('Side')}</Th>
      <Th col="price" num>{tl('Price')}</Th>
      <Th col="trigger" num>{tlx('order', 'Trigger')}</Th>
      <Th col="size" num>{tl('Size')}</Th>
    </>
  );
}

function Orders(props: { list: { a: AccountRef; item: OpenOrder }[]; many: boolean }) {
  const { sorted, Th } = tableSort<{ a: AccountRef; item: OpenOrder }>('orders', {
    time: (r) => r.item.time,
    ...orderCols<OpenOrder>(),
    filled: (r) => (r.item.origSize > 0 ? (r.item.origSize - r.item.size) / r.item.origSize : null),
  });
  const [busy, setBusy] = createSignal(false);
  const cancelAll = async () => {
    setBusy(true);
    const by = new Map<string, { coin: string; oid: number }[]>();
    for (const r of props.list) if (r.a.mode === 'trade') by.set(r.a.id, [...(by.get(r.a.id) ?? []), { coin: r.item.coin, oid: r.item.oid }]);
    const no = (await Promise.all([...by].map(([id, list]) => cancel(id, list)))).filter(Boolean);
    if (no.length) toast({ tone: 'warn', title: 'Not all cancelled', body: no.join('; ') }, 10_000);
    setBusy(false);
  };
  return (
    <Show when={props.list.length} fallback={<p class="empty">{tl('No open orders.')}</p>}>
      <table class="om-orders">
        <thead>
          <tr>
            <Th col="time" num>{tl('Time')}</Th>
            <Show when={props.many}>
              <Th col="account">{tl('Account')}</Th>
            </Show>
            <OrderHeads Th={Th} />
            <Th col="filled" num>{tl('Filled')}</Th>
            <th class="num">
              <Show when={props.list.some((r) => r.a.mode === 'trade')}>
                <button class="tb" disabled={busy()} data-tip="Cancel every open order shown" onClick={() => void cancelAll()}>
                  {tl('Cancel all')}
                </button>
              </Show>
            </th>
          </tr>
        </thead>
        <tbody>
          <LazyRows list={sorted(props.list)}>
            {(r) => (
              <tr>
                <td class="num dim om-time" data-l={tl('Time')}>{formatClock(r.item.time)}</td>
                <Who a={r.a} many={props.many} />
                <OrderCells a={r.a} o={r.item} />
                <td class="num dim" data-l={tl('Filled')}>{r.item.origSize > 0 ? pct((r.item.origSize - r.item.size) / r.item.origSize, false) : '—'}</td>
                <td class="om-acts">
                  <Show when={r.a.mode === 'trade'}>
                    <button class="tb" data-tip="Cancel this order" onClick={() => void cancel(r.a.id, [{ coin: r.item.coin, oid: r.item.oid }]).then((no) => no && toast({ tone: 'warn', title: 'Not cancelled', body: no }, 10_000))}>
                      {tl('Cancel')}
                    </button>
                  </Show>
                </td>
              </tr>
            )}
          </LazyRows>
        </tbody>
      </table>
    </Show>
  );
}

/** Orders no longer open, read from each exchange when the tab opens. */
function History(props: { accounts: AccountRef[]; list: { a: AccountRef; item: PastOrder }[]; reading: boolean; many: boolean; refetch: () => void }) {
  const statusText = (s: string) => s.replace(/([A-Z])/g, ' $1').replace(/-/g, ' ').toLowerCase();
  const { sorted, Th } = tableSort<{ a: AccountRef; item: PastOrder }>('history', {
    time: (r) => r.item.statusTime,
    ...orderCols<PastOrder>(),
    status: (r) => statusText(r.item.status),
  });
  return (
    <>
      <div class="om-refresh">
        <button class="tb" onClick={props.refetch}>
          {tl('Refresh')}
        </button>
        <span class="dim">{props.reading ? tl('Reading…') : tlf('{0} orders', props.list.length)}</span>
        <Show when={props.accounts.some((a) => a.venue === 'lighter' && a.mode === 'watch')}>
          <span class="dim">· {tl('a watched Lighter account shows no orders: Lighter shows them to its key only')}</span>
        </Show>
      </div>
      <Show when={props.list.length} fallback={<p class="empty">{props.reading ? '' : tl('No past orders.')}</p>}>
        <table>
          <thead>
            <tr>
              <Th col="time" num>{tl('Time')}</Th>
              <Show when={props.many}>
                <Th col="account">{tl('Account')}</Th>
              </Show>
              <OrderHeads Th={Th} />
              <Th col="status">{tl('Status')}</Th>
            </tr>
          </thead>
          <tbody>
            <LazyRows list={sorted(props.list)}>
              {(r: { a: AccountRef; item: PastOrder }) => (
                <tr>
                  <td class="num dim">{formatDateTime(r.item.statusTime)}</td>
                  <Who a={r.a} many={props.many} />
                  <OrderCells a={r.a} o={r.item} />
                  <td classList={{ bull: r.item.status === 'filled', warn: /reject|margin|canceled-/i.test(r.item.status) }}>{statusText(r.item.status)}</td>
                </tr>
              )}
            </LazyRows>
          </tbody>
        </table>
      </Show>
    </>
  );
}

/** A trade's fill on the chart: its market on the chart last used, its bar brought into view and marked. */
async function showFill(a: AccountRef, f: Fill, trade?: readonly Fill[]): Promise<void> {
  const chart = chartFor(a);
  const m = await showCoin(a, f.coin);
  if (chart && m) setFillOnChart({ chart, market: m, time: f.time, account: a.id, tid: String(f.tid), ...(trade ? { tids: trade.map((x) => String(x.tid)) } : {}) });
}

/** A position's leverage as the account last said it: none once a trade is closed and its coin not followed. */
const levOf = (a: AccountRef, coin: string): number | null => trade.states()[a.id]?.assetData[coin]?.leverage || trade.states()[a.id]?.positions.find((p) => p.coin === coin)?.leverage || null;

/** A trade closed, as the share card shows it: its return on the margin where the leverage is known, else its price's move. */
function tripShot(a: AccountRef, t: { coin: string; long: boolean; entry: number; exit: number; pnl: number; closed: number; opened?: number }): Shot {
  const lev = levOf(a, t.coin);
  return { coin: t.coin, long: t.long, leverage: lev, pct: lev ? returnOf(a.venue, t, lev) : moveOf(t), pnl: t.pnl, entry: t.entry, last: t.exit, closed: true, venue: a.venue, at: t.closed, opened: t.opened };
}

/** A fill's closed PnL, shared: the trade it closed, its entry worked from what it made. */
function fillShot(a: AccountRef, f: Fill): Shot {
  const long = !f.buy;
  const entry = f.size > 0 ? (long ? f.price - f.pnl / f.size : f.price + f.pnl / f.size) : f.price;
  return tripShot(a, { coin: f.coin, long, entry, exit: f.price, pnl: f.pnl, closed: f.time });
}

/** The share icon by a closed PnL, and the card it opens. */
function ShareTrade(props: { a: AccountRef; shot: () => Shot }) {
  const [open, setOpen] = createSignal(false);
  return (
    <>
      <button class="om-share" aria-label={tl('Share')} data-tip="A picture of the trade, to share" onClick={() => setOpen(true)}>
        {/* Drawn here, not in the icon set: that set loads with the page, this only with trading. */}
        <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 13v7h14v-7" />
        </svg>
      </button>
      <Show when={open()}>
        <Portal>
          <PnlCard shot={props.shot()} market={() => ownMarket(props.a, props.shot().coin)} onClose={() => setOpen(false)} />
        </Portal>
      </Show>
    </>
  );
}

/** How long a trade was held: 40 s, 12 min, 3 h 5 min, 2 d 4 h. */
const heldFor = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  return h % 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : `${Math.floor(h / 24)} d`;
};

const FUNDING_ROWS = 500;
type FundingRow = { a: AccountRef; item: FundingPay };

/** Funding paid and taken, a row a payment, newest first, with the total over the rows. */
function FundingList(props: { list: FundingRow[]; loading: boolean; many: boolean; refetch: () => void }) {
  const total = () => props.list.reduce((s, r) => s + r.item.amount, 0);
  // An account holding many coins pays thousands a day: the exchange is read back only so far, and the newest
  // rows are drawn. The note says from when the total runs.
  const oldest = () => props.list[props.list.length - 1]?.item.time ?? 0;
  const { sorted, Th } = tableSort<FundingRow>('funding', {
    time: (r) => r.item.time,
    account: (r) => r.a.label,
    coin: (r) => r.item.coin,
    position: (r) => r.item.size,
    rate: (r) => (Number.isFinite(r.item.rate) ? r.item.rate : null),
    funding: (r) => r.item.amount,
  });
  const shownRows = () => sorted(props.list).slice(0, FUNDING_ROWS);
  return (
    <>
      <div class="om-refresh">
        <button class="tb" onClick={props.refetch}>
          <span>{tl('Refresh')}</span>
        </button>
        <span class="dim">{props.loading ? tl('Reading…') : props.list.length ? tlf('{0} payments since {1}', props.list.length, formatDateTime(oldest())) : tlf('The last {0} days', FUNDING_DAYS)}</span>
        <Show when={props.list.length}>
          <span class="dim">·</span>
          <b class="num" classList={{ bull: total() >= 0.005, bear: total() <= -0.005 }}>{usd(total(), true)}</b>
        </Show>
      </div>
      <Show when={props.list.length} fallback={<p class="empty">{props.loading ? '' : tl('No funding in these days.')}</p>}>
        <Show when={props.list.length > FUNDING_ROWS}>
          <p class="dim om-more">{tlf('The newest {0} shown; the total counts all {1}.', FUNDING_ROWS, props.list.length)}</p>
        </Show>
        <table class="om-fills om-fundings">
          <thead>
            <tr>
              <Th col="time" num>{tl('Time')}</Th>
              <Show when={props.many}>
                <Th col="account">{tl('Account')}</Th>
              </Show>
              <Th col="coin">{tl('Coin')}</Th>
              <Th col="position" num>{tl('Position')}</Th>
              <Th col="rate" num>{tl('Rate')}</Th>
              <Th col="funding" num>{tl('Funding')}</Th>
            </tr>
          </thead>
          <tbody>
            <LazyRows list={shownRows()}>
              {(r) => (
                <tr>
                  <td class="num dim">{formatDateTime(r.item.time)}</td>
                  <Who a={r.a} many={props.many} />
                  <Coin a={r.a} coin={r.item.coin} long={r.item.size ? r.item.size > 0 : undefined} />
                  <td class="num" classList={{ bull: r.item.size > 0, bear: r.item.size < 0 }}>
                    {r.item.size ? `${r.item.size < 0 ? '−' : ''}${coins(Math.abs(r.item.size), dec(r.a, r.item.coin))}` : '—'}
                  </td>
                  <td class="num dim">{Number.isFinite(r.item.rate) ? `${(r.item.rate * 100).toFixed(4)}%` : '—'}</td>
                  <td class="num" classList={{ bull: r.item.amount > 0, bear: r.item.amount < 0 }}>
                    {usd(r.item.amount, true)}
                  </td>
                </tr>
              )}
            </LazyRows>
          </tbody>
        </table>
      </Show>
    </>
  );
}

function Trips(props: { list: { a: AccountRef; item: Trip }[]; many: boolean; funding: FundingRow[] }) {
  // A closed trade's funding, from its own account's payments on its coin: worked once a trade, for the rows drawn.
  const paid = createMemo(() => {
    const by = new Map<string, FundingPay[]>();
    for (const r of props.funding) {
      const key = `${r.a.id}|${r.item.coin}`, of = by.get(key);
      of ? of.push(r.item) : by.set(key, [r.item]);
    }
    const known = new Map<Trip, number>();
    return (a: AccountRef, t: Trip): number => {
      let sum = known.get(t);
      if (sum === undefined) known.set(t, (sum = fundingWhileOpen(by.get(`${a.id}|${t.coin}`) ?? [], t)));
      return sum;
    };
  });
  const fund = (r: { a: AccountRef; item: Trip }) => paid()(r.a, r.item);
  const { sorted, Th } = tableSort<{ a: AccountRef; item: Trip }>('trips', {
    closed: (r) => r.item.closed,
    account: (r) => r.a.label,
    trade: (r) => r.item.coin,
    size: (r) => r.item.size * r.item.entry,
    entry: (r) => r.item.entry,
    exit: (r) => r.item.exit,
    held: (r) => r.item.closed - r.item.opened,
    fees: (r) => r.item.fee,
    funding: fund,
    net: (r) => r.item.pnl - r.item.fee + fund(r),
  });
  return (
    <Show when={props.list.length} fallback={<p class="empty">{tl('No trades closed yet.')}</p>}>
      <table class="om-fills om-trips">
        <thead>
          <tr>
            <Th col="closed" num>{tl('Closed')}</Th>
            <Show when={props.many}>
              <Th col="account">{tl('Account')}</Th>
            </Show>
            <Th col="trade">{tl('Trade')}</Th>
            <Th col="size" num tip={tl('Sorted by its worth at the entry')}>{tl('Size')}</Th>
            <Th col="entry" num>{tl('Entry')}</Th>
            <Th col="exit" num>{tl('Exit')}</Th>
            <Th col="held" num>{tl('Held')}</Th>
            <Th col="fees" num>{tl('Fees')}</Th>
            <Th col="funding" num tip={tl('Paid or taken while the trade was open (the last 30 days read)')}>{tl('Funding')}</Th>
            <Th col="net" num tip={tl('What the trade made: its PnL, less fees, with its funding')}>{tl('Net PnL')}</Th>
          </tr>
        </thead>
        <tbody>
          <LazyRows list={sorted(props.list)}>
            {(r) => (
              <tr class="om-fillrow" data-tip={tl('Show it on the chart')} onClick={(e) => !(e.target as HTMLElement).closest('button') && void showFill(r.a, r.item.fills[0]!, r.item.fills)}>
                <td class="num dim">{formatDateTime(r.item.closed)}</td>
                <Who a={r.a} many={props.many} />
                <Coin a={r.a} coin={r.item.coin} long={r.item.long}>
                  <span class="om-side-pill"><span>{tl(r.item.long ? 'Long' : 'Short')}</span></span>
                </Coin>
                <td class="num">
                  {coins(r.item.size, dec(r.a, r.item.coin))} <span class="dim">{baseOf(r.item.coin)}</span>
                </td>
                <td class="num">{price(r.item.entry)}</td>
                <td class="num">{price(r.item.exit)}</td>
                <td class="num dim">{heldFor(r.item.closed - r.item.opened)}</td>
                <td class="num dim">{usd(r.item.fee)}</td>
                {(() => {
                  const made = () => fund(r);
                  const net = () => r.item.pnl - r.item.fee + made();
                  return (
                    <>
                      <td class="num" classList={{ bull: made() >= 0.005, bear: made() <= -0.005 }}>{usd(Math.abs(made()) < 0.005 ? 0 : made(), true)}</td>
                      <td class="num" data-tip={`${tl('PnL')} ${usd(r.item.pnl, true)} · ${tl('fees')} ${usd(-r.item.fee, true)} · ${tl('funding')} ${usd(made(), true)}`}>
                        <span class="om-pnlcell">
                          <b classList={{ bull: net() > 0, bear: net() < 0 }}>{usd(net(), true)}</b>
                          <ShareTrade a={r.a} shot={() => ({ ...tripShot(r.a, r.item), pnl: net() })} />
                        </span>
                      </td>
                    </>
                  );
                })()}
              </tr>
            )}
          </LazyRows>
        </tbody>
      </table>
    </Show>
  );
}

function Fills(props: { list: { a: AccountRef; item: Fill }[]; many: boolean; lit: Set<string>; names: Map<string, string> }) {
  const did = (r: { a: AccountRef; item: Fill }) => props.names.get(`${r.a.id}|${r.item.tid}`) ?? r.item.dir;
  const { sorted, Th } = tableSort<{ a: AccountRef; item: Fill }>('fills', {
    time: (r) => r.item.time,
    account: (r) => r.a.label,
    coin: (r) => r.item.coin,
    direction: did,
    price: (r) => r.item.price,
    size: (r) => r.item.size,
    value: (r) => r.item.size * r.item.price,
    fee: (r) => r.item.fee,
    pnl: (r) => r.item.pnl || null,
  });
  const list = createMemo(() => sorted(props.list));
  // The fills lit from a mark on the chart are drawn however far down they are: they are scrolled to.
  const reach = () => (props.lit.size ? list().findLastIndex((r) => props.lit.has(`${r.a.id}|${r.item.tid}`)) : -1);
  return (
    <Show when={props.list.length} fallback={<p class="empty">{tl('No trades yet.')}</p>}>
      <table class="om-fills">
        <thead>
          <tr>
            <Th col="time" num>{tl('Time')}</Th>
            <Show when={props.many}>
              <Th col="account">{tl('Account')}</Th>
            </Show>
            <Th col="coin">{tl('Coin')}</Th>
            <Th col="direction">{tl('Direction')}</Th>
            <Th col="price" num>{tl('Price')}</Th>
            <Th col="size" num>{tl('Size')}</Th>
            <Th col="value" num>{tl('Value')}</Th>
            <Th col="fee" num>{tl('Fee')}</Th>
            <Th col="pnl" num>{tl('Closed PnL')}</Th>
          </tr>
        </thead>
        <tbody>
          <LazyRows list={list()} reach={reach()}>
            {(r) => (
              <tr class="om-fillrow" classList={{ 'om-lit': props.lit.has(`${r.a.id}|${r.item.tid}`) }} data-tip={tl('Show it on the chart')} onClick={(e) => !(e.target as HTMLElement).closest('button') && void showFill(r.a, r.item)}>
                <td class="num dim">{formatDateTime(r.item.time)}</td>
                <Who a={r.a} many={props.many} />
                <Coin a={r.a} coin={r.item.coin} />
                <td classList={{ bull: r.item.buy, bear: !r.item.buy }}>
                  {did(r)} <span class="dim">{r.item.crossed ? tl('taker') : tl('maker')}</span>
                </td>
                <td class="num">{price(r.item.price)}</td>
                <td class="num">{coins(r.item.size, dec(r.a, r.item.coin))}</td>
                <td class="num">{usd(r.item.size * r.item.price)}</td>
                <td class="num dim">{usd(r.item.fee)}</td>
                <td class="num">
                  <span class="om-pnlcell">
                    <span classList={{ bull: r.item.pnl > 0, bear: r.item.pnl < 0 }}>{r.item.pnl ? usd(r.item.pnl, true) : '—'}</span>
                    <Show when={r.item.pnl}>
                      <ShareTrade a={r.a} shot={() => fillShot(r.a, r.item)} />
                    </Show>
                  </span>
                </td>
              </tr>
            )}
          </LazyRows>
        </tbody>
      </table>
    </Show>
  );
}

function Activity(props: { accounts: AccountRef[]; many: boolean }) {
  const ids = () => new Set(props.accounts.map((a) => a.id));
  const byId = () => new Map(trade.accounts().map((a) => [a.id, a]));
  type Note = ReturnType<typeof trade.activity>[number];
  const { sorted, Th } = tableSort<Note>('activity', {
    time: (x) => x.at,
    account: (x) => byId().get(x.account)?.label ?? '',
    what: (x) => x.what,
    result: (x) => (x.state === 'sent' ? '' : x.detail || 'Done'),
    took: (x) => (x.state === 'sent' || x.late ? null : x.ms),
  });
  const list = () => sorted(trade.activity().filter((x) => ids().has(x.account)));
  return (
    <Show when={list().length} fallback={<p class="empty">{tl('Orders sent from tradoor show here, with how long the exchange took to answer.')}</p>}>
      <table>
        <thead>
          <tr>
            <Th col="time" num>{tl('Time')}</Th>
            <Show when={props.many}>
              <Th col="account">{tl('Account')}</Th>
            </Show>
            <Th col="what">{tl('What')}</Th>
            <Th col="result">{tl('Result')}</Th>
            <Th col="took" num>{tl('Took')}</Th>
          </tr>
        </thead>
        <tbody>
          <For each={list()}>
            {(x) => (
              <tr>
                <td class="num dim">{formatClock(x.at)}</td>
                <Show when={byId().get(x.account)} fallback={props.many && <td />}>
                  {(a) => <Who a={a()} many={props.many} />}
                </Show>
                <td>{x.what}</td>
                <td classList={{ warn: x.state === 'refused', dim: x.state === 'sent' }}>{x.state === 'sent' ? tl('Sent…') : x.state === 'ok' ? x.detail || tl('Done') : x.detail}</td>
                <td class="num dim">{x.state === 'sent' || x.late ? '' : `${x.ms} ms`}</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
    </Show>
  );
}
