/**
 * The workspace: a tree of splits and tab groups, the panels in it, the link
 * groups that make panels follow one market, and theme overrides. Stored whole
 * as one JSON document, locally and on the server.
 *
 * Every operation here mutates a draft; the store clones, applies and
 * reconciles, so the tree functions stay plain and testable.
 */
import { DEFAULT_MARKET, isChartMarket, VENUES, type Venue } from '../lib/markets';
import { readStyles, type StudyStyles } from '../lib/study-style';
import { parseView } from '../lib/chart-view';
import { FLAGS, isSection, readCols, SECTION_NAME_MAX, sectionName, type WlCol } from '../lib/watchlist';

const isSectionItem = (v: unknown): v is string => typeof v === 'string' && isSection(v) && v.length > 1 && v.length <= SECTION_NAME_MAX + 1;
import { allTimeframes, FAVORITE_TIMEFRAMES, isChartTimeframe, TIMEFRAMES, tfLonger, tfMs } from '../lib/timeframes';

/** What a new panel can be. `tpo` is a preset: a chart drawn as TPO profiles. */
export type PanelType = 'chart' | 'watchlist' | 'screener' | 'tpo' | 'values' | 'liquidations' | 'liqmap' | 'flow' | 'signals' | 'alerts' | 'dom' | 'tape' | 'econ' | 'trade' | 'positions';

/** How a footprint level reads, named as every footprint chart names them. */
export const FOOTPRINT_MODES: readonly { value: string; label: string }[] = [
  { value: 'bidask', label: 'Bid × Ask' },
  { value: 'delta', label: 'Delta' },
  { value: 'split', label: 'Split' },
  { value: 'total', label: 'Total' },
  { value: 'cluster', label: 'Cluster' },
  { value: 'ladder', label: 'Ladder' },
];

/** What a footprint column carries besides its cells. */
export const FOOTPRINT_EXTRAS: readonly { key: 'footprintValueArea' | 'footprintStats' | 'footprintProfile'; label: string; tip: string }[] = [
  { key: 'footprintValueArea', label: 'Value area', tip: 'Outline the rows holding 70% of a bar’s volume' },
  { key: 'footprintStats', label: 'Stats', tip: 'A table under the bars: each one’s volume, delta, delta %, and the most and least its delta reached, read at each minute’s close. Drag its top edge to make it taller or shorter' },
  { key: 'footprintProfile', label: 'Profile', tip: 'Every visible bar summed by price, against the right edge' },
];

/** The rows of that table, top to bottom, as the engine draws them: `TABLE_ROWS` in footprint.rs. */
export const FOOTPRINT_STATS: readonly { key: string; label: string }[] = [
  { key: 'vol', label: 'Volume' },
  { key: 'delta', label: 'Delta' },
  { key: 'pct', label: 'Delta %' },
  { key: 'max', label: 'Delta Max ≈' },
  { key: 'min', label: 'Delta Min ≈' },
];

/** Whether a row of a footprint's table is shown. */
export const footprintStatOn = (p: Pick<ChartPanelState, 'footprintStats' | 'footprintStatsOff'>, key: string): boolean => p.footprintStats && !p.footprintStatsOff?.includes(key);

/** That row shown or hidden. The last one hidden turns the table off, so turning it on again shows them all. */
export function toggleFootprintStat(p: Pick<ChartPanelState, 'footprintStats' | 'footprintStatsOff'>, key: string): { footprintStats: boolean; footprintStatsOff: string[] } {
  const off = FOOTPRINT_STATS.map((s) => s.key).filter((k) => footprintStatOn(p, k) === (k === key));
  const any = off.length < FOOTPRINT_STATS.length;
  return { footprintStats: any, footprintStatsOff: any ? off : [] };
}

/**
 * How long a TPO profile runs, its session period: a UTC day,
 * Monday-to-Sunday week or calendar month, or a session of each day. The
 * chart's own candles are the brackets, so the timeframe sets how fine a
 * profile is, not how long. A session is hours long: hourly bars at most.
 */
export const TPO_SPLITS: readonly { value: string; label: string; session?: true }[] = [
  { value: '1d', label: 'Daily' },
  { value: '1w', label: 'Weekly' },
  { value: '1M', label: 'Monthly' },
  { value: 'asia', label: 'Asia', session: true },
  { value: 'london', label: 'London', session: true },
  { value: 'ny', label: 'New York', session: true },
  { value: 'intraday', label: 'Intraday', session: true },
  { value: 'custom', label: 'Custom', session: true },
];

/** How many timeframes of their own a reader keeps. */
export const MAX_CUSTOM_TIMEFRAMES = 24;

/** The reader's own from a stored list: valid, not built in, once each, shortest first. */
export const customTimeframesOf = (list: readonly unknown[]): string[] =>
  allTimeframes(list as string[]).filter((tf) => list.includes(tf) && !TIMEFRAMES.some((t) => t.value === tf)).slice(0, MAX_CUSTOM_TIMEFRAMES);

/** Whether a chart of `timeframe` bars can stack them into `period` profiles. */
export function tpoFits(period: string, timeframe: string): boolean {
  const split = TPO_SPLITS.find((t) => t.value === period);
  return split ? (split.session ? tfMs(timeframe) <= 3_600_000 : tfLonger(period, timeframe)) : false;
}
export type LinkColor = 'green' | 'blue' | 'red' | 'yellow';

export const LINK_COLORS: readonly LinkColor[] = ['green', 'blue', 'red', 'yellow'];
export const PANEL_TYPES: readonly PanelType[] = ['chart', 'watchlist', 'screener', 'tpo', 'values', 'dom', 'tape', 'trade', 'positions', 'liquidations', 'liqmap', 'flow', 'signals', 'alerts', 'econ'];
export const PANEL_TITLE: Record<PanelType, string> = { chart: 'Chart', watchlist: 'Watchlist', screener: 'Screener', tpo: 'TPO', values: 'Values', liquidations: 'Liquidations', liqmap: 'Liquidation Map', flow: 'Flow', signals: 'Signal', alerts: 'Alerts', dom: 'DOM', tape: 'Tape', econ: 'US Economic Calendar', trade: 'Trade', positions: 'Positions' };

