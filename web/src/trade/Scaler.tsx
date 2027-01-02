// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * The Scaler: ladders of limit orders set up with the mouse alone.
 *
 * From the price: N orders from Offset % to Last % away, each worth Multiplier
 * times the one before, and a stop one step past the last, Stop % further.
 * Hovering Buy, Sell or Both previews that side's orders on the chart; a click
 * sends them. Chart clicks: each click on a chart is an order, a sell above
 * the price and a buy below; Scaled turns a side's last two clicks into a
 * ladder between them. Limit sends the orders, Stop the stop alone (for a
 * position already open), All both.
 *
 * Every field turns with the wheel. The stop each order carries is sized to
 * that order, so a ladder's stops close exactly what has filled, and the
 * exchange cancels them with their order. What the stop would lose, the
 * margin the ladder takes and the account's limits are worked out on every
 * change, and checked before anything is sent. Profiles keep settings.
 */
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, type Accessor } from 'solid-js';
import { mobile, pricePick, setPricePick } from '../app/ui';
import { tl, tlf } from '../lib/i18n';
import { readJson, writePref } from '../lib/prefs';
import { toast } from '../lib/toasts';
import { setDraft, type DraftLine } from './chart-live';
import { cancel, guardsFor, order, trade } from './client';
import { coins, pct, price, usd } from './format';
import { BoxPicks } from './OrderBoxes';
import { amountForRisk, fromPicks, fromPrice, ladder, nearerTo, stopFee, totalWorth, type Ladder, type LadderSpec, type Rounding } from './ladder';
import { baseOf, feeOf, freeFor, isExit, isSpot, SPOT_QUOTE, VENUE_NAME, type AccountRef, type MarketInfo, type OpenOrder, type OrderRequest } from './protocol';
import { WheelNum } from './WheelNum';

/**
 * A ladder at a glance: a bar an order, its height its size, nearest the price first; the stop a mark past
 * the last. Under it, in words: how many orders, from what price to what, the smallest and the largest.
 */
function Bars(props: { ladders: Ladder[] }) {
  const most = () => Math.max(1, ...props.ladders.flatMap((l) => l.rungs.map((r) => r.usd)));
  return (
    <div class="om-sc-bars">
      <For each={props.ladders}>
        {(l) => (
          <div class="om-sc-side" classList={{ buy: l.buy, sell: !l.buy }}>
            <div class="om-sc-rungs" aria-hidden="true">
              <For each={l.rungs}>{(r) => <i style={{ height: `${Math.max(10, (r.usd / most()) * 100)}%` }} />}</For>
              <Show when={l.stop}>
                <b />
              </Show>
            </div>
            <Show when={l.rungs.length}>
              <span class="om-sc-cap num">
                <b>{l.rungs.length === 1 ? tl(l.buy ? '1 buy' : '1 sell') : tlf(l.buy ? '{0} buys' : '{0} sells', l.rungs.length)}</b> {price(l.rungs[0]!.price)} → {price(l.rungs[l.rungs.length - 1]!.price)}
                <br />
                {usd(l.rungs[0]!.usd)} → {usd(l.rungs[l.rungs.length - 1]!.usd)}
                <Show when={l.stop}>
                  {(st) => (
                    <>
                      {' · '}
                      <span class="bear">
                        {tl('stop')} {price(st())}
                      </span>
                    </>
                  )}
                </Show>
              </span>
            </Show>
          </div>
        )}
      </For>
    </div>
  );
}

/** A Scaler's settings, kept by name. Percentages as percentages. */
export interface Profile {
  name: string;
  count: number;
  mult: number;
  offset: number;
  last: number;
  stopPct: number;
  stopOn: boolean;
  amount: number;
  /** Size the first order so the stop loses `riskPct` of the account. */
  byRisk: boolean;
  riskPct: number;
  /** Limits a ladder is held to; 0 for none. Over them a click asks once. */
  maxRiskPct: number;
  maxMarginPct: number;
}

const DEFAULT: Profile = { name: 'Default', count: 7, mult: 1.5, offset: 2.5, last: 8, stopPct: 0.5, stopOn: true, amount: 1000, byRisk: false, riskPct: 1, maxRiskPct: 2, maxMarginPct: 50 };
const PROFILES = 'scalerProfiles';
const CURRENT = 'scalerProfile';

const loadProfiles = (): Profile[] => {
  const raw = readJson(PROFILES);
  const list = Array.isArray(raw) ? (raw as Partial<Profile>[]).filter((p) => p && typeof p.name === 'string').map((p) => ({ ...DEFAULT, ...p }) as Profile) : [];
  return list.length ? list : [DEFAULT];
};


type Side = 'buy' | 'sell';
type Shown = Side | 'both' | null;

