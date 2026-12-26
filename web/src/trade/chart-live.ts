/**
 * The order system on the charts. On a chart of an account's own exchange and
 * coin (an order on Lighter's BTC shows on Lighter's BTC chart, not another
 * exchange's):
 *
 * - each resting order a dashed line across the chart, its side's colour,
 *   named at the left and priced at the right (as levels stay in sight
 *   however the chart is scrolled); a stop, take profit or stop loss dotted;
 * - the position a solid line at its entry, with what it is up or down, and
 *   its liquidation price;
 * - its recent fills as arrows, under the bar for a buy, over it for a sell;
 * - the position's entry, its orders, take profit and stop as lines a drag
 *   moves: the entry dragged sets a take profit or a stop where it is let go
 *   (ChartPanel's `liveDrag`), an order dragged is moved there;
 * - each algorithm running a line over its time — a TWAP from its start to
 *   its end — at what it has filled at so far, with how far it has got.
 *
 * Testnet's prices are its own: on a mainnet chart its lines sit at
 * testnet's prices, and say "testnet". Built here, loaded with the order
 * system; the chart only takes the shapes (app/ui `liveShapes`).
 */
import { createEffect, createRoot, createSignal, untrack } from 'solid-js';
import { waitingExits } from './waiting-exits';
import { fillOnChart, ladderPress, mobile, setLiveShapes, type ShownTrades } from '../app/ui';
import { catalog } from '../lib/api';
import { isTestnetMarket } from '../lib/markets';
import { CHART_THEME } from '../lib/theme';
import { doc } from '../workspace/store';
import { chartPrefs, liqOf, placeOf, trade, type FillMarks } from './client';
import { coinsOf, standIns } from './names';
import { isGuard } from './protect';
import { markedFills, positionFills } from './position-fills';
import { coins, pct, price, usd } from './format';
import { isExit, SPOT_QUOTE, spotPair, VENUE_INFO, VENUE_LIST, type AccountRef, type AlgoState, type Fill } from './protocol';

type Shape = ShownTrades['parts'][number];

/** How far a line still open runs past now. */
const AHEAD = 30 * 60_000;
/** The size of the lines' words on a phone (the chart's are its font less one; a tag's a size up from that). */
const PHONE_TEXT = 7.5;

/**
 * What a ticket would place, before it is sent: its entry, take profit and
 * stop, a scale's orders, a basket's legs, drawn dashed as previews on the
 * coin's chart. A line dragged moves the field it came from (`move`).
 */
/** `box`: its words in a box of its colour, as a position's are (a ladder's average). `tag: false`: no price on the axis.
 *  `drop`: a finger's ✕ on the chart, so named, takes away this line's side (`dropDraft`). */
export type DraftLine = { price: number; label: string; tone: 'entry' | 'tp' | 'sl' | 'buy' | 'sell'; field?: string; box?: boolean; tag?: boolean; drop?: string };
export type Draft = { account: AccountRef; coin: string; lines: DraftLine[]; move?: (field: string, price: number) => void; drop?: (side: string) => void };
const [drafts, setDrafts] = createSignal<Record<string, Draft>>({});

const sameLines = (x: DraftLine[], y: DraftLine[]) => x.length === y.length && x.every((l, i) => { const m = y[i]!; return l.price === m.price && l.label === m.label && l.tone === m.tone && l.field === m.field && l.box === m.box && l.tag === m.tag && l.drop === m.drop; });

/** A form's preview, by the form's own key; null takes it away. */
export function setDraft(key: string, d: Draft | null): void {
  // Untracked: a form's effect calls this, and must not run again on its own write.
  const all = { ...untrack(drafts) };
  // The same lines again (a price tick that moved nothing drawn) are not taken: each new set redraws every chart's lines at once.
  const had = all[key];
  if (d && had && had.account.id === d.account.id && had.coin === d.coin && sameLines(had.lines, d.lines)) return void ((had.move = d.move), (had.drop = d.drop));
  if (d && d.lines.length) all[key] = d;
  else if (key in all) delete all[key];
  else return;
  setDrafts(all);
}