interface PanelBase {
  id: string;
  /** Linked panels read and write their group's market and timeframe. */
  link: LinkColor | null;
  market: string;
  timeframe: string;
  /** Its icon in the dock, where changed. */
  icon?: string;
}

export interface ChartPanelState extends PanelBase {
  type: 'chart';
  /** `rsi:14,ema:50` — the spelling the engine parses. */
  studies: string;
  /** Hidden layer ids: ribbon, ema200, volume, or a study id. */
  hidden: string;
  /** Built-in layers taken off this chart: in `hidden` too, without a legend row until the picker adds them back. */
  removed: string;
  /** How its studies and layers draw, where changed; see lib/study-style. */
  studyStyles: StudyStyles;
  log: boolean;
  /** The price pane upside down. */
  invert?: boolean;
  /** The price scale at the chart's left edge. */
  axisLeft?: boolean;
  /** The scale says how the bars stand to the first on screen, in per cent or with that at 100; never with `log`. */
  scaleAs?: 'percent' | 'indexed';
  /** Auto scale fits the bars alone, whatever the indicators over them reach. */
  barsOnly?: boolean;
  /** Prices zoom with time, so the bars keep their shape. */
  ratioLock?: boolean;
  /** `price:3,pct:1`. */
  paneWeights: string;
  /** Zoom and right offset, `spacing,right` (see chart-view.ts): the chart opens at them again. */
  view?: string;
  /** The same for the panel as TPO profiles, and as footprint: each kind reads at a zoom of its own. */
  viewTpo?: string;
  viewFootprint?: string;
  /** TPO period — see TPO_SPLITS — drawn in place of candles; empty, candles. */
  tpo: string;
  /** Volume by price in place of the candles, where the server records it. */
  footprint: boolean;
  /** How a footprint level reads: `split`, `delta` or `total`. */
  footprintMode: string;
  /** What a footprint counts in: `coins` or `usd`. */
  footprintUnit: string;
  /** Ticks a footprint row covers; 0 fits the rows to the bar. */
  footprintTicks: number;
  /** The rows holding most of a bar's volume, outlined. */
  footprintValueArea: boolean;
  /** The bar's volume and delta, written under it. */
  footprintStats: boolean;
  /** How tall a row of that table stands, once its top edge has been dragged. */
  footprintStatsRow?: number;
  /** The rows of that table left out, by their `FOOTPRINT_STATS` key. */
  footprintStatsOff?: string[];
  /** Every visible bar summed by price, against the right edge. */
  footprintProfile: boolean;
  /** TPO options changed from the defaults; see lib/tpo-settings. */
  tpoSettings: Record<string, string>;
  /** Profiles expanded, merged and split by hand, `e=t,t;m=t;s=t`; see lib/tpo-edits. */
  tpoEdits: string;
  /** The layers under the symbol are folded away. */
  legendShut: boolean;
  /** Stoch RSI in a pane of its own rather than in RSI's. */
  pctApart?: boolean;
  /** Lower panes folded to their legend's height, by group: `oi,cvd`. */
  paneShut?: string;
  /** The one pane over the others, which fold to their legends. */
  paneMax?: string;
  /** A line through the closes in place of the candles. */
  line?: boolean;
  /** The order book heatmap under the candles, and its settings, `key=value;…` (lib/heatmap). */
  heat?: boolean;
  heatSettings?: string;
  /** The strategy tester under the chart, where it has been opened: kept as stored, and read
   *  with every value checked by lib/backtest-state readBacktest before anything uses it. */
  backtest?: unknown;
}

export interface WatchlistPanelState extends PanelBase {
  type: 'watchlist';
  /** Markets and section headers (`#Name`) in order; see lib/watchlist. */
  markets: string[];
  /** Sections folded shut, by name. */
  collapsed: string[];
  /** Colour flags by market. */
  flags: Record<string, string>;
  /** False: the price's glow goes off at once rather than fading out. */
  fade?: boolean;
  /** Columns shown after the symbol, where changed (lib/watchlist WL_COLS). */
  cols?: WlCol[];
}

export interface ValuesPanelState extends PanelBase {
  type: 'values';
  basis: 'volume' | 'tpo';
}

export interface LiquidationsPanelState extends PanelBase {
  type: 'liquidations';
  /** Hits smaller than this are left out of the tape. */
  minUsd: number;
}

/** What the screener sorts by (lib/screener's SORTS); the server takes any other as `vol`. */
export type ScreenerSort = 'vol' | 'sym' | 'last' | 'c5' | 'c60' | 'c24' | 'oi' | 'oic' | 'fund';

/** The busiest perpetuals of five exchanges, sorted and filtered by the server. */
export interface ScreenerPanelState extends PanelBase {
  type: 'screener';
  sort: ScreenerSort;
  asc: boolean;
  /** By size whichever the sign: the biggest moves, up or down. */
  abs: boolean;
  /** Exchanges left out. */
  off: string[];
  /** `crypto`, or a class the catalogue gives (`stock`, `index`…); none for all. */
  cat?: string;
}

/** The windows a liquidation map is drawn over. */
export const LIQMAP_WINDOWS = ['12h', '1d', '3d', '7d', '14d', '30d'] as const;
export type LiqMapWindow = (typeof LIQMAP_WINDOWS)[number];
/** How far either side of the price it reaches, in percent. */
export const LIQMAP_SPANS = [3, 5, 10, 15, 20, 30] as const;

