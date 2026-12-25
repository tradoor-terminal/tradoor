/**
 * The DOM: the order book by price, and what traded at each level. From the
 * left: the volume traded since the last clear, the bids, the market sells
 * that hit them, the price, the market buys that lifted the asks, the asks,
 * and what was pulled from a level (orange) or stacked onto it (green) beyond
 * what trades took. A row is a tick or a group of them. The last price stays
 * in the middle until the rows are scrolled; Center, or a double-click, brings
 * it back. Clear empties the volume profile, Bought and Sold, or Pull/Stack,
 * and each of the first two can start again on the clock by itself; a
 * right-click clears the levels above or below a row. The size filter judges
 * orders — the trades of one time and side — not single fills.
 * Columns can be left out, added and put in another order (lib/dom-view). A
 * profile that starts on the clock starts there on a market the server records:
 * its minutes first, then the trades as they come; POC, VAH, VAL, VWAP and the
 * open are marked on it.
 * In Training it also trades, on paper (see DomTrade); elsewhere it only reads.
 */
import { createEffect, createMemo, createRoot, createSignal, For, onCleanup, onMount, Show, untrack } from 'solid-js';
import { exchangeOfVenue } from '../lib/exchanges';
import { useDismiss } from '../lib/dismiss';
import { formatPrice } from '../lib/format';
import { Icon } from '../lib/icons';
import { bestAsk, bestBid, holdFlow, releaseFlow, Tally, type Flow, type FlowState, type Recorded, type Where } from '../lib/orderflow';
import { readJson } from '../lib/prefs';
import type { Order } from '../training/model';
import { api } from '../lib/api';
import { ALL, columnsOf, FIXED, moved, SESSION, toggled, valueArea, type Area, type Col } from '../lib/dom-view';
import { recordable, recordedMarkets } from '../lib/fp-settings';
import { parseMarket, symbolOf } from '../lib/markets';
import type { DomPanelState } from '../workspace/model';
import { doc, marketOf, patchPanel } from '../workspace/store';
import { MarketButton } from './common';
import { compact, MIN_USD, minLabel, palette, sized, stepDecimals, useCanvas, type Palette } from './flow-canvas';
import type { DomTrade } from './DomTrade';
import { message } from './TapePanel';
import { tl, tlf } from '../lib/i18n';
import { tradeOn } from '../trade/present';

const ROW = 16;
const HEAD = 18;

/** What heads each column, and its share of the width. */
const COLS: Record<Col, { title: string; weight: number }> = {
  ba: { title: 'Sold | Bought', weight: 2.2 },
  total: { title: 'Profile', weight: 1.9 },
  profile: { title: 'Volume', weight: 1.1 },
  pullB: { title: 'P/S bid', weight: 0.9 },
  bids: { title: 'Bids', weight: 1 },
  sold: { title: 'Sold', weight: 0.9 },
  price: { title: 'Price', weight: 1.3 },
  bought: { title: 'Bought', weight: 0.9 },
  asks: { title: 'Asks', weight: 1 },
  pullA: { title: 'P/S ask', weight: 0.9 },
  pulls: { title: 'Pull/Stack', weight: 1 },
  delta: { title: 'Delta', weight: 0.9 },
};
/** The columns counted from the volume profile. */
const PROFILED: readonly Col[] = ['profile', 'ba', 'total'];
const PULLED: readonly Col[] = ['pulls', 'pullB', 'pullA'];
/** Too narrow for every column: the first of these goes, then the next, until each has this many pixels a share. */
const GOES: readonly Col[] = ['delta', 'pulls', 'pullB', 'pullA', 'ba', 'profile', 'sold', 'total'];
const SHARE_PX = 42;

/** Columns that can be left out, and what they are. */
const OPTIONAL: readonly { key: Col; label: string; tip: string }[] = [
  { key: 'ba', label: 'Profile by side', tip: 'What the profile counted at each level: sold on the left, bought on the right' },
  { key: 'total', label: 'Profile with levels', tip: 'Volume at each level, the value area lit, with POC, VAH, VAL, VWAP and the open marked' },
  { key: 'profile', label: 'Volume', tip: 'Volume traded at each level since the profile was last cleared, split by side' },
  { key: 'pullB', label: 'Pull/Stack, bids', tip: 'Size pulled from a bid (orange) or stacked onto it (green) beyond what trades took, fading by half every 30 seconds' },
  { key: 'sold', label: 'Sold', tip: 'Market sells at each level since Bought and Sold last started' },
  { key: 'bought', label: 'Bought', tip: 'Market buys at each level since Bought and Sold last started' },
  { key: 'pullA', label: 'Pull/Stack, asks', tip: 'Size pulled from an ask (orange) or stacked onto it (green) beyond what trades took, fading by half every 30 seconds' },
  { key: 'pulls', label: 'Pull/Stack', tip: 'Size pulled from a level (orange) or stacked onto it (green) beyond what trades took, fading by half every 30 seconds' },
  { key: 'delta', label: 'Delta', tip: 'Bought less sold at each level since Bought and Sold last started' },
];
const LABEL: Partial<Record<Col, string>> = { bids: 'Bids', price: 'Price', asks: 'Asks' };
for (const o of OPTIONAL) LABEL[o.key] = o.label;
const TIP = Object.fromEntries(OPTIONAL.map((o) => [o.key, o.tip])) as Partial<Record<Col, string>>;
/** The right-click menu's own switches. */
const QUICK = OPTIONAL.filter((o) => o.key === 'profile' || o.key === 'pulls');

/** The candle that opens each of the profile's intervals. */
const OPENS: Record<number, string> = { 60: '1h', 240: '4h', 1440: '1d' };
const MINUTE = 60_000;
/** The server has a minute whole this long after it ends. */
const SETTLED_MS = 15_000;

/** When Bought and Sold, and the volume profile, start again by themselves: minutes, on the clock. */
const RESET_TRADES: readonly { value: number; label: string }[] = [
  { value: 0, label: 'Off' },
  { value: 1, label: '1m' },
  { value: 5, label: '5m' },
  { value: 15, label: '15m' },
  { value: 60, label: '1h' },
];
const RESET_PROFILE: readonly { value: number; label: string }[] = [
  { value: 0, label: 'Off' },
  { value: 60, label: '1h' },
  { value: 240, label: '4h' },
  { value: 1440, label: 'Day' },
];