/** Order lines let go at a new price, drawn there until the exchange shows the order moved (or 4 s
 *  pass): no jump back to the old price while the move is on its way. */
const moving = new Map<string, { price: number; until: number }>();
let redraw: (() => void) | null = null;

/** An order line held where it was dropped; null lets it go back (a refused move). */
export function holdMove(oid: string, price: number | null): void {
  if (price === null) moving.delete(oid);
  else moving.set(oid, { price, until: Date.now() + 4_000 });
  redraw?.();
}

/** A preview's line moved, at each step of its drag: its form's field takes the price. */
export function moveDraft(key: string, field: string, price: number): void {
  drafts()[key]?.move?.(field, price);
}

/** A preview's ✕ on the chart pressed: its form takes that side away. */
export const dropDraft = (key: string, side: string): void => drafts()[key]?.drop?.(side);

/** The theme's colours the lines are drawn from: a theme picked draws them again. */
const THEMED = ['fontPx', 'background', 'text', 'bull', 'bear', 'ui.primary', 'ui.bull', 'ui.bear', 'ui.bg'];

let started = false;

export function startChartLive(): void {
  if (started) return;
  started = true;
  createRoot(() => {
    // The catalog's markets of each exchange the order system trades (all of VENUE_LIST), by coin: where its shapes go.
    const [index, setIndex] = createSignal(new Map<string, string[]>());
    const traded = new Set(VENUE_LIST.map((v) => VENUE_INFO[v].chart));
    // An exchange's spot charts, under its perpetuals' name: there a pair (`BTC/USDT`) is told from a coin already.
    const spots = new Map(VENUE_LIST.flatMap((v) => (VENUE_INFO[v].spot ? [[VENUE_INFO[v].spot!, VENUE_INFO[v].chart] as const] : [])));
    void catalog().then((c) => {
      const m = new Map<string, string[]>();
      for (const p of c.products) {
        const of = p.quote === SPOT_QUOTE ? spots.get(p.venue) : undefined;
        if (of) m.set(`${of}|${spotPair(p.base)}|mainnet`, [p.market]);
        if (!traded.has(p.venue)) continue;
        // A testnet account's shapes go on its coin's testnet chart and its mainnet one (`chartsOf`),
        // a mainnet account's never on a testnet chart.
        const net = isTestnetMarket(p.market) ? 'testnet' : 'mainnet';
        for (const coin of coinsOf(p)) m.set(`${p.venue}|${coin}|${net}`, [...(m.get(`${p.venue}|${coin}|${net}`) ?? []), p.market]);
      }
      // One priced in USDC with no chart of its own exchange's: its shapes go where it is shown.
      for (const p of standIns(c.products)) for (const v of traded) for (const coin of coinsOf(p)) if (!m.has(`${v}|${coin}|mainnet`)) m.set(`${v}|${coin}|mainnet`, [p.market]);
      setIndex(m);
    });
    // A clock for what moves with time: lines running to now, a TWAP's next slice.
    const [now, setNow] = createSignal(Date.now());
    setInterval(() => setNow(Date.now()), 10_000);
    let pending: ReturnType<typeof setTimeout> | undefined;
    // Several changes in one go (a field and its preview, a fill and its order gone) drawn once.
    let queued = false;
    // While a button is held on a chart (a line being dragged, the chart panned), the lines are not
    // sent again: the engine would put a dragged line back where the page last had it, under the
    // pointer that holds it. Let go, they catch up a moment later: sent at once, they reached the
    // engine before the release did, put the line back, and the drop was reported where it began, so
    // a dragged TP or SL was "moved" to the price it had. The drop holds it (holdMove) in the meantime.
    // A click that never moved (a price picked off the chart) drags nothing: let go at once, or its
    // preview came 400 ms after the click.
    let down = false;
    let moved = false;
    let from = { x: 0, y: 0 };
    let release: ReturnType<typeof setTimeout> | undefined;
    const draw = () => (down && !ladderPress.on) || setLiveShapes(build(index()));
    redraw = () => setLiveShapes(build(index()));
    addEventListener('pointerdown', (ev) => {
      const e = ev as PointerEvent;
      clearTimeout(release);
      ladderPress.on = false;
      // The left button only drags a line: the wheel's press (the market preview's switch) or the right one's
      // held nothing, and a release the browser kept (its scroll-by-dragging) left every line frozen.
      down = e.button === 0 && e.target instanceof Element && !!e.target.closest('.canvasbox');
      moved = false;
      from = { x: e.clientX, y: e.clientY };
    }, true);
    addEventListener('pointermove', (ev) => { const e = ev as PointerEvent; return down && !moved && (moved = Math.hypot(e.clientX - from.x, e.clientY - from.y) > 4); }, true);
    for (const up of ['pointerup', 'pointercancel'] as const) {
      addEventListener(up, () => {
        if (!down) return;
        if (!moved || ladderPress.on) return (down = false), redraw?.();
        release = setTimeout(() => ((down = false), redraw?.()), 400);
      }, true);
    }
    let lastDrafts = untrack(drafts);
    let lastShape = '';
    createEffect(() => {
      // Read here so the effect runs again on any of them.
      const inputs = [index(), now(), trade.accounts(), trade.states(), trade.algos(), drafts(), chartPrefs(), mobile(), ...THEMED.map((k) => doc.theme[k])];
      void inputs;
      // A preview being set up, or a line that is new, gone or moved (an order placed, moved, filled or
      // cancelled, a position opened or closed), goes to the chart at once, drawn on its next frame as a
      // drawing is. Only what the mark moves (a position's P&L) waits for the four-a-second redraw.
      const shape = lineKey();
      if (drafts() !== lastDrafts || shape !== lastShape) {
        lastDrafts = drafts();
        lastShape = shape;
        clearTimeout(pending);
        pending = undefined;
        if (!queued) (queued = true), queueMicrotask(() => ((queued = false), draw()));
        return;
      }
      // A position's mark moves many times a second: drawn again at most four times a second.
      if (pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        draw();
      }, 250);
    });
  });
}

