/**
 * Baskets: several coins at once, long and short, each with its share of one
 * size in dollars and each on any account. Each leg is checked before anything
 * is sent; the legs go together at the market, and if one is refused the ones
 * that filled are sent back, as a half-open basket is no hedge. An open basket
 * is one position, kept in this browser with what it has made, closed together.
 * Baskets are kept by name too. And hedging: a position covered by the other
 * side of another coin, as a share of its value.
 */
import { createEffect, createMemo, createResource, createSignal, For, Index, onCleanup, Show } from 'solid-js';
import { setDraft } from './chart-live';
import { readJson, writePref } from '../lib/prefs';
import { toast } from '../lib/toasts';
import { coinOfMarket, follow, guardsFor, isRead, order, placeOf, trade, type Place } from './client';
import { setOverlay } from '../app/ui';
import { Icon } from '../lib/icons';
import { coins, price, usd } from './format';
import { freeFor, isSpot, isUsdc, VENUE_INFO, VENUE_NAME, type AccountRef, type Position } from './protocol';
import { AccountSwitcher } from './AccountSwitcher';
import { VenueLogo } from './venue-logo';
import { catalog } from '../lib/api';
import { symbolOf } from '../lib/markets';
import { guard } from './venues/common';
import { basketPnl, closeOrder, roundDown, topWorth, type OpenLeg } from './basket-plan';
import { planHedge } from './hedge';
import { Slider } from './Slider';
import { tl, tlf } from '../lib/i18n';

interface Leg {
  account: string;
  coin: string;
  long: boolean;
  /** Its share of the size, in per cent. */
  weight: number;
  /** The market picked for it in symbol search (`hyperliquid-perp:BTCUSD`): its ticker on the button. */
  market?: string;
}

interface Saved {
  name: string;
  legs: Leg[];
}

/** A basket sent and not yet closed: one position, whatever panel or reload it outlives. */
interface OpenBasket {
  id: string;
  name: string;
  at: number;
  legs: OpenLeg[];
}

const KEY = 'tradeBaskets';
const savedBaskets = (): Saved[] => {
  const v = readJson(KEY);
  return Array.isArray(v) ? (v as Saved[]).filter((b) => b && typeof b.name === 'string' && Array.isArray(b.legs)) : [];
};

const OPEN_KEY = 'tradeBasketsOpen';
const readOpen = (): OpenBasket[] => {
  const v = readJson(OPEN_KEY);
  return Array.isArray(v) ? (v as OpenBasket[]).filter((b) => b && typeof b.id === 'string' && Array.isArray(b.legs)) : [];
};
// Shared by every Trade panel: a basket opened in one is closed from any.
const [openBaskets, setOpenList] = createSignal(readOpen());
const setOpen = (list: OpenBasket[]) => (setOpenList(list), writePref(OPEN_KEY, JSON.stringify(list)));
const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

const acct = (id: string) => trade.accounts().find((a) => a.id === id);
/** An account in a sentence: its exchange first, as two of one name are told apart by it. */
const called = (a: AccountRef) => `${VENUE_NAME[a.venue]} · ${a.label}`;
/** A leg in a refusal: which exchange, which coin. */
const legName = (l: OpenLeg) => `${acct(l.account) ? `${VENUE_NAME[acct(l.account)!.venue]} ` : ''}${l.coin}`;
const bookOf = (a: AccountRef, coin: string) => trade.books()[placeOf(a)]?.[coin];
const mid = (a: AccountRef, coin: string) => {
  const b = bookOf(a, coin);
  return b && b.bid > 0 && b.ask > 0 ? (b.bid + b.ask) / 2 : 0;
};
/** Whether the account holds a long and a short of one coin apart: else an order nets into the position. */
const twoSided = (account: string) => !!trade.states()[account]?.twoSided;
/** The coin held, signed. On a two-sided account only the side asked for (`long`), as the other is a position of its own. */
const heldOf = (account: string, coin: string, long?: boolean) => {
  const all = (trade.states()[account]?.positions ?? []).filter((p) => p.coin === coin);
  return (twoSided(account) && long !== undefined ? all.filter((p) => p.size > 0 === long) : all).reduce((s, p) => s + p.size, 0);
};