/** Where the positions opened over a window would be liquidated, by exchange; see panels/LiqMapPanel. */
export interface LiqMapPanelState extends PanelBase {
  type: 'liqmap';
  window: LiqMapWindow;
  span: number;
  /** A bit per leverage the server assumes (5, 10, 20, 25, 50, 100×). */
  lev: number;
  /** Exchanges left out. */
  off: string[];
  /** Drawn over time, as a heatmap, rather than as bars by price. */
  heat?: boolean;
  /** The heatmap's brightest colour starts at this share of its largest cell; see lib/liq-heat's HEAT_TOP. */
  top?: number;
  /** How much of what waits around a level is taken off it before colouring; see HEAT_FOCUS. */
  focus?: number;
}

/** What the DOM and tape count trades in. */
export type SizeUnit = 'usd' | 'coins';

/** The order book by price, with what traded at each level; see panels/DomPanel. */
export interface DomPanelState extends PanelBase {
  type: 'dom';
  /** Ticks a row spans; 0 picks a size from the price. */
  ticks: number;
  /** Orders smaller than this, in dollars, are left out of what traded. */
  minUsd: number;
  unit: SizeUnit;
  /** Columns left out: `profile`, `pulls`; read only until `columns` is set. */
  hidden: string;
  /** The columns shown, left to right (lib/dom-view); unset, the standard ones. */
  columns?: string;
  /** The book's columns filled in their side's colour. */
  solid?: boolean;
  /** A row of totals under the columns. */
  totals?: boolean;
  /** Minutes after which Bought and Sold start again, on the clock; 0, never. */
  resetTrades: number;
  /** Minutes after which the volume profile starts again, on the clock — 1440, each UTC day; 0, never. */
  resetProfile: number;
}

/** Every trade as it prints; see panels/TapePanel. */
export interface TapePanelState extends PanelBase {
  type: 'tape';
  /** Orders smaller than this, in dollars, are left out. */
  minUsd: number;
  unit: SizeUnit;
  /** Other exchanges whose trades of the same coin print here too (`bybit-perp`...). */
  venues?: string[];
}

export interface FlowPanelState extends PanelBase {
  type: 'flow';
  /** The coin shown, of those the server follows. */
  coin: string;
  /** The coins' order along the toolbar, as dragged; the rest follow in the server's. */
  order: string[];
  /** The table sorted by a column, most bought first (-1 most sold or Z–A); none in the server's order. */
  sort?: { by: FlowSortKey; dir: 1 | -1 };
}

export type FlowSortKey = 'market' | 'minute' | 'h1' | 'h4' | 'h12' | 'day';
const FLOW_SORT_KEYS: readonly FlowSortKey[] = ['market', 'minute', 'h1', 'h4', 'h12', 'day'];

/** Patterns the server's screener found; see panels/SignalsPanel. */
export interface SignalsPanelState extends PanelBase {
  type: 'signals';
  /** Which way: both, or bearish or bullish only. */
  side: 'all' | 'bear' | 'bull';
  /** The patterns now, or the record of how they went. */
  view: 'list' | 'record';
}

export type AlertSort = 'newest' | 'symbol' | 'state';

export interface AlertsPanelState extends PanelBase {
  type: 'alerts';
  tab: 'alerts' | 'log';
  sort: AlertSort;
}

export interface EconPanelState extends PanelBase {
  type: 'econ';
  /** Every release followed, or only CPI, PPI and the FOMC. */
  scope: 'all' | 'core';
}

/** The order ticket for its market, on Hyperliquid; see panels/TradePanel. */
/** The order ticket; its kind and account are kept in the browser (trade/), not here. */
export interface TradePanelState extends PanelBase {
  type: 'trade';
}


/** The account's positions, orders, fills and what was done; see panels/PositionsPanel. */
/** Positions, orders and the rest; its tab is kept in the browser (panels/PositionsPanel), not here. */
export interface PositionsPanelState extends PanelBase {
  type: 'positions';
}

export type Panel = ChartPanelState | WatchlistPanelState | ScreenerPanelState | ValuesPanelState | LiquidationsPanelState | LiqMapPanelState | FlowPanelState | SignalsPanelState | AlertsPanelState | DomPanelState | TapePanelState | EconPanelState | TradePanelState | PositionsPanelState;

export interface SplitNode {
  kind: 'split';
  id: string;
  dir: 'row' | 'column';
  /** Fractions of the split, summing to one. */
  sizes: number[];
  children: LayoutNode[];
}

export interface TabsNode {
  kind: 'tabs';
  id: string;
  panels: string[];
  active: string;
  /** Collapsed to the dock (workspace/Dock): its place in the tree and its share kept, not shown there. Its width and height slid out. */
  dock?: [number, number];
}

export type LayoutNode = SplitNode | TabsNode;

export interface LinkState {
  market: string;
  timeframe: string;
}

/** What every chart keeps in step, whatever its link. */
export interface SyncState {
  /** One ticker on every chart: change one and they all change. */
  symbol: boolean;
  /** One timeframe on every chart. */
  interval: boolean;
  /** The crosshair on one chart drawn on all of them, at its time. */
  crosshair: boolean;
  /** Every chart scrolled to the time the one moved ends at, each at its own zoom. */
  time: boolean;
  /** Every chart zoomed to show as much time as the one zoomed, whatever its timeframe. */
  zoom: boolean;
}

export interface WorkspaceDoc {
  v: 1;
  name: string;
  /** When this copy last changed, so a browser and the server can tell which is newer. */
  savedAt: number;
  root: LayoutNode;
  panels: Record<string, Panel>;
  links: Record<LinkColor, LinkState>;
  /** Chart theme keys, and `ui.*` for the page's own colours. */
  theme: Record<string, string>;
  /** The timeframes a chart's bar shows as buttons, shortest first; the rest are in its menu. */
  timeframes: string[];
  /** The reader's own timeframes (7m, 3h, 5d…), shortest first, listed in the menu with the built-in ones. */
  customTimeframes: string[];
  sync: SyncState;
  /** Each chart's timeframe is its own, link or no link; stored documents from before read their group's once. */
  ownTimeframes: true;
  /** By indicator kind, the inputs and styles one starts with when added; read through lib/study-defaults. */
  studyDefaults: Record<string, unknown>;
  /** The order ticket's saved orders; read through trade/order-boxes. */
  orderBoxes: unknown[];
  /**
   * The reader's desktops, each a layout of its own, the first's mirrored in
   * `root` and `panels` as stored. In the page the one on screen lives in
   * `root` and `panels` and its entry here holds neither; see desktops.ts.
   */
  desktops: Desktop[];
  /** When the list itself (which desktops, their order and names) last changed. */
  desktopsAt: number;
}