/** Where every line stands, without what the mark moves: changed, the lines go to the chart at once. */
function lineKey(): string {
  let key = '';
  for (const [id, s] of Object.entries(trade.states())) {
    if (!s) continue;
    key += `${id}:`;
    for (const p of s.positions) if (p.size !== 0) key += `p${p.coin},${p.size},${p.entry},${p.liquidation};`;
    for (const o of s.orders) key += `o${o.oid},${o.price},${o.trigger},${o.size};`;
    key += `f${s.fills.length},${s.fills[0]?.tid ?? ''}|`;
  }
  for (const a of trade.algos()) key += `a${a.id},${a.status}|`;
  // A fill picked in Trades is drawn however old.
  return `${key}t${fillOnChart()?.account ?? ''}|${fillOnChart()?.tid ?? ''}`;
}

/** One of the chart's own colours, as the workspace has it. */
const chartColor = (name: string): string => String(doc.theme[name] ?? CHART_THEME.find((t) => t.name === name)?.value ?? '');

const css = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

/** The labels' backing: the page's own colour, so a label reads over the candles. */
let back = '';

/** A level across the chart: named and priced at its right end, by the price axis. */
const level = (at: number, label: string, color: string, dash: 'solid' | 'dashed' | 'dotted', width = 1): Shape => ({
  kind: 'horizontal',
  points: [{ time: Date.now(), price: at }],
  label,
  style: { color, width, dash, textColor: color, priceLabels: true, labelRight: true, ...(back ? { textBg: back } : {}) },
});

/** A line over a time, named at its middle: a TWAP from its start to its end. */
const span = (from: number, to: number, at: number, label: string, color: string, dash: 'solid' | 'dashed' | 'dotted', width = 1): Shape => ({
  kind: 'trendline',
  points: [
    { time: from, price: at },
    { time: to, price: at },
  ],
  label,
  style: { color, width, dash, textColor: color, ...(back ? { textBg: back } : {}) },
});

/** A fill at its bar, under it for a buy and over it for a sell (`atBar`): an arrow, a B or an S, or its
 *  price in a box (`badge`). The engine stacks those on one bar in a column. */