/** The money a leg takes its margin from: the account's, or its USDC where that is kept apart. */
const purse = (account: string, coin: string) => (isUsdc(coin) && trade.states()[account]?.usdcFree !== undefined ? `${account} USDC` : account);
const inPurse = (p: string) => (p.endsWith(' USDC') ? freeFor(trade.states()[p.slice(0, -5)], '-USDC') : freeFor(trade.states()[p], null));

/** A leg as it would go: its price (the side of the book it takes), size, value and margin, and what stops it or is worth knowing. */
interface Row {
  leg: Leg;
  account: AccountRef | undefined;
  px: number;
  pxDec: number;
  size: number;
  dec: number;
  worth: number;
  margin: number;
  problem: string | null;
  note: string | null;
}

let baskets = 0;

export function Basket(props: { account: AccountRef; coin: string }) {
  const owner = `basket${++baskets}`;
  // Training's account is training's alone, as in every other list of accounts: play money beside real is no hedge.
  const trading = () => trade.accounts().filter((a) => a.mode === 'trade' && (a.venue === 'paper') === (props.account.venue === 'paper'));
  const [legs, setLegs] = createSignal<Leg[]>([{ account: props.account.id, coin: props.coin, long: true, weight: 50 }, { account: props.account.id, coin: props.coin === 'BTC' ? 'ETH' : 'BTC', long: false, weight: 50 }]);
  const [size, setSize] = createSignal('1000');
  const [name, setName] = createSignal('');
  const [saved, setSaved] = createSignal(savedBaskets());
  const [busy, setBusy] = createSignal(false);
  const set = (i: number, patch: Partial<Leg>) => setLegs(legs().map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const total = () => legs().reduce((s, l) => s + l.weight, 0);
  // A leg's ticker as the exchange lists it (BTCUSD, BTCUSDT): the market picked, or the account's own for its coin.
  const [listed] = createResource(() => catalog());
  const tickerOf = (l: Leg) => {
    if (l.market) return symbolOf(l.market);
    const a = acct(l.account);
    const known = a && trade.markets()[placeOf(a)];
    const p = a && listed()?.products.find((x) => x.kind === 'perp' && x.venue === VENUE_INFO[a.venue].chart && coinOfMarket(x.market, known) === l.coin);
    return p ? p.symbol : l.coin;
  };
  /** A leg's leverage as set on its account, 1× until known: the margin it takes is its value over that. */
  const lev = (account: string, coin: string) => trade.states()[account]?.assetData[coin]?.leverage || 1;

  const rows = createMemo((): Row[] => {
    const money = Number(size());
    const t = total();
    const list = legs().map((l): Row => {
      const a = acct(l.account);
      const info = a ? trade.markets()[placeOf(a)]?.get(l.coin) : undefined;
      const b = a ? bookOf(a, l.coin) : undefined;
      const px = b && b.bid > 0 && b.ask > 0 ? (l.long ? b.ask : b.bid) : 0;
      const dec = info?.szDecimals ?? 4;
      const sz = px > 0 && money > 0 && t > 0 ? roundDown((money * l.weight) / t / px, dec) : 0;
      const worth = sz * px;
      const held = a ? heldOf(a.id, l.coin, l.long) : 0;
      const side = tl(held > 0 ? 'long' : 'short');
      // One position a coin: a leg against one held would only make it smaller, no leg of its own.
      const nets = held !== 0 && held > 0 !== l.long;
      const problem = !a ? tl('Its account is gone') : !info ? tlf('{0} is not traded on {1}', l.coin, called(a)) : nets ? tlf('You hold a {0} {1}: on {2} a {3} only makes it smaller. Pick another coin, or an account that holds both sides', l.coin, side, called(a), tl(l.long ? 'long' : 'short')) : !(px > 0) ? tl('No price yet') : !(money > 0) || !(l.weight > 0) ? null : guard(info, b, l.long, sz, px, { ...guardsFor(a), band: 0 }, false);
      const note = held !== 0 && !nets ? tlf('Adds to your {0} {1}: closing the basket takes back only its part', l.coin, side) : null;
      return { leg: l, account: a, px, pxDec: info?.pxDecimals ?? 4, size: sz, dec, worth, margin: a ? worth / lev(a.id, l.coin) : 0, problem, note };
    });
    // Each account's legs against its margin free: refused on the exchange anyway, said here first.
    const need = new Map<string, number>();
    for (const r of list) if (r.account) need.set(purse(r.account.id, r.leg.coin), (need.get(purse(r.account.id, r.leg.coin)) ?? 0) + r.margin);
    for (const r of list) if (!r.problem && r.account && (need.get(purse(r.account.id, r.leg.coin)) ?? 0) > inPurse(purse(r.account.id, r.leg.coin))) r.problem = tlf('More margin than {0} has free', called(r.account));
    return list;
  });
  /** A leg as its line reads: its side and coin, price, size and worth. */
  const told = (r: Row) => [`${tl(r.leg.long ? 'Long' : 'Short')} ${r.leg.coin}`, r.px > 0 ? price(r.px) : '—', r.size > 0 ? coins(r.size, r.dec) : '—', r.worth > 0 ? usd(r.worth) : '—'];
  /** Too long for one line of a narrow panel (a coin of eleven decimals, sized in billions): the figures go under the coin's name. */
  const longLegs = () => [0, 1, 2, 3].reduce((sum, i) => sum + Math.max(0, ...rows().map((r) => told(r)[i]!.length)), 0) > 36;
  const blocker = () => (!(Number(size()) > 0) ? tl('The basket’s order value, in dollars') : (rows().find((r) => r.problem && r.leg.weight > 0)?.problem ?? null));
  const sendable = () => rows().filter((r) => r.leg.weight > 0 && r.size > 0);

  // Each leg previewed on its own coin's chart, at today's price: what opening the basket would take on.
  let shown: string[] = [];
  createEffect(() => {
    const keys: string[] = [];
    rows().forEach((r, i) => {
      if (!r.account || !(r.px > 0) || !(r.size > 0)) return;
      const key = `basket:${owner}:${i}`;
      keys.push(key);
      setDraft(key, { account: r.account, coin: r.leg.coin, lines: [{ price: r.px, label: `Basket · ${r.leg.long ? 'Long' : 'Short'} ${coins(r.size, r.dec)} ${r.leg.coin} · ${usd(r.worth)}`, tone: r.leg.long ? 'buy' : 'sell' }] });
    });
    for (const k of shown) if (!keys.includes(k)) setDraft(k, null);
    shown = keys;
  });
  onCleanup(() => shown.forEach((k) => setDraft(k, null)));

  // Each leg's book and leverage followed, as a ticket follows its coin, and the open baskets' books for
  // what they have made: one follow per exchange.
  let followed: string[] = [];
  createEffect(() => {
    const by = new Map<Place, { coins: Set<string>; tickets: { account: string; coin: string }[] }>();
    const add = (account: string, coin: string) => {
      const a = acct(account);
      if (!a) return;
      const p = placeOf(a);
      const f = by.get(p) ?? { coins: new Set(), tickets: [] };
      f.coins.add(coin);
      if (!f.tickets.some((t) => t.account === account && t.coin === coin)) f.tickets.push({ account, coin });
      by.set(p, f);
    };
    for (const l of legs()) add(l.account, l.coin);
    for (const b of openBaskets()) for (const l of b.legs) add(l.account, l.coin);
    const keys = [...by].map(([p, f]) => (follow(`${owner}:${p}`, { place: p, coins: [...f.coins], tickets: f.tickets }), `${owner}:${p}`));
    for (const k of followed) if (!keys.includes(k)) follow(k, null);
    followed = keys;
  });
  onCleanup(() => followed.forEach((k) => follow(k, null)));

  const top = () => topWorth(legs().map((l) => ({ account: purse(l.account, l.coin), weight: l.weight, leverage: lev(l.account, l.coin) })), inPurse);
  const shareNow = () => (top() > 0 ? Math.min(1, Number(size()) / top()) : 0);
  const share = (f: number) => {
    const t = top();
    if (t > 0) setSize(String(Math.floor(t * f * 100) / 100));
  };
  const value = () => rows().reduce((s, r) => s + r.worth, 0);
  const margin = () => rows().reduce((s, r) => s + r.margin, 0);

  // A leg's coin from symbol search, opened on its account's exchange and perpetuals: any market
  // it picks (ETHUSDT, ETHUSDC, ETH-PERP) is the one coin the account trades, or it is refused.
  const pickCoin = (i: number) => {
    const leg = legs()[i];
    const a = leg && acct(leg.account);
    if (!a) return;
    setOverlay({
      kind: 'symbol',
      panelId: null,
      initial: '',
      exchange: a.venue,
      perp: true,
      title: tl('Basket leg'),
      pick: (market) => {
        const coin = coinOfMarket(market, trade.markets()[placeOf(a)]);
        if (coin) set(i, { coin, market });
        else toast({ tone: 'warn', title: tl('Not on this account'), body: tlf('{0} has no perpetual for it', called(a)) });
      },
    });
  };

  const open = async () => {
    const stop = blocker();
    if (stop) return toast({ tone: 'warn', title: tl('Not sent'), body: stop });
    const list: OpenLeg[] = sendable().map((r) => ({ account: r.account!.id, coin: r.leg.coin, buy: r.leg.long, size: r.size, entry: r.px }));
    if (!list.length) return;
    setBusy(true);
    const failed: string[] = [];
    const done: OpenLeg[] = [];
    // Every leg at once: a basket is opened together, not one coin after another.
    await Promise.all(
      list.map(async (l) => {
        const no = await order(l.account, { coin: l.coin, buy: l.buy, size: l.size, kind: 'market' });
        if (no) failed.push(`${legName(l)}: ${no}`);
        else done.push(l);
      }),
    );
    const label = name().trim() || list.map((l) => `${l.buy ? 'Long' : 'Short'} ${l.coin}`).join(' · ');
    if (!failed.length) {
      setOpen([...openBaskets(), { id: newId(), name: label, at: Date.now(), legs: done }]);
      setBusy(false);
      return toast({ tone: 'info', title: tl('Basket opened'), body: tlf('{0} legs, {1}', done.length, usd(value())) });
    }
    // A basket half open is no hedge: the legs that filled are taken back, reduce-only (on a two-sided account a plain order the other way would open a position of its own). One that
    // cannot is kept as an open basket, to be closed from the list.
    const stuck: OpenLeg[] = [];
    await Promise.all(
      done.map(async (l) => {
        const no = await order(l.account, { coin: l.coin, buy: !l.buy, size: l.size, kind: 'market', reduceOnly: true });
        if (no) (stuck.push(l), failed.push(tlf('{0} not undone: {1}', legName(l), no)));
      }),
    );
    if (stuck.length) setOpen([...openBaskets(), { id: newId(), name: label, at: Date.now(), legs: stuck }]);
    setBusy(false);
    toast({ tone: 'warn', title: !done.length ? tl('Basket refused') : stuck.length ? tl('Basket open in part: closing it failed') : tl('Basket undone'), body: (done.length && !stuck.length ? `${tl('The legs that filled were sent back.')} ` : '') + failed.join('; ') }, 12_000);
  };

  // Not the coins' whole positions: what the basket sent, and no more (basket-plan's closeOrder).
  const closeBasket = async (b: OpenBasket) => {
    setBusy(true);
    const errors: string[] = [];
    const left: OpenLeg[] = [];
    await Promise.all(
      b.legs.map(async (l) => {
        if (!isRead(l.account)) return void (left.push(l), errors.push(tlf('{0}: its account has not loaded yet', legName(l))));
        const o = closeOrder(l, heldOf(l.account, l.coin, l.buy));
        if (!o) return;
        const no = await order(l.account, { coin: l.coin, buy: o.buy, size: o.size, kind: 'market', reduceOnly: o.reduceOnly });
        if (no) (left.push(l), errors.push(`${legName(l)}: ${no}`));
      }),
    );
    setOpen(openBaskets().flatMap((x) => (x.id !== b.id ? [x] : left.length ? [{ ...x, legs: left }] : [])));
    setBusy(false);
    toast({ tone: errors.length ? 'warn' : 'info', title: errors.length ? tl('Closed in part') : tl('Basket closed'), body: errors.join('; ') || b.name });
  };
  const closeAll = async () => {
    for (const b of openBaskets()) await closeBasket(b);
  };
  const pnlOf = (b: OpenBasket) =>
    basketPnl(b.legs, (l) => {
      const a = acct(l.account);
      return a ? mid(a, l.coin) : 0;
    });

  const forget = (n: string) => {
    const list = saved().filter((b) => b.name !== n);
    writePref(KEY, JSON.stringify(list));
    setSaved(list);
  };

  const save = () => {
    const n = name().trim();
    if (!n) return;
    const list = [...saved().filter((b) => b.name !== n), { name: n, legs: legs() }];
    writePref(KEY, JSON.stringify(list));
    setSaved(list);
    toast({ tone: 'info', title: 'Basket kept', body: n }, 3000);
  };

  return (
    <div class="om-basket">
      <Show when={saved().length}>
        <div class="om-shares">
          <span class="dim">{tl('Kept')}</span>
          <For each={saved()}>
            {(b) => (
              <span class="om-kept">
                <button class="tb" data-tip="Its legs and weights, back in the form" onClick={() => (setLegs(b.legs), setName(b.name))}>
                  <span>{b.name}</span>
                </button>
                <button class="tb om-kept-x" aria-label={tlf('Forget {0}', b.name)} data-tip="Forget this kept basket" onClick={() => forget(b.name)}>
                  <Icon name="close" size={9} />
                </button>
              </span>
            )}
          </For>
        </div>
      </Show>
      {/* By place: an edit makes a new leg, which <For> took for a new row, its inputs made anew (focus lost at each key). */}
      <Index each={legs()}>
        {(l, i) => (
          <div class="om-leg">
            <select value={l().long ? 'long' : 'short'} onChange={(e) => set(i, { long: e.currentTarget.value === 'long' })} classList={{ bull: l().long, bear: !l().long }}>
              <option value="long">{tl('Long')}</option>
              <option value="short">{tl('Short')}</option>
            </select>
            <button class="om-leg-coin" data-tip="This leg's coin: symbol search on its account's exchange" onClick={() => pickCoin(i)}>
              <span>{tickerOf(l())}</span>
              <Icon name="chevron" size={10} />
            </button>
            <input class="om-input num" type="number" min="1" value={l().weight} onInput={(e) => set(i, { weight: Math.max(0, Number(e.currentTarget.value) || 0) })} />
            <span class="dim">%</span>
            <Show when={trading().length > 1}>
              <AccountSwitcher value={acct(l().account)} among={trading()} tip="The account this leg trades on" onPick={(account) => set(i, { account, market: undefined })} />
            </Show>
            <button class="tb" onClick={() => setLegs(legs().filter((_, j) => j !== i))} disabled={legs().length <= 1}>
              ✕
            </button>
          </div>
        )}
      </Index>
      <div class="om-shares">
        <button class="om-when-add" onClick={() => setLegs([...legs(), { account: props.account.id, coin: props.coin, long: true, weight: 10 }])}>
          + {tl('A leg')}
        </button>
        <span class="spacer" />
        <span class="dim num" classList={{ warn: Math.abs(total() - 100) > 0.01 }}>
          {total()}% {Math.abs(total() - 100) > 0.01 ? tl('(shared out as the weights stand)') : ''}
        </span>
      </div>
      <label class="om-field">
        <span>{tl('Order value')}</span>
        <input class="om-input num" inputmode="decimal" placeholder="0" value={size()} onInput={(e) => setSize(e.currentTarget.value)} data-tip="All the legs together, shared out by their weights" />
        <span class="dim">USD</span>
      </label>
      <div class="om-sizing">
        <Slider value={shareNow()} set={share} disabled={!(top() > 0)} marks always tip="Of the margin available, times each leg's leverage: drag, click, or the mouse wheel (Shift 5%)" />
        <dl class="om-sized num">
          <div>
            <dt>{tl('Value')}</dt>
            <dd>{value() > 0 ? usd(value()) : '—'}</dd>
          </div>
          <div>
            <dt data-tip="What the basket holds of your accounts: each leg's value over its leverage">{tl('Margin')}</dt>
            <dd>{margin() > 0 ? usd(margin()) : '—'}</dd>
          </div>
          <div>
            <dt>{tl('Legs')}</dt>
            <dd>{legs().length}</dd>
          </div>
        </dl>
      </div>
      {/* Each leg as it would go, checked: what the exchange would refuse is said before anything is sent. */}
      <div class="om-bk-sum num" classList={{ two: longLegs() }}>
        <span class="h l">{tl('Leg')}</span>
        <span class="h">{tl('Price')}</span>
        <span class="h">{tl('Qty')}</span>
        <span class="h">{tl('Value')}</span>
        <For each={rows()}>
          {(r) => (
            <>
              <span class="l om-bk-leg" classList={{ bull: r.leg.long, bear: !r.leg.long }}>
                <Show when={r.account}>{(a) => <VenueLogo venue={a().venue} size={13} />}</Show>
                <span>
                  {told(r)[0]}
                </span>
              </span>
              <span>{told(r)[1]}</span>
              <span>{told(r)[2]}</span>
              <span>{told(r)[3]}</span>
              <Show when={(r.problem && r.leg.weight > 0) || r.note}>
                <span class="om-bk-say" classList={{ bad: !!r.problem }}>
                  {r.problem ?? r.note}
                </span>
              </Show>
            </>
          )}
        </For>
      </div>
      <div class="om-sides">
        <button class="om-buy" disabled={busy() || !trading().length || !!blocker()} data-tip={blocker() ?? undefined} onClick={() => void open()}>
          {tl('Open the basket')}
        </button>
        <button class="om-sell" disabled={busy() || !openBaskets().length} onClick={() => void closeAll()} data-tip="Every open basket, each leg as much as it sent">
          {openBaskets().length > 1 ? tlf('Close all {0}', openBaskets().length) : tl('Close the basket')}
        </button>
      </div>
      <Show when={openBaskets().length}>
        <div class="om-bk-open">
          <div class="om-bk-cap">
            <span>{tl('Open baskets')}</span>
          </div>
          <For each={openBaskets()}>
            {(b) => {
              const p = () => pnlOf(b);
              return (
                <div class="om-bk-row">
                  <div class="om-bk-name">
                    <span>{b.name}</span>
                    <span class="dim om-bk-legs">
                      <For each={b.legs}>
                        {(l) => (
                          <span class="om-bk-leg">
                            <Show when={acct(l.account)}>{(a) => <VenueLogo venue={a().venue} size={12} />}</Show>
                            <span>{`${l.buy ? '+' : '−'}${coins(l.size, 6)} ${l.coin}`}</span>
                          </span>
                        )}
                      </For>
                    </span>
                  </div>
                  <span class="num dim">{p().value > 0 ? usd(p().value) : '—'}</span>
                  <b class="num" classList={{ bull: p().known && p().pnl > 0, bear: p().known && p().pnl < 0 }} data-tip="Since it was sent, at the prices it took then: an estimate, as a market order fills a little away from them">
                    {p().known ? usd(p().pnl, true) : '—'}
                  </b>
                  <button class="tb" disabled={busy()} onClick={() => void closeBasket(b)}>
                    <span>{tl('Close')}</span>
                  </button>
                </div>
              );
            }}
          </For>
        </div>
      </Show>
      <div class="om-row">
        <input class="om-input" placeholder={tl('Name it to keep it')} value={name()} onInput={(e) => setName(e.currentTarget.value)} />
        <button class="dbtn" disabled={!name().trim()} onClick={save}>
          {tl('Keep')}
        </button>
      </div>
    </div>
  );
}

/**
 * A position covered by the other side of another coin, as a share of its value: one sentence says the
 * order, the order system's own slider sets the share, and the button sends it at the market.
 */
export function Hedge(props: { account: AccountRef; position: Position }) {
  const long = () => props.position.size < 0;
  // Only coins it really hedges with: one held on the other side would only be made smaller (one position a
  // coin), so it is not offered. On a two-sided account the hedge is a position of its own, and every coin is.
  const nets = (c: string) => {
    const h = heldOf(props.account.id, c, long());
    return h !== 0 && h > 0 !== long();
  };
  const coins = () => [...(trade.markets()[placeOf(props.account)]?.keys() ?? [])].filter((c) => c !== props.position.coin && !isSpot(c) && !nets(c)).sort((a, b) => (a === 'BTC' ? -1 : b === 'BTC' ? 1 : a === 'ETH' ? -1 : b === 'ETH' ? 1 : a.localeCompare(b)));
  const [picked, setCoin] = createSignal(props.position.coin === 'BTC' ? 'ETH' : 'BTC');
  const coin = () => (coins().includes(picked()) ? picked() : (coins()[0] ?? picked()));
  const [share, setShare] = createSignal(0.5);
  const [busy, setBusy] = createSignal(false);
  const held = () => heldOf(props.account.id, coin(), long());
  const plan = () => planHedge(props.position, share(), mid(props.account, coin()), held());
  const usdNow = () => Math.abs(props.position.value) * share();
  const go = async () => {
    const p = plan();
    if (!p) return;
    setBusy(true);
    const no = await order(props.account.id, { coin: coin(), buy: p.buy, size: p.size, kind: 'market' });
    setBusy(false);
    toast({ tone: no ? 'warn' : 'info', title: no ? 'Hedge refused' : 'Hedged', body: no ?? tlf('{0} {1} of {2} against the {3} {4}', tl(p.buy ? 'Long' : 'Short'), usd(p.usd), coin(), props.position.coin, tl(props.position.size > 0 ? 'long' : 'short')) });
  };
  return (
    <div class="om-hedge">
      <p class="om-hedge-say">
        {tlf('Covers {0}% of your {1} {2} with a {3} of', Math.round(share() * 100), props.position.coin, tl(long() ? 'short' : 'long'), tl(long() ? 'long' : 'short'))}{' '}
        <select value={coin()} onChange={(e) => setCoin(e.currentTarget.value)}>
          <For each={coins()}>{(c) => <option value={c}>{c}</option>}</For>
        </select>
      </p>
      <div class="om-hedge-slide">
        <Slider value={share()} set={(f) => setShare(f)} marks always tip="The hedge's size as a share of the position's value" />
      </div>
      <Show when={plan()?.effect === 'adds'}>
        <p class="om-hedge-note">{tlf('You already hold a {0} {1}: this adds to it.', coin(), tl(long() ? 'long' : 'short'))}</p>
      </Show>
      <button class={long() ? 'om-buy' : 'om-sell'} disabled={busy() || !plan()} onClick={() => void go()}>
        {plan() ? tlf('{0} {1} of {2} at market', tl(long() ? 'Long' : 'Short'), usd(usdNow()), coin()) : usdNow() < 10 ? tl('Under the $10 minimum') : tl('No price yet')}
      </button>
      <p class="om-hedge-note dim">{tl('Its own position: no TP or SL, and it stays open when this one closes.')}</p>
    </div>
  );
}