/** A desktop: a whole layout behind a number, only the one on screen running. */
export interface Desktop {
  id: string;
  name: string;
  /** When its layout last changed: two tabs' copies merge desktop by desktop. */
  savedAt: number;
  root?: LayoutNode;
  panels?: Record<string, Panel>;
  /** Its colours: each desktop has its own, a new one starting from the one it was made on. */
  theme?: Record<string, string>;
}

export const MAX_DESKTOPS = 10;

export type DropZone = 'center' | 'left' | 'right' | 'top' | 'bottom';

export const DEFAULT_STUDIES = 'rsi:14,stochrsi:14:14:3:3';
export const DEFAULT_TIMEFRAME = '1h';
/** The coins, then the market around them: the index perpetuals, the VIX, and the crypto market's own measures. */
export const DEFAULT_WATCHLIST = [
  'binance-perp:BTCUSDT',
  'binance-perp:ETHUSDT',
  'binance-perp:SOLUSDT',
  'binance-spot:BTCUSDT',
  'bybit-perp:BTCUSDT',
  '#Macro',
  'hyperliquid-perp:SP500USD',
  'hyperliquid-perp:XYZ100USD',
  'index:VIX',
  'index:TOTAL',
  'index:TOTAL2',
  'index:TOTAL3',
  'index:TOTALES',
  'index:OTHERS',
  'index:BTC_D',
  'index:ETH_D',
  'index:USDT_D',
  'index:OTHERS_D',
];