export function Scaler(props: { account: AccountRef; coin: string; info: MarketInfo | undefined; book: Accessor<{ bid: number; ask: number } | undefined>; fits: (market: string, testnet?: boolean) => boolean; watching: boolean; locked: boolean }) {
  const a = () => props.account;
  const [profiles, setProfiles] = createSignal<Profile[]>(loadProfiles());
  const [current, setCurrent] = createSignal(String(readJson(CURRENT) ?? DEFAULT.name));
  const start = profiles().find((p) => p.name === current()) ?? profiles()[0]!;
  const [count, setCount] = createSignal(start.count);
  const [mult, setMult] = createSignal(start.mult);
  const [offset, setOffset] = createSignal(start.offset);
  const [last, setLast] = createSignal(start.last);
  const [stopPct, setStopPct] = createSignal(start.stopPct);
  // Spot takes no stop in tradoor yet, so nothing to size a risk by: a perpetual's settings wait for the next one.
  const spot = () => isSpot(props.coin);
  const [stopSet, setStopOn] = createSignal(start.stopOn);
  const stopOn = () => !spot() && stopSet();
  const [amount, setAmount] = createSignal(start.amount);
  const [riskSet, setByRisk] = createSignal(start.byRisk);
  const byRisk = () => !spot() && riskSet();
  const [riskPct, setRiskPct] = createSignal(start.riskPct);
  const [maxRiskPct, setMaxRiskPct] = createSignal(start.maxRiskPct);
  const [maxMarginPct, setMaxMarginPct] = createSignal(start.maxMarginPct);
  const [posStop, setPosStop] = createSignal(1);
  const [mode, setMode] = createSignal<'price' | 'chart'>(readJson('scalerMode') === 'price' ? 'price' : 'chart');
  const [shown, setShown] = createSignal<Shown>(null);
  const [busy, setBusy] = createSignal(false);
  const [note, setNote] = createSignal<{ ok: boolean; text: string } | null>(null);
  /** A click over the account's limits waits here for a second one. */
  const [confirming, setConfirming] = createSignal<string | null>(null);
  let confirmTimer: ReturnType<typeof setTimeout> | undefined;

  const apply = (p: Profile) => {
    setCount(p.count), setMult(p.mult), setOffset(p.offset), setLast(p.last), setStopPct(p.stopPct), setStopOn(p.stopOn);
    setAmount(p.amount), setByRisk(p.byRisk), setRiskPct(p.riskPct), setMaxRiskPct(p.maxRiskPct), setMaxMarginPct(p.maxMarginPct);
  };
  const settings = (name: string): Profile => ({ name, count: count(), mult: mult(), offset: offset(), last: last(), stopPct: stopPct(), stopOn: stopSet(), amount: amount(), byRisk: riskSet(), riskPct: riskPct(), maxRiskPct: maxRiskPct(), maxMarginPct: maxMarginPct() });
  const saveProfiles = (list: Profile[]) => (setProfiles(list), writePref(PROFILES, JSON.stringify(list)));
  const pickProfile = (name: string) => {
    const p = profiles().find((x) => x.name === name);
    if (!p) return;
    setCurrent(name), writePref(CURRENT, JSON.stringify(name)), apply(p);
  };
  /** A new profile's name, while it is being typed. */
  const [naming, setNaming] = createSignal<string | null>(null);
  const saveAs = () => {
    const name = (naming() ?? '').trim();
    setNaming(null);
    if (!name) return;
    saveProfiles([...profiles().filter((p) => p.name !== name), settings(name)]);
    setCurrent(name), writePref(CURRENT, JSON.stringify(name));
  };
  const save = () => saveProfiles(profiles().map((p) => (p.name === current() ? settings(p.name) : p)));
  const drop = () => {
    if (profiles().length < 2) return;
    const list = profiles().filter((p) => p.name !== current());
    saveProfiles(list), pickProfile(list[0]!.name);
  };

  const state = () => trade.states()[a().id];
  const data = () => state()?.assetData[props.coin];
  const position = () => state()?.positions.find((p) => p.coin === props.coin && p.size !== 0);
  const mid = () => {
    const b = props.book();
    return b && b.bid > 0 && b.ask > 0 ? (b.bid + b.ask) / 2 : 0;
  };
  /** What is owned on spot and free to trade, of a coin. */
  const free = (asset: string) => state()?.holdings?.find((h) => h.asset === asset)?.available ?? 0;
  const dec = () => props.info?.szDecimals ?? 4;
  const round = createMemo<Rounding>(() => {
    const px = props.info?.pxDecimals ?? 4;
    const sz = 10 ** dec();
    // Hyperliquid takes five significant figures, and no more decimals than the coin allows.
    const hl = a().venue === 'hyperliquid';
    return { px: (p) => Number((hl ? Number(p.toPrecision(5)) : p).toFixed(px)), sz: (s) => Math.floor(s * sz + 1e-9) / sz, least: 1 / sz };
  });

  /** A ladder between two prices: its total worth split by the multiplier, or sized so the stop loses the risk. */
  const make = (buy: boolean, near: number, far: number, n = count()): Ladder => {
    const spec: Omit<LadderSpec, 'amount'> = { buy, near, far, count: n, mult: mult(), stopPct: stopOn() ? stopPct() / 100 : null };
    const value = state()?.value ?? 0;
    const first = byRisk() && stopOn() && value > 0 ? amountForRisk(spec, (value * riskPct()) / 100) : amount() / totalWorth(1, mult(), n);
    return ladder({ ...spec, amount: first }, round());
  };

  // From the price: each side's ladder, set by the distances from the middle of the book.
  const priceLadder = (side: Side): Ladder | null => {
    const ref = mid();
    if (!(ref > 0)) return null;
    const { near, far } = fromPrice(ref, side === 'buy', offset() / 100, last() / 100);
    return make(side === 'buy', near, far);
  };

  // Chart clicks. Two on a side make the ladder between them at once, and it stays: a side already
  // laddered takes no more clicks. With one click (⚙) the click is the far end, the near end
  // the Offset from the price. Following the mouse (⚙, on by default), what the next click would
  // make is drawn under the pointer, as a drawing tool's shape is.
  /** A mouse, which can point without pressing; a phone has none. */
  const hovers = matchMedia('(hover: hover)').matches;
  // What moves a line under a finger, had before the first one does.
  if (!hovers) void import('./live-drag');
  type Clicks = { picks: number[]; ends: { buy?: [number, number]; sell?: [number, number] } };
  const [oneClick, setOneClick] = createSignal(readJson('scalerOneClick') === true);
  const [follow, setFollow] = createSignal(readJson('scalerFollow') !== false);
  /** Orders that would fill at once are refused instead: a ladder rests, it does not take. */
  const [postOnly, setPostOnly] = createSignal(readJson('scalerPost') !== false);
  const [picks, setPicks] = createSignal<number[]>([]);
  const [ends, setEnds] = createSignal<Clicks['ends']>({});
  const [ghost, setGhost] = createSignal<number | null>(null);
  const sideOf = (p: number): Side => (p > mid() ? 'sell' : 'buy');
  /** What a click at a price would leave. */
  const after = (p: number): Clicks => {
    const side = sideOf(p);
    const e = ends()[side];
    // A side with its two ends is done: the pointer and further clicks leave it be (its end lines
    // still drag; a right-click or ✕ clears it). A finger's tap moves the nearer end to it.
    if (e) return { picks: picks(), ends: hovers ? ends() : { ...ends(), [side]: nearerTo(e, p) } };
    if (oneClick()) return { picks: picks(), ends: { ...ends(), [side]: [round().px(fromPrice(mid(), side === 'buy', offset() / 100, 0).near), p] } };
    const waiting = picks().find((x) => sideOf(x) === side);
    if (waiting === undefined) return { picks: [...picks(), p], ends: ends() };
    return { picks: picks().filter((x) => x !== waiting), ends: { ...ends(), [side]: [waiting, p] } };
  };
  const click = (raw: number) => {
    if (!(mid() > 0)) return;
    const next = after(round().px(raw));
    setPicks(next.picks), setEnds(next.ends), setNote(null);
  };
  // A right-click takes the clicks and the preview under the pointer off the chart, as the Limit tab's does
  // its price; the next click brings the preview back. With nothing left to take, the chart's menu opens.
  const [rested, setRested] = createSignal(false);
  const addPick = {
    // A press and its let-go lay a ladder out (ChartPanel): the Scale tab's picks are a ladder's.
    ladder: true,
    fits: (market: string, testnet?: boolean) => props.fits(market, testnet),
    set: (p: number) => (setRested(false), click(p)),
    hover: (p: number | null) => setGhost(p === null ? null : round().px(p)),
    clear: () => (picks().length > 0 || !!ends().buy || !!ends().sell || (follow() && !rested() && ghost() !== null)) && (clearChart(), setRested(true), true),
    sticky: true,
  };
  const armed = () => pricePick() === addPick;
  const arm = (on: boolean) => (setGhost(null), setRested(false), setPricePick(on ? addPick : null));
  // In chart mode the chart takes clicks as orders from the start: no button to find first.
  onMount(() => mode() === 'chart' && arm(true));
  onCleanup(() => armed() && setPricePick(null));
  /** Which of a side's two clicks is its ladder's first order, the one nearer the price; from the price, the first distance. */
  const nearOf = (side: Side): 0 | 1 => {
    const e = mode() === 'chart' ? ends()[side] : undefined;
    return e && fromPicks(mid(), e[0], e[1]).near !== e[0] ? 1 : 0;
  };
  const clearChart = () => (setPicks([]), setEnds({}), setNote(null));
  /** A finger's ✕ on the chart: that side's ladder, or its one click, taken away; the other side stays. */
  const dropSide = (side: string) => {
    if (mode() === 'price') return void setShown((w) => (w === 'both' ? (side === 'buy' ? 'sell' : 'buy') : null));
    const { [side as Side]: _, ...rest } = ends();
    setPicks((l) => l.filter((p) => sideOf(p) !== side)), setEnds(rest), setNote(null);
  };
  /** The ladders some clicks make: a ladder a side with two ends, an order each click still waiting for its second. */
  const laddersOf = (c: Clicks): Ladder[] => {
    const ref = mid();
    if (!(ref > 0)) return [];
    const out: Ladder[] = [];
    for (const side of ['buy', 'sell'] as const) {
      const e = c.ends[side];
      if (e) {
        const { near, far } = fromPicks(ref, e[0], e[1]);
        out.push(make(side === 'buy', near, far));
      }
    }
    for (const p of c.picks) out.push(make(sideOf(p) === 'buy', p, p, 1));
    return out;
  };
  /** What the clicks so far would place. */
  const chartLadders = createMemo<Ladder[]>(() => laddersOf({ picks: picks(), ends: ends() }));
  /** What is drawn: the clicks so far, and what the next click would make where the pointer is. */
  // A phone has no pointer to follow: its crosshair stays where the last tap was, and the preview drew a ladder from
  // that tap to itself (seven buys at one price). There, and on a click not yet moved off, only what was clicked.
  const shownLadders = createMemo<Ladder[]>(() => {
    const g = ghost();
    return hovers && follow() && !rested() && g !== null && mid() > 0 && !picks().includes(g) ? laddersOf(after(g)) : chartLadders();
  });

  const ladders = (which: Shown): Ladder[] => {
    if (mode() === 'chart') return shownLadders().filter((l) => which === 'both' || which === null || (which === 'buy') === l.buy);
    const sides: Side[] = which === 'both' ? ['buy', 'sell'] : which ? [which] : [];
    return sides.map(priceLadder).filter((l): l is Ladder => !!l);
  };

  /** The Order value slider's top, as the Limit ticket's: the margin available times the leverage, or less where
   *  the exchange caps it; $1000 while the account is not read yet. */
  const sizeTop = () => {
    const px = mid();
    // Spot: the USDT free to buy with, or the coin there is to sell where that is more.
    if (spot()) return Math.max(10, Math.floor(Math.max(free(SPOT_QUOTE), free(baseOf(props.coin)) * px)) || 1000);
    const top = freeFor(state(), props.coin) * (data()?.leverage || 1);
    return Math.max(1000, Math.round(Math.min(top, data()?.maxBuy && px > 0 ? data()!.maxBuy * px : Infinity)));
  };

  /** What the ladders would cost and risk, against the account. */
  const sum = (ls: Ladder[]) => {
    const lev = data()?.leverage || 1;
    const value = state()?.value ?? 0;
    const usdTotal = ls.reduce((s, l) => s + l.usd, 0);
    const loss = ls.reduce((s, l) => s + l.loss + stopFee(l, feeOf(a()).taker), 0);
    const margin = usdTotal / lev;
    return { usd: usdTotal, loss, margin, lev, value, free: freeFor(state(), props.coin), riskShare: value > 0 ? loss / value : 0, marginShare: value > 0 ? margin / value : 0 };
  };

  /** Why it cannot go (a string), what it is over (warnings), or nothing. */
  const check = (ls: Ladder[], withStop: boolean) => {
    if (!ls.length || !ls.some((l) => l.rungs.length)) return { no: 'Nothing to send yet', over: [] as string[] };
    const s = sum(ls);
    const min = props.info?.minUsd ?? 0;
    // Training's money is pretend: no cap there.
    const maxUsd = guardsFor(a()).maxUsd;
    for (const l of ls)
      for (const [i, r] of l.rungs.entries()) {
        if (!(r.size > 0)) return { no: tlf('Order {0} comes to {1}, too small to send: lower Growth or Orders, or raise Order value', i + 1, usd(r.usd)), over: [] };
        if (min && r.usd < min * 0.999) return { no: tlf('Order {0} is {1}, under {2}’s {3} smallest order', i + 1, usd(r.usd), VENUE_NAME[a().venue], usd(min)), over: [] };
        if (maxUsd && r.usd > maxUsd) return { no: tlf('Order {0} is {1}, over your {2} guard for one order', i + 1, usd(r.usd), usd(maxUsd)), over: [] };
      }
    if (spot()) {
      // Not read yet, the exchange says what is short.
      if (!state()?.holdings) return { no: null, over: [] };
      const buys = ls.reduce((t, l) => t + (l.buy ? l.usd : 0), 0);
      const sells = ls.reduce((t, l) => t + (l.buy ? 0 : l.size), 0);
      const own = free(baseOf(props.coin));
      if (buys > free(SPOT_QUOTE)) return { no: tlf('Takes {0}, {1} free to buy with', usd(buys), usd(free(SPOT_QUOTE))), over: [] };
      return { no: sells > own * (1 + 1e-9) ? tlf('Sells {0} {2}, {1} free to sell', coins(sells, dec()), coins(round().sz(own), dec()), baseOf(props.coin)) : null, over: [] };
    }
    if (s.margin > s.free) return { no: tlf('Takes {0} of margin at {1}×, {2} available', usd(s.margin), s.lev, usd(s.free)), over: [] };
    const over: string[] = [];
    if (withStop && maxRiskPct() > 0 && s.riskShare * 100 > maxRiskPct()) over.push(tlf('risks {0} of the account, over your {1}%', pct(s.riskShare, false), maxRiskPct()));
    if (maxMarginPct() > 0 && s.marginShare * 100 > maxMarginPct()) over.push(tlf('takes {0} of the account as margin, over your {1}%', pct(s.marginShare, false), maxMarginPct()));
    if (!withStop && stopOn() === false) over.push(tl('has no stop'));
    return { no: null as string | null, over };
  };

  // The preview on the coin's chart: each order, the average if all fill, the stop and what it loses.
  const draftKey = `scaler:${a().id}:${props.coin}`;
  createEffect(() => {
    const which: Shown = mode() === 'chart' ? 'both' : shown();
    const ls = which ? ladders(which) : [];
    const lines: DraftLine[] = [];
    // A phone's chart is small: one short tag a ladder, at its near end (how many, its worth, its average), and the
    // stop's loss, and ↕ on the ends, which a finger drags; the other lines unnamed, so no stack of tags runs down over the candles.
    const phone = mobile();
    for (const l of ls) {
      const side = l.buy ? 'Buy' : 'Sell';
      const n = l.rungs.length;
      l.rungs.forEach((r, i) => {
        const end = n > 1 && (i === 0 || i === n - 1);
        const label = phone ? (i > 0 ? (end ? '↕' : '') : n === 1 ? `${side} ${usd(r.usd)}` : `↕ ${side} ×${n} ${usd(l.usd)} · avg ${price(l.avg)}`) : n === 1 ? `${side} · ${usd(r.usd)} · ${coins(r.size, dec())}` : end || n <= 12 ? `${side} ${i + 1}/${n} · ${usd(r.usd)}` : '';
        // A chart click's order drags; so do a scaled side's two ends, and a priced side's first and last. Each named by
        // its place in what it moves, not by its price or which is nearer: dragged past the other end, it is still itself.
        const own = l.buy ? 'buy' : 'sell';
        const pick = n === 1 && mode() === 'chart' ? picks().indexOf(r.price) : -1;
        const field = pick >= 0 ? `pick:${pick}` : i === 0 ? `${own}:${nearOf(own)}` : i === n - 1 ? `${own}:${1 - nearOf(own)}` : undefined;
        // A long ladder's middle orders keep their prices off the axis: stacked there they would push the
        // average's and the stop's off the bottom of the scale. A phone's axis is short: only the ends there.
        lines.push({ price: r.price, label, tone: l.buy ? 'buy' : 'sell', field, tag: (n <= 7 && !phone) || end, ...(i === 0 && !hovers ? { drop: `${tl(side)} ×${n}` } : {}) });
      });
      if (n > 1 && l.avg > 0) lines.push({ price: l.avg, label: phone ? '' : `Avg ${side.toLowerCase()} · ${usd(l.usd)} · ${coins(l.size, dec())}`, tone: 'entry', box: true, tag: !phone });
      if (l.stop) {
        const lost = l.loss + stopFee(l, feeOf(a()).taker);
        const value = state()?.value ?? 0;
        const share = value > 0 ? ` (${pct(lost / value, false)})` : '';
        lines.push({ price: l.stop, label: phone ? `SL −${usd(lost)}${share}` : `Stop · ${coins(l.size, dec())} · −${usd(lost)}${share}`, tone: 'sl' });
      }
    }
    setDraft(draftKey, { account: a(), coin: props.coin, lines, move, drop: dropSide });
  });
  onCleanup(() => setDraft(draftKey, null));

  /** A preview line dragged: the setting it came from follows, and the preview with it. */
  const move = (field: string, px: number) => {
    const ref = mid();
    if (!(ref > 0)) return;
    const [side, place] = field.split(':') as [Side | 'pick', string];
    if (side === 'pick') return void setPicks((l) => l.map((p, i) => (i === Number(place) ? round().px(px) : p)));
    if (mode() === 'chart') {
      const e = ends()[side];
      return void (e && setEnds({ ...ends(), [side]: place === '0' ? [round().px(px), e[1]] : [e[0], round().px(px)] }));
    }
    // From the price: the first order's distance is the offset, the last's the last.
    const away = Math.max(0, side === 'buy' ? (1 - px / ref) * 100 : (px / ref - 1) * 100);
    (place === '0' ? setOffset : setLast)(Number(away.toFixed(2)));
  };

  /** Sends the ladders' orders, each with its own stop when asked; or the stops alone, for a position open. */
  const send = async (ls: Ladder[], what: 'orders' | 'stop' | 'all') => {
    if (props.watching) return setNote({ ok: false, text: 'This account only watches: it has no key to send orders with' });
    if (props.locked) return setNote({ ok: false, text: 'Unlock the keys first' });
    const withStop = what !== 'orders' && stopOn();
    if (what !== 'orders' && !stopOn()) return setNote({ ok: false, text: 'Turn the stop on first' });
    if (what === 'stop') return sendStops(ls);
    const c = check(ls, withStop);
    if (c.no) return setNote({ ok: false, text: c.no });
    const key = `${what}|${ls.map((l) => `${l.buy}${l.rungs.length}${l.usd.toFixed(0)}`).join()}`;
    if (c.over.length && confirming() !== key) {
      setConfirming(key);
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => setConfirming(null), 5000);
      return setNote({ ok: false, text: `${tl('This ladder')} ${c.over.join(', ')}. ${tl('Click again to send it anyway.')}` });
    }
    setConfirming(null);
    const reqs: Omit<OrderRequest, 'guards'>[] = ls.flatMap((l) => l.rungs.map((r) => ({ coin: props.coin, buy: l.buy, size: r.size, kind: 'limit' as const, price: r.price, tif: postOnly() ? ('Alo' as const) : ('Gtc' as const), ...(withStop && l.stop ? { sl: l.stop } : {}) })));
    setBusy(true);
    const answers = await Promise.all(reqs.map((r) => order(a().id, r)));
    setBusy(false);
    const refused = answers.filter((x): x is string => !!x);
    const ok = reqs.length - refused.length;
    if (mode() === 'chart' && ok) clearChart();
    setNote(refused.length ? { ok: false, text: tlf('{0} of {1} orders placed. Refused: {2}', ok, reqs.length, [...new Set(refused)].join('; ')) } : { ok: true, text: tlf('{0} orders placed{1}', ok, withStop ? tl(', each with its stop') : '') });
    if (refused.length) toast({ tone: 'warn', title: 'Scaler', body: refused[0]! });
  };

  /** A stop alone, sized to the ladder and reduce-only: it closes a position already open. */
  const sendStops = async (ls: Ladder[]) => {
    const p = position();
    const withStop = ls.filter((l) => l.stop);
    if (!withStop.length) return setNote({ ok: false, text: 'Nothing to stop yet' });
    setBusy(true);
    const answers = await Promise.all(withStop.map((l) => order(a().id, { coin: props.coin, buy: !l.buy, size: p ? Math.min(Math.abs(p.size), l.size) : l.size, kind: 'stop', trigger: l.stop!, reduceOnly: true })));
    setBusy(false);
    const no = answers.find(Boolean);
    setNote(no ? { ok: false, text: no } : { ok: true, text: tl('Stop placed') });
  };

  // An open position's stop: at a distance from its entry, past the last order adding to it, or in profit.
  const placeStop = async (how: 'entry' | 'last' | 'profit') => {
    const p = position();
    if (!p) return setNote({ ok: false, text: tlf('No {0} position to stop', props.coin) });
    const long = p.size > 0;
    const f = posStop() / 100;
    let at = 0;
    if (how === 'entry') at = long ? p.entry * (1 - f) : p.entry * (1 + f);
    if (how === 'profit') {
      at = long ? p.entry * (1 + f) : p.entry * (1 - f);
      const now = mid();
      if (now > 0 && (long ? now <= at : now >= at)) return setNote({ ok: false, text: tlf('The price is not past {0} yet: a stop there would fill at once', price(at)) });
    }
    if (how === 'last') {
      const adds = (state()?.orders ?? []).filter((o) => o.coin === props.coin && !o.reduceOnly && o.trigger === null && o.buy === long);
      if (!adds.length) return setNote({ ok: false, text: 'No limit order adding to the position: STOP from the entry instead' });
      const lastPx = long ? Math.min(...adds.map((o) => o.price)) : Math.max(...adds.map((o) => o.price));
      at = long ? lastPx * (1 - f) : lastPx * (1 + f);
    }
    setBusy(true);
    const no = await order(a().id, { coin: props.coin, buy: !long, size: Math.abs(p.size), kind: 'stop', trigger: round().px(at), reduceOnly: true });
    setBusy(false);
    setNote(no ? { ok: false, text: no } : { ok: true, text: tlf('Stop at {0} for {1} {2}', price(round().px(at)), coins(Math.abs(p.size), dec()), props.coin) });
  };

  type Which = 'limits' | 'stops' | 'all';
  const ofKind = (o: OpenOrder, which: Which) => which === 'all' || (which === 'stops' ? isExit(o) || o.trigger !== null : o.trigger === null && !o.reduceOnly);
  const counts = createMemo(() => {
    const os = (state()?.orders ?? []).filter((o) => o.coin === props.coin);
    return { limits: os.filter((o) => ofKind(o, 'limits')).length, stops: os.filter((o) => ofKind(o, 'stops')).length, all: os.length };
  });
  // A cancel asks once: the first click says how many go, a second within three seconds sends it.
  const [arming, setArming] = createSignal<Which | null>(null);
  let armTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(armTimer));
  const askCancel = (which: Which) => {
    clearTimeout(armTimer);
    if (arming() === which) return (setArming(null), void cancelOf(which));
    setArming(which);
    armTimer = setTimeout(() => setArming(null), 3000);
  };
  const cancelOf = async (which: Which) => {
    const list = (state()?.orders ?? []).filter((o) => o.coin === props.coin && ofKind(o, which));
    if (!list.length) return setNote({ ok: false, text: tl('Nothing to cancel') });
    setBusy(true);
    const no = await cancel(a().id, list.map((o) => ({ coin: o.coin, oid: o.oid })));
    setBusy(false);
    setNote(no ? { ok: false, text: no } : { ok: true, text: tlf('{0} cancelled', list.length) });
  };

  const summary = (which: Shown) => {
    const ls = which ? ladders(which) : [];
    if (!ls.length) return null;
    return { ls, s: sum(ls), c: check(ls, stopOn()) };
  };
  /** Shown with no button under the pointer: both sides, or on spot the one side there is enough for. */
  const both = (): Side | 'both' => {
    if (!spot() || !check(ladders('both'), false).no) return 'both';
    return (['buy', 'sell'] as const).find((side) => !check(ladders(side), false).no) ?? 'both';
  };
  const hint = createMemo(() => summary(mode() === 'chart' ? 'both' : (shown() ?? both())));
  /** Orders each with its stop; on spot, orders alone. */
  const all = () => (spot() ? 'orders' : 'all');
  const off = () => props.watching || props.locked || busy();

  // A finger has no hover: its first tap on Buy, Sell or Both shows that side's orders, a second sends them.
  let touch = false;
  const tap = (side: Side | 'both') => {
    if (touch && shown() !== side) return setShown(side);
    void send(ladders(side), all());
  };

  const [more, setMore] = createSignal(false);
  const setModeTo = (m: 'price' | 'chart') => (setMode(m), writePref('scalerMode', JSON.stringify(m)), arm(m === 'chart'));
  const placing = () => chartLadders().reduce((n, l) => n + l.rungs.length, 0);
  // A phone shows no tips: the button says how, where the mouse's tip did.
  const fingers = matchMedia('(pointer: coarse)').matches;
  const clicked = () => picks().length > 0 || !!ends().buy || !!ends().sell;
  const hasOrders = () => (state()?.orders ?? []).some((o) => o.coin === props.coin);
  const problem = () => {
    const c = hint()?.c;
    return c?.no && c.no !== 'Nothing to send yet' ? c.no : null;
  };

  return (
    <div class="om-scaler" onMouseLeave={() => setShown(null)}>
      <div class="om-row om-sc-top">
        <div class="om-seg om-sc-mode">
          <button classList={{ on: mode() === 'price' }} data-tip="Orders at a distance from the price: hover Buy, Sell or Both to see them" onClick={() => setModeTo('price')}>
            {tl('Price')}
          </button>
          <button classList={{ on: mode() === 'chart' }} data-pick="" data-tip="Click the chart: twice on a side for a ladder between the two clicks, a sell above the price, a buy below" onClick={() => setModeTo('chart')}>
            {tl('Chart')}
          </button>
        </div>
        <Show when={mode() === 'chart' && clicked()}>
          <button class="tb om-sc-clear" data-pick="" data-tip="Clear the clicks" onClick={clearChart}>
            <span>✕ {tl('Clear')}</span>
          </button>
        </Show>
        <Show when={mode() === 'price' && shown()}>
          <button class="tb om-sc-clear" data-pick="" data-tip="Hide the preview on the chart" onClick={() => setShown(null)}>
            <span>✕ {tl('Hide')}</span>
          </button>
        </Show>
        <span class="spacer" />
        <button class="tb om-sc-gear" classList={{ on: more() }} data-pick="" data-tip="Profiles, size by risk, one-click ladders, limits" aria-expanded={more()} onClick={() => setMore(!more())}>
          ⚙
        </button>
      </div>

      <Show when={more()}>
        <div class="om-sc-more">
          <div class="om-row">
            <select value={current()} onChange={(e) => pickProfile(e.currentTarget.value)} data-tip="Settings kept by name">
              <For each={profiles()}>{(p) => <option value={p.name}>{p.name}</option>}</For>
            </select>
            <button class="tb" data-tip="Keep these settings in this profile" onClick={save}>
              {tl('Save')}
            </button>
            <Show
              when={naming() !== null}
              fallback={
                <button class="tb" data-tip="Keep these settings under a new name" onClick={() => setNaming('')}>
                  {tl('Save as…')}
                </button>
              }
            >
              <input class="om-input om-sc-name" placeholder={tl('Name')} value={naming() ?? ''} ref={(el) => queueMicrotask(() => el.focus())} onInput={(e) => setNaming(e.currentTarget.value)} onKeyDown={(e) => (e.key === 'Enter' ? saveAs() : e.key === 'Escape' && setNaming(null))} />
              <button class="tb" onClick={saveAs}>
                {tl('OK')}
              </button>
            </Show>
            <button class="tb" disabled={profiles().length < 2} data-tip="Forget this profile" onClick={drop}>
              {tl('Delete')}
            </button>
          </div>
          <div class="om-sc-grid">
            <label class="om-check" data-pick="" data-tip="One click is a ladder: the click is the far end, the near end the Offset from the price">
              <input type="checkbox" data-pick="" checked={oneClick()} onChange={(e) => (setOneClick(e.currentTarget.checked), writePref('scalerOneClick', JSON.stringify(e.currentTarget.checked)))} /> {tl('One click')}
            </label>
            <label class="om-check" data-pick="" data-tip="Draw what the next click makes under the pointer, as a drawing tool does; off, only what was clicked">
              <input type="checkbox" data-pick="" checked={follow()} onChange={(e) => (setFollow(e.currentTarget.checked), writePref('scalerFollow', JSON.stringify(e.currentTarget.checked)))} /> {tl('Follow the mouse')}
            </label>
            <label class="om-check" data-pick="" data-tip="An order the price has already passed is refused instead of filling at once at the market">
              <input type="checkbox" data-pick="" checked={postOnly()} onChange={(e) => (setPostOnly(e.currentTarget.checked), writePref('scalerPost', JSON.stringify(e.currentTarget.checked)))} /> {tl('Post only')}
            </label>
            <Show when={!spot()}>
            <label class="om-check" data-pick="" data-tip="Size the ladder so the stop loses this share of the account">
              <input type="checkbox" data-pick="" checked={byRisk()} onChange={(e) => (setByRisk(e.currentTarget.checked), e.currentTarget.checked && setStopOn(true))} /> {tl('Size by risk')}
            </label>
            <WheelNum label="Max risk" tip="Over this share of the account at the stop, a click asks once more; 0 for no limit" value={maxRiskPct()} set={setMaxRiskPct} step={0.5} min={0} max={100} digits={1} unit="%" />
            <WheelNum label="Max margin" tip="Over this share of the account as margin, a click asks once more; 0 for no limit" value={maxMarginPct()} set={setMaxMarginPct} step={5} min={0} max={100} digits={0} unit="%" />
            </Show>
          </div>
        </div>
      </Show>

      {/* The ticket's saved orders, in this tab's own fields: its size or its risk, and its stop. */}
      <Show when={!spot()}>
      <BoxPicks
        picked={(b) => stopOn() && stopPct() === b.sl && byRisk() === (b.by === 'risk') && (byRisk() ? riskPct() : amount()) === b.amount}
        pick={(b) => (setStopOn(true), setStopPct(b.sl), setByRisk(b.by === 'risk'), b.by === 'risk' ? setRiskPct(b.amount) : setAmount(b.amount))}
      />
      </Show>
      <div class="om-sc-grid" onMouseEnter={() => mode() === 'price' && !shown() && setShown(both())}>
        <Show when={!byRisk()} fallback={<WheelNum label="Risk" tip="What the stop loses once every order has filled, as a share of the account" value={riskPct()} set={setRiskPct} step={0.1} min={0.05} max={20} digits={2} unit="%" slide={{ min: 0.1, max: 5 }} />}>
          <WheelNum label="Order value" tip={spot() ? "All the ladder's orders together; the slider runs to what you have free" : "All the ladder's orders together; the slider runs to the margin available times the leverage"} unit="$" value={amount()} set={setAmount} step={100} min={10} max={10_000_000} digits={0} slide={{ min: 10, max: sizeTop(), marks: true }} />
        </Show>
        <Show when={!spot()}>
        <div class="om-sc-stop" classList={{ off: !stopOn() }}>
          <input type="checkbox" data-pick="" checked={stopOn()} data-tip="A stop with every order" onChange={(e) => (setStopOn(e.currentTarget.checked), e.currentTarget.checked || setByRisk(false))} />
          <WheelNum label="Stop" tip="How far past the last order the stop is" value={stopPct()} set={setStopPct} step={0.05} min={0} max={50} digits={2} unit="%" disabled={!stopOn()} slide={{ min: 0, max: 5 }} />
        </div>
        </Show>
        <WheelNum label="Orders" tip="How many orders in a ladder" value={count()} set={setCount} step={1} min={1} max={50} digits={0} slide={{ min: 1, max: 50 }} />
        <WheelNum label="Growth" tip="Each order's size over the one before: 1.5 makes each half again bigger, 1 keeps them the same" value={mult()} set={setMult} step={0.05} min={1} max={5} digits={2} unit="×" slide={{ min: 1, max: 3 }} />
        <Show when={mode() === 'price' || oneClick()}>
          <WheelNum label={mode() === 'price' ? 'From' : 'Offset'} tip="The first order's distance from the price" value={offset()} set={setOffset} step={0.1} min={0} max={50} digits={2} unit="%" slide={{ min: 0, max: 10 }} />
        </Show>
        <Show when={mode() === 'price'}>
          <WheelNum label="To" tip="The last order's distance from the price" value={last()} set={setLast} step={0.1} min={0} max={90} digits={2} unit="%" slide={{ min: 0, max: 20 }} />
        </Show>
      </div>

      <Show when={hint()}>
        {(h) => (
          <>
            <Bars ladders={h().ls} />
            <Show
              when={!problem()}
              fallback={<div class="om-sc-block">{tl(problem()!)}</div>}
            >
              <div class="om-sc-tiles num" classList={{ two: spot() }}>
                <div>
                  <span>{tl('Order value')}</span>
                  <b>{usd(h().s.usd)}</b>
                  <i>{tlf('{0} orders', h().ls.reduce((n, l) => n + l.rungs.length, 0))}</i>
                </div>
                <div>
                  <span>{tl('Avg entry')}</span>
                  <For each={h().ls.slice(0, 2)}>{(l) => <b class={l.buy ? 'bull' : 'bear'}>{price(l.avg)}</b>}</For>
                </div>
                <Show when={!spot()}>
                <div classList={{ warn: h().c.over.length > 0 }} data-tip={h().c.over.join(', ') || undefined}>
                  <span>{tl('If stopped')}</span>
                  <b class="bear">{stopOn() ? `−${usd(h().s.loss)}` : '—'}</b>
                  <i>{stopOn() && h().s.value > 0 ? tlf('{0} of account', pct(h().s.riskShare, false)) : tl('no stop')}</i>
                </div>
                </Show>
              </div>
            </Show>
          </>
        )}
      </Show>

      <Show
        when={mode() === 'chart'}
        fallback={
          <div class="om-sc-go">
            <For each={[['buy', 'om-buy', 'Buy'], ['sell', 'om-sell', 'Sell'], ['both', 'om-both', 'Both']] as const}>
              {([side, cls, label]) => (
                <button class={cls} disabled={off()} data-tip={side === 'both' ? 'A buy ladder under the price and a sell ladder over it, at once' : undefined} onPointerDown={(e) => (touch = e.pointerType !== 'mouse')} onMouseEnter={() => touch || setShown(side)} onFocus={() => touch || setShown(side)} onClick={() => tap(side)}>
                  <span>{touch && shown() === side ? tl('Tap to send') : tl(label)}</span>
                </button>
              )}
            </For>
          </div>
        }
      >
        <button class="om-primary om-sc-place" data-pick="" disabled={off() || !placing() || !!problem()} data-tip="On the chart: two clicks set a ladder's ends, or Shift + drag lays it out; a plain drag moves the chart" onClick={() => void send(chartLadders(), all())}>
          <span>{placing() > 1 ? tlf('Place {0} orders', placing()) : placing() ? tl('Place 1 order') : fingers ? tl('Tap the chart twice: the two ends') : tl('Click the chart')}</span>
        </button>
      </Show>

      <Show when={note()}>{(n) => <p class="om-note" classList={{ warn: !n().ok }}>{tl(n().text)}</p>}</Show>

      <Show when={position()}>
        {(p) => (
          <div class="om-sc-pos">
            <span class="num" classList={{ bull: p().size > 0, bear: p().size < 0 }}>
              {p().size > 0 ? tl('Long') : tl('Short')} {coins(Math.abs(p().size), dec())}
            </span>
            <WheelNum label="Stop" tip="The distance for a stop on the open position" value={posStop()} set={setPosStop} step={0.1} min={0.05} max={50} digits={2} unit="%" />
            <button class="tb bear" disabled={off()} data-tip="A stop for the whole position, this far from its entry" onClick={() => void placeStop('entry')}>
              {tl('From entry')}
            </button>
            <button class="tb bear" disabled={off()} data-tip="A stop for the whole position, this far past the last order adding to it" onClick={() => void placeStop('last')}>
              {tl('Past last')}
            </button>
            <button class="tb bull" disabled={off()} data-tip="A stop that keeps a profit: this far past the entry on the winning side" onClick={() => void placeStop('profit')}>
              {tl('In profit')}
            </button>
          </div>
        )}
      </Show>
      <Show when={hasOrders()}>
        <div class="om-sc-cancel">
          <span class="om-sc-cancel-cap">
            <span>{tlf('Cancel {0} orders', props.coin)}</span>
          </span>
          <For each={([['limits', 'Limits'], ['stops', 'Stops'], ['all', 'All']] as const).filter(([w]) => !spot() || w === 'all')}>
            {([w, label]) => (
              <button class="om-sc-x" classList={{ armed: arming() === w }} disabled={off() || !counts()[w]} data-tip={tlf('Cancel this coin’s {0}: click, then click again to confirm', tl(label.toLowerCase()))} onClick={() => askCancel(w)}>
                <span>{arming() === w ? tlf('Cancel {0}?', counts()[w]) : tl(label)}</span>
                <Show when={arming() !== w}>
                  <b>{counts()[w]}</b>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