const arrow = (time: number, at: number, buy: boolean, color: string, marks: FillMarks): Shape => ({
  kind: buy ? 'markup' : 'markdown',
  points: [{ time, price: at }],
  label: marks === 'badges' ? (buy ? 'B' : 'S') : marks === 'quote' ? price(at) : null,
  style: { color, atBar: true, ...(marks === 'arrows' ? {} : marks === 'triangles' ? { tri: true } : { badge: true, textColor: ink(color) }) },
});

/** A line's name in a box of the line's own colour, its words black or white: a limit order's, as a position's. */
const solid = (s: Shape): Shape => ({ ...s, style: { ...s.style, textBg: String(s.style.color), textColor: ink(String(s.style.color)) } });

/** Black or white, whichever reads on a colour (#rrggbb): the words in a position's box. */
const ink = (color: string): string => (!/^#[0-9a-f]{6}/i.test(color) || contrast('#000000', color) >= contrast('#ffffff', color) ? '#000000' : '#ffffff');

/** The least a line and its name keep against the chart (WCAG's for graphics), and a tag's small words against their box. */
const LINE = 3;
const WORDS = 4;
const rgbOf = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hexOf = (c: number[]): string => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
/** WCAG's relative luminance and contrast ratio, 1 to 21. */
const luminance = (hex: string): number => {
  const [r, g, b] = rgbOf(hex).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const contrast = (a: string, b: string): number => {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
};
/** `top` at `alpha` (0–255) over `under`: what a see-through fill shows. */
const over = (top: string, alpha: number, under: string): string => {
  const [t, u] = [rgbOf(top), rgbOf(under)];
  return hexOf(t.map((v, i) => u[i]! + (v - u[i]!) * alpha / 255));
};
/** A colour as itself where it reads on `ground`, else taken toward black on a light ground (white on a dark one)
 *  only as far as it must: an amber on white becomes a brown, still the warning's colour. */
const legible = (color: string, ground: string, min: number): string => {
  const to = contrast('#000000', ground) >= contrast('#ffffff', ground) ? [0, 0, 0] : [255, 255, 255];
  const from = rgbOf(color);
  for (let t = 0; t <= 1; t += 0.05) {
    const c = hexOf(from.map((v, i) => v + (to[i]! - v) * t));
    if (contrast(c, ground) >= min) return c;
  }
  return hexOf(to);
};

/** A position's line: dotted, its side, size and P&L in a box of its colour at the left, its price a tag on the axis (`compact`). */
const entryLine = (at: number, label: string, color: string): Shape => ({
  kind: 'horizontal',
  points: [{ time: Date.now(), price: at }],
  label,
  style: { color, width: 1, dash: 'dashed', textColor: ink(color), priceLabels: true, compact: true, textBg: color },
});

/** Amounts as they may be shown: hidden behind stars for a shared screen. */
const HIDDEN = '★★★';

/** A line a drag acts on: what it is, for whom, and what ChartPanel does when it is let go. */
const handle = (s: Shape, live: Record<string, string | number>): Shape => ({ ...s, style: { ...s.style, ...live } });

const live = (a: AlgoState) => a.status === 'running' || a.status === 'paused';
const KIND: Record<string, string> = { chase: 'Chase', twap: 'TWAP', scale: 'Scale', swarm: 'Swarm', when: 'When' };

// The lines' ids, by what each is (its order, its position, its fills, its preview's field), not by where it
// falls in the list: as a TWAP runs, fills and orders come and go, and by place the line under the pointer
// changed id under it, so its hover box went off and on and a line let go was looked up as another.
const ids = new Map<string, number>();
let nextId = 0;
const withIds = (list: Shape[]): Shape[] => {
  const used = new Set<string>();
  return list.map((shape, i) => {
    const st = shape.style;
    let key = st.live ? `${st.live}|${st.account ?? ''}|${st.coin ?? ''}|${st.oid ?? ''}|${st.fills ?? ''}|${st.draft ?? ''}|${st.field ?? ''}` : `#${i}`;
    while (used.has(key)) key += '+';
    used.add(key);
    let id = ids.get(key);
    if (id === undefined) {
      if (nextId >= 999_999) ids.clear(), (nextId = 0);
      ids.set(key, (id = -2_000_000 - nextId++));
    }
    return { ...shape, id };
  });
};

/** Where the training chart finds its market's lines in `liveShapes`. */
const trainingKey = (market: string): string => `training:${market}`;

function build(index: Map<string, string[]>): Record<string, Shape[]> {
  const out = drawn(index);
  // Every level across the share of the chart Settings › Trading › Chart gives them, at its side.
  const { band, bandSide } = chartPrefs();
  const part = band === 'half' ? 0.5 : band === 'quarter' ? 0.25 : 0;
  // The position's tag (and TP's, SL's) sits at the line's inner end, as a part line's is toward the chart's middle:
  // Left puts it at the line's right end, pointing left, at any width; every other line's name at the other end.
  const flip = bandSide === 'left';
  const at = (s: Shape): Shape => (s.kind !== 'horizontal' ? s : { ...s, style: { ...s.style, ...(part ? { part: bandSide === 'right' ? -part : part } : {}), ...(s.style.compact && flip ? { flip: true } : {}), ...(s.style.labelRight && flip ? { labelLeft: true } : {}) } });
  // On a phone the words go down a size or so, and their boxes with them: a ladder's tags take a third of the chart less.
  const small = mobile() ? Math.min(PHONE_TEXT, Number(doc.theme.fontPx ?? 11) - 1) : 0;
  const fit = (s: Shape): Shape => (small && s.label && s.style.textSize === undefined ? { ...s, style: { ...s.style, textSize: small } } : s);
  for (const m of Object.keys(out)) out[m] = withIds(out[m]!.map((s) => fit(at(s))));
  return out;
}

/** The charts an account's shapes go on: its coin's chart on the account's exchange; a testnet account's on the
 *  testnet chart too, where there is one (its lines at testnet's prices, named so). */
function chartsOf(index: Map<string, string[]>, venue: string, coin: string, network: string, paper = false): string[] {
  const main = index.get(`${venue}|${coin}|mainnet`) ?? [];
  // A training account's lines are training's alone: the training chart reads them under their own key,
  // never a workspace chart of the same market.
  if (paper) return main.map(trainingKey);
  return network === 'testnet' ? [...(index.get(`${venue}|${coin}|testnet`) ?? []), ...main] : main;
}

function drawn(index: Map<string, string[]>): Record<string, Shape[]> {
  const out: Record<string, Shape[]> = {};
  if (!index.size) return out;
  const now = Date.now();
  // The page's colours, on the chart's background: one lost on it (a white accent on a white chart, a pale
  // amber on a paper one) gives way to one that reads there.
  const ground = chartColor('background');
  const onChart = (color: string, ...instead: string[]) => {
    const ok = [color, ...instead].filter((c) => /^#[0-9a-f]{6}/i.test(c));
    return ok.find((c) => contrast(c, ground) >= LINE) ?? legible(ok[0] ?? chartColor('text'), ground, LINE);
  };
  const bull = onChart(css('--bull', '#089981'), chartColor('bull'));
  const bear = onChart(css('--bear', '#f23645'), chartColor('bear'));
  const warn = onChart(css('--warn', '#ffc247'), '#b86e00');
  const accent = onChart(css('--primary', '#aafd35'), chartColor('text'));
  // A line's name sits in a box of the chart's own colour (not the page's: a dark page round a white chart).
  back = /^#[0-9a-f]{6}/i.test(ground) ? `${ground.slice(0, 7)}d9` : '';
  // The previews first, dashed and named so: nothing of them is on the exchange yet, so what is (an order
  // placed, the position) draws over them, its line and its price on the axis.
  const tone = { entry: accent, tp: bull, sl: bear, buy: bull, sell: bear };
  for (const [key, d] of Object.entries(drafts())) {
    const markets = chartsOf(index, VENUE_INFO[d.account.venue].chart, d.coin, d.account.network, d.account.venue === 'paper');
    if (!markets.length) continue;
    // Each a tag like the position's, its words in a box of its colour at the line's start: the dashed line
    // says it is not placed yet.
    const list = d.lines.filter((l) => l.price > 0).map((l) => {
      const shape = entryLine(l.price, l.label, tone[l.tone]);
      if (l.tag === false) shape.style = { ...shape.style, priceLabels: false };
      // `under`: a resting order's line beside a preview's is the one a press takes (the Scale tab's preview
      // follows the pointer, so it was always the nearest, and a placed ladder could not be dragged).
      return handle(shape, { live: 'draft', draft: key, field: l.field ?? '', under: 1, ...(l.drop ? { drop: l.drop, side: l.tone } : {}) });
    });
    for (const m of markets) (out[m] ??= []).push(...list);
  }
  const accounts = trade.accounts();
  const algos = trade.algos().filter(live);
  for (const a of accounts) {
    const s = trade.states()[a.id];
    if (!s) continue;
    const venue = VENUE_INFO[a.venue].chart;
    // The account named only where another on the same exchange could be meant.
    const who = accounts.filter((x) => x.venue === a.venue).length > 1 ? ` · ${a.label}` : '';
    const net = a.venue === 'paper' ? ' · training' : a.network === 'testnet' ? ' · testnet' : '';
    const mine = algos.filter((x) => x.spec.account === a.id);
    const marks = chartPrefs().noFills ? new Map<string, Fill[]>() : marksOf(a.id, s);
    const coinSet = new Set([...s.positions.filter((p) => p.size !== 0).map((p) => p.coin), ...s.orders.map((o) => o.coin), ...marks.keys(), ...mine.map((x) => x.spec.coin)]);
    for (const coin of coinSet) {
      const markets = chartsOf(index, venue, coin, a.network, a.venue === 'paper');
      if (!markets.length) continue;
      const list = shapesOf(a, coin, s, marks.get(coin) ?? [], mine, { now, bull, bear, warn, accent, who, net, ground });
      for (const m of markets) (out[m] ??= []).push(...list);
    }
  }
  return out;
}

type State = NonNullable<ReturnType<typeof trade.states>[string]>;

/**
 * The fills marked on each coin's chart, by coin: its newest with the whole of the trade the oldest is part of, those
 * of a position still held, and one picked in the Trades tab, each however old. Worked out again only when the
 * fills, a position's size or the pick change: the lines are drawn four times a second.
 */
function marksOf(account: string, s: State): Map<string, Fill[]> {
  const on = fillOnChart();
  const picked = on?.account === account ? on : null;
  const pick = new Set([picked?.tid, ...(picked?.tids ?? [])]);
  const key = `${s.positions.map((p) => `${p.coin}:${p.size}`).join()}|${[...pick].join()}`;
  const had = marksHad.get(account);
  if (had?.fills === s.fills && had.key === key) return had.marks;
  const byCoin = new Map<string, Fill[]>();
  for (const f of s.fills) byCoin.get(f.coin)?.push(f) ?? byCoin.set(f.coin, [f]);
  const marks = new Map<string, Fill[]>();
  for (const [coin, fills] of byCoin) {
    const open = s.positions.filter((p) => p.coin === coin && p.size !== 0);
    const held = new Set(open.flatMap((p) => [...positionFills(fills, coin, p.size)]));
    const shown = new Set(markedFills(fills, open.reduce((sum, p) => sum + p.size, 0)));
    marks.set(coin, fills.filter((f) => shown.has(f) || held.has(f.tid) || pick.has(String(f.tid))));
  }
  marksHad.set(account, { fills: s.fills, key, marks });
  return marks;
}
const marksHad = new Map<string, { fills: Fill[]; key: string; marks: Map<string, Fill[]> }>();

function shapesOf(
  a: AccountRef,
  coin: string,
  s: State,
  marked: Fill[],
  algos: AlgoState[],
  c: { now: number; bull: string; bear: string; warn: string; accent: string; who: string; net: string; ground: string },
): Shape[] {
  const out: Shape[] = [];
  const dec = trade.markets()[placeOf(a)]?.get(coin)?.szDecimals ?? 4;
  const { fills, hide } = chartPrefs();
  const amt = (sz: number) => (hide ? HIDDEN : coins(sz, dec));
  const ahead = c.now + AHEAD;
  // Fills first, so the lines are drawn over them: each one alone, with its side, size and account, for
  // each chart to stack them up their bar or make them one mark a bar (lib/fill-marks, its right-click menu).
  // Off from the chart's right-click menu: none at all.
  for (const f of marked) {
    const mark = arrow(f.time, f.price, f.buy, f.buy ? c.bull : c.bear, fills);
    out.push({ ...mark, style: { ...mark.style, fill: f.buy ? 'b' : 's', size: f.size, account: a.id, tid: String(f.tid), coin, n: 1 } });
  }

  const p = s.positions.find((x) => x.coin === coin && x.size !== 0);
  if (p) {
    const tone = p.size > 0 ? c.bull : c.bear;
    // The mark, from what the position is up or down: the account's own exchange's price, not the chart's.
    const mark = p.entry + p.pnl / p.size;
    // Only what matters at a glance: the side, the size, how it stands. The price is on the axis.
    const how = hide ? HIDDEN : `${coins(p.size, dec)} · ${usd(p.pnl, true)} (${pct(p.roe)})`;
    out.push(handle(entryLine(p.entry, `${p.size > 0 ? '▲ LONG' : '▼ SHORT'} ${how}${c.who}`, tone), { live: 'entry', account: a.id, coin, mark, long: p.size > 0 ? 1 : 0, entry: p.entry, size: p.size, margin: p.margin }));
    const liq = liqOf(a, p);
    // Where it is anywhere near: a line far off the chart only squeezes its scale.
    if (liq && liq > 0 && Math.abs(liq - p.entry) / p.entry < 0.5) out.push(level(liq, `Liq.${p.liquidation ? '' : ' est.'}${c.who}`, c.warn, 'dashed'));
  }

  // Orders of one kind at one price (a ladder's stops, say) are one line: their total, how many, and a
  // drag moves them all. Drawn one by one they lie on each other and only the last one's size shows.
  const lines = new Map<string, { at: number; name: string; tone: string; exit: boolean; tp: boolean; size: number; oids: string[]; buy: boolean }>();
  for (const o of s.orders.filter((x) => x.coin === coin)) {
    const shown = o.trigger ?? o.price;
    const held = moving.get(String(o.oid));
    if (held && (Date.now() > held.until || Math.abs(shown - held.price) <= shown * 1e-6)) moving.delete(String(o.oid));
    const at = moving.get(String(o.oid))?.price ?? shown;
    if (!(at > 0)) continue;
    const exit = isExit(o) || o.trigger !== null;
    const tp = /take profit/i.test(o.kind);
    const name = !exit ? (o.buy ? 'Buy' : 'Sell') : isGuard(a.id, coin, o.trigger) ? 'Liq guard' : o.reduceOnly ? (tp ? 'TP' : 'SL') : `Stop ${o.buy ? 'buy' : 'sell'}`;
    const tone = exit && o.reduceOnly ? (tp ? c.bull : c.bear) : o.buy ? c.bull : c.bear;
    const key = `${name}|${o.buy}|${at}`;
    const line = lines.get(key);
    if (line) line.size += o.size, line.oids.push(String(o.oid));
    else lines.set(key, { at, name, tone, exit, tp, size: o.size, oids: [String(o.oid)], buy: o.buy });
  }
  // A ladder's stops (the Scale tab's): each sized to a resting order of the other side, which it protects
  // once that fills. Told as theirs, "SL · 5 buys", not as a stop larger than the position.
  const waiting = waitingExits(s.orders, coin);
  const theirs = (l: { name: string; oids: string[] }): number => ((l.name === 'SL' || l.name === 'TP') && l.oids.every((id) => waiting.has(id)) ? l.oids.length : 0);
  for (const l of lines.values()) {
    // A take profit or stop for part of the position says which part.
    const part = l.exit && p && l.size > 0 && l.size < Math.abs(p.size) * 0.999 ? ` ${Math.round((l.size / Math.abs(p.size)) * 100)}%` : '';
    const of_ = theirs(l);
    const side = l.buy ? 'sell' : 'buy';
    const shape = of_ ? level(l.at, `${l.name} · ${of_} ${side}${of_ > 1 ? 's' : ''} ${amt(l.size)}${c.who}`, l.tone, 'dashed') : level(l.at, `${l.name}${part} ${amt(l.size)}${l.oids.length > 1 ? ` ×${l.oids.length}` : ''}${c.who}`, l.tone, 'dashed');
    // A closing order knows its position: dragged, it says what the position makes or loses where it is.
    const of: Record<string, string | number> = l.exit && p ? { exit: l.tp ? 'tp' : 'sl', entry: p.entry, size: p.size, margin: p.margin, long: p.size > 0 ? 1 : 0 } : {};
    // A TP or SL: a lighter tag like the position's, at the same end, its line from the tag's point.
    const tag = l.exit && (l.name === 'TP' || l.name === 'SL') ? { ...shape, style: { ...shape.style, labelRight: false, compact: true, faint: true, textColor: legible(l.tone, over(l.tone, 56, c.ground), WORDS) } } : null;
    // A buy or sell resting: a tag of its colour at the end Settings gives the position's, stacked clear of its neighbours and
    // bent to its line; a dense ladder's become one tag a side (`merge`), with a bracket over their lines.
    const resting = !l.exit ? { ...shape, style: { ...shape.style, labelRight: false, compact: true, textBg: l.tone, textColor: ink(l.tone), merge: `${l.name}${c.who}`, ...(hide ? {} : { qty: l.size, unit: coin, qtyDecimals: dec }) } } : null;
    out.push(handle(tag ?? resting ?? shape, { live: 'order', account: a.id, coin, oid: l.oids.join(','), name: l.name, at: l.at, ...of }));
  }

  const book = trade.books()[placeOf(a)]?.[coin];
  const mid = book && book.bid > 0 && book.ask > 0 ? (book.bid + book.ask) / 2 : 0;
  for (const x of algos.filter((y) => y.spec.coin === coin)) {
    const sp = x.spec;
    const side = sp.buy ? 'buy' : 'sell';
    if (sp.kind === 'when') {
      // A price it waits for, on this coin: a line at the level.
      for (const k of sp.conditions) if (k.kind === 'price' && k.coin === coin) out.push(level(k.value, `When ${k.above ? 'over' : 'under'}: ${side} ${amt(sp.size)}${c.who}`, c.accent, 'dashed'));
      continue;
    }
    // Where it has got: at what it filled at so far, or where it is working (a chase's price), or the book's middle.
    const working = Number(/\bat ([\d.]+)/.exec(x.detail)?.[1]);
    const at = x.avg > 0 ? x.avg : working > 0 ? working : mid;
    if (!(at > 0)) continue;
    const end = sp.kind === 'twap' ? x.started + sp.minutes * 60_000 : sp.kind === 'chase' && sp.minutes > 0 ? x.started + sp.minutes * 60_000 : ahead;
    // Its time on the chart, from its start to its end, at what it has filled at: named in a box so it
    // reads over the candles, short: how much is done, at what average, a TWAP's slices (the Trade
    // panel counts down to the next); another's own words (where a chase follows).
    const filled = `${sp.size > 0 ? Math.round((x.filled / sp.size) * 100) : 0}% filled`;
    const avg = x.avg > 0 ? ` · avg ${price(x.avg)}` : '';
    const more = sp.kind === 'twap' ? ` · ${x.lotsDone}/${x.lotsTotal} slices` : x.detail ? ` · ${x.detail}` : '';
    // The thick line is its time; its words go on a level at the same price, in a box at the right edge as
    // an order's are: a line's own label sits at its middle, under the price scale when its end is still to come.
    out.push(span(x.started, Math.max(end, c.now), at, '', c.accent, 'solid', 2));
    out.push(solid(level(at, `${KIND[sp.kind] ?? sp.kind} ${side} ${filled}${avg}${more}${c.who}`, c.accent, 'dashed')));
    if (sp.kind === 'twap' && sp.bounds) {
      out.push(span(x.started, end, sp.bounds.low, `TWAP low ${price(sp.bounds.low)}`, c.accent, 'dotted'));
      out.push(span(x.started, end, sp.bounds.high, `TWAP high ${price(sp.bounds.high)}`, c.accent, 'dotted'));
    }
  }
  return out;
}