export const uid = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2, 9)}`;

export function newPanel(type: PanelType, from?: Partial<Pick<PanelBase, 'link' | 'market' | 'timeframe'>>): Panel {
  const base = { id: uid(type), link: from?.link ?? null, market: from?.market ?? DEFAULT_MARKET, timeframe: from?.timeframe ?? DEFAULT_TIMEFRAME };
  switch (type) {
    case 'chart':
      return { ...base, type, studies: DEFAULT_STUDIES, hidden: '', removed: '', studyStyles: {}, log: false, paneWeights: '', tpo: '', footprint: false, footprintMode: 'bidask', footprintUnit: 'usd', footprintTicks: 0, footprintValueArea: true, footprintStats: true, footprintProfile: true, tpoSettings: {}, tpoEdits: '', legendShut: false };
    case 'watchlist':
      return { ...base, type, markets: [...DEFAULT_WATCHLIST], collapsed: [], flags: {} };
    case 'tpo':
      // Profiles read cleanest bare: no studies under them,
      // and daily profiles of 30-minute brackets, the usual daily TPO.
      return { ...base, timeframe: from?.timeframe ?? '30m', id: uid('chart'), type: 'chart', studies: '', hidden: '', removed: '', studyStyles: {}, log: false, paneWeights: '', tpo: '1d', footprint: false, footprintMode: 'bidask', footprintUnit: 'usd', footprintTicks: 0, footprintValueArea: true, footprintStats: true, footprintProfile: true, tpoSettings: {}, tpoEdits: '', legendShut: false };
    case 'values':
      return { ...base, type, basis: 'volume' };
    case 'liquidations':
      return { ...base, type, minUsd: 0 };
    case 'liqmap':
      return { ...base, type, window: '1d', span: 10, lev: 63, off: [] };
    case 'screener':
      return { ...base, type, sort: 'vol', asc: false, abs: false, off: [] };
    case 'flow':
      return { ...base, type, coin: 'BTC', order: [] };
    case 'signals':
      return { ...base, type, side: 'all', view: 'list' };
    case 'alerts':
      return { ...base, type, tab: 'alerts', sort: 'newest' };
    case 'dom':
      return { ...base, type, ticks: 0, minUsd: 0, unit: 'usd', hidden: '', resetTrades: 0, resetProfile: 0 };
    case 'tape':
      return { ...base, type, minUsd: 0, unit: 'usd' };
    case 'econ':
      return { ...base, type, scope: 'all' };
    case 'trade':
      return { ...base, type };
    case 'positions':
      return { ...base, type };
  }
}

/**
 * A chart among several: candles and volume alone, its legend folded. A screen
 * of many charts has no room for a column of indicators down each, nor a
 * pane of RSI under it; any of them is a click away in the legend.
 */
export function bareChart(from?: Partial<Pick<PanelBase, 'link' | 'market' | 'timeframe'>>): ChartPanelState {
  return { ...(newPanel('chart', from) as ChartPanelState), studies: '', hidden: 'ribbon,ema200,liquidations', legendShut: true };
}

/** A group of tabs, the first of them showing. */
export const tabsFor = (first: Panel, ...rest: Panel[]): TabsNode => ({ kind: 'tabs', id: uid('tabs'), panels: [first, ...rest].map((p) => p.id), active: first.id });

/** What a first visit opens: the chart over TPO and Values; the watchlist with flow, signals and alerts behind it; liquidations under them. */
export function defaultWorkspace(): WorkspaceDoc {
  const group = { link: 'green' as const, market: DEFAULT_MARKET, timeframe: DEFAULT_TIMEFRAME };
  const chart = newPanel('chart', group);
  const tpo = newPanel('tpo', group);
  const values = newPanel('values', group);
  const watchlist = newPanel('watchlist', group);
  const flow = newPanel('flow', group);
  const signals = newPanel('signals', group);
  const alerts = newPanel('alerts', group);
  const liquidations = newPanel('liquidations', group);
  const links = {} as Record<LinkColor, LinkState>;
  for (const c of LINK_COLORS) links[c] = { market: DEFAULT_MARKET, timeframe: DEFAULT_TIMEFRAME };
  const doc: WorkspaceDoc = {
    v: 1,
    name: 'Default',
    savedAt: 0,
    root: {
      kind: 'split',
      id: uid('split'),
      dir: 'row',
      sizes: [0.8, 0.2],
      children: [
        {
          kind: 'split',
          id: uid('split'),
          dir: 'column',
          sizes: [0.7, 0.3],
          children: [tabsFor(chart), { kind: 'split', id: uid('split'), dir: 'row', sizes: [0.62, 0.38], children: [tabsFor(tpo), tabsFor(values)] }],
        },
        { kind: 'split', id: uid('split'), dir: 'column', sizes: [0.6, 0.4], children: [tabsFor(watchlist, flow, signals, alerts), tabsFor(liquidations)] },
      ],
    },
    panels: Object.fromEntries([chart, tpo, values, watchlist, flow, signals, alerts, liquidations].map((p) => [p.id, p])),
    links,
    theme: {},
    timeframes: [...FAVORITE_TIMEFRAMES],
    customTimeframes: [],
    sync: { symbol: false, interval: false, crosshair: false, time: false, zoom: false },
    ownTimeframes: true,
    studyDefaults: {},
    orderBoxes: [],
    desktops: [],
    desktopsAt: 0,
  };
  doc.desktops = [{ id: uid('desk'), name: '', savedAt: 0, root: doc.root, panels: doc.panels, theme: doc.theme }];
  return doc;
}

/**
 * A link group shares a market. A chart keeps its own timeframe, the Interval
 * switch alone putting every chart on one; a panel that reads a chart follows
 * the timeframe last set in its group.
 */
export const panelTimeframe = (links: Record<LinkColor, LinkState>, p: Panel): string => (p.link && p.type !== 'chart' ? links[p.link].timeframe : p.timeframe);

// ---------------------------------------------------------------- reading stored documents

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback: string): string => (typeof v === 'string' ? v : fallback);
const isLink = (v: unknown): v is LinkColor => LINK_COLORS.includes(v as LinkColor);

function readPanel(id: string, raw: unknown): Panel | null {
  if (!isObj(raw) || !PANEL_TYPES.includes(raw.type as PanelType)) return null;
  const p = newPanel(raw.type as PanelType, {
    link: isLink(raw.link) ? raw.link : null,
    market: isChartMarket(raw.market) ? raw.market : DEFAULT_MARKET,
    timeframe: isChartTimeframe(raw.timeframe) ? raw.timeframe : DEFAULT_TIMEFRAME,
  });
  p.id = id;
  if (typeof raw.icon === 'string' && /^[a-zA-Z]{1,20}$/.test(raw.icon)) p.icon = raw.icon;
  if (p.type === 'econ') p.scope = raw.scope === 'core' ? 'core' : 'all';
  if (p.type === 'chart') {
    p.studies = str(raw.studies, p.studies);
    p.hidden = str(raw.hidden, '');
    p.removed = str(raw.removed, '');
    p.studyStyles = readStyles(raw.studyStyles);
    p.log = raw.log === true;
    p.invert = raw.invert === true || undefined;
    p.axisLeft = raw.axisLeft === true || undefined;
    p.scaleAs = !p.log && (raw.scaleAs === 'percent' || raw.scaleAs === 'indexed') ? raw.scaleAs : undefined;
    p.barsOnly = raw.barsOnly === true || undefined;
    p.ratioLock = raw.ratioLock === true || undefined;
    p.legendShut = raw.legendShut === true;
    p.pctApart = raw.pctApart === true;
    p.paneShut = typeof raw.paneShut === 'string' && raw.paneShut.length < 200 ? raw.paneShut : undefined;
    p.paneMax = typeof raw.paneMax === 'string' && raw.paneMax.length < 40 ? raw.paneMax : undefined;
    p.line = raw.line === true;
    p.heat = raw.heat === true;
    // Every setting and every exchange of Aggregate: some 300 characters, with room.
    if (typeof raw.heatSettings === 'string' && raw.heatSettings.length <= 2_000) p.heatSettings = raw.heatSettings;
    p.paneWeights = str(raw.paneWeights, '');
    p.view = parseView(raw.view as string | undefined) ? (raw.view as string) : undefined;
    p.viewTpo = parseView(raw.viewTpo as string | undefined) ? (raw.viewTpo as string) : undefined;
    p.viewFootprint = parseView(raw.viewFootprint as string | undefined) ? (raw.viewFootprint as string) : undefined;
    // A TPO panel from before TPO was a chart style keeps its weekly split, as
    // does a chart saved while TPO was an on/off switch.
    if (raw.type === 'chart') p.tpo = TPO_SPLITS.some((t) => t.value === raw.tpo) ? (raw.tpo as string) : raw.tpo === true ? '1w' : '';
    if (raw.type === 'chart') {
      p.footprint = raw.footprint === true;
      if (FOOTPRINT_MODES.some((m) => m.value === raw.footprintMode)) p.footprintMode = raw.footprintMode as string;
      if (raw.footprintUnit === 'usd' || raw.footprintUnit === 'coins') p.footprintUnit = raw.footprintUnit;
      const ticks = Number(raw.footprintTicks);
      if (Number.isFinite(ticks) && ticks >= 0 && ticks <= 1_000) p.footprintTicks = Math.round(ticks);
      for (const extra of FOOTPRINT_EXTRAS) {
        const on = raw[extra.key];
        if (typeof on === 'boolean') p[extra.key] = on;
      }
      const row = Number(raw.footprintStatsRow);
      if (Number.isFinite(row) && row >= 10 && row <= 40) p.footprintStatsRow = row;
      const off = raw.footprintStatsOff;
      if (Array.isArray(off)) p.footprintStatsOff = FOOTPRINT_STATS.map((s) => s.key).filter((k) => off.includes(k));
      if (isObj(raw.backtest) && JSON.stringify(raw.backtest).length <= 64_000) p.backtest = raw.backtest;
    }
    else p.tpo = '1w';
    if (isObj(raw.tpoSettings)) {
      for (const [k, v] of Object.entries(raw.tpoSettings).slice(0, 80)) {
        // The custom sessions are a list; every other value is short.
        if (k.length <= 40 && typeof v === 'string' && v.length <= (k === 'sessions' ? 200 : 40)) p.tpoSettings[k] = v;
      }
    }
    if (typeof raw.tpoEdits === 'string' && raw.tpoEdits.length <= 4_000 && /^[0-9es=m;,-]*$/.test(raw.tpoEdits)) p.tpoEdits = raw.tpoEdits;
  } else if (p.type === 'watchlist') {
    if (Array.isArray(raw.markets)) p.markets = [...new Set(raw.markets.filter((m: unknown) => isChartMarket(m) || isSectionItem(m)))].slice(0, 200);
    p.cols = readCols(raw.cols);
    const names = new Set(p.markets.filter(isSection).map(sectionName));
    if (Array.isArray(raw.collapsed)) p.collapsed = raw.collapsed.filter((n: unknown): n is string => typeof n === 'string' && names.has(n));
    if (isObj(raw.flags)) {
      for (const [m, c] of Object.entries(raw.flags)) if (p.markets.includes(m) && typeof c === 'string' && FLAGS.includes(c)) p.flags[m] = c;
    }
  } else if (p.type === 'alerts') {
    if (raw.tab === 'log') p.tab = 'log';
    if (raw.sort === 'symbol' || raw.sort === 'state') p.sort = raw.sort;
  } else if (p.type === 'liquidations' || p.type === 'dom' || p.type === 'tape') {
    const n = Number(raw.minUsd);
    if (Number.isFinite(n) && n >= 0) p.minUsd = n;
    if (p.type !== 'liquidations' && raw.unit === 'coins') p.unit = 'coins';
    if (p.type === 'tape' && Array.isArray(raw.venues)) p.venues = raw.venues.filter((v: unknown) => VENUES.includes(v as Venue)).slice(0, 40);
    if (p.type === 'dom') {
      const ticks = Number(raw.ticks);
      if (Number.isInteger(ticks) && ticks >= 0 && ticks <= 100_000) p.ticks = ticks;
      p.hidden = str(raw.hidden, '').slice(0, 40);
      if (raw.columns) p.columns = str(raw.columns, '').slice(0, 90);
      p.solid = raw.solid === true;
      p.totals = raw.totals === true;
      for (const key of ['resetTrades', 'resetProfile'] as const) {
        const m = Number(raw[key]);
        if (Number.isInteger(m) && m > 0 && m <= 1440) p[key] = m;
      }
    }
  } else if (p.type === 'screener') {
    // Checked where they are used (lib/screener's pagePath): this is start-up code.
    p.sort = str(raw.sort, 'vol') as ScreenerSort;
    p.asc = raw.asc === true;
    p.abs = raw.abs === true;
    if (Array.isArray(raw.off)) p.off = raw.off;
    if (typeof raw.cat === 'string') p.cat = raw.cat;
  } else if (p.type === 'liqmap') {
    if (LIQMAP_WINDOWS.includes(raw.window as LiqMapWindow)) p.window = raw.window as LiqMapWindow;
    if (LIQMAP_SPANS.includes(raw.span as (typeof LIQMAP_SPANS)[number])) p.span = raw.span as number;
    const lev = Number(raw.lev);
    if (Number.isInteger(lev) && lev > 0 && lev < 64) p.lev = lev;
    if (Array.isArray(raw.off)) p.off = raw.off.filter((v: unknown): v is string => typeof v === 'string' && /^[a-z]{2,20}$/.test(v)).slice(0, 20);
    // Checked where they are used (panels/LiqHeat): this is start-up code.
    const { heat, top, focus } = raw as Partial<LiqMapPanelState>;
    Object.assign(p, { heat, top, focus });
  } else if (p.type === 'flow') {
    if (typeof raw.coin === 'string' && /^[A-Z0-9]{1,20}$/.test(raw.coin)) p.coin = raw.coin;
    if (Array.isArray(raw.order)) p.order = [...new Set(raw.order.filter((c: unknown): c is string => typeof c === 'string' && /^[A-Z0-9]{1,20}$/.test(c)))].slice(0, 20);
    const sort = raw.sort as { by?: unknown; dir?: unknown } | undefined;
    if (isObj(sort) && FLOW_SORT_KEYS.includes(sort.by as FlowSortKey) && (sort.dir === 1 || sort.dir === -1)) p.sort = { by: sort.by as FlowSortKey, dir: sort.dir };
  } else if (p.type === 'signals') {
    if (raw.side === 'bear' || raw.side === 'bull') p.side = raw.side;
    if (raw.view === 'record') p.view = 'record';
  } else if (p.type === 'values' && raw.basis === 'tpo') {
    p.basis = 'tpo';
  }
  return p;
}

const isDock = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => n >= 100 && n <= 9_999);

function readNode(raw: unknown, panels: Record<string, Panel>, placed: Set<string>): LayoutNode | null {
  if (!isObj(raw) || typeof raw.id !== 'string') return null;
  if (raw.kind === 'tabs') {
    const ids = Array.isArray(raw.panels) ? raw.panels.filter((p): p is string => typeof p === 'string' && p in panels && !placed.has(p)) : [];
    for (const id of ids) placed.add(id);
    if (ids.length === 0) return null;
    return { kind: 'tabs', id: raw.id, panels: ids, active: typeof raw.active === 'string' && ids.includes(raw.active) ? raw.active : ids[0]!, ...(isDock(raw.dock) ? { dock: raw.dock } : {}) };
  }
  if (raw.kind !== 'split' || !Array.isArray(raw.children)) return null;
  const rawSizes = Array.isArray(raw.sizes) ? raw.sizes : [];
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  raw.children.forEach((child, i) => {
    const node = readNode(child, panels, placed);
    if (!node) return;
    const size = Number(rawSizes[i]);
    children.push(node);
    sizes.push(Number.isFinite(size) && size > 0 ? size : 1);
  });
  return normalize({ kind: 'split', id: raw.id, dir: raw.dir === 'column' ? 'column' : 'row', sizes, children });
}

/** One layout: its panels, and the tree placing them; a panel no tree places, or another layout already took, is dropped. */
function readLayout(rawRoot: unknown, rawPanels: unknown, taken: Set<string>): { root: LayoutNode; panels: Record<string, Panel> } | null {
  if (!isObj(rawPanels)) return null;
  const panels: Record<string, Panel> = {};
  for (const [id, p] of Object.entries(rawPanels)) {
    const panel = taken.has(id) ? null : readPanel(id, p);
    if (panel) panels[id] = panel;
  }
  const placed = new Set<string>();
  const root = readNode(rawRoot, panels, placed);
  if (!root) return null;
  settle(root);
  for (const id of Object.keys(panels)) {
    if (placed.has(id)) taken.add(id);
    else delete panels[id];
  }
  return { root, panels };
}

function readTheme(raw: unknown): Record<string, string> {
  const theme: Record<string, string> = {};
  if (isObj(raw)) for (const [k, v] of Object.entries(raw)) if (typeof v === 'string' && v.length <= 40) theme[k] = v;
  return theme;
}

/**
 * The desktops stored, each read as a layout; a document from before them is
 * one desktop. The first's layout is the top-level one, whatever its entry holds.
 */
function readDesktops(raw: unknown, first: { root: LayoutNode; panels: Record<string, Panel>; theme: Record<string, string> }, savedAt: number): Desktop[] {
  const out: Desktop[] = [];
  const taken = new Set(Object.keys(first.panels));
  const ids = new Set<string>();
  if (Array.isArray(raw)) {
    for (const d of raw.slice(0, MAX_DESKTOPS)) {
      if (!isObj(d) || typeof d.id !== 'string' || !/^[a-z0-9-]{1,40}$/.test(d.id) || ids.has(d.id)) continue;
      const read = out.length === 0 ? first : readLayout(d.root, d.panels, taken);
      // A desktop saved before each had colours takes the workspace's.
      const layout = read && { ...read, theme: out.length === 0 ? first.theme : isObj(d.theme) ? readTheme(d.theme) : { ...first.theme } };
      if (!layout) continue;
      const at = Number(d.savedAt);
      ids.add(d.id);
      out.push({ id: d.id, name: str(d.name, '').slice(0, 24), savedAt: Number.isFinite(at) ? at : 0, ...layout });
    }
  }
  if (out.length === 0) out.push({ id: 'desk-1', name: '', savedAt, ...first });
  return out;
}

/** A stored document made safe to render, or null when it cannot be. */
export function validate(raw: unknown): WorkspaceDoc | null {
  if (!isObj(raw) || raw.v !== 1) return null;
  const top = readLayout(raw.root, raw.panels, new Set());
  if (!top) return null;
  const savedAt = Number(raw.savedAt);
  const theme = readTheme(raw.theme);
  const desktops = readDesktops(raw.desktops, { ...top, theme }, Number.isFinite(savedAt) ? savedAt : 0);
  // Stored, the first desktop is the top-level layout, which a page from before desktops reads.
  const { root, panels } = top;
  const links = {} as Record<LinkColor, LinkState>;
  for (const c of LINK_COLORS) {
    const l = isObj(raw.links) ? raw.links[c] : null;
    links[c] = {
      market: isObj(l) && isChartMarket(l.market) ? l.market : DEFAULT_MARKET,
      timeframe: isObj(l) && isChartTimeframe(l.timeframe) ? l.timeframe : DEFAULT_TIMEFRAME,
    };
  }
  // A linked chart showed its group's timeframe then: it stays on it, as its own from here on.
  if (raw.ownTimeframes !== true) for (const p of Object.values(panels)) if (p.type === 'chart' && p.link) p.timeframe = links[p.link].timeframe;
  // Kept in the list's own order; a layout from before favourites has the usual ones.
  const customTimeframes = Array.isArray(raw.customTimeframes) ? customTimeframesOf(raw.customTimeframes) : [];
  const timeframes = Array.isArray(raw.timeframes) ? allTimeframes(customTimeframes).filter((tf) => (raw.timeframes as unknown[]).includes(tf)) : [...FAVORITE_TIMEFRAMES];
  const on = (key: keyof SyncState): boolean => isObj(raw.sync) && raw.sync[key] === true;
  const sync = { symbol: on('symbol'), interval: on('interval'), crosshair: on('crosshair'), time: on('time'), zoom: on('zoom') };
  return { v: 1, name: str(raw.name, '').slice(0, 120) || 'Default', savedAt: Number.isFinite(savedAt) ? savedAt : 0, root, panels, links, theme, timeframes, customTimeframes, sync, ownTimeframes: true, studyDefaults: isObj(raw.studyDefaults) ? raw.studyDefaults : {}, orderBoxes: Array.isArray(raw.orderBoxes) ? raw.orderBoxes : [], desktops, desktopsAt: Number.isFinite(Number(raw.desktopsAt)) ? Number(raw.desktopsAt) : 0 };
}

// ---------------------------------------------------------------- the tree

/** Drop empty tab groups, collapse one-child splits, flatten same-direction ones. */
export function normalize(node: LayoutNode): LayoutNode | null {
  if (node.kind === 'tabs') {
    if (node.panels.length === 0) return null;
    if (!node.panels.includes(node.active)) node.active = node.panels[0]!;
    return node;
  }
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, i) => {
    const n = normalize(child);
    if (!n) return;
    const size = node.sizes[i] ?? 1;
    if (n.kind === 'split' && n.dir === node.dir) {
      const total = n.sizes.reduce((a, b) => a + b, 0) || 1;
      n.children.forEach((c, j) => {
        children.push(c);
        sizes.push((size * (n.sizes[j] ?? 1)) / total);
      });
    } else {
      children.push(n);
      sizes.push(size);
    }
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0]!;
  const total = sizes.reduce((a, b) => a + b, 0) || 1;
  node.children = children;
  node.sizes = sizes.map((s) => s / total);
  return node;
}

/** Whether nothing of a node shows in the layout: every group in it is in the dock. */
export const inDock = (node: LayoutNode): boolean => (node.kind === 'tabs' ? !!node.dock : node.children.every(inDock));

/** Each child's share of a split, those in the dock given none. */
export function shares(node: SplitNode, sizes: readonly number[] = node.sizes): number[] {
  const out = node.children.map((c, i) => (inDock(c) ? 0 : (sizes[i] ?? 1)));
  const total = out.reduce((a, b) => a + b, 0) || 1;
  return out.map((s) => s / total);
}

/** A layout always shows something: with every group in the dock, the first comes back out. */
function settle(root: LayoutNode): void {
  if (inDock(root)) delete firstTabs(root).dock;
}

export function findNode(node: LayoutNode, id: string): LayoutNode | null {
  if (node.id === id) return node;
  if (node.kind === 'split') {
    for (const child of node.children) {
      const hit = findNode(child, id);
      if (hit) return hit;
    }
  }
  return null;
}

export function findParent(node: LayoutNode, id: string): SplitNode | null {
  if (node.kind !== 'split') return null;
  for (const child of node.children) {
    if (child.id === id) return node;
    const hit = findParent(child, id);
    if (hit) return hit;
  }
  return null;
}

export function tabsOf(node: LayoutNode, panelId: string): TabsNode | null {
  if (node.kind === 'tabs') return node.panels.includes(panelId) ? node : null;
  for (const child of node.children) {
    const hit = tabsOf(child, panelId);
    if (hit) return hit;
  }
  return null;
}

/** The first group on show, or the first of all. */
export function firstTabs(node: LayoutNode): TabsNode {
  return node.kind === 'tabs' ? node : firstTabs(node.children.find((c) => !inDock(c)) ?? node.children[0]!);
}

function insert(doc: WorkspaceDoc, panelId: string, targetId: string | null, zone: DropZone, at?: number): void {
  const found = targetId ? findNode(doc.root, targetId) : null;
  const target = found?.kind === 'tabs' ? found : firstTabs(doc.root);
  if (zone === 'center') {
    target.panels.splice(at === undefined ? target.panels.length : Math.max(0, Math.min(at, target.panels.length)), 0, panelId);
    target.active = panelId;
    return;
  }
  const fresh: TabsNode = { kind: 'tabs', id: uid('tabs'), panels: [panelId], active: panelId };
  const dir = zone === 'left' || zone === 'right' ? 'row' : 'column';
  const before = zone === 'left' || zone === 'top';
  const parent = findParent(doc.root, target.id);
  if (parent && parent.dir === dir) {
    const i = parent.children.indexOf(target);
    const half = (parent.sizes[i] ?? 1) / 2;
    parent.sizes[i] = half;
    parent.children.splice(before ? i : i + 1, 0, fresh);
    parent.sizes.splice(before ? i : i + 1, 0, half);
    return;
  }
  const split: SplitNode = { kind: 'split', id: uid('split'), dir, sizes: [0.5, 0.5], children: before ? [fresh, target] : [target, fresh] };
  if (parent) parent.children[parent.children.indexOf(target)] = split;
  else doc.root = split;
}

export function addPanel(doc: WorkspaceDoc, panel: Panel, targetId: string | null, zone: DropZone): void {
  doc.panels[panel.id] = panel;
  insert(doc, panel.id, targetId, zone);
}

export function removePanel(doc: WorkspaceDoc, panelId: string): void {
  const tabs = tabsOf(doc.root, panelId);
  if (!tabs) return;
  tabs.panels = tabs.panels.filter((p) => p !== panelId);
  delete doc.panels[panelId];
  const root = normalize(doc.root);
  if (root) {
    settle(root);
    doc.root = root;
    return;
  }
  // The last panel went: an empty workspace has nothing to click, so start a chart.
  const chart = newPanel('chart');
  doc.panels[chart.id] = chart;
  doc.root = tabsFor(chart);
}

/** `at`: onto a tab strip, the place among its tabs — which reorders a group's own. */
export function movePanel(doc: WorkspaceDoc, panelId: string, targetId: string, zone: DropZone, at?: number): void {
  const source = tabsOf(doc.root, panelId);
  const target = findNode(doc.root, targetId);
  if (!source || target?.kind !== 'tabs') return;
  if (source === target && zone === 'center' && at !== undefined) {
    const from = source.panels.indexOf(panelId);
    source.panels.splice(from, 1);
    source.panels.splice(Math.min(at > from ? at - 1 : at, source.panels.length), 0, panelId);
    source.active = panelId;
    return;
  }
  if (source === target && (zone === 'center' || source.panels.length === 1)) {
    source.active = panelId;
    return;
  }
  source.panels = source.panels.filter((p) => p !== panelId);
  const root = normalize(doc.root);
  if (!root) return;
  doc.root = root;
  insert(doc, panelId, targetId, zone, at);
  settle(doc.root);
}

export function activate(doc: WorkspaceDoc, tabsId: string, panelId: string): void {
  const node = findNode(doc.root, tabsId);
  if (node?.kind === 'tabs' && node.panels.includes(panelId)) node.active = panelId;
}

export function setSizes(doc: WorkspaceDoc, splitId: string, sizes: number[]): void {
  const node = findNode(doc.root, splitId);
  if (node?.kind !== 'split' || sizes.length !== node.children.length) return;
  const total = sizes.reduce((a, b) => a + b, 0) || 1;
  node.sizes = sizes.map((s) => s / total);
}