/** What Clear can empty. */
type Part = 'trades' | 'profile' | 'pulls';
const PARTS: readonly { part: Part | 'all'; label: string }[] = [
  { part: 'all', label: 'Everything' },
  { part: 'profile', label: 'Volume profile' },
  { part: 'trades', label: 'Bought & sold' },
  { part: 'pulls', label: 'Pull/Stack' },
];

/** Ticks a row can span. */
export const ROW_TICKS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000] as const;

/** Rows about half a basis point tall: $5 at BTC's $80,000, five cents at $100. */
export function autoTicks(tick: number, price: number): number {
  const want = price * 0.00005;
  return ROW_TICKS.find((m) => m * tick >= want) ?? ROW_TICKS[ROW_TICKS.length - 1]!;
}

/** The account a DOM was opened for, if the Trade panel opened it. */
function boundAccount(panelId: string): { account: string; testnet: boolean } | null {
  const v = readJson(`domAccount:${panelId}`) as { account?: unknown; testnet?: unknown } | null;
  return v && typeof v.account === 'string' ? { account: v.account, testnet: v.testnet === true } : null;
}

/** When the interval under way began, on the UTC clock. */
const turnOf = (minutes: number): number => Math.floor(Date.now() / (minutes * MINUTE)) * minutes * MINUTE;

const STATE_LABEL: Partial<Record<FlowState, string>> = { connecting: 'Connecting', stalled: 'Stalled', retrying: 'Reconnecting' };

interface Stats {
  volume: string;
  delta: number;
  deltaText: string;
  range: string;
  spread: string;
}

/**
 * `trade`: Training's account, to trade on from the rows; `patch`: where the
 * panel's settings go when it is not in the workspace (Training keeps its own).
 */
export function DomPanel(props: { panel: DomPanelState; trade?: DomTrade; patch?: (patch: Partial<DomPanelState>) => void }) {
  const id = props.panel.id;
  const market = () => marketOf(props.panel);
  const patch = (p: Partial<DomPanelState>) => (props.patch ? props.patch(p) : patchPanel(id, p));
  /**
   * Trading: Training's paper account where it handed one in; elsewhere, a
   * connected Hyperliquid account on a Hyperliquid market (trade/dom-live),
   * loaded only then.
   */
  const [live, setLive] = createSignal<DomTrade | null>(null);
  /**
   * The account a DOM opened from the Trade panel trades (its DOM button), kept in this browser and
   * never in the workspace; on testnet it draws that exchange's testnet book, at testnet's prices.
   */
  const bound = props.trade ? null : boundAccount(id);
  createEffect(() => {
    if (props.trade || !tradeOn() || !/^(hyperliquid|lighter)-perp:/.test(market())) return setLive(null);
    let alive = true;
    let dispose: (() => void) | undefined;
    void import('../trade/dom-live').then((m) => alive && createRoot((d) => ((dispose = d), setLive(() => m.liveDomTrade(market, id, bound)))));
    onCleanup(() => {
      alive = false;
      dispose?.();
      setLive(null);
    });
  });
  const acting = () => props.trade ?? live() ?? undefined;
  const trade = {
    live: () => acting()?.live() === true,
    orders: () => acting()?.orders() ?? [],
    position: () => acting()?.position(),
  };
  const [flow, setFlow] = createSignal<Flow | null>(null);
  const [state, setState] = createSignal<FlowState>('connecting');
  const [auto, setAuto] = createSignal(true);
  const [stats, setStats] = createSignal<Stats | null>(null);
  const [menu, setMenu] = createSignal<{ x: number; y: number; price: number; decimals: number } | null>(null);
  const [columnsOpen, setColumnsOpen] = createSignal(false);
  const [clearOpen, setClearOpen] = createSignal(false);
  const [tickNow, setTickNow] = createSignal(0);
  useDismiss(menu, () => setMenu(null));
  useDismiss(columnsOpen, () => setColumnsOpen(false));
  useDismiss(clearOpen, () => setClearOpen(false));

  createEffect(() => {
    const m = market();
    setAuto(true);
    if (bound?.testnet) {
      let alive = true;
      let own: Flow | null = null;
      void import('../trade/dom-book').then((x) => {
        if (!alive) return;
        own = x.accountFlow(m, bound.account);
        setFlow(own);
      });
      onCleanup(() => {
        alive = false;
        own?.close();
        setFlow(null);
      });
      return;
    }
    const held = holdFlow(m);
    setFlow(held);
    onCleanup(() => releaseFlow(held));
  });

  /** The interval each count was last read with, so turning one off brings back all that is held. */
  const every = new WeakMap<Tally, number>();
  /**
   * What traded, counted twice: once for Bought and Sold, once for the volume
   * profile and the totals under it, each cleared and started again on its own.
   * Kept with the market's flow, so a tab away and back loses nothing, and they
   * go when the flow does.
   */
  const tallies = (): { trades: Tally; profile: Tally } | null => {
    const f = flow();
    if (!f) return null;
    const get = (key: string, minutes: number) => {
      let t = f.tallies.get(key);
      if (!t) {
        t = new Tally(props.panel.minUsd, 0);
        f.tallies.set(key, t);
      }
      if (t.minUsd !== props.panel.minUsd) {
        t.minUsd = props.panel.minUsd;
        t.load(null, f.prints);
      }
      if ((every.get(t) ?? 0) !== minutes) {
        every.set(t, minutes);
        if (minutes === 0) {
          t.since = 0;
          t.load(null, f.prints);
        }
      }
      // On the clock: past an interval's turn, it counts from the turn.
      if (minutes > 0) {
        const turn = turnOf(minutes);
        if (t.since < turn) t.restart(f.prints, turn);
      }
      return t;
    };
    return { trades: get(id, props.panel.resetTrades), profile: get(`${id}:profile`, props.panel.resetProfile) };
  };

  // Read on every frame: worked out once each time the setting changes, not each time it is read.
  const shown = createMemo(() => columnsOf(props.panel));
  const setColumns = (cols: readonly Col[]) => patch({ columns: cols.join(',') });

  /** The price the profile's interval opened at, and which interval. */
  let opened: { turn: number; price: number } | null = null;
  // The profile from its start: the server's minutes under the trades this browser has seen.
  createEffect(() => {
    const f = flow();
    const minutes = props.panel.resetProfile;
    const m = market();
    const all = props.panel.minUsd === 0;
    opened = null;
    if (!f || minutes === 0 || bound?.testnet || !recordable(m)) return;
    let alive = true;
    let have: { turn: number; got: Recorded } | null = null;
    let asking = 0;
    let due = Date.now();
    let broken = true;
    const sync = async () => {
      const turn = turnOf(minutes);
      // Cleared by hand since: from there on only what comes.
      const wanted = () => alive && (tallies()?.profile.since ?? 0) <= turn;
      // Minutes are not told apart by order, so a size filter counts only what comes.
      if (!all || !wanted() || !(await recordedMarkets()).has(m)) return;
      const until = Math.floor((Date.now() - SETTLED_MS) / MINUTE) * MINUTE;
      const from = have?.turn === turn ? have.got.until : turn;
      if (until <= from) return;
      const { bars } = await api.footprint(m, from, until - 1);
      if (!wanted()) return;
      have = { turn, got: { minutes: have?.turn === turn ? [...have.got.minutes, ...bars] : bars, until } };
      tallies()!.profile.load(have.got, f.prints);
      f.version += 1;
    };
    const open = async () => {
      const turn = turnOf(minutes);
      if (opened?.turn === turn || Date.now() < asking) return;
      asking = Date.now() + 30_000;
      const { rowsIn } = await import('../engine/exchange-rest');
      const row = (await rowsIn(parseMarket(m)!, OPENS[minutes]!, { start: turn, end: turn + minutes * MINUTE - 1 }, 1)).find((r) => r[0] === turn);
      if (!alive || !row) return;
      opened = { turn, price: row[1]! };
      f.version += 1;
    };
    const beat = () => {
      // Trades missed while the stream was down, or before it began, are in the server's minutes once those are whole.
      if (f.state.prints !== 'live') broken = true;
      else if (broken) {
        broken = false;
        due = Math.max(due, Date.now() + MINUTE + SETTLED_MS + 5_000);
      }
      void open().catch(() => {});
      if (Date.now() < due) return;
      due = Number.POSITIVE_INFINITY;
      sync().catch(() => (due = Date.now() + 30_000));
    };
    untrack(() => void sync().catch(() => {}));
    due = Date.now() + MINUTE + SETTLED_MS + 5_000;
    const timer = setInterval(beat, 5_000);
    untrack(beat);
    onCleanup(() => {
      alive = false;
      clearInterval(timer);
    });
  });

  let host!: HTMLDivElement;
  let canvas!: HTMLCanvasElement;
  let colors: Palette | null = null;
  let seen = -1;
  /** The row bucket at the top; null until the price is first known. */
  let top: number | null = null;
  /** The market the rows were last drawn for: a new one is centered afresh. */
  let drawn = '';
  let hover = -1;
  /** An order of yours being dragged to another row, and the row it left. */
  let drag: { order: Order; from: number } | null = null;
  /** The profile's levels, as rows, worked out twice a second: from every level traded, not those on screen. */
  let levels: { at: number; step: number; tally: Tally; area: Area | null } | null = null;
  const areaOf = (t: Tally, step: number, unit: 'usd' | 'coins'): Area | null => {
    const now = Date.now();
    if (levels && levels.tally === t && levels.step === step && now - levels.at < 500) return levels.area;
    const rows = new Map<number, number>();
    for (const side of [t.sold, t.bought]) {
      for (const [p, q] of side) {
        const row = Math.floor(p / step + 1e-9);
        rows.set(row, (rows.get(row) ?? 0) + sized(q, p, unit));
      }
    }
    levels = { at: now, step, tally: t, area: valueArea(rows) };
    return levels.area;
  };
  /** As last drawn, for the pointer: the row step and the columns' edges. */
  let layout = { step: 0, decimals: 2, rows: 0, cols: [] as { key: Col; x: number; w: number }[] };

  const draw = (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    const f = flow();
    const both = tallies();
    colors ??= palette(host);
    const c = colors;
    ctx.fillStyle = c.surface;
    ctx.fillRect(0, 0, w, h);
    ctx.textBaseline = 'middle';

    // The columns, by weight across the width.
    let list = shown();
    // A price of more than eight decimals needs more than its share: it was written over the columns beside it.
    const weight = (key: Col) => COLS[key].weight + (key === 'price' && f && f.tick() > 0 ? Math.max(0, stepDecimals(f.tick()) - 8) * 0.18 : 0);
    const weigh = () => list.reduce((s, key) => s + weight(key), 0);
    // Sold and Bought stay in the narrowest ladder, but make way together for a profile with its levels.
    const levelled = list.includes('total');
    for (const key of GOES) if (w < weigh() * SHARE_PX && (levelled || key !== 'sold')) list = list.filter((k) => k !== key && !(key === 'sold' && k === 'bought'));
    const total = weigh();
    let x = 0;
    const cols = list.map((key) => {
      const cw = (w * weight(key)) / total;
      const out = { key, x, w: cw };
      x += cw;
      return out;
    });
    ctx.font = `9px ${c.font}`;
    ctx.fillStyle = c.text;
    ctx.globalAlpha = 0.5;
    ctx.textAlign = 'center';
    const unit = props.panel.unit;
    for (const col of cols) {
      const title = COLS[col.key].title.toUpperCase();
      ctx.fillText(col.key === 'price' || col.key === 'ba' || PULLED.includes(col.key) || unit === 'coins' ? title : `${title} $`, col.x + col.w / 2, HEAD / 2);
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = c.border;
    ctx.fillRect(0, HEAD - 1, w, 1);

    if (!f || !both) return;
    const { trades: t, profile } = both;
    setState(f.state.book);
    if (f.state.book === 'none') return message(ctx, c, w, h, tl('An index has no order book.'));
    const tick = f.tick();
    if (!f.book.synced || tick === 0) {
      const venue = f.venue ? exchangeOfVenue(f.venue).name : 'the exchange';
      return message(ctx, c, w, h, f.state.book === 'live' ? tl('Loading the book…') : tlf('Connecting to {0}…', venue));
    }
    setTickNow(tick);
    t.read(f.prints);
    profile.read(f.prints);

    const book = f.book;
    const bb = bestBid(book.bids);
    const ba = bestAsk(book.asks);
    const last = f.prints.last;
    const ref = Number.isFinite(last) ? last : (bb + ba) / 2;
    const step = tick * (props.panel.ticks || autoTicks(tick, ref));
    const decimals = stepDecimals(step);
    const foot = props.panel.totals ? ROW + 2 : 0;
    const rows = Math.max(1, Math.floor((h - HEAD - foot) / ROW));
    const down = (p: number) => Math.floor(p / step + 1e-9);
    const up = (p: number) => Math.ceil(p / step - 1e-9);
    const refRow = down(ref);
    if (f.market !== drawn) {
      drawn = f.market;
      top = null;
    } else if (top !== null && layout.step > 0 && Math.abs(step - layout.step) > step * 1e-9) {
      // Another row size: the same price stays in the middle — a row number means another price now.
      top = Math.round(((top - Math.floor(layout.rows / 2)) * layout.step) / step) + Math.floor(rows / 2);
    }
    if (top === null || (auto() && (top - refRow < rows * 0.25 || top - refRow > rows * 0.75))) top = refRow + Math.floor(rows / 2);
    layout = { step, decimals, rows, cols };

    // Everything bucketed into the rows on screen: bids and sells round down, asks and buys up.
    const bids = new Float64Array(rows);
    const asks = new Float64Array(rows);
    const sold = new Float64Array(rows);
    const bought = new Float64Array(rows);
    const pullB = new Float64Array(rows);
    const pullA = new Float64Array(rows);
    const profSold = new Float64Array(rows);
    const profBought = new Float64Array(rows);
    const into = (arr: Float64Array, bucket: number, v: number) => {
      const r = top! - bucket;
      if (r >= 0 && r < rows) arr[r] = arr[r]! + v;
    };
    // Only the levels on screen, a row's width spare each end: the book runs thousands of levels past them.
    const [low, high] = [(top - rows) * step, (top + 1) * step];
    book.bids.within(low, high, (p, q) => into(bids, down(p), sized(q, p, unit)));
    book.asks.within(low, high, (p, q) => into(asks, up(p), sized(q, p, unit)));
    for (const [p, q] of t.sold) into(sold, down(p), sized(q, p, unit));
    for (const [p, q] of t.bought) into(bought, up(p), sized(q, p, unit));
    if (cols.some((col) => PROFILED.includes(col.key))) {
      // Both sides round down: a price is one row of a profile, whoever took it.
      for (const [p, q] of profile.sold) into(profSold, down(p), sized(q, p, unit));
      for (const [p, q] of profile.bought) into(profBought, down(p), sized(q, p, unit));
    }
    const now = Date.now();
    if (cols.some((col) => PULLED.includes(col.key))) for (const p of book.pulls.keys()) into(p <= bb ? pullB : pullA, p <= bb ? down(p) : up(p), sized(t.pull(book, p, now), p, unit));
    const pulls = pullB.map((v, i) => v + pullA[i]!);
    const deltas = bought.map((v, i) => v - sold[i]!);
    const most = (...arrs: Float64Array[]) => {
      let m = 1e-12;
      for (const a of arrs) for (const v of a) if (Math.abs(v) > m) m = Math.abs(v);
      return m;
    };
    const bookMax = most(bids, asks);
    const tradeMax = most(sold, bought);
    let profileMax = 1e-12;
    for (let i = 0; i < rows; i++) profileMax = Math.max(profileMax, profBought[i]! + profSold[i]!);
    const sideMax = most(profSold, profBought);
    const pullMax = most(pullB, pullA, pulls);
    const deltaMax = most(deltas);
    const tags = new Map<number, string[]>();
    const area = cols.some((col) => col.key === 'total') ? areaOf(profile, step, unit) : null;
    if (area) {
      const tag = (row: number, name: string) => tags.set(row, [...(tags.get(row) ?? []), name]);
      tag(area.high, 'VAH');
      tag(area.low, 'VAL');
      tag(down(profile.value / profile.volume), 'VWAP');
      tag(area.poc, 'POC');
      if (opened) tag(down(opened.price), 'Open');
    }

    const lastRow = Number.isFinite(last) ? top - down(last) : -1;
    const lastBuy = f.prints.count > 0 && f.prints.buy[(f.prints.count - 1) % f.prints.size] === 1;
    const bidRow = top - down(bb);
    const askRow = top - up(ba);

    const bar = (col: { x: number; w: number }, y: number, share: number, color: string, alpha: number, fromRight: boolean) => {
      const bw = Math.max(1, Math.min(1, share) * (col.w - 2));
      ctx.globalAlpha = alpha;
      ctx.fillStyle = color;
      ctx.fillRect(fromRight ? col.x + col.w - 1 - bw : col.x + 1, y + 1, bw, ROW - 2);
      ctx.globalAlpha = 1;
    };
    const text = (s: string, col: { x: number; w: number }, y: number, align: CanvasTextAlign, color: string, strong: boolean, alpha = 1) => {
      ctx.font = `${strong ? '700 ' : ''}11px ${c.font}`;
      ctx.textAlign = align;
      ctx.fillStyle = color;
      ctx.globalAlpha = alpha;
      ctx.fillText(s, align === 'right' ? col.x + col.w - 5 : align === 'left' ? col.x + 5 : col.x + col.w / 2, y + ROW / 2 + 0.5);
      ctx.globalAlpha = 1;
    };

    const signed = (v: number) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${compact(Math.abs(v))}`;
    const pulled = (v: number, col: { x: number; w: number }, y: number) => {
      if (Math.abs(v) < bookMax * 1e-4) return;
      const color = v < 0 ? c.warn : c.bull;
      ctx.globalAlpha = 0.25 * Math.min(1, Math.abs(v) / pullMax);
      ctx.fillStyle = color;
      ctx.fillRect(col.x + 1, y + 1, col.w - 2, ROW - 2);
      ctx.globalAlpha = 1;
      text(signed(v), col, y, 'center', color, Math.abs(v) >= pullMax * 0.5);
    };
    const solid = props.panel.solid === true;
    const bookAlpha = solid ? 0.5 : 0.2;
    if (solid) {
      // Each side's columns filled where it can rest: the bids down from the best, the asks up from theirs.
      ctx.globalAlpha = 0.22;
      const [bidTop, askEnd] = [Math.max(0, bidRow), Math.min(rows, askRow + 1)];
      for (const col of cols) {
        const bid = col.key === 'bids' || col.key === 'pullB';
        if (!bid && col.key !== 'asks' && col.key !== 'pullA') continue;
        ctx.fillStyle = bid ? c.bull : c.bear;
        if (bid && bidTop < rows) ctx.fillRect(col.x, HEAD + bidTop * ROW, col.w, (rows - bidTop) * ROW);
        else if (!bid && askEnd > 0) ctx.fillRect(col.x, HEAD, col.w, askEnd * ROW);
      }
      ctx.globalAlpha = 1;
    }

    for (let r = 0; r < rows; r++) {
      const y = HEAD + r * ROW;
      const price = (top - r) * step;
      // The spread: rows between the best bid and the best ask, shaded.
      if (r > askRow && r < bidRow) {
        ctx.globalAlpha = 0.04;
        ctx.fillStyle = c.text;
        ctx.fillRect(0, y, w, ROW);
        ctx.globalAlpha = 1;
      }
      if (r === hover) {
        ctx.globalAlpha = 0.07;
        ctx.fillStyle = c.text;
        ctx.fillRect(0, y, w, ROW);
        ctx.globalAlpha = 1;
      }
      for (const col of cols) {
        switch (col.key) {
          case 'ba': {
            const half = col.w / 2;
            const [left, right] = [{ x: col.x, w: half }, { x: col.x + half, w: half }];
            if (profSold[r]! > 0) {
              bar(left, y, profSold[r]! / sideMax, c.bear, 0.45, true);
              text(compact(profSold[r]!), left, y, 'left', c.text, profSold[r]! >= sideMax * 0.999);
            }
            if (profBought[r]! > 0) {
              bar(right, y, profBought[r]! / sideMax, c.bull, 0.45, false);
              text(compact(profBought[r]!), right, y, 'right', c.text, profBought[r]! >= sideMax * 0.999);
            }
            break;
          }
          case 'total': {
            const v = profBought[r]! + profSold[r]!;
            const row = top - r;
            const names = tags.get(row);
            const poc = area?.poc === row;
            if (v > 0) {
              const inside = !!area && row <= area.high && row >= area.low;
              bar(col, y, v / profileMax, poc ? c.warn : inside ? c.primary : c.text, poc ? 0.5 : inside ? 0.32 : 0.16, false);
              text(compact(v), col, y, 'left', c.text, poc);
            }
            if (names) {
              const label = names.join('/');
              const room = col.w - 14 - (v > 0 ? ctx.measureText(compact(v)).width : 0);
              ctx.font = `700 9px ${c.font}`;
              if (ctx.measureText(label).width <= room) {
                ctx.textAlign = 'right';
                ctx.fillStyle = poc ? c.warn : c.text;
                ctx.fillText(label, col.x + col.w - 5, y + ROW / 2 + 0.5);
              }
            }
            break;
          }
          case 'profile': {
            const total = profBought[r]! + profSold[r]!;
            if (total <= 0) break;
            const share = total / profileMax;
            bar(col, y, (share * profSold[r]!) / total, c.bear, 0.45, false);
            bar({ x: col.x + (share * profSold[r]! * (col.w - 2)) / total, w: col.w }, y, (share * profBought[r]!) / total, c.bull, 0.45, false);
            if (share >= 0.999) text(compact(total), col, y, 'right', c.text, true);
            break;
          }
          case 'bids':
            if (bids[r]! > 0) {
              const share = bids[r]! / bookMax;
              bar(col, y, share, c.bull, bookAlpha, true);
              text(compact(bids[r]!), col, y, 'right', c.text, share >= 0.5, share >= 0.5 ? 1 : 0.8);
            }
            break;
          case 'asks':
            if (asks[r]! > 0) {
              const share = asks[r]! / bookMax;
              bar(col, y, share, c.bear, bookAlpha, false);
              text(compact(asks[r]!), col, y, 'left', c.text, share >= 0.5, share >= 0.5 ? 1 : 0.8);
            }
            break;
          case 'sold':
            if (sold[r]! > 0) {
              const share = sold[r]! / tradeMax;
              bar(col, y, share, c.bear, 0.35, true);
              text(compact(sold[r]!), col, y, 'right', c.bear, share >= 0.5);
            }
            break;
          case 'bought':
            if (bought[r]! > 0) {
              const share = bought[r]! / tradeMax;
              bar(col, y, share, c.bull, 0.35, false);
              text(compact(bought[r]!), col, y, 'left', c.bull, share >= 0.5);
            }
            break;
          case 'pulls':
            pulled(pulls[r]!, col, y);
            break;
          case 'pullB':
            pulled(pullB[r]!, col, y);
            break;
          case 'pullA':
            pulled(pullA[r]!, col, y);
            break;
          case 'delta':
            if (bought[r]! > 0 || sold[r]! > 0) {
              const v = deltas[r]!;
              const color = v < 0 ? c.bear : c.bull;
              bar(col, y, Math.abs(v) / deltaMax, color, 0.35, false);
              text(signed(v), col, y, 'left', color, Math.abs(v) >= deltaMax * 0.5);
            }
            break;
          case 'price': {
            const isLast = r === lastRow;
            if (isLast) {
              ctx.fillStyle = lastBuy ? c.bull : c.bear;
              ctx.globalAlpha = 0.9;
              ctx.fillRect(col.x + 1, y, col.w - 2, ROW);
              ctx.globalAlpha = 1;
            }
            const side = r >= bidRow ? c.bull : r <= askRow ? c.bear : c.text;
            text(formatPrice(price, decimals), col, y, 'center', isLast ? c.surface : side, isLast, isLast ? 1 : 0.85);
            break;
          }
        }
      }
      ctx.globalAlpha = 0.25;
      ctx.fillStyle = c.border;
      ctx.fillRect(0, y + ROW - 1, w, 1);
      ctx.globalAlpha = 1;
    }
    // Your paper orders in the book's columns, and the position's entry, take profit and stop on the price.
    if (trade.live()) {
      const at = (key: Col) => cols.find((k) => k.key === key);
      for (const o of trade.orders()) {
        const buy = o.side === 'buy';
        const col = at(buy ? 'bids' : 'asks');
        const r = drag?.order.id === o.id && hover >= 0 ? hover : top - (buy ? down(o.price) : up(o.price));
        if (!col || r < 0 || r >= rows) continue;
        const label = `${buy ? 'B' : 'S'} ${compact(sized(o.qty, o.price, unit))}`;
        ctx.font = `700 10px ${c.font}`;
        const tw = ctx.measureText(label).width + 8;
        const tx = buy ? col.x + 2 : col.x + col.w - 2 - tw;
        const y = HEAD + r * ROW;
        ctx.fillStyle = c.primary;
        ctx.fillRect(tx, y + 2, tw, ROW - 4);
        ctx.fillStyle = c.surface;
        ctx.textAlign = 'left';
        ctx.fillText(label, tx + 4, y + ROW / 2 + 0.5);
      }
      const p = trade.position();
      const priceCol = at('price');
      if (p && priceCol) {
        const marks: [number | null, string, string][] = [
          [p.entry, p.side === 'long' ? 'L' : 'S', c.primary],
          [p.tp, 'TP', c.bull],
          [p.sl, 'SL', c.bear],
        ];
        for (const [v, label, color] of marks) {
          if (v === null) continue;
          const r = top - Math.round(v / step);
          if (r < 0 || r >= rows) continue;
          const y = HEAD + r * ROW;
          ctx.strokeStyle = color;
          ctx.lineWidth = 1;
          ctx.strokeRect(priceCol.x + 1.5, y + 0.5, priceCol.w - 3, ROW - 1);
          ctx.font = `700 9px ${c.font}`;
          ctx.fillStyle = color;
          ctx.textAlign = 'left';
          ctx.fillText(label, priceCol.x + 4, y + ROW / 2 + 0.5);
        }
      }
    }

    // The best bid and ask: a line under the one and over the other.
    ctx.fillStyle = c.border;
    for (const col of cols) if (!PROFILED.includes(col.key)) ctx.fillRect(col.x + col.w - 1, HEAD, 1, h - HEAD);
    ctx.fillStyle = c.bull;
    if (bidRow >= 0 && bidRow < rows) ctx.fillRect(0, HEAD + bidRow * ROW, w, 1);
    ctx.fillStyle = c.bear;
    if (askRow >= 0 && askRow < rows) ctx.fillRect(0, HEAD + (askRow + 1) * ROW - 1, w, 1);

    // Under the columns: the book and what traded in the rows on screen, and the whole of the profile.
    if (foot > 0) {
      const y = h - ROW;
      ctx.fillStyle = c.surface;
      ctx.fillRect(0, y - 2, w, ROW + 2);
      ctx.fillStyle = c.border;
      ctx.fillRect(0, y - 2, w, 1);
      const sum = (arr: Float64Array) => arr.reduce((a, b) => a + b, 0);
      const tone = (v: number) => (v < 0 ? c.bear : v > 0 ? c.bull : c.text);
      const whole = (v: number) => compact(sized(v, ref, unit));
      const pull = (arr: Float64Array, col: { x: number; w: number }) => {
        const v = sum(arr);
        text(signed(v), col, y, 'center', v < 0 ? c.warn : v > 0 ? c.bull : c.text, true);
      };
      for (const col of cols) {
        const half = col.w / 2;
        if (col.key === 'ba') {
          text(whole((profile.volume - profile.delta) / 2), { x: col.x, w: half }, y, 'left', c.bear, true);
          text(whole((profile.volume + profile.delta) / 2), { x: col.x + half, w: half }, y, 'right', c.bull, true);
        } else if (col.key === 'total') text(whole(profile.volume), col, y, 'left', c.text, true);
        else if (col.key === 'profile') text(whole(profile.volume), col, y, 'right', c.text, true);
        else if (col.key === 'bids') text(compact(sum(bids)), col, y, 'right', c.text, true);
        else if (col.key === 'asks') text(compact(sum(asks)), col, y, 'left', c.text, true);
        else if (col.key === 'sold') text(compact(sum(sold)), col, y, 'right', c.bear, true);
        else if (col.key === 'bought') text(compact(sum(bought)), col, y, 'left', c.bull, true);
        else if (col.key === 'pulls') pull(pulls, col);
        else if (col.key === 'pullB') pull(pullB, col);
        else if (col.key === 'pullA') pull(pullA, col);
        else if (col.key === 'delta') text(signed(sum(deltas)), col, y, 'left', tone(sum(deltas)), true);
      }
    }

    // The totals go with the profile: what traded since it was last cleared.
    const delta = sized(profile.delta, ref, unit);
    const next: Stats = {
      volume: compact(sized(profile.volume, ref, unit)),
      delta,
      deltaText: `${delta > 0 ? '+' : delta < 0 ? '−' : ''}${compact(Math.abs(delta))}`,
      range: Number.isFinite(profile.high) ? `${formatPrice(profile.low, stepDecimals(tick))} – ${formatPrice(profile.high, stepDecimals(tick))} · ${Math.round((profile.high - profile.low) / tick)}t` : '—',
      spread: `${Math.max(0, Math.round((ba - bb) / tick))}t`,
    };
    const was = stats();
    if (!was || was.volume !== next.volume || was.deltaText !== next.deltaText || was.range !== next.range || was.spread !== next.spread) setStats(next);
  };

  let view: { redraw(): void } = { redraw: () => {} };
  onMount(() => {
    view = useCanvas(host, canvas, draw, () => {
      const f = flow();
      if (!f || f.version === seen) return false;
      seen = f.version;
      return true;
    });
    createEffect(() => {
      void [props.panel.minUsd, props.panel.unit, props.panel.ticks, shown(), props.panel.solid, props.panel.totals, props.panel.resetTrades, props.panel.resetProfile, flow(), auto(), Object.values(doc.theme)];
      colors = null;
      view.redraw();
    });
    // Orders and the position are the account's, not the book's: drawn when they change.
    createEffect(() => {
      void [trade.live(), trade.orders(), trade.position()];
      view.redraw();
    });
  });

  const rowAt = (e: MouseEvent): number => {
    const rect = host.getBoundingClientRect();
    const y = e.clientY - rect.top - HEAD;
    const r = y < 0 ? -1 : Math.floor(y / ROW);
    // Below the last row, the totals: no price there to trade at.
    return r < layout.rows ? r : -1;
  };
  const colAt = (e: MouseEvent): Col | null => {
    const x = e.clientX - host.getBoundingClientRect().left;
    return layout.cols.find((col) => x >= col.x && x < col.x + col.w)?.key ?? null;
  };
  const priceAt = (r: number): number => ((top ?? 0) - r) * layout.step;
  /** Your order shown in a row of the book's columns. */
  const orderAt = (r: number, col: Col | null): Order | undefined => {
    if (top === null || layout.step === 0) return undefined;
    const step = layout.step;
    return trade.orders().find((o) => (o.side === 'buy' ? col === 'bids' && top! - Math.floor(o.price / step + 1e-9) === r : col === 'asks' && top! - Math.ceil(o.price / step - 1e-9) === r));
  };
  const center = () => {
    top = null;
    setAuto(true);
    view.redraw();
  };
  /** Empties a part, or all of them — everywhere, or above or below a price. */
  const clear = (part: Part | 'all', where: Where = 'all', price = 0) => {
    const f = flow();
    const both = tallies();
    if (f && both) {
      if (part === 'all' || part === 'trades') both.trades.clear(where, price);
      if (part === 'all' || part === 'profile') both.profile.clear(where, price);
      if (part === 'all' || part === 'pulls') both.trades.clearPulls(f.book, where, price);
    }
    setMenu(null);
    setClearOpen(false);
    view.redraw();
  };

  const rowChoices = () => {
    const tick = tickNow();
    return ROW_TICKS.map((m) => ({ value: m, label: tick > 0 ? formatPrice(m * tick, stepDecimals(m * tick)) : `${m} tick${m === 1 ? '' : 's'}` }));
  };

  return (
    <div class="panelcol flowpanel dom">
      <div class="toolbar">
        {/* Training picks the coin with its chart. */}
        <Show when={!props.trade} fallback={<span class="dom-coin">{symbolOf(market())}</span>}>
          <MarketButton panelId={id} market={market()} />
        </Show>
        <Show when={bound?.testnet}>
          <span class="om-testnet" data-tip="Testnet's own book on this exchange, at testnet's prices: what your testnet account trades. Its trades are not read, so Bought, Sold and Volume stay empty">
            Testnet
          </span>
        </Show>
        <span class="spacer" />
        <Show when={STATE_LABEL[state()]}>{(label) => <span class={`conn ${state()}`}>{tl(label())}</span>}</Show>
        <select data-tip="Price a row spans" onChange={(e) => patch({ ticks: Number(e.currentTarget.value) })}>
          <option value={0} selected={props.panel.ticks === 0}>
            {tl('Auto')}
          </option>
          <For each={rowChoices()}>
            {(c) => (
              <option value={c.value} selected={props.panel.ticks === c.value}>
                {tl(c.label)}
              </option>
            )}
          </For>
        </select>
        <select data-tip="Smallest order counted as traded: trades at one time and side count as one" onChange={(e) => patch({ minUsd: Number(e.currentTarget.value) })}>
          <For each={MIN_USD}>
            {(v) => (
              <option value={v} selected={props.panel.minUsd === v}>
                {v === 0 ? tl('All sizes') : minLabel(v)}
              </option>
            )}
          </For>
        </select>
        <button class="tb" data-tip="Sizes in dollars or in coins" onClick={() => patch({ unit: props.panel.unit === 'usd' ? 'coins' : 'usd' })}>
          {props.panel.unit === 'usd' ? tl('USD') : tl('Coins')}
        </button>
        <button class="tb dom-opt" classList={{ on: auto() }} data-tip="Keep the last price in the middle — or double-click the rows" onClick={center}>
          {tl('Center')}
        </button>
        <button class="tb dom-opt" classList={{ on: clearOpen() }} data-tip="Clear the volume profile, Bought and Sold, or Pull/Stack — right-click a row to clear above or below it" onClick={() => setClearOpen((v) => !v)}>
          {tl('Clear')}
        </button>
        {/* Kept however narrow: the intervals are only here. */}
        <button class="tb" classList={{ on: columnsOpen() }} aria-label={tl('DOM options')} data-tip="Columns, and when the volume profile and Bought and Sold start again" onClick={() => setColumnsOpen((v) => !v)}>
          <Icon name="settings" size={12} />
        </button>
      </div>
      <Show when={clearOpen()}>
        <div class="menu dom-menu" onPointerDown={(e) => e.stopPropagation()}>
          <For each={PARTS}>{(p) => <button onClick={() => clear(p.part)}>{tl(p.label)}</button>}</For>
        </div>
      </Show>
      <Show when={columnsOpen()}>
        <div class="menu dom-menu" onPointerDown={(e) => e.stopPropagation()}>
          <div class="cap">{tl('Layout')}</div>
          <div class="group">
            <button data-tip="Volume, the book with what traded, and Pull/Stack" onClick={() => patch({ columns: '', hidden: '', solid: false, totals: false })}>
              {tl('Standard')}
            </button>
            <button data-tip="The day's profile with its levels, Pull/Stack beside each side of the book, and the running delta: made for a wide panel" onClick={() => patch({ columns: SESSION.join(','), solid: true, totals: true, resetProfile: 1440 })}>
              {tl('Session profile')}
            </button>
          </div>
          <div class="cap">{tl('Columns')}</div>
          <For each={[...shown(), ...ALL.filter((k) => !shown().includes(k))]}>
            {(key) => {
              const at = () => shown().indexOf(key);
              const fixed = FIXED.includes(key);
              return (
                <div class="dom-col">
                  <button disabled={fixed} data-tip={TIP[key]} classList={{ cur: at() >= 0 && !fixed }} onClick={() => setColumns(toggled(shown(), key))}>
                    <span>{tl(LABEL[key]!)}</span>
                    <span>{fixed ? '' : tl(at() >= 0 ? 'On' : 'Off')}</span>
                  </button>
                  <button class="dom-move" aria-label={tl('Move left')} data-tip="Move left" disabled={at() <= 0} onClick={() => setColumns(moved(shown(), key, -1))}>
                    <Icon name="up" size={10} />
                  </button>
                  <button class="dom-move down" aria-label={tl('Move right')} data-tip="Move right" disabled={at() < 0 || at() === shown().length - 1} onClick={() => setColumns(moved(shown(), key, 1))}>
                    <Icon name="up" size={10} />
                  </button>
                </div>
              );
            }}
          </For>
          <div class="cap">{tl('Style')}</div>
          <button data-tip="The book's columns filled in their side's colour" classList={{ cur: props.panel.solid === true }} onClick={() => patch({ solid: !props.panel.solid })}>
            <span>{tl('Solid book')}</span>
            <span>{tl(props.panel.solid ? 'On' : 'Off')}</span>
          </button>
          <button data-tip="A row under the columns: the book and trades in the rows on screen, and the whole of the profile" classList={{ cur: props.panel.totals === true }} onClick={() => patch({ totals: !props.panel.totals })}>
            <span>{tl('Totals row')}</span>
            <span>{tl(props.panel.totals ? 'On' : 'Off')}</span>
          </button>
          <Resets label="Volume profile starts again" tip="On the clock: 1h at the top of each hour, 4h at 00:00, 04:00… UTC, Day at 00:00 UTC. Where the server records the market, it counts from that moment, not from when the DOM opened; with a size filter, only from then on" choices={RESET_PROFILE} value={props.panel.resetProfile} pick={(v) => patch({ resetProfile: v })} />
          <Resets label="Bought & sold start again" tip="On the clock: 5m at :00, :05, :10…" choices={RESET_TRADES} value={props.panel.resetTrades} pick={(v) => patch({ resetTrades: v })} />
        </div>
      </Show>
      {acting()?.bar()}
      <div
        class="flowcanvas"
        ref={host}
        onWheel={(e) => {
          if (top === null) return;
          e.preventDefault();
          top += e.deltaY > 0 ? -2 : 2;
          setAuto(false);
          view.redraw();
        }}
        onPointerMove={(e) => {
          const r = rowAt(e);
          const col = colAt(e);
          host.style.cursor = trade.live() && (col === 'bids' || col === 'asks') ? 'pointer' : '';
          if (r !== hover) {
            hover = r;
            view.redraw();
          }
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || !trade.live()) return;
          const r = rowAt(e);
          const o = orderAt(r, colAt(e));
          if (!o) return;
          drag = { order: o, from: r };
          host.setPointerCapture(e.pointerId);
        }}
        onPointerUp={(e) => {
          if (e.button !== 0 || !trade.live() || top === null) return;
          const r = rowAt(e);
          const col = colAt(e);
          const d = drag;
          drag = null;
          if (d) {
            if (r === d.from) acting()?.cancel(d.order);
            else if (r >= 0) acting()?.move(d.order, priceAt(r));
            view.redraw();
            return;
          }
          if (r < 0) return;
          if (e.shiftKey) acting()?.exit('sl', priceAt(r));
          else if (e.ctrlKey || e.metaKey) acting()?.exit('tp', priceAt(r));
          else if (col === 'bids') acting()?.limit(true, priceAt(r));
          else if (col === 'asks') acting()?.limit(false, priceAt(r));
        }}
        onPointerLeave={() => {
          hover = -1;
          view.redraw();
        }}
        onDblClick={(e) => {
          // Twice on a bid or an ask is two orders, not a request to center.
          const col = colAt(e);
          if (!(trade.live() && (col === 'bids' || col === 'asks'))) center();
        }}
        onContextMenu={(e) => {
          const r = rowAt(e);
          if (r < 0 || top === null || layout.step === 0) return;
          e.preventDefault();
          const rect = host.getBoundingClientRect();
          setMenu({ x: Math.min(e.clientX - rect.left, rect.width - 200), y: e.clientY - rect.top, price: (top - r) * layout.step, decimals: layout.decimals });
        }}
      >
        <canvas ref={canvas} />
        <Show when={menu()}>
          {(m) => (
            <div class="menu" style={{ left: `${Math.max(0, m().x)}px`, top: `${m().y}px` }} onPointerDown={(e) => e.stopPropagation()}>
              <button onClick={center}>{tl('Center on the last price')}</button>
              <button onClick={() => clear('all', 'above', m().price)}>{tl('Clear above')} {formatPrice(m().price, m().decimals)}</button>
              <button onClick={() => clear('all', 'below', m().price)}>{tl('Clear below')} {formatPrice(m().price, m().decimals)}</button>
              {/* The toolbar's Clear, which a narrow DOM folds away. */}
              <For each={PARTS}>{(p) => <button onClick={() => clear(p.part)}>{tl('Clear')} {p.label.toLowerCase()}</button>}</For>
              {/* The toolbar's column switches, which a narrow DOM folds away. */}
              <For each={QUICK}>
                {(o) => (
                  <button onClick={() => setColumns(toggled(shown(), o.key))}>
                    <span>{tl(o.label)} {tl('column')}</span>
                    <span class="dim">{tl(shown().includes(o.key) ? 'On' : 'Off')}</span>
                  </button>
                )}
              </For>
            </div>
          )}
        </Show>
      </div>
      <Show when={stats()}>
        {(s) => (
          <div class="dom-foot num">
            <span data-tip="Volume traded since the profile was last cleared, of orders the filter lets through">
              <span class="caps">{tl('Vol')}</span> {s().volume}
            </span>
            <span data-tip="Bought less sold since the profile was last cleared">
              <span class="caps">Δ</span> <span classList={{ bull: s().delta > 0, bear: s().delta < 0 }}>{s().deltaText}</span>
            </span>
            <span data-tip="Lowest and highest trade since the profile was last cleared, and the ticks between">
              <span class="caps">{tl('Range')}</span> {s().range}
            </span>
            <span data-tip="Ticks between the best bid and the best ask">
              <span class="caps">{tl('Spread')}</span> {s().spread}
            </span>
          </div>
        )}
      </Show>
    </div>
  );
}

/** One count's interval: a row of choices under its name. */
function Resets(props: { label: string; tip: string; choices: readonly { value: number; label: string }[]; value: number; pick(v: number): void }) {
  return (
    <>
      <div class="cap" data-tip={props.tip}>
        {tl(props.label)}
      </div>
      <div class="group">
        <For each={props.choices}>
          {(c) => (
            <button classList={{ cur: props.value === c.value }} onClick={() => props.pick(c.value)}>
              {tl(c.label)}
            </button>
          )}
        </For>
      </div>
    </>
  );
}
