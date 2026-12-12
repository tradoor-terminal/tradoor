/**
 * One chart. The canvases belong to the engine worker; this component owns
 * the DOM around them — toolbar, drawing rail, legend, menus — and forwards
 * pointer input.
 */
import { batch, createEffect, createMemo, createSignal, For, type JSX, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { lazy } from '../lib/lazy';
import { pricePick, armedTool, chartControllers, chartView, setChartView, controllersChanged, covered, drawingsChanged, layersOpen, liveShapes, setLiveShapes, magnet, mobile, ready, setArmedTool, setControllersChanged, setDrawingsChanged, setLayersOpen, setMobileMenu, setOverlay, setShownPattern, setShownTrades, setStudyEditing, sharedRail, shownPattern, type ShownPattern, shownTrades, type ShownTrades, smoothZoom, studyEditing } from '../app/ui';
import { Brand } from '../components/Brand';
import { drawFavs, DrawingRail, favsOnChart, toolName, TOOLS } from './DrawingRail';
import { call, debugClient, heardAt, holdChart, lastPrice, releaseChart, send } from '../engine/client';
import type { ChartEvent, ChartStatus, DrawingPoint, Legend, LiveStatus, PointerKind, ReplayState, StudyMeta, TpoHover } from '../engine/protocol';
import type { BacktestState } from '../lib/backtest-state';
import { api, catalog, errorText, type AlertStyle, type ChartKind, type Drawing, type Product } from '../lib/api';
import type { DrawingPatch } from '../components/DrawingSettings';
import { defaultStyle, engineKind, rememberLook, visibleOn, type Style } from '../lib/drawing-style';
import { orderOf, painted, reorder, type OrderMove } from '../lib/drawing-order';
import { before, DrawingHistory, type DrawingChange, type DrawingRef, type Step } from '../lib/drawing-history';
import { demoRate, forceFlatRenderer } from '../lib/demo';
import { flowMarks, watchFlowMarks } from '../lib/flow-marks';
import type { Levels } from '../lib/footprint';
import type { Resume } from '../lib/fp-feed';
import { formulaRuns } from '../lib/formulas';
import { recordable, recordedMarkets, recordedNow, recorderSettings } from '../lib/fp-settings';
/** The recorder, the trade streams and the minute book: a chunk of its own, loaded when a chart needs one (lib/fp-kit). */
type FpKit = typeof import('../lib/fp-kit');
/** The kit once loaded: a chart shown again has it from its first run. */
let kitLoaded: FpKit | null = null;
import { FOOTPRINT_EXTRAS, FOOTPRINT_MODES } from '../workspace/model';
import { useDismiss } from '../lib/dismiss';
import { decimalsOf, formatPrice, marketPrice, MAX_PRICE_DECIMALS } from '../lib/format';
import type { LastPrice } from '../lib/last-price';
import { Icon, type IconName } from '../lib/icons';
import { readJson, readPref, writePref } from '../lib/prefs';
import { parseView, VIEW_FIELD, VIEW_KINDS, viewDefaultKey, type ViewKind } from '../lib/chart-view';
import { candleStyles, LEGEND, WATERMARK } from '../lib/theme';
/** Loaded once a watermark is turned on: most charts never need it. */
const Watermark = lazy(() => import('../components/Watermark'));
/** The price scale's right-click menu, loaded the first time it is opened. */
const ScaleMenu = lazy(() => import('../components/ScaleMenu'));
import { VenueTag } from '../lib/exchanges';
import { WatchlistToggle } from '../components/WatchlistToggle';
import { liquidationVenues } from '../lib/liquidation-venues';
import { formatAlertTime, formatClock, formatDateTime, formatFileTime, timeZone, zoneLabel } from '../lib/timezone';
import { dropOwner, numberOf, plotStyle, serializeStyles, splitList, withoutLayer } from '../lib/study-style';
import { NAKED_TIP, serializeTpo, TPO_PRESET_TIPS, TPO_PRESETS, tpoPreset, tpoValue, withTpoPreset, withTpoValue } from '../lib/tpo-settings';
import { isRatio, symbolOf, venueLabel } from '../lib/markets';
import { publishStudies } from '../lib/chart-studies';
import { alertState, createAlert, deleteAlert, digitsFor, editAlert, styleAlert, titleOf } from '../lib/alerts';
import { toast } from '../lib/toasts';
import { tfLabel, tfMs, tfName } from '../lib/timeframes';
import { tabsOf, TPO_SPLITS, tpoFits, type ChartPanelState } from '../workspace/model';
import { behindMaximized, doc, focusedPanelId, keptPaused, marketOf, maximized, onStopped, patchPanel, setPanelMarket, setPanelTimeframe, timeframeOf, toggleMaximized } from '../workspace/store';
import { tl, tlf, tlx } from '../lib/i18n';

// A desktop no longer kept paused: its charts, held off screen, are freed.
onStopped((ids) => {
  for (const id of ids) releaseChart(id, false);
});

// Drawing settings load when a drawing is first selected: nobody needs them to see a chart.
/** Steps a second a replay can play at. */
const REPLAY_SPEEDS = [0.5, 1, 2, 3, 5, 10];

/** The steps shorter than a chart's own bar, where its base bars are short enough. */
const REPLAY_STEPS = [
  { label: '1m', ms: 60_000 },
  { label: '5m', ms: 300_000 },
  { label: '15m', ms: 900_000 },
  { label: '1h', ms: 3_600_000 },
  { label: '4h', ms: 14_400_000 },
  { label: '1D', ms: 86_400_000 },
];
const LiveEntry = lazy(() => import('../trade/LiveEntry'));
const PhoneDesktops = lazy(() => import('../components/Desktops').then((m) => ({ default: m.PhoneDesktops })));
const DrawingSettings = lazy(() => import('../components/DrawingSettings').then((m) => ({ default: m.DrawingSettings })));
const StudySettings = lazy(() => import('../components/StudySettings').then((m) => ({ default: m.StudySettings })));
const AlertStyleSettings = lazy(() => import('../components/AlertStyleSettings').then((m) => ({ default: m.AlertStyleSettings })));
const ChartMark = lazy(() => import('../components/ChartMark').then((m) => ({ default: m.ChartMark })));
const ORDER_MOVES: [OrderMove, string][] = [
  ['front', 'Bring to front'],
  ['forward', 'Bring forward'],
  ['backward', 'Send backward'],
  ['back', 'Send to back'],
];
/** A drawing copied, on any chart: Ctrl+V or the chart's menu puts it on the chart in use. */
const [copied, setCopied] = createSignal<Pick<Drawing, 'kind' | 'points' | 'label' | 'style'> | null>(null);
const DrawingToolbar = lazy(() => import('../components/DrawingToolbar').then((m) => ({ default: m.DrawingToolbar })));
const LayersPanel = lazy(() => import('../components/LayersPanel').then((m) => ({ default: m.LayersPanel })));
const DrawingSheet = lazy(() => import('../components/DrawingSheet').then((m) => ({ default: m.DrawingSheet })));
const TimeframeMenu = lazy(() => import('../components/TimeframeMenu').then((m) => ({ default: m.TimeframeMenu })));
ready(DrawingSettings, StudySettings, TimeframeMenu);
/** The card over a flow mark: loaded the first time one is hovered. */
const FlowLens = lazy(() => import('../components/FlowLens'));
const FootprintLens = lazy(() => import('../components/FootprintLens').then((m) => ({ default: m.FootprintLens })));
const Heatmap = lazy(() => import('../components/Heatmap').then((m) => ({ default: m.Heatmap })));
const StrategyTester = lazy(() => import('../components/StrategyTester').then((m) => ({ default: m.StrategyTester })));


/** What each click is for, in order — on a position tool the order is the meaning. */
/** `?debug`: a line of what the engine holds, for a phone with no console to read. */
const DEBUG = new URLSearchParams(location.search).has('debug');

const TOOL_STEPS: Record<string, string> = {
  path: 'Path: click each turn, then Enter or double-click to finish · right-click or esc cancels',
  brush: 'Brush: drag across the chart to draw',
  trendline: 'Trendline: click the first point, then the second · right-click or esc cancels',
  horizontal: 'Level: click the price',
  ray: 'Horizontal ray: click where the level starts',
  vertical: 'Vertical line: click the time',
  cross: 'Crossline: click the point',
  trendray: 'Ray: click the first point, then one it runs through · right-click or esc cancels',
  infoline: 'Info line: click the first point, then the second · right-click or esc cancels',
  extended: 'Extended line: click two points on it · right-click or esc cancels',
  angle: 'Trend angle: click the first point, then the second · right-click or esc cancels',
  arrow: 'Arrow: click where it starts, then where it points · right-click or esc cancels',
  marker: 'Arrow marker: click where it starts, then where it points · right-click or esc cancels',
  markup: 'Arrow mark up: click under the bar',
  markdown: 'Arrow mark down: click over the bar',
  callout: 'Callout: click what it is about, then where the note goes · right-click or esc cancels',
  pricenote: 'Price note: click the price, then where its tag goes · right-click or esc cancels',
  pricelabel: 'Price label: click the price',
  pin: 'Pin: click where it goes',
  flag: 'Flag: click where it goes',
  fibext: 'Fib extension: click where the move starts, where it ends, then where to lay it off from · right-click or esc cancels',
  fibchannel: 'Fib channel: click both ends of one line, then how wide · right-click or esc cancels',
  fibtime: 'Fib time zone: click the start, then one span on · right-click or esc cancels',
  fibfan: 'Fib fan: click the start of the move, then its end · right-click or esc cancels',
  fibcircles: 'Fib circles: click the centre, then a point · right-click or esc cancels',
  gannbox: 'Gann box: click one corner, then the opposite one · right-click or esc cancels',
  gannfan: 'Gann fan: click the start, then the end of the 1×1 line · right-click or esc cancels',
  xabcd: 'XABCD pattern: click X, then A, B, C and D · right-click or esc cancels',
  cypher: 'Cypher pattern: click X, then A, B, C and D · right-click or esc cancels',
  headshoulders: 'Head and shoulders: click the start, left shoulder, trough, head, trough, right shoulder, then the end · right-click or esc cancels',
  abcd: 'ABCD pattern: click A, then B, C and D · right-click or esc cancels',
  tripattern: 'Triangle pattern: click A, then B, C and D · right-click or esc cancels',
  threedrives: 'Three drives pattern: click the start, then each drive and the pullback after it, seven points · right-click or esc cancels',
  elliott5: 'Elliott impulse wave: click the start, then the ends of waves 1 to 5 · right-click or esc cancels',
  elliott3: 'Elliott correction wave: click the start, then the ends of A, B and C · right-click or esc cancels',
  elliotttri: 'Elliott triangle wave: click the start, then the ends of A to E · right-click or esc cancels',
  elliottwxy: 'Elliott double combo wave: click the start, then the ends of W, X and Y · right-click or esc cancels',
  elliottwxyxz: 'Elliott triple combo wave: click the start, then the ends of W, X, Y, X and Z · right-click or esc cancels',
  cyclic: 'Cyclic lines: click the start, then one span on · right-click or esc cancels',
  timecycles: 'Time cycles: click where a cycle starts, then where it ends · right-click or esc cancels',
  sine: 'Sine line: click a crest, then the next trough · right-click or esc cancels',
  avwap: 'Anchored VWAP: click the bar it starts from',
  forecast: 'Forecast: click where it starts, then the target · right-click or esc cancels',
  barspattern: 'Bars pattern: click the first bar, the last, then where the copy goes · right-click or esc cancels',
  vprofile: 'Volume profile: click the first time, then the last · right-click or esc cancels',
  avprofile: 'Anchored volume profile: click the bar it starts from',
  signpost: 'Signpost: click where it stands',
  comment: 'Comment: click where it points',
  pricerange: 'Price range: click from, then to · right-click or esc cancels',
  daterange: 'Date range: click from, then to · right-click or esc cancels',
  regression: 'Regression trend: click the first time, then the last · right-click or esc cancels',
  flat: 'Flat top/bottom: click both ends of the trendline, then the level · right-click or esc cancels',
  disjoint: 'Disjoint channel: click both ends of the first line, then where the second starts · right-click or esc cancels',
  pitchfork: 'Pitchfork: click the pivot, then the two swings after it · right-click or esc cancels',
  schiff: 'Schiff pitchfork: click the pivot, then the two swings after it · right-click or esc cancels',
  mschiff: 'Modified Schiff pitchfork: click the pivot, then the two swings after it · right-click or esc cancels',
  rotrect: 'Rotated rectangle: click both ends of one side, then how far it reaches · right-click or esc cancels',
  disk: 'Circle: click the centre, then the edge · right-click or esc cancels',
  ellipse: 'Ellipse: click one corner of its box, then the opposite one · right-click or esc cancels',
  triangle: 'Triangle: click its three corners · right-click or esc cancels',
  arc: 'Arc: click both ends, then a point it passes through · right-click or esc cancels',
  curve: 'Curve: click both ends, then where it bends towards · right-click or esc cancels',
  dcurve: 'Double curve: click both ends, then its first bend and its second · right-click or esc cancels',
  highlighter: 'Highlighter: drag across the chart to mark it',
  rect: 'Zone: click one corner, then the opposite corner · right-click or esc cancels',
  fib: 'Fib: click the 100% end — where the move started — then the 0% end · right-click or esc cancels',
  text: 'Note: click where the note goes',
  measure: 'Measure: click from, then to · right-click or esc cancels',
  channel: 'Channel: click both ends of the first line, then where the parallel line runs · shift keeps it level · right-click or esc cancels',
  long: 'Long: click where the entry goes',
  short: 'Short: click where the entry goes',
};

/** A wheel delta this large is a mouse's notch, glided out when zoom is smooth; a trackpad's are smaller. */
const WHEEL_NOTCH = 40;
/** The share of a notch still to come that each frame takes: about a fifth of a second a notch. */
const WHEEL_GLIDE = 0.35;

/** The reader's default views, one for each kind of chart, set from the chart menu; each chart is told the one for what it draws. */
const [viewDefaults, setViewDefaults] = createSignal(Object.fromEntries(VIEW_KINDS.map((k) => [k, parseView(readPref(viewDefaultKey(k))) ? readPref(viewDefaultKey(k)) : null])) as Record<ViewKind, string | null>);
function keepViewDefault(kind: ViewKind, raw: string | null): void {
  writePref(viewDefaultKey(kind), raw ?? '');
  setViewDefaults((d) => ({ ...d, [kind]: raw }));
}
/** A finger's way with any tool but the brush: the crosshair pinned by a tap, moved by sliding, a tap for each point. */
const TOUCH_STEPS = 'Tap for the crosshair, slide anywhere to aim it, tap to place each point';

const LAYERS = [
  { id: 'ribbon', label: 'EMA 12/25 ribbon', candles: true },
  { id: 'volume', label: 'Volume', candles: true },
  { id: 'liquidations', label: 'Liquidations', candles: false },
];

/** How far a chart's toolbar can fold before it scrolls instead (styles.css, `.fold1` on). */
const TOOLBAR_FOLDS = 5;
const RANGES: { label: string; days: number | 'ytd' | null }[] = [
  { label: '1D', days: 1 },
  { label: '5D', days: 5 },
  { label: '1M', days: 30 },
  { label: '3M', days: 90 },
  { label: '6M', days: 180 },
  { label: 'YTD', days: 'ytd' },
  { label: '1Y', days: 365 },
  { label: 'All', days: null },
];

/** How long a finger stays put before it is a hold, and how far it may drift
 *  meanwhile — as far as the engine lets a press go before it pans. */
const HOLD_MS = 400;
const HOLD_SLOP = 12;

const LIVE: Record<LiveStatus, { label: string; tone: string; title: string }> = {
  off: { label: 'CLOSED BARS', tone: 'dim', title: 'The exchange streams no candle of this length; it is folded from shorter bars and refreshed every few minutes.' },
  connecting: { label: 'CONNECTING', tone: 'dim', title: 'Opening the exchange stream.' },
  live: { label: 'LIVE', tone: 'bull', title: 'Streaming from the exchange into the forming candle.' },
  stalled: { label: 'NO TICKS', tone: 'warn', title: 'Connected and subscribed, but the exchange has pushed nothing. Closed candles are unaffected.' },
  retrying: { label: 'RECONNECTING', tone: 'warn', title: 'The stream dropped; reconnecting. Bars that close meanwhile are fetched when it returns.' },
};

/** How far a press may wander and still pick a bar, rather than pan to another. */
const REPLAY_CLICK_SLOP = 5;
const REPLAY_BADGE = { label: 'REPLAY', tone: 'warn', title: 'A bar replay: this chart stands in the past, and every bar after its cursor is hidden.' };


/** A pattern's side in the colours the chart gives a short and a long. */
const PATTERN_COLOR = { bear: '#f23645', bull: '#089981' } as const;
const FOUR_HOURS = 4 * 3_600_000;

/**
 * A pattern from the Signal panel as drawings: the line through its first two
 * drives carried a little past the third, and each drive ringed and numbered.
 */
function patternParts(p: ShownPattern): { kind: string; points: DrawingPoint[]; label: string | null; style: Style }[] {
  const [first, second, third] = p.drives;
  if (!first || !second || !third) return [];
  const color = PATTERN_COLOR[p.side];
  const slope = (second.price - first.price) / (second.at - first.at);
  const end = third.at + Math.max(2, Math.round((third.at - first.at) * 0.12 / FOUR_HOURS)) * FOUR_HOURS;
  return [
    { kind: 'trendline', points: [{ time: first.at, price: first.price }, { time: end, price: first.price + slope * (end - first.at) }], label: null, style: { color: '#d1d4dc', width: 1.5 } },
    ...p.drives.map((d, i) => ({ kind: 'circle', points: [{ time: d.at, price: d.price }], label: String(i + 1), style: { color, width: 2, textColor: color, fill: `${color}26` } })),
    // The trade, from where it was entered: take-profits green, the stop red.
    ...(p.levels && p.enteredAt
      ? [...p.levels.tp.map((price, i) => ({ price, label: `TP${i + 1}`, color: '#089981' })), { price: p.levels.sl, label: 'SL', color: '#f23645' }].map((l) => ({
          kind: 'ray',
          points: [{ time: p.enteredAt!, price: l.price }],
          label: l.label,
          style: { color: l.color, width: 1, dash: 'dashed', textColor: l.color, priceLabels: true },
        }))
      : []),
    // The limit entry, across the two days it waits.
    ...(p.limit
      ? [{ kind: 'trendline', points: [{ time: p.limit.from, price: p.limit.price }, { time: p.limit.until, price: p.limit.price }], label: 'Limit', style: { color: '#ffc247', width: 1.5, textColor: '#ffc247', priceLabels: true } }]
      : []),
  ];
}

/**
 * The training view's chart: its markets alone, on one timeframe, candles
 * only, its drawings its own — and the account's positions laid over them,
 * shown but not picked up.
 */
export interface TrainingChart {
  /** In place of the symbol and timeframes: its own coins, and its one timeframe. */
  toolbar: JSX.Element;
  overlay: () => { kind: string; points: DrawingPoint[]; label: string | null; style: Style }[];
  /** What to say over the candle under the pointer (or a finger), if anything. */
  hover: (time: number) => JSX.Element | null;
}

/** When the reader last pointed, scrolled or typed: for a second after, a legend follows every frame. */
let touchedAt = 0;
for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown']) addEventListener(type, () => (touchedAt = Date.now()), { capture: true, passive: true });

/**
 * Of a phone's two charts (`paired`): `lower`, the second, under the first,
 * which alone carries the menu; `barless`, the one not in use, the single
 * bottom bar being the other's. The one in use has its ticker in the accent.
 */
export function ChartPanel(props: { panel: ChartPanelState; training?: TrainingChart; lower?: boolean; barless?: boolean; paired?: boolean }) {
  const id = props.panel.id;
  const market = () => marketOf(props.panel);
  const timeframe = () => timeframeOf(props.panel);
  /** The TPO period drawn now: chosen, and longer than the candles it stacks. */
  const split = () => (!props.training && props.panel.tpo && tpoFits(props.panel.tpo, timeframe()) ? props.panel.tpo : null);
  const tpoShown = () => split() !== null;
  /** Candles and TPO profiles keep separate drawings, and the training chart its own. */
  const chartKind = (): ChartKind => (props.training ? 'training' : tpoShown() ? 'tpo' : 'candles');

  const [legend, setLegend] = createSignal<Legend | null>(null);
  // Left alone, the legend follows the live bar four times a second: at ten, four charts' legends
  // kept a laptop's page busy on a wild day. Under the reader's hand it follows each frame.
  let [legendAt, legendNext, legendTimer] = [0, null as Legend | null, undefined as ReturnType<typeof setTimeout> | undefined];
  const showLegend = () => {
    clearTimeout(legendTimer);
    legendTimer = undefined;
    legendAt = Date.now();
    setLegend(legendNext);
  };
  const takeLegend = (value: Legend) => {
    legendNext = value;
    if (Date.now() - touchedAt < 1_000 || Date.now() - legendAt >= 250) showLegend();
    else legendTimer ??= setTimeout(showLegend, 250);
  };
  onCleanup(() => clearTimeout(legendTimer));
  const [studies, setStudies] = createSignal<StudyMeta[]>([]);
  /** On a touch screen, the pane whose buttons are open: each folds behind one, so its legend keeps the room. */
  const [toolsOpen, setToolsOpen] = createSignal<string | null>(null);
  const [status, setStatus] = createSignal<ChartStatus>({ loading: true, error: null, bars: 0, source: null, live: 'off', relayed: false, exhausted: false });
  const [cursor, setCursor] = createSignal('crosshair');
  // The tool armed is every chart's: picked on a rail, it draws on whichever chart is clicked next.
  const tool = armedTool;
  const setTool = setArmedTool;
  const [autoScale, setAutoScale] = createSignal(true);
  const [selected, setSelected] = createSignal<number | null>(null);
  const [drawings, setDrawings] = createSignal<Drawing[]>([]);
  const [offline, setOffline] = createSignal<string | null>(null);
  const [drawError, setDrawError] = createSignal<string | null>(null);
  /** The drawing whose settings dialog is open. */
  const [editing, setEditing] = createSignal<number | null>(null);
  /** The chart's menu, the TPO profile it was opened on, if any, and the bar with no footprint it may fill. */
  const [menu, setMenu] = createSignal<{ x: number; y: number; tpo?: TpoHover; fill?: number; axis?: boolean } | null>(null);
  /** The profile menu's prices, folded out. */
  const [tpoPrices, setTpoPrices] = createSignal(false);
  /** The alert a right-click landed on, and where its menu opens. */
  const [alertMenu, setAlertMenu] = createSignal<{ id: number; x: number; y: number } | null>(null);
  /** The alert whose line is being restyled, and the style shown meanwhile. */
  const [alertStyling, setAlertStyling] = createSignal<number | null>(null);
  const [alertDraft, setAlertDraft] = createSignal<{ id: number; style: AlertStyle } | null>(null);
  const [tfMenu, setTfMenu] = createSignal<number | null>(null);
  /** Under its button, or moved back inside the panel where it would run past the right edge — a phone's bar scrolls. */
  const fitMenu = (el: HTMLElement) =>
    queueMicrotask(() => {
      const room = (el.offsetParent as HTMLElement | null)?.clientWidth ?? 0;
      if (el.offsetLeft + el.offsetWidth > room - 4) el.style.left = `${Math.max(4, room - el.offsetWidth - 4)}px`;
    });
  /** The TPO quick access menu, open at this x in the toolbar. */
  const [tpoMenu, setTpoMenu] = createSignal<number | null>(null);
  useDismiss(tpoMenu, () => setTpoMenu(null));
  const [typeMenu, setTypeMenu] = createSignal<number | null>(null);
  useDismiss(typeMenu, () => setTypeMenu(null));
  /** A folded toolbar's footprint options, open at this x in it. */
  const [footprintMenu, setFootprintMenu] = createSignal<number | null>(null);
  useDismiss(footprintMenu, () => setFootprintMenu(null));
  useDismiss(menu, () => setMenu(null));
  useDismiss(alertMenu, () => setAlertMenu(null));
  /** The drawing a right-click landed on, and where its menu opens. */
  const [drawMenu, setDrawMenu] = createSignal<{ id: number; x: number; y: number } | null>(null);
  /** Its visual order's four moves, folded out. */
  const [orderOpen, setOrderOpen] = createSignal(false);
  useDismiss(drawMenu, () => setDrawMenu(null));
  useDismiss(tfMenu, () => setTfMenu(null));

  let box!: HTMLDivElement;
  let tpoButton!: HTMLButtonElement;
  let typeButton!: HTMLButtonElement;

  /** A bar replay, as the worker last said it stands. */
  const [replayState, setReplayState] = createSignal<ReplayState>({ at: null, ended: false, base: 0 });
  const replayAt = () => replayState().at;
  const replaying = createMemo(() => replayAt() !== null);
  /** The replay's bar of controls is up. */
  const [replayOpen, setReplayOpen] = createSignal(false);
  /** A line follows the pointer, and the next click starts the replay at its bar. */
  const [replayPicking, setReplayPicking] = createSignal(false);
  const [replayPlaying, setReplayPlaying] = createSignal(false);
  const [replaySpeed, setReplaySpeed] = createSignal(1);
  /** How far a step goes; 0 for one of the chart's own bars. */
  const [replayStepMs, setReplayStepMs] = createSignal(0);

  // The panel's canvases and engine slot outlive this mount: see holdChart.
  const chart = holdChart(id, {
    cursor: setCursor,
    legend: takeLegend,
    studies: setStudies,
    status: setStatus,
    event: (e) => onEvent(e),
    replay: (value) => {
      setReplayState(value);
      // Mounted afresh on a chart still in one: its controls come back with it.
      if (value.at !== null) setReplayOpen(true);
      if (value.ended) setReplayPlaying(false);
    },
    bars: (value) => untrack(run)?.setBars(value),
  });
  const sid = chart.id;
  // Offered outside the chart too: the alert form's rule lines.
  createEffect(() => publishStudies(id, studies()));
  const price = () => {
    const p = lastPrice(id);
    return p && p.market === market() ? p : null;
  };

  // ---------------------------------------------------------------- flow
  // Minutes whose taker flow ran hard, marked on the candles. They are the Flow
  // study's: without it nothing is asked for and nothing is drawn. The server
  // keeps two days; which minutes count is the size set in the flow panel.
  const flowOn = () => !isRatio(market()) && splitList(props.panel.studies).some((s) => s.split(':')[0] === 'flow');
  createEffect(() => {
    if (flowOn()) onCleanup(watchFlowMarks(market()));
  });
  createEffect(() => {
    const list = flowOn() ? flowMarks(market()) : [];
    const at = replayAt();
    send({ t: 'flow', id: sid, marks: list.filter((m) => at === null || m.at < at).map((m) => ({ at: m.at, price: m.price, usd: m.deltaUsd })) });
  });
  /** The row under the pointer, with the numbers that made it. */
  const hoveredCell = () => {
    const c = legend()?.footprint;
    return c ? { at: c.time, price: c.price, step: c.step, buy: c.buy, sell: c.sell, x: c.x, y: c.y } : null;
  };

  const hoveredFlow = () => {
    const at = legend()?.flow;
    const mark = at && flowMarks(market())[at.index];
    return mark ? { mark, x: at.x, y: at.y } : null;
  };

  // ---------------------------------------------------------------- footprint
  // Volume by price, in place of the candles. The server records nine markets
  // at a minute apiece; a chart of longer bars adds those minutes together.
  // A chart shown again starts from the list already in, or for a moment it is
  // no footprint chart and drops the cells it kept while parked.
  const [recorded, setRecorded] = createSignal<Map<string, number>>(recordedNow() ?? new Map());
  /** Whether the server's list is in: until it is, no market can be told for the browser to record. */
  const [recordedRead, setRecordedRead] = createSignal(recordedNow() !== null);
  void recordedMarkets().then((m) => {
    setRecorded(m);
    setRecordedRead(true);
  });
  /** The recorder, trade streams and minute book, once this chart has needed them. */
  const [kit, setKit] = createSignal<FpKit | null>(kitLoaded);
  /** The footprint comes from this browser's own recordings, not the server's. */
  const browserFootprint = () => !recorded().has(market()) && recorderSettings().on && recordable(market());
  /** Whether this market's footprint can be asked for at all. */
  // Footprints are kept by the minute: a seconds bar has none of its own.
  const footprintable = () => tfMs(timeframe()) >= 60_000 && (recorded().has(market()) || browserFootprint());
  // Every chart's market recorded here while it is open, so its footprint is there when asked for.
  createEffect(() => {
    const k = kit();
    if (props.training || !k) return;
    onCleanup(k.want(market()));
  });
  const footprintOn = () => !props.training && props.panel.footprint === true && footprintable() && !tpoShown();
  /** The order book heatmap: under candles or a line, where the venue has a book. */
  /** The heatmap's settings, open under its button. */
  const [heatMenu, setHeatMenu] = createSignal(false);
  const heatOn = () => props.panel.heat === true && !props.training && !tpoShown() && !footprintOn() && !isRatio(market()) && !forceFlatRenderer();
  const lineOn = () => props.panel.line === true && !tpoShown() && !footprintOn();
  /** What the chart draws its bars as. TPO is one type: its period is picked in its quick settings. */
  const chartType = () => (tpoShown() ? 'tpo' : footprintOn() ? 'footprint' : lineOn() ? 'line' : 'candles');
  const fittingSplits = () => TPO_SPLITS.filter((s) => tpoFits(s.value, timeframe()));
  const chartTypes = (): { value: string; label: string; icon: IconName }[] => [
    { value: 'candles', label: 'Candles', icon: 'candles' },
    { value: 'line', label: 'Line', icon: 'linechart' },
    ...(footprintable() ? [{ value: 'footprint', label: 'Footprint', icon: 'footprint' as const }] : []),
    ...(fittingSplits().length > 0 ? [{ value: 'tpo', label: 'TPO', icon: 'tpo' as const }] : []),
  ];
  /** TPO in the period last picked, in this browser, where this timeframe can stack it; Daily to begin with. */
  const setChartType = (type: string) => {
    const fits = fittingSplits();
    const tpo = type === 'tpo' ? (fits.find((s) => s.value === readPref('tpoSplit')) ?? fits.find((s) => s.value === '1d') ?? fits[0])?.value ?? '' : '';
    patchPanel(id, { tpo, footprint: type === 'footprint', line: type === 'line' });
    setTypeMenu(null);
  };
  const setTpoSplit = (value: string) => {
    writePref('tpoSplit', value);
    patchPanel(id, { tpo: value });
  };
  /** The footprint is being fetched or read, and nothing of it is on the chart yet. */
  const [fpLoading, setFpLoading] = createSignal(false);
  /** A replay stands where there is no footprint at all. */
  const [fpNone, setFpNone] = createSignal(false);
  /** The oldest bar this browser's recordings reach, once read. */
  const [fpSince, setFpSince] = createSignal<number | null>(chart.footprint?.since ?? null);
  /**
   * What the footprint is doing, said in the legend, and how far along a thin
   * line over the chart shows: a share done, `busy` while there is no telling, or none.
   */
  const fpNote = (): { text: string; tip: string; progress: number | 'busy' | null; warn?: true } | null => {
    if (!footprintOn() && !tpoFlow()) return null;
    if (replaying() && fpNone() && !fpLoading()) return { text: 'no footprint this far back', tip: 'The server keeps footprint minutes for a month, and hours for good only where they were archived. These bars replay as candles.', progress: null };
    const venue = venueLabel(market());
    const byHand = hand()?.note(market());
    if (byHand) return byHand;
    if (!browserFootprint()) return fpLoading() ? { text: 'loading footprint…', tip: "The server's recorded footprint for these bars", progress: 'busy' } : null;
    const status = kit()?.recordStatus(market());
    const filling = status?.filling;
    if (filling) {
      return {
        text: filling.done > 0 ? tlf('filling from Binance · back to {0}', formatClock(filling.back).slice(0, 5)) : 'filling from Binance…',
        tip: "The last day's hours no tab had this market open, from Binance's trade history: the newest first, paced to keep within its limits, as far as its calls reach",
        // Done when the day is in, or the calls are spent: whichever comes first.
        progress: Math.max(filling.done / filling.of, filling.calls),
      };
    }
    if (fpLoading()) return { text: 'reading footprint…', tip: 'What this browser recorded, from its own storage', progress: 'busy' };
    if (!status?.live) return { text: tlf('footprint: connecting to {0}…', venue), tip: 'Trades come from the exchange itself, the same socket as the DOM and tape', progress: 'busy' };
    // Binance kept its history from this network: said, or the bars it would fill look like a footprint gone wrong.
    const stopped = status.stopped;
    if (stopped) {
      const why = { refused: 'Binance refuses its trade history to this network (a VPN?) · trying again at {0}', throttled: 'Binance is limiting calls from this network (a VPN?) · trying again at {0}', unreachable: 'Binance does not answer this network (a VPN?) · trying again at {0}' }[stopped.why];
      return {
        text: tlf(why, formatClock(stopped.retry).slice(0, 5)),
        tip: 'Bars this browser did not record come from Binance\'s trade history, and none came: a VPN, a firewall or a region Binance does not serve keeps it away. Those bars stay candles until a call gets through.',
        progress: null,
        warn: true,
      };
    }
    const since = fpSince();
    if (since === null) return { text: 'footprint: recording, the first cells come with the next trades', tip: 'Recorded in this browser from now on', progress: null };
    const at = Date.now() - since < 86_400_000 ? formatClock(since).slice(0, 5) : formatDateTime(since).slice(0, 16);
    const fills = /^Binance/.test(venue);
    return {
      text: fills ? tlf('footprint from this browser, since {0}', at) : tlf('footprint since {0} · {1} keeps no trade history for earlier bars', at, venue),
      tip: `${tlf('Recorded in this browser while tradoor is open, kept {0} days: a bar with no cells is from before, or when it was closed.', recorderSettings().days)}${fills ? ` ${tl("Binance's history fills the last day's gaps.")}` : ''} ${tl('Settings, General.')}`,
      progress: null,
    };
  };
  /** What the history fill (lib/history-fill) is doing for this chart's market, said by it, when it is this chart's. */
  const [fill, setFill] = createSignal<{ market: string; text: string; tip: string; warn?: true } | null>(null);
  createEffect(() => {
    const m = market();
    const tf = timeframe();
    if (focusedPanelId() !== id && focusedPanelId() !== null) return;
    void import('../lib/history-fill').then((f) => f.follow(m, tf, setFill), () => undefined);
  });
  const fillNote = () => (fill()?.market === market() ? fill() : null);
  /** The line's share, held in an object: none done yet is still a line to show. */
  const fpProgress = () => {
    const share = fpNote()?.progress;
    return share === null || share === undefined ? null : { share };
  };
  /** A TPO chart's volume profiles split by who took the volume: the footprint's trades, where they are recorded. */
  const tpoFlow = () => tpoShown() && footprintable() && tpoValue(props.panel.tpoSettings, 'vp') === '1' && tpoValue(props.panel.tpoSettings, 'vpMode') !== 'total';
  // The kit loaded the first time this chart shows a footprint, splits a profile by side, or
  // records a market the server does not: a layout of the server's markets never loads it.
  createEffect(() => {
    const needed = !props.training && (props.panel.footprint === true || tpoFlow() || (recordedRead() && browserFootprint()));
    if (needed && !kit()) void import('../lib/fp-kit').then((k) => setKit((kitLoaded = k)), () => undefined);
  });
  // Kept with the chart while it is parked: shown again, the worker's cells stay up.
  const fpKept = (chart.footprint ??= { drawn: '', bars: [], since: null });
  /** The bars and settings the footprint on the chart is of. */
  let fpDrawn = fpKept.drawn;
  /** The footprint's bars on the chart now, oldest first: a right-click looks its bar up in them. */
  let fpBars = fpKept.bars as readonly Levels[];
  /** The footprint feed's loader of bars before the oldest held, while one is running that can. */
  let fpOlder: ((before: number) => void) | null = null;
  /** Bars filled by hand from a right-click on one with no cells (lib/fp-hand). */
  const hand = createMemo(() => kit()?.handFills());
  /** The bar a right-click may offer to fill: under the pointer, with nothing of its footprint, or only part. */
  const fillable = (): number | undefined => {
    const at = legend();
    if (!footprintOn() || replaying() || fpLoading() || !at || at.index === null || at.time > Date.now()) return undefined;
    return hand()?.offers(market(), at.time, fpBars) ? at.time : undefined;
  };
  createEffect(() => {
    const flow = tpoFlow();
    if (!footprintOn() && !flow) {
      send({ t: 'footprint', id: sid, flat: new Float64Array(), grid: 0, fitted: true });
      setFpLoading(false);
      fpDrawn = fpKept.drawn = '';
      return;
    }
    // Shown as loading until the kit is in; this runs again then.
    const k = kit();
    if (!k) {
      setFpLoading(true);
      return;
    }
    fpDrawn = fpKept.drawn = k.feedFootprint(k, {
      sid,
      market: market(),
      barMs: tfMs(timeframe()),
      settings: flow ? { ticks: 0, unit: 'coins' } : { ticks: props.panel.footprintTicks, unit: props.panel.footprintUnit === 'usd' ? 'usd' : 'coins' },
      flow,
      drawn: fpDrawn,
      replaying,
      replayAt,
      browser: browserFootprint,
      recorded,
      setBars: (bars) => (fpBars = fpKept.bars = bars),
      setLoading: setFpLoading,
      setSince: (at) => setFpSince((fpKept.since = at)),
      resume: (fpKept.resume as Resume | undefined) ?? null,
      keep: (r) => (fpKept.resume = r),
      onOlder: (load) => {
        fpOlder = load;
        onCleanup(() => {
          if (fpOlder === load) fpOlder = null;
        });
      },
      setNone: setFpNone,
    });
  });

  // ---------------------------------------------------------------- replay
  // Each step is asked for once the last has come back: a chart too slow for
  // the speed set falls behind it rather than queueing steps up.
  createEffect(() => {
    replayState();
    if (!replayPlaying() || !replaying()) return;
    const timer = setTimeout(() => send({ t: 'replayStep', id: sid, ms: replayStepMs() }), 1_000 / replaySpeed());
    onCleanup(() => clearTimeout(timer));
  });
  /** The steps shorter than the chart's bar that its base bars can show. */
  const replaySteps = () => {
    const base = replayState().base;
    const bar = tfMs(timeframe());
    return REPLAY_STEPS.filter((s) => base > 0 && s.ms >= base && s.ms < bar && s.ms % base === 0);
  };
  createEffect(() => {
    if (replayStepMs() !== 0 && !replaySteps().some((s) => s.ms === replayStepMs())) setReplayStepMs(0);
  });
  /** Where a replay stood when its bar was picked again: esc goes back there. */
  let replayWas: number | null = null;
  const pickReplayBar = () => {
    setTool('');
    setReplayPlaying(false);
    setReplayOpen(true);
    if (replayPicking()) return;
    replayWas = replayAt();
    // Every bar back on the chart, scrolled where it was, to pick from.
    if (replayWas !== null) send({ t: 'replayAt', id: sid, at: null, keepView: true });
    setReplayPicking(true);
  };
  const replayFrom = (x: number) => {
    setReplayPicking(false);
    replayWas = null;
    send({ t: 'replayPick', id: sid, x });
  };
  const cancelReplayPick = () => {
    setReplayPicking(false);
    if (replayWas !== null) send({ t: 'replayAt', id: sid, at: replayWas, keepView: true });
    else if (!replaying()) setReplayOpen(false);
    replayWas = null;
  };
  /** To the bars forming now; the controls stay for another go, unless `close`. */
  const replayToRealTime = (close: boolean) => {
    setReplayPlaying(false);
    setReplayPicking(false);
    if (replaying() || replayWas !== null) send({ t: 'replayAt', id: sid, at: null });
    replayWas = null;
    if (close) setReplayOpen(false);
  };
  /** Where the press that may pick a bar began: moved on from there, it was a pan. */
  let replayPress: { x: number; y: number } | null = null;

  // ---------------------------------------------------------------- alerts
  // The market's active alerts, drawn by the engine as levels. The style is
  // copied out: an alert's own is a store proxy, which a worker cannot be sent.
  createEffect(() => {
    const draft = alertDraft();
    const list = alertState.alerts
      .filter((a) => a.active && a.condition !== 'rule' && a.condition !== 'script' && a.market === market())
      .map((a) => ({ id: a.id, price: a.price, style: { ...(draft?.id === a.id ? draft.style : a.style) } }));
    send({ t: 'alerts', id: sid, list });
  });
  // The add-alert button and an alert's label stay while the pointer is on
  // them, though the chart below has lost it by then.
  const [overClock, setOverClock] = createSignal<{ y: number; price: number } | null>(null);
  const [overAlert, setOverAlert] = createSignal<{ id: number; y: number } | null>(null);
  const axisX = () => legend()?.axisX ?? 0;
  /** The plot's edges on the page: the price scale on its right, or on its left. */
  const plotLeft = () => (props.panel.axisLeft && axisX() > 0 ? (box?.clientWidth ?? 0) - axisX() : 0);
  const plotRight = () => plotLeft() + axisX();
  // Not over an alert's line: its own label is there, with its own delete.
  // A ratio is no market an alert can watch: no clock on its axis.
  const clock = () => (isRatio(market()) || replayPicking() ? null : (overClock() ?? (tool() === '' && !legend()?.alert && !overAlert() ? (legend()?.cursor ?? null) : null)));
  /** The order system's entry line under the pointer, or under the TP / SL buttons the pointer is on. */
  const [overEntry, setOverEntry] = createSignal<{ id: number; y: number } | null>(null);
  const hoveredEntry = () => {
    const h = overEntry() ?? legend()?.live ?? null;
    const s = h && (liveShapes()[market()] ?? [])[-2_000_000 - h.id]?.style;
    return h && s?.live === 'entry' ? h : null;
  };
  /** A TP or SL dragged out of the entry line: where it is, and the price there. */
  const [exitDrag, setExitDrag] = createSignal<{ side: 'tp' | 'sl'; y: number; text: string } | null>(null);
  const dragging = () => exitDrag() !== null;
  const startExitDrag = (e: PointerEvent, side: 'tp' | 'sl', h: { id: number; y: number }) => {
    e.preventDefault();
    e.stopPropagation();
    const style = (liveShapes()[market()] ?? [])[-2_000_000 - h.id]?.style;
    const top = box.getBoundingClientRect().top;
    if (style) void import('../trade/live-drag').then((m) => m.dragExit({ side, from: h.y, style, top, priceAt: (y) => call('priceAt', { id: sid, y }), show: setExitDrag, done: () => setOverEntry(null) }));
  };
  const hoveredAlert = () => {
    const h = overAlert() ?? legend()?.alert ?? null;
    const a = h && alertState.alerts.find((x) => x.id === h.id && x.active);
    return a && h ? { alert: a, y: h.y } : null;
  };
  const addAlertAt = (level: number) => {
    const digits = digitsFor(market(), level);
    const rounded = Number(level.toFixed(digits));
    // The price it was set from says which way it is reached.
    createAlert(market(), 'crossing', rounded, null, price()?.price).then(
      (a) => toast({ tone: 'info', title: 'Alert created', body: titleOf(a) }, 4_000),
      (err) => toast({ tone: 'warn', title: 'Alert not created', body: errorText(err) }),
    );
  };

  const local = (e: MouseEvent) => {
    const r = box.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const [pointerX, setPointerX] = createSignal(0);
  const [fingered, setFingered] = createSignal(false);
  /** A held finger, where it is: the engine reports its crosshair only once the finger lifts. */
  const [holding, setHolding] = createSignal<{ x: number; y: number } | null>(null);
  /** A finger's crosshair, for the heatmap's lens: under the held finger, else where the chart left it. */
  const fingerCursor = () => {
    if (!fingered()) return null;
    const c = holding() ?? legend()?.cursor;
    return c ? { x: holding()?.x ?? pointerX(), y: c.y } : null;
  };
  const pointer = (kind: PointerKind, e: MouseEvent) => {
    const p = local(e);
    const touch = 'pointerType' in e && (e as PointerEvent).pointerType === 'touch';
    send({ t: 'pointer', id: sid, kind, x: p.x, y: p.y, button: e.button, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, touch });
  };

  // ---- hold: one finger kept still is the crosshair.
  // A press pans a phone's chart, so the crosshair cannot be what a press
  // gives; the engine is told when a finger has stayed put, and decides what
  // a hold means where it is (the crosshair, an alert taken, a tool aiming).
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdFrom: { x: number; y: number } | null = null;
  /** The finger lifted was a hold: its crosshair stays to be read, so the
   *  pointerleave that follows a lifted finger is not passed on. */
  let keepCrosshair = false;
  /** The last press was a finger's: the long press that would open the
   *  browser's menu is a hold here instead. */
  let fingerLast = false;
  const dropHold = () => {
    clearTimeout(holdTimer);
    holdTimer = undefined;
    holdFrom = null;
  };

  // ---- pinch: two fingers zoom time about the point between them, and carry
  // the chart along with that point. The engine hears it in the wheel's own
  // language — it knows nothing of fingers, and a pinch is a zoom with a
  // middle. `exp(-dy * 0.002)` is the factor a wheel zooms by, so a spread
  // that grew by `scale` is the `dy` that would have done the same.
  const fingers = new Map<number, { x: number; y: number }>();
  /** The spread and middle as last seen, while two fingers are down. */
  let pinch: { spread: number; x: number } | null = null;
  /** Fingers left over from a pinch: they lift before one of them pans again. */
  let spent = false;
  const between = () => {
    const [a, b] = [...fingers.values()];
    return a && b ? { spread: Math.hypot(a.x - b.x, a.y - b.y), x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null;
  };

  // The training chart's card over a marked candle: made again when the pointer
  // reaches another candle, not with each frame's legend.
  const hoverTime = createMemo(() => (props.training && legend()?.cursor ? legend()!.time : null));
  const trainingCard = createMemo(() => {
    const t = hoverTime();
    return t === null ? null : props.training!.hover(t);
  });
  // Under the journal or training, or behind a maximized chart, a workspace chart keeps its market live and draws nothing until it is seen again.
  const paused = createMemo(() => !props.training && (covered() || behindMaximized(id)));
  createEffect(on(paused, (p) => chart.created && send({ t: 'visible', id: sid, value: !p }), { defer: true }));
  onMount(() => {
    box.prepend(chart.gl, chart.text, chart.feed);
    const rect = box.getBoundingClientRect();
    if (chart.created) {
      send({ t: 'visible', id: sid, value: !paused() });
      send({ t: 'resize', id: sid, width: rect.width, height: rect.height, dpr: devicePixelRatio });
    } else {
      try {
        const gl = chart.gl.transferControlToOffscreen();
        const text = chart.text.transferControlToOffscreen();
        const feed = chart.feed.transferControlToOffscreen();
        send({ t: 'create', id: sid, gl, text, feed, width: rect.width, height: rect.height, dpr: devicePixelRatio, flat: forceFlatRenderer() }, [gl, text, feed]);
        chart.created = true;
        if (paused()) send({ t: 'visible', id: sid, value: false });
      } catch (e) {
        setStatus((s) => ({ ...s, loading: false, error: tlf('this browser cannot draw off the main thread ({0})', errorText(e)) }));
      }
    }
    const observer = new ResizeObserver(() => {
      const r = box.getBoundingClientRect();
      send({ t: 'resize', id: sid, width: r.width, height: r.height, dpr: devicePixelRatio });
    });
    observer.observe(box);
    /**
     * With Smooth zoom (Settings, General), a mouse wheel's notch is glided out over
     * a few frames: each takes a share of what is left, so it eases out and adds up
     * to the notch. A trackpad's small deltas go straight through either way.
     */
    const glide = { x: 0, y: 0, dx: 0, dy: 0, all: false, frame: 0 };
    const glideStep = () => {
      const take = (v: number) => (Math.abs(v) < 1 ? v : v * WHEEL_GLIDE);
      const [dx, dy] = [take(glide.dx), take(glide.dy)];
      glide.dx -= dx;
      glide.dy -= dy;
      send({ t: 'wheel', id: sid, x: glide.x, y: glide.y, dx, dy, all: glide.all });
      glide.frame = glide.dx !== 0 || glide.dy !== 0 ? requestAnimationFrame(glideStep) : 0;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = local(e);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.clientHeight : 1;
      const [dx, dy] = [e.deltaX * unit, e.deltaY * unit];
      // Alt: every chart takes this one's zoom.
      const all = e.altKey;
      if (!smoothZoom() || (Math.abs(dx) < WHEEL_NOTCH && Math.abs(dy) < WHEEL_NOTCH && glide.frame === 0)) {
        send({ t: 'wheel', id: sid, x: p.x, y: p.y, dx, dy, all });
        return;
      }
      Object.assign(glide, { x: p.x, y: p.y, dx: glide.dx + dx, dy: glide.dy + dy, all });
      if (glide.frame === 0) glide.frame = requestAnimationFrame(glideStep);
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    // `?liqdemo=30` invents thirty liquidations a minute, for judging the feed.
    if (demoRate() > 0) send({ t: 'demoLiquidations', id: sid, perMinute: demoRate() });
    chartControllers.set(id, {
      key: (key) => {
        if (key === 'Escape' && replayPicking()) {
          cancelReplayPick();
          return Promise.resolve(true);
        }
        return call('key', { id: sid, key });
      },
      tool: (kind) => {
        if (offline() === null) setTool(tool() === kind ? '' : kind);
      },
      resetView: () => send({ t: 'resetView', id: sid }),
      showRange: (days) => send({ t: 'range', id: sid, days }),
      undo,
      redo,
      capture,
      offline,
      canUndo: () => (moved(), history.canUndo),
      canRedo: () => (moved(), history.canRedo),
      selected,
      deleteSelected: () => {
        const s = selected();
        if (s !== null) void deleteDrawing(s);
      },
      drawingCount: () => drawings().length,
      clearDrawings: () => void clearDrawings(),
      clearedCount: () => cleared().length,
      restoreCleared: () => void restoreCleared(),
      id,
      drawings,
      selectDrawing: setSelected,
      restyleDrawing: (drawingId, patch) => {
        const d = drawings().find((x) => x.id === drawingId);
        if (d) void changeDrawing(drawingId, { style: { ...d.style, ...patch } });
      },
      cloneDrawing: (drawingId) => {
        const d = drawings().find((x) => x.id === drawingId);
        if (d) void saveDrawing({ kind: d.kind, points: d.points, label: d.label, style: d.style, timeframe: d.timeframe });
      },
      removeDrawing: (drawingId) => void deleteDrawing(drawingId),
      copySelected: () => {
        const d = selectedDrawing();
        if (d) copyDrawing(d);
        return d !== null;
      },
      paste: () => {
        if (!copied() || offline() !== null) return false;
        pasteDrawing();
        return true;
      },
    });
    setControllersChanged((n) => n + 1);
    onCleanup(() => {
      observer.disconnect();
      box.removeEventListener('wheel', onWheel);
      cancelAnimationFrame(glide.frame);
      chartControllers.delete(id);
      setControllersChanged((n) => n + 1);
      // A tab switched away, or a desktop left lately, keeps its chart; a closed panel frees it.
      releaseChart(id, id in doc.panels || keptPaused(id));
    });
  });

  // The candles are the TPO brackets. A weekly split of 15-minute brackets is
  // 672 a profile, so a TPO chart opens with enough for a run of profiles.
  let marketSends = 0;
  const sendMarket = (force?: boolean) => {
    marketSends += 1;
    const s = split();
    const perProfile = s ? Math.round(tfMs(s) / tfMs(timeframe())) : 0;
    send({ t: 'market', id: sid, market: market(), timeframe: timeframe(), bars: s ? Math.min(Math.max(perProfile * 8, 1_500), 6_000) : undefined, force });
  };
  createEffect(() => sendMarket());
  // A load that failed, or ended with no bars at all, is offered again here rather than by reloading the page.
  const stuck = () => {
    const st = status();
    return !st.loading && st.market === market() && st.timeframe === timeframe() && (!!st.error || st.bars === 0);
  };
  // Should that run be lost — an error anywhere in the same update ends the
  // rest of it — the chart would keep the last market's bars under this one's
  // name, as an iPhone showed. The engine says which market it holds: a chart
  // that does not follow is told again.
  const follow = setInterval(() => {
    const s = status();
    if (s.market && !s.loading && (s.market !== market() || s.timeframe !== timeframe())) untrack(sendMarket);
  }, 2_000);
  onCleanup(() => clearInterval(follow));
  const [tick, setTick] = createSignal(0);
  const [ping, setPing] = createSignal('ping…');
  if (DEBUG) {
    const timer = setInterval(() => setTick((n) => n + 1), 1_000);
    // Whether the worker hears this page at all: an answer, or none within a second and a half.
    const pinger = setInterval(() => {
      let answered = false;
      const sentAt = Date.now();
      call('ping', { id: sid }).then(
        (r) => {
          answered = true;
          setPing(`ping ${Date.now() - sentAt}ms · worker ${r.worker} up ${r.up}s · got ${r.got} · asked ${r.asked ?? '–'} · slots ${r.slots} · ${debugClient()} · canvases ${document.querySelectorAll('canvas').length}`);
        },
        (e) => setPing(tlf('ping failed: {0}', errorText(e))),
      );
      setTimeout(() => !answered && setPing(`ping LOST (${new Date().toLocaleTimeString()})`), 1_500);
    }, 2_000);
    onCleanup(() => {
      clearInterval(timer);
      clearInterval(pinger);
    });
  }
  // The liquidation feed follows this ticker on every exchange that lists it.
  createEffect(() => {
    const m = market();
    let current = true;
    onCleanup(() => {
      current = false;
    });
    const post = (products: readonly Product[] | null) => {
      // What the page read for the last market's chart stops with it.
      if (current) readLiquidations([]);
      // A ratio has no ticker of its own whose liquidations could be followed.
      if (current) send({ t: 'liquidationMarkets', id: sid, markets: isRatio(m) ? [] : liquidationVenues(m, products).flatMap((v) => (v.market ? [v.market] : [])) });
    };
    catalog().then(
      (c) => post(c.products),
      () => post(null),
    );
  });
  createEffect(() => send({ t: 'studies', id: sid, value: props.panel.studies }));
  // The reader's formulas on it, with their text: again when one is edited.
  createEffect(() => send({ t: 'formulas', id: sid, value: formulaRuns(props.panel.studies) }));
  // The long EMA is no longer a layer: an EMA study of 200 draws it where it is wanted, so the engine's own stays off.
  // The rail's eye can hide every indicator at once: only what is sent, the workspace keeps its own.
  createEffect(() => send({ t: 'hidden', id: sid, value: [props.panel.hidden, 'ema200', ...(chartView().hideIndicators ? [props.panel.studies, ...LAYERS.map((l) => l.id), 'bt', 'bt-trades'] : [])].filter(Boolean).join(',') }));
  // The line chart rides with the styles: the engine draws the closes as a line where `price/line` has a width, in the theme's colour.
  createEffect(() => send({ t: 'studyStyles', id: sid, value: [serializeStyles(props.panel.studyStyles), lineOn() ? `price/line=${doc.theme.line ?? '#2962ff'},2` : '', candleStyles(doc.theme)].filter(Boolean).join(';') }));
  // 1: logarithmic, 2: upside down, 4: on the left.
  createEffect(() => send({ t: 'log', id: sid, value: +props.panel.log | (props.panel.invert ? 2 : 0) | (props.panel.axisLeft ? 4 : 0) }));
  createEffect(() => send({ t: 'tpo', id: sid, value: split() ?? '' }));
  createEffect(() => send({ t: 'tpoSettings', id: sid, value: serializeTpo(props.panel.tpoSettings) }));
  createEffect(() => send({ t: 'tpoEdits', id: sid, value: props.panel.tpoEdits ?? '' }));
  // The profile's own menu, loaded when one of its edits is picked: out of the page's first load.
  const tpoEdit = (change: 'toggleExpanded' | 'mergeLeft' | 'mergeRight' | 'splitProfile', h: TpoHover) => {
    setMenu(null);
    void import('../lib/tpo-edits').then((m) => patchPanel(id, { tpoEdits: m[change](props.panel.tpoEdits ?? '', h) }));
  };
  const tpoSet = (key: string, value: string) => patchPanel(id, { tpoSettings: withTpoValue(props.panel.tpoSettings, key, value) });
  const tpoOn = (key: string) => tpoValue(props.panel.tpoSettings, key) === '1';
  createEffect(() => send({ t: 'paneWeights', id: sid, value: paneWeightsSent() }));
  createEffect(() => send({ t: 'pctApart', id: sid, value: props.panel.pctApart === true }));
  createEffect(() => send({ t: 'footprintShown', id: sid, value: footprintOn() }));
  // Candles, profiles and footprint each open at a view of their own, saved and default: sent after the style, so the engine has switched.
  const viewKind = createMemo<ViewKind>(() => (split() ? 'tpo' : footprintOn() ? 'footprint' : 'candles'));
  createEffect(
    on(viewKind, (kind) => {
      const saved = parseView(untrack(() => props.panel[VIEW_FIELD[kind]]));
      // The zoom as saved, at the newest bars: a chart left scrolled back into
      // history would open there, on another market or a shorter history all
      // but empty.
      send({ t: 'view', id: sid, kind, spacing: saved?.[0] ?? Number.NaN, right: saved ? Math.max(saved[1], 2) : Number.NaN });
    }),
  );
  createEffect(() => {
    const view = parseView(viewDefaults()[viewKind()]);
    send({ t: 'viewDefault', id: sid, spacing: view?.[0] ?? Number.NaN, right: view?.[1] ?? Number.NaN });
  });
  // The mode and what else a column carries, as the engine reads them.
  createEffect(() =>
    send({
      t: 'footprintOptions',
      id: sid,
      value: [props.panel.footprintMode, props.panel.footprintValueArea, props.panel.footprintStats, props.panel.footprintProfile, props.panel.footprintStatsRow ?? '']
        .map((v) => (v === true ? '1' : v === false ? '0' : v))
        .join(';'),
    }),
  );
  createEffect(() => send({ t: 'tool', id: sid, value: offline() === null ? engineKind(tool()) : '', style: tool() ? defaultStyle(tool()) : {} }));
  createEffect(() => send({ t: 'magnet', id: sid, value: magnet() }));
  createEffect(() => send({ t: 'selected', id: sid, value: selected() }));
  // Every timeframe shows the market's drawings, bar those hidden on this one,
  // and a pattern the Signal panel opened here, locked so the pointer passes through.
  // The rail's eye and lock leave them out or let the pointer through, on every chart.
  createEffect(() => {
    const tf = timeframe();
    const p = pattern();
    const view = chartView();
    send({
      t: 'drawings',
      id: sid,
      list: [
        ...painted(view.hideDrawings ? [] : drawings())
          .filter((d) => visibleOn(d.style, tf) && !d.style.hidden)
          .map((d) => ({ id: d.id, kind: d.kind, points: d.points, label: d.label, style: view.lockDrawings ? { ...d.style, locked: true } : d.style, timeframe: d.timeframe })),
        ...(p ? patternParts(p).map((d, i) => ({ id: -1_000_000 - i, ...d, style: { ...d.style, locked: true } })) : []),
        ...(view.hidePositions ? [] : (traded()?.parts ?? [])).map((d, i) => ({ id: -3_000_000 - i, ...d, style: { ...d.style, locked: true } })),
        // The order system's lines that a drag acts on stay unlocked (`live`); the rest the pointer passes through.
        ...(props.training?.overlay() ?? (view.hidePositions ? [] : liveShapes()[market()]) ?? []).map((d, i) => ({ id: -2_000_000 - i, ...d, style: { ...d.style, locked: !d.style.live } })),
      ],
    });
  });
  // A drawing hidden or locked is no longer the one selected.
  createEffect(() => (chartView().hideDrawings || chartView().lockDrawings) && selected() !== null && selected()! >= 0 && setSelected(null));
  // A tool armed while the drawings are hidden shows them again, or the new one would vanish as it is made.
  createEffect(() => armedTool() && chartView().hideDrawings && setChartView({ hideDrawings: false }));

  // ---------------------------------------------------------------- a pattern shown

  /** The Signal panel's pattern, on this chart when it is on that market's candles. */
  const pattern = () => {
    const p = shownPattern();
    return p && p.market === market() && chartKind() === 'candles' ? p : null;
  };
  // Brought into view once its market's bars of its length are in: from a
  // little before the first drive to now.
  let framed: ShownPattern | null = null;
  createEffect(() => {
    const p = pattern();
    const s = status();
    if (!p || p === framed || s.loading || s.bars === 0 || s.market !== p.market || s.timeframe !== (p.timeframe ?? '4h')) return;
    framed = p;
    showRange((Date.now() - p.drives[0]!.at) / 86_400_000 + 2);
  });
  // Leaving its market closes it: coming back later is not asking for it again.
  createEffect(
    on(market, (m, prev) => {
      const p = untrack(shownPattern);
      if (p && prev === p.market && m !== p.market) setShownPattern(null);
    }, { defer: true }),
  );
  /** The pattern's line and circles saved as this chart's own drawings. */
  const keepPattern = (p: ShownPattern) => {
    setShownPattern(null);
    void (async () => {
      for (const part of patternParts(p)) await saveDrawing(part);
    })();
  };

  // ---------------------------------------------------------------- the strategy tester

  /** The rule builder, the settings, the report's working and the live backtest: loaded with the first tester. */
  type Kit = typeof import('../lib/backtest') & typeof import('../lib/tester-run');
  const [btKit, setBtKit] = createSignal<Kit | null>(null);
  const loadKit = () =>
    Promise.all([import('../lib/backtest'), import('../lib/tester-run')]).then(([a, b]) => {
      const k: Kit = { ...a, ...b };
      setBtKit(k);
      return k;
    });
  createEffect(() => {
    if (!props.training && props.panel.backtest !== undefined && !btKit()) void loadKit().catch(() => undefined);
  });
  /** The tester's state, every value checked, where it has been opened on this chart. */
  const tester = createMemo((): BacktestState | null => {
    const k = btKit();
    return k && !props.training && props.panel.backtest !== undefined ? k.readBacktest(props.panel.backtest) : null;
  });
  const patchTester = (patch: Partial<BacktestState>) => {
    const k = btKit();
    if (k) patchPanel(id, { backtest: { ...(tester() ?? k.defaultBacktest()), ...patch } });
  };
  const toggleTester = () => {
    void loadKit().then((k) => {
      const t = tester();
      patchPanel(id, { backtest: t ? { ...t, open: !t.open } : k.defaultBacktest() });
    });
  };
  /** The tester at work (lib/tester-run): started once its kit is in, in this chart's scope. */
  const run = createMemo(() => {
    const k = btKit();
    return k && !props.training ? k.runTester({ sid, id, tester, market, timeframe, status }) : null;
  });
  const strategyRun = () => run()?.strategyRun() ?? null;
  const backtest = () => run()?.backtest() ?? null;

  /** Beside the chart where the reader put it there, and never on a phone. */
  const testerBeside = () => tester()?.dock === 'right' && !mobile();
  const testerView = () => (
          <StrategyTester
            sid={sid}
            state={tester()!}
            result={backtest()}
            run={strategyRun()}
            beside={testerBeside()}
            data={() => run()?.data() ?? null}
            market={market()}
            timeframe={timeframe()}
            bars={status().bars}
            loading={status().loading}
            exhausted={status().exhausted}
            precision={price()?.precision ?? 2}
            onChange={patchTester}
            onClose={() => patchTester({ open: false })}
            onShowSpan={(from, to) => send({ t: 'span', id: sid, from, to })}
            onOpenMarket={(m) => setPanelMarket(id, m)}
          />
  );

  // ---------------------------------------------------------------- journal trades shown

  /** The journal's trades drawn where they went, on this chart when it is on their market's candles. */
  const traded = () => {
    const s = shownTrades();
    return s && !props.training && s.market === market() && chartKind() === 'candles' ? s : null;
  };
  // Brought into view once its market's bars of their length are in: from the first entry to the last close.
  let framedTrades: ShownTrades | null = null;
  createEffect(() => {
    const s = traded();
    const st = status();
    // On the bars of the length the chart is at: the one asked for, unless the chart could not take it.
    if (!s || s === framedTrades || st.loading || st.bars === 0 || st.market !== s.market || st.timeframe !== timeframe()) return;
    framedTrades = s;
    send({ t: 'span', id: sid, from: s.from, to: s.to });
  });
  createEffect(
    on(market, (m, prev) => {
      const s = untrack(shownTrades);
      if (s && prev === s.market && m !== s.market) setShownTrades(null);
    }, { defer: true }),
  );
  /** Saved as this chart's own drawings: pictures of the trades, which the journal does not take for new ones. */
  const keepTrades = (s: ShownTrades) => {
    setShownTrades(null);
    void (async () => {
      for (const part of s.parts) await saveDrawing(part);
    })();
  };

  // ---------------------------------------------------------------- drawings

  let drawingsRequest = 0;
  async function loadDrawings(): Promise<void> {
    const req = ++drawingsRequest;
    try {
      const res = await api.drawings(market(), timeframe(), chartKind());
      if (req !== drawingsRequest) return;
      batch(() => {
        // One still on its way to the server stays: read as gone, its answer would delete it.
        setDrawings((list) => [...res.drawings, ...list.filter((d) => d.id < 0)]);
        setOffline(null);
      });
    } catch (e) {
      if (req !== drawingsRequest) return;
      batch(() => {
        setDrawings([]);
        setOffline(errorText(e));
      });
    }
  }

  // A tool armed on one chart must not start drawing on the next. Drawings
  // belong to the market and the chart — candles or TPO — so a new timeframe
  // keeps them without a refetch, and switching to TPO reads its own.
  createEffect(
    on([market, timeframe, chartKind], ([m, , kind], prev) => {
      batch(() => {
        setTool('');
        setSelected(null);
        setDrawError(null);
        setEditing(null);
      });
      if (!prev || prev[0] !== m || prev[2] !== kind) {
        // Steps are about this chart's drawings.
        setDrawings([]);
        history.reset();
        void loadDrawings();
      }
    }),
  );
  // Changed on another chart of this market, or from the journal.
  createEffect(
    on(
      drawingsChanged,
      (c) => {
        if (!c || c.from === id || c.market !== market() || chartKind() === 'training' || (c.chart && c.chart !== chartKind())) return;
        const { saved, gone } = c;
        if (saved) setDrawings((list) => (list.some((d) => d.id === saved.id) ? list.map((d) => (d.id === saved.id ? saved : d)) : [...list, saved]));
        else if (gone !== undefined) setDrawings((list) => list.filter((d) => d.id !== gone));
        else void loadDrawings();
      },
      { defer: true },
    ),
  );
  // Deleted on another chart from under this one: nothing left to select or edit.
  createEffect(() => {
    const list = drawings();
    untrack(() => {
      const [s, e] = [selected(), editing()];
      if (s !== null && s >= 0 && !list.some((d) => d.id === s)) setSelected(null);
      if (e !== null && !list.some((d) => d.id === e)) setEditing(null);
    });
  });
  /** Tells the other charts of this market. A training chart has none. */
  const tellCharts = (m: string, kind: ChartKind, news: { saved?: Drawing; gone?: number }) => {
    if (kind !== 'training') setDrawingsChanged({ market: m, chart: kind, from: id, ...news });
  };

  /* Every change is applied here first and sent afterwards, so a drawing appears
     under the pointer the moment it is placed rather than a round trip later. A
     rejected change is rolled back and the server's list is re-read. */
  let pending = 0;
  const onSameChart = (m: string, kind: ChartKind = chartKind()) => m === market() && kind === chartKind();
  // Read again by the undo and redo buttons whenever the history moves.
  const [moved, setMoved] = createSignal(0);
  const history = new DrawingHistory(() => setMoved((n) => n + 1));

  /** Save a drawing. `ref`: one undo is bringing back, which keeps its steps. */
  async function saveDrawing(input: { kind: string; points: DrawingPoint[]; label?: string | null; style: Style; timeframe?: string }, ref?: DrawingRef): Promise<void> {
    const m = market();
    const kind = chartKind();
    const tf = input.timeframe ?? timeframe();
    const temporary: Drawing = { id: --pending, market: m, timeframe: tf, kind: input.kind, points: input.points, style: input.style, label: input.label ?? null, createdAt: Date.now() };
    const r = ref ?? history.ref(temporary.id);
    history.rekey(r, temporary.id);
    if (!ref) history.record({ kind: 'create', ref: r, drawing: temporary });
    setDrawings((list) => [...list, temporary]);
    try {
      const { drawing } = await api.createDrawing(m, tf, kind, { kind: input.kind, points: input.points, label: input.label ?? undefined, style: input.style });
      setDrawError(null);
      const kept = onSameChart(m, kind) && drawings().some((d) => d.id === temporary.id);
      if (!kept) {
        // Undone, or the chart moved on, before the server answered.
        void api.deleteDrawing(drawing.id).catch(() => {});
        return;
      }
      history.rekey(r, drawing.id);
      // Moved or restyled before the server answered: that change stands, and is sent now under its id.
      const now = drawings().find((d) => d.id === temporary.id);
      const changed = now !== undefined && (now.points !== temporary.points || now.style !== temporary.style || now.label !== temporary.label);
      const saved = changed ? { ...drawing, points: now.points, style: now.style, label: now.label } : drawing;
      setDrawings((list) => list.map((d) => (d.id === temporary.id ? saved : d)));
      if (selected() === temporary.id) setSelected(drawing.id);
      tellCharts(m, kind, { saved });
      if (changed) void changeDrawing(drawing.id, { points: now.points, style: now.style, label: now.label }, false);
    } catch (e) {
      setDrawError(errorText(e));
      history.forget(r);
      if (onSameChart(m, kind)) setDrawings((list) => list.filter((d) => d.id !== temporary.id));
    }
  }

  /** `pane`: the study pane it was drawn in, kept in its style; none for the candles. */
  const createDrawing = (kind: string, points: DrawingPoint[], label?: string, pane?: string, look = kind) => saveDrawing({ kind, points, label, style: pane ? { ...defaultStyle(look), pane } : defaultStyle(look) });

  /** `previous`: what the change replaces, when the list already shows it (a dialog's preview). */
  async function changeDrawing(drawingId: number, patch: DrawingChange, record = true, previous?: DrawingChange): Promise<void> {
    const m = market();
    const kind = chartKind();
    const current = drawings().find((d) => d.id === drawingId);
    // An undo of a step on one deleted since, on another chart.
    if (!current) return;
    if (record) history.record({ kind: 'change', ref: history.ref(drawingId), before: previous ?? before(current, patch), after: patch });
    setDrawings((list) => list.map((d) => (d.id === drawingId ? { ...d, ...patch } : d)));
    if (drawingId < 0) return; // still being created; its own request carries the points
    try {
      const { drawing } = await api.updateDrawing(drawingId, patch);
      setDrawError(null);
      if (onSameChart(m, kind)) setDrawings((list) => list.map((d) => (d.id === drawingId ? drawing : d)));
      tellCharts(m, kind, { saved: drawing });
    } catch (e) {
      setDrawError(errorText(e));
      if (onSameChart(m, kind)) void loadDrawings();
    }
  }

  async function deleteDrawing(drawingId: number, record = true): Promise<void> {
    const current = drawings().find((d) => d.id === drawingId);
    if (!current) return;
    if (record) history.record({ kind: 'delete', ref: history.ref(drawingId), drawing: current });
    setDrawings((list) => list.filter((d) => d.id !== drawingId));
    if (selected() === drawingId) setSelected(null);
    if (editing() === drawingId) setEditing(null);
    if (drawingId < 0) return;
    // Off the other charts with it, at once; should the server refuse, they read it back.
    const [m, kind] = [market(), chartKind()];
    tellCharts(m, kind, { gone: drawingId });
    try {
      await api.deleteDrawing(drawingId);
      setDrawError(null);
    } catch (e) {
      setDrawError(errorText(e));
      void loadDrawings();
      tellCharts(m, kind, {});
    }
  }

  /** Put a removed drawing back as it was, under the ref its steps know it by. */
  const restore = (ref: DrawingRef, d: Drawing) => saveDrawing({ kind: d.kind, points: d.points, label: d.label, style: d.style, timeframe: d.timeframe }, ref);

  function replay(step: Step, back: boolean): void {
    switch (step.kind) {
      case 'create':
        if (back) void deleteDrawing(step.ref.id, false);
        else void restore(step.ref, step.drawing);
        break;
      case 'delete':
        if (back) void restore(step.ref, step.drawing);
        else void deleteDrawing(step.ref.id, false);
        break;
      case 'change':
        void changeDrawing(step.ref.id, back ? step.before : step.after, false);
        break;
      case 'clear':
        if (back) {
          for (const item of step.items) void restore(item.ref, item.drawing);
          // Back by undo: the copy kept for after a reload would only put them in twice.
          forgetCleared();
        } else void clearDrawings(false);
        break;
    }
  }

  /** A picture of this chart, to the clipboard — or to a file when `save`. */
  const capture = (save: boolean) => {
    const l = legend();
    const at = replayAt();
    const tpo = split() ? ` · TPO ${tl(TPO_SPLITS.find((t) => t.value === split())?.label)}` : '';
    const title = {
      symbol: symbolOf(market()),
      detail: `${tfLabel(timeframe())}${tpo} · ${venueLabel(market())}`,
      ohlc: l?.ohlc ?? '',
      change: l?.change ?? '',
      up: l?.up !== false,
      time: `${at === null ? '' : 'Replay · '}${formatAlertTime(at ?? Date.now())} ${zoneLabel(timeZone())}`,
      mark: l?.mark ? { x: l.mark.x, y: l.mark.y } : undefined,
    };
    const name = `tradoor ${symbolOf(market())} ${tfLabel(timeframe())} ${formatFileTime(Date.now())}.png`;
    // Its code comes when first asked for, prefetched once the page is idle.
    void import('../lib/capture').then((m) => m.captureChart(sid, name, title, save));
  };

  const undo = () => {
    const step = history.takeUndo();
    if (step) replay(step, true);
    return step !== undefined;
  };
  const redo = () => {
    const step = history.takeRedo();
    if (step) replay(step, false);
    return step !== undefined;
  };

  const selectedDrawing = () => {
    const s = selected();
    const d = s === null ? undefined : drawings().find((x) => x.id === s);
    return d ?? null;
  };
  const copyDrawing = (d: Drawing) => setCopied({ kind: d.kind, points: d.points, label: d.label, style: d.style });
  /** The copy goes on top of what is there, on the timeframe in view. */
  function pasteDrawing(): void {
    const c = copied();
    if (!c) return;
    const top = drawings().reduce((m, d) => Math.max(m, orderOf(d)), -Infinity);
    const { order: _, ...style } = c.style;
    void saveDrawing({ kind: c.kind, points: c.points, label: c.label, style: Number.isFinite(top) && top !== 0 ? { ...style, order: top } : style });
  }
  /** A drawing to the front or back, or a step either way; only the moved one is an undo step. */
  function moveDrawing(drawingId: number, move: OrderMove): void {
    for (const [other, order] of reorder(drawings(), drawingId, move)) {
      const d = drawings().find((x) => x.id === other);
      if (d) void changeDrawing(other, { style: { ...d.style, order } }, other === drawingId);
    }
  }
  /** Restyled, a drawing sets how the next of its kind looks. */
  const restyle = (d: Drawing, patch: Style) => {
    const style = { ...d.style, ...patch };
    rememberLook(d.kind, style);
    void changeDrawing(d.id, { style });
  };

  /** The settings dialog shows each change on the chart before it is saved. */
  const previewDrawing = (drawingId: number, patch: DrawingPatch) =>
    setDrawings((list) => list.map((d) => (d.id === drawingId ? { ...d, style: patch.style, label: patch.label, points: patch.points } : d)));

  function commitDrawing(d: Drawing, patch: DrawingPatch): Promise<void> {
    setEditing(null);
    // A note cannot lose its text: an emptied one keeps what it had.
    const label = d.kind === 'text' && patch.label === null ? d.label : patch.label;
    if (patch.style) rememberLook(d.kind, patch.style);
    // `d` is the drawing as the dialog opened on it: what undo goes back to.
    return changeDrawing(d.id, { style: patch.style, points: patch.points, label }, true, { style: d.style, points: d.points, label: d.label });
  }

  // Cleared drawings, kept a day in this browser by market and chart kind: the
  // undo history ends with the chart (a reload, a desktop left), this does not.
  const CLEARED_MS = 24 * 3_600_000;
  const clearedKey = () => `cleared:${market()}|${chartKind()}`;
  const [clearedTick, setClearedTick] = createSignal(0);
  type Kept = { kind: string; points: DrawingPoint[]; label: string | null; style: Style; timeframe: string };
  const cleared = createMemo((): Kept[] => {
    clearedTick();
    const held = readJson(clearedKey()) as { at?: number; list?: Kept[] } | null;
    return held && typeof held.at === 'number' && Date.now() - held.at < CLEARED_MS && Array.isArray(held.list) ? held.list : [];
  });
  function forgetCleared(): void {
    writePref(clearedKey(), '');
    setClearedTick((n) => n + 1);
  }
  async function restoreCleared(): Promise<void> {
    const list = cleared();
    if (list.length === 0) return;
    forgetCleared();
    for (const d of list) await saveDrawing({ kind: d.kind, points: d.points, label: d.label, style: d.style, timeframe: d.timeframe });
    toast({ tone: 'info', title: tlf('{0} drawings back on {1}', list.length, symbolOf(market())) }, 4_000);
  }

  async function clearDrawings(record = true): Promise<void> {
    const list = drawings();
    const n = list.length;
    if (n === 0) return;
    // No browser dialog to ask first (some windows answer those with "no" unseen):
    // it is undone in one tap instead, from the notice or Undo.
    if (record) {
      history.record({ kind: 'clear', items: list.map((d) => ({ ref: history.ref(d.id), drawing: d })) });
      writePref(clearedKey(), JSON.stringify({ at: Date.now(), list: list.map((d) => ({ kind: d.kind, points: d.points, label: d.label, style: d.style, timeframe: d.timeframe })) }));
      setClearedTick((n) => n + 1);
      toast({ tone: 'info', title: tlf('{0} drawings cleared on {1}', n, symbolOf(market())), body: tl('Every timeframe · tap here to bring them back'), action: () => void undo() }, 8_000);
    }
    setDrawings([]);
    setSelected(null);
    const [m, kind] = [market(), chartKind()];
    try {
      await api.clearDrawings(m, timeframe(), kind);
      setDrawError(null);
      tellCharts(m, kind, {});
    } catch (e) {
      setDrawError(errorText(e));
      void loadDrawings();
    }
  }

  /**
   * An order system line let go somewhere: the entry dragged sets a take profit
   * on the side the position gains and a stop on the side it loses, from the
   * mark; an order dragged is moved. The lines are drawn afresh after, so a
   * refusal leaves them where they were.
   */
  async function liveDrag(drawingId: number, at: number | undefined): Promise<void> {
    const style = (liveShapes()[market()] ?? [])[-2_000_000 - drawingId]?.style;
    await (await import('../trade/live-drag')).dropLine(style, at);
    setLiveShapes({ ...liveShapes() });
  }

  function onEvent(e: ChartEvent): void {
    switch (e.type) {
      case 'drawingCreated': {
        const { points, pane } = e;
        // A note and a callout ask for their words first.
        if (e.kind === 'text' || e.kind === 'callout' || e.kind === 'signpost' || e.kind === 'comment') setOverlay({ kind: 'note', save: (label) => void createDrawing(e.kind, points, label, pane) });
        // A preset (a ray, an extended line) is saved as its kind with the preset's look.
        else void createDrawing(e.kind, points, undefined, pane, engineKind(tool()) === e.kind ? tool() : e.kind);
        break;
      }
      case 'selection':
        setSelected(e.id);
        break;
      case 'drawingChanged':
        if (e.id <= -2_000_000 && e.id > -3_000_000 && !props.training) void liveDrag(e.id, e.points[0]?.price);
        else void changeDrawing(e.id, { points: e.points });
        break;
      case 'editRequested':
        if (e.id >= 0) setEditing(e.id);
        break;
      case 'delete':
        if (editing() === e.id) setEditing(null);
        void deleteDrawing(e.id);
        break;
      case 'toolFinished':
        setTool('');
        break;
      case 'paneWeights':
        // A separator dragged: what it shows now is the layout, folded panes and all.
        // A pane a maximize hid comes back at its own height, not at nothing.
        patchPanel(id, {
          paneWeights: splitList(e.value)
            .map((p) => (Number(p.split(':')[1]) > 0 ? p : `${p.split(':')[0]}:${new Map(savedWeights()).get(p.split(':')[0]!) ?? 1}`))
            .join(','),
          paneShut: undefined,
          paneMax: undefined,
        });
        break;
      case 'view':
        patchPanel(id, { [VIEW_FIELD[e.kind]]: e.value });
        break;
      case 'footprintTable':
        patchPanel(id, { footprintStatsRow: e.value });
        break;
      case 'footprintOlder':
        fpOlder?.(e.before);
        break;
      case 'autoScale':
        setAutoScale(e.value);
        break;
      case 'alertMoved':
        editAlert(e.id, { price: e.price, atPrice: price()?.price }).catch((err) => toast({ tone: 'warn', title: 'Alert not moved', body: errorText(err) }));
        break;
      case 'needHistory':
        break;
      case 'liquidationsDirect':
        readLiquidations(e.markets);
        break;
    }
  }
  /** The exchanges the chart's worker leaves to the page: read here, each hit passed back. */
  let liquidationOffs: (() => void)[] = [];
  const readLiquidations = (markets: string[]) => {
    for (const off of liquidationOffs) off();
    const offs: (() => void)[] = (liquidationOffs = []);
    if (markets.length === 0) return;
    void import('../lib/liquidation-direct').then((d) => {
      if (offs !== liquidationOffs) return;
      for (const m of markets) {
        const venue = m.slice(0, m.indexOf(':'));
        offs.push(d.listen(m, (_, price, qty, long) => send({ t: 'liquidated', id: sid, usd: price * qty, long, venue }), () => {}));
      }
    });
  };
  onCleanup(() => readLiquidations([]));

  // ---------------------------------------------------------------- layers

  const hidden = () => new Set(splitList(props.panel.hidden));
  const studyCount = () => splitList(props.panel.studies).length;

  const toggleLayer = (layer: string) => {
    const next = hidden();
    if (next.has(layer)) next.delete(layer);
    else next.add(layer);
    patchPanel(id, { hidden: [...next].join(',') });
  };

  const removeStudy = (study: string) => {
    patchPanel(id, {
      studies: splitList(props.panel.studies)
        .filter((s) => s !== study)
        .join(','),
      // A removed study must not stay hidden, or adding it back would draw nothing.
      hidden: splitList(props.panel.hidden)
        .filter((h) => h !== study)
        .join(','),
      studyStyles: dropOwner(props.panel.studyStyles, study),
    });
    if (studyEditing()?.id === study) setStudyEditing(null);
  };

  const removeLayer = (layer: string) => {
    patchPanel(id, withoutLayer(props.panel, layer));
    if (studyEditing()?.id === layer) setStudyEditing(null);
  };

  const editStudy = (study: string) => setStudyEditing({ panelId: id, id: study });

  /** The built-in layers with a row in the legend. */
  const layers = () => {
    const removed = splitList(props.panel.removed);
    return LAYERS.filter((layer) => !removed.includes(layer.id) && !(tpoShown() && layer.candles));
  };

  /** A built-in layer's name, with the lengths the reader gave it. */
  const layerLabel = (layer: string, label: string) => {
    const styles = props.panel.studyStyles;
    if (layer === 'ribbon') return `EMA ${numberOf(styles, layer, 'fast', 12)}/${numberOf(styles, layer, 'slow', 25)} ribbon`;
    return layer === 'ema200' ? `EMA ${numberOf(styles, layer, 'length', 200)}` : label;
  };

  const showRange = (days: number | 'ytd' | null) => {
    const year = new Date().getUTCFullYear();
    send({ t: 'range', id: sid, days: days === 'ytd' ? (Date.now() - Date.UTC(year, 0, 1)) / 86_400_000 : days });
  };

  /** The panes below the price pane, by group, and where each one's top stands: kept as they were until one moves. */
  const paneTops = createMemo(() => new Map((legend()?.panes ?? []).map((p) => [p.group, Math.round(p.top)] as const)), new Map<string, number>(), {
    equals: (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v),
  });
  /** Every pane down the chart, the price pane among them where the reader put it. */
  const paneStack = createMemo(() => [...paneTops().keys()], [], { equals: (a, b) => a.join() === b.join() });
  /** The panes besides the price pane, each with its own legend and buttons. */
  const paneGroups = createMemo(() => paneStack().filter((g) => g !== 'price'), [], { equals: (a, b) => a.join() === b.join() });
  const priceTop = () => paneTops().get('price') ?? 0;
  /** Where the price pane ends: the next pane's top, or the time axis. */
  const priceBottom = () => Math.min(...[...paneTops().values()].filter((t) => t > priceTop() + 1), (box?.clientHeight ?? 0) - 26);
  /** A pane shown at all: with one maximized, the others have no height, nor legends or buttons. */
  /** The strips drawn under the candles, inside the price pane: listed at their top, but no pane to move, fold or maximize. */
  const strips = createMemo(() => (legend()?.panes ?? []).filter((p) => p.over).map((p) => p.group), [], { equals: (a, b) => a.join() === b.join() });
  /** The pane maximized, where it still is one: a strip or a pane since gone maximizes nothing. */
  const maxed = () => {
    const max = props.panel.paneMax;
    return max && paneStack().includes(max) && !strips().includes(max) ? max : undefined;
  };
  const paneShown = (group: string) => !maxed() || maxed() === group;
  /** The panes that stack, top first: the strips under the candles left out. */
  const stacking = () => paneStack().filter((g) => !strips().includes(g));
  /** The studies listed under the symbol: the price pane's, and those whose pane is not drawn. A pane's own are listed at its top. */
  const topStudies = () => studies().filter((s) => s.group === 'price' || !paneTops().has(s.group));
  const paneStudies = (group: string) => studies().filter((s) => s.group === group);
  /** RSI and Stoch RSI both shown: only then do they share a pane, or part. */
  const kindShown = (kind: string) => studies().some((s) => !s.hidden && s.id.split(':')[0] === kind);
  /** A pane's move, at its top right: Stoch RSI down into a pane of its own, or up into RSI's. */
  const paneMove = (group: string): { tip: string; icon: IconName; move(): void } | undefined => {
    if (!kindShown('rsi') || !kindShown('stochrsi')) return undefined;
    const apart = props.panel.pctApart === true;
    if (group === 'pct' && !apart) return { tip: 'Stoch RSI down, in a pane of its own', icon: 'down', move: () => patchPanel(id, { pctApart: true }) };
    if (group === 'stoch' && apart) return { tip: "Stoch RSI up, into RSI's pane", icon: 'up', move: () => patchPanel(id, { pctApart: false }) };
    return undefined;
  };
  const removePane = (group: string) => batch(() => paneStudies(group).forEach((s) => removeStudy(s.id)));

  /** Each pane's share of the height as saved, in the saved order with any pane since after it: the engine's own defaults (3 and 1) where none is, or where a maximize left a 0. */
  const savedWeights = () => {
    const saved = splitList(props.panel.paneWeights).map((p) => p.split(':') as [string, string]);
    const order = [...saved.map(([g]) => g), ...stacking().filter((g) => !saved.some(([s]) => s === g))];
    const weight = new Map(saved);
    return order.map((g) => [g, Number(weight.get(g)) || (g === 'price' ? 3 : 1)] as const);
  };
  const shut = () => splitList(props.panel.paneShut ?? '');
  /** What the engine is sent: every pane in order, a folded one as small as a pane goes, a maximized one alone.
   *  Always the whole list: the engine keeps a pane's last weight, so "restored" sent as nothing left the others at 0. */
  const paneWeightsSent = () => {
    const max = maxed();
    return savedWeights()
      .map(([g, w]) => `${g}:${max ? (g === max ? 50 : 0) : shut().includes(g) ? 0.1 : w}`)
      .join(',');
  };
  /** A pane up or down past the next, the price pane's too. */
  const movePane = (group: string, step: number) => {
    const order = stacking();
    const at = order.indexOf(group);
    const to = at + step;
    if (at < 0 || to < 0 || to >= order.length) return;
    [order[at], order[to]] = [order[to]!, order[at]!];
    const weight = new Map(savedWeights());
    patchPanel(id, { paneWeights: order.map((g) => `${g}:${weight.get(g) ?? 1}`).join(',') });
  };
  const toggleShut = (group: string) => {
    const now = shut();
    const next = now.includes(group) ? now.filter((g) => g !== group) : [...now, group];
    patchPanel(id, { paneShut: next.join(',') || undefined, paneMax: undefined });
  };
  const toggleMax = (group: string) => patchPanel(id, { paneMax: props.panel.paneMax === group ? undefined : group, paneShut: undefined });

  /** What the legend holds under its arrow: every row, the lower panes' too, as one handle folds them all. */
  const folded = () => layers().length + studies().length;

  /** Whether the legend writes this part (Settings → General → Chart legend). */
  const shows = (part: string) => doc.theme[part] !== '0';
  /** A name with its settings after it, or the name alone: `Stochastics 80 20 …` is `Stochastics`. */
  const named = (label: string) => (shows(LEGEND.inputs) ? label : label.replace(/(\s+[-+]?[\d.,/]+%?)+$/, '').replace(/ [\d/]+ ribbon$/, ' ribbon') || label);

  /** A study's row in a legend: its name, its figures, and its buttons. */
  const studyRow = (s: StudyMeta) => (
    <LayerRow
      label={named(tl(s.label))}
      off={s.hidden}
      locked={chartView().lockIndicators}
      onToggle={() => toggleLayer(s.id)}
      // The strategy tester's rows: taken off by the tester, set in it.
      onRemove={() => (s.id === 'bt' ? patchTester({ open: false, alerts: false }) : s.id === 'bt-trades' ? patchTester({ draw: false }) : removeStudy(s.id))}
      onSettings={() => (s.id.startsWith('bt') ? patchTester({ open: true, tab: 'strategy' }) : editStudy(s.id))}
      // VWAP levels are read off their labels: two dozen figures would fill the row.
      values={s.hidden || !shows(LEGEND.values) || s.id.startsWith('vwaplevels') ? [] : s.lines.filter((line) => !plotStyle(props.panel.studyStyles, s.id, line.id.slice(s.id.length + 1)).off).map((line) => ({ color: line.color, text: () => legend()?.values[line.id] ?? '—' }))}
      stats={s.hidden || !shows(LEGEND.values) || plotStyle(props.panel.studyStyles, s.id, 'stats').off ? [] : s.stats}
    />
  );

  /** A finger off the glass; true when the chart should hear nothing of it. */
  const lift = (e: PointerEvent) => {
    fingers.delete(e.pointerId);
    if (fingers.size < 2) pinch = null;
    if (!spent) return false;
    if (fingers.size === 0) spent = false;
    return true;
  };

  /** The timeframe menu, under the button that asked for it. */
  /** A phone's drawing tools, open in a sheet from the bottom. */
  const [drawSheet, setDrawSheet] = createSignal(false);
  const openTfMenu = (b: HTMLElement) => setTfMenu((v) => (v === null ? b.offsetLeft - (b.parentElement?.scrollLeft ?? 0) : null));

  /**
   * The toolbar folds as far as it has to and no further, however wide its
   * chart and however much it holds this minute: the exchange to its mark, the
   * timeframes into the one shown, a footprint's options into a menu, the
   * labels to their icons (styles.css). Past that it scrolls, under the wheel
   * or a finger, so nothing on it is ever out of reach.
   */
  let bar!: HTMLDivElement;
  const fitToolbar = () => {
    let folds = 0;
    for (let n = 0; n <= TOOLBAR_FOLDS; n += 1) {
      folds = n;
      for (let i = 1; i <= TOOLBAR_FOLDS; i += 1) bar.classList.toggle(`fold${i}`, i <= n);
      if (bar.scrollWidth <= bar.clientWidth) break;
    }
    if (folds < 3) setFootprintMenu(null);
  };
  onMount(() => {
    const observer = new ResizeObserver(fitToolbar);
    observer.observe(bar);
    onCleanup(() => observer.disconnect());
  });
  // What it holds changed, with the width it had.
  createEffect(
    on(
      [() => doc.timeframes.length, timeframe, market, footprintOn, tpoShown, studyCount, () => status().live, () => status().relayed, () => price() !== null, replaying],
      () => queueMicrotask(fitToolbar),
      { defer: true },
    ),
  );
  /** A footprint's options: on the toolbar while there is room, else in a menu under a button. */
  const footprintOptions = () => (
    <>
      <select
        class="tb"
        value={props.panel.footprintMode}
        data-tip="How a level reads: the two sides apart, their difference, or everything that traded there"
        onChange={(e) => patchPanel(id, { footprintMode: e.currentTarget.value })}
      >
        <For each={FOOTPRINT_MODES}>
          {(m) => (
            <option value={m.value} selected={props.panel.footprintMode === m.value}>
              {tl(m.label)}
            </option>
          )}
        </For>
      </select>
      <select
        class="tb"
        value={props.panel.footprintUnit}
        data-tip="Counted in coins, or in dollars at the price each level traded at"
        onChange={(e) => patchPanel(id, { footprintUnit: e.currentTarget.value })}
      >
        <option value="coins" selected={props.panel.footprintUnit !== 'usd'}>
          {tl('Coins')}
        </option>
        <option value="usd" selected={props.panel.footprintUnit === 'usd'}>
          USD
        </option>
      </select>
      <For each={FOOTPRINT_EXTRAS}>
        {(extra) => (
          <button class="tb" classList={{ on: props.panel[extra.key] }} data-tip={extra.tip} onClick={() => patchPanel(id, { [extra.key]: !props.panel[extra.key] })}>
            {tl(extra.label)}
          </button>
        )}
      </For>
      <input
        class="box num"
        style={{ width: '58px' }}
        data-tip={tlf('Ticks a row covers — empty fits the rows to the zoom, so every row carries its number. One tick is {0}', recorded().get(market()) ?? 1)}
        value={props.panel.footprintTicks || ''}
        placeholder={tl('auto')}
        onChange={(e) => {
          const ticks = Number(e.currentTarget.value);
          patchPanel(id, { footprintTicks: Number.isFinite(ticks) && ticks >= 0 ? Math.min(1_000, Math.round(ticks)) : 0 });
        }}
      />
    </>
  );
  const isMaximized = () => tabsOf(doc.root, id)?.panels.includes(maximized() ?? '') === true;

  return (
    <div class="panelcol chartcol" style={{ position: 'relative' }}>
      <div
        class="toolbar"
        ref={bar}
        onWheel={(e) => {
          bar.scrollLeft += e.deltaY;
        }}
      >
        {/* On a phone this row is the whole top of the app, so it carries the
            menu the rest of the workspace waits behind. */}
        <Show when={mobile() && !props.lower}>
          <button class="iconbtn burger" aria-label={tl('Menu')} onClick={() => setMobileMenu(true)}>
            <Icon name="menu" size={17} />
          </button>
          <Show when={!props.training}>
            <Brand />
          </Show>
        </Show>
        {/* A phone keeps the market and its timeframe in the bottom bar, under the thumb. */}
        <Show when={!props.training && !mobile()} fallback={props.training?.toolbar}>
        <button class="symbol" data-tip="Change symbol — or just start typing" onClick={() => setOverlay({ kind: 'symbol', panelId: id, initial: '' })}>
          <span>{symbolOf(market())}</span>
          <Icon name="chevron" size={10} />
        </button>
        <VenueTag market={market()} name />
        <WatchlistToggle market={market()} />
        <span class="sep" />
        <For each={doc.timeframes}>
          {(tf) => (
            <button class="tb num tf-fav" classList={{ on: timeframe() === tf }} data-tip={tfName(tf)} onClick={() => setPanelTimeframe(id, tf)}>
              {tfLabel(tf)}
            </button>
          )}
        </For>
        <Show when={!doc.timeframes.includes(timeframe())}>
          <button class="tb num on tf-fav" data-tip={tfName(timeframe())}>
            {tfLabel(timeframe())}
          </button>
        </Show>
        {/* A narrow chart folds the buttons into the timeframe shown, which opens them all (styles.css). */}
        <button class="tb num on tf-now" data-tip={tlf('{0} — every timeframe', tfName(timeframe()))} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => openTfMenu(e.currentTarget)}>
          {tfLabel(timeframe())}
          <Icon name="chevron" size={10} />
        </button>
        <button class="tb tf-more" data-tip="Every timeframe — star one to keep it here" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => openTfMenu(e.currentTarget)}>
          <Icon name="chevron" size={11} />
        </button>
        </Show>
        <span class="sep" />
        <Show when={!props.training}>
        <button
          ref={typeButton}
          class="tb chart-type"
          data-tip="How the bars are drawn: candles, a line through the closes, the footprint's volume by price, or TPO profiles"
          aria-haspopup="menu"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => setTypeMenu((v) => (v === null ? typeButton.offsetLeft - bar.scrollLeft : null))}
        >
          <Icon name={chartTypes().find((t) => t.value === chartType())?.icon ?? 'candles'} size={14} />
          <span class="tb-word">{tl(chartTypes().find((t) => t.value === chartType())?.label ?? 'Candles')}</span>
          <Icon name="chevron" size={10} />
        </button>
{/* Gone on a footprint or TPO chart, whose cells and profiles the heatmap would only crowd. */}
        <Show when={!tpoShown() && !footprintOn()}>
                <button class="tb heat-btn" classList={{ on: heatOn() }} onPointerDown={(e) => e.stopPropagation()} onClick={() => (heatOn() ? setHeatMenu((v) => !v) : patchPanel(id, { heat: true }))}>
          <Icon name="flame" size={13} />
          <span class="tb-word">{tl('Heatmap')}</span>
        </button>
        </Show>
        </Show>
        <Show when={footprintOn()}>
          <span class="sep" />
          <span class="fp-inline">{footprintOptions()}</span>
          <button
            class="tb fp-fold"
            data-tip="The footprint's options"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              const left = e.currentTarget.offsetLeft - bar.scrollLeft;
              setFootprintMenu((v) => (v === null ? left : null));
            }}
          >
            <span>{tl('Options')}</span>
            <Icon name="chevron" size={10} />
          </button>
        </Show>
        <Show when={tpoShown()}>
          <button
            ref={tpoButton}
            class="tb"
            data-tip="TPO quick settings"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={() => setTpoMenu((v) => (v === null ? tpoButton.offsetLeft - bar.scrollLeft : null))}
          >
            <Icon name="chevron" size={11} />
          </button>
        </Show>
        <span class="sep" />
        <button class="tb" aria-label={tl('Add an indicator')} data-tip="Add an indicator" onClick={() => setOverlay({ kind: 'indicators', panelId: id })}>
          <Icon name="indicators" size={13} />
          <span class="tb-word">{tl('Indicators')}</span>
          <Show when={studyCount() > 0}>
            <span class="dim">{studyCount()}</span>
          </Show>
        </button>
        <Show when={!props.training}>
          <button
            class="tb replay-btn"
            classList={{ on: replayOpen() }}
            aria-label={tl('Bar replay')}
            data-tip="Bar replay — pick a bar, hide what came after it, and play the market forward from there"
            onClick={() => (replayOpen() ? replayToRealTime(true) : pickReplayBar())}
          >
            <Icon name="replay" size={13} />
            <span>{tl('Replay')}</span>
          </button>
          <button class="tb" classList={{ on: !!tester()?.open }} aria-label={tl('Strategy tester')} data-tip="Strategy tester — backtest a strategy on this chart’s bars, worked out in your browser" onClick={toggleTester}>
            <Icon name="flask" size={13} />
            <span class="tb-word">{tl('Backtest')}</span>
          </button>
        </Show>
        <span class="sep" />
        <button
          class="tb"
          data-tip="Copy a 4K picture of this chart · alt K — hold shift to save the file"
          aria-label={tl('Copy a picture of this chart')}
          onClick={(e) => capture(e.shiftKey)}
        >
          <Icon name="camera" size={13} />
        </button>
        <span class="spacer" />
        {/* Beside the stream's badge, where a chart that did not load is looked at; never over the bars. */}
        <Show when={stuck()}>
          <button class="chart-refresh" onClick={() => sendMarket(true)}>
            ↻ {tl('Refresh chart')}
          </button>
        </Show>
        <LiveBadge market={market()} live={status().live} relayed={status().relayed} price={price()} replay={replaying()} />
      </div>

      <Show when={footprintMenu()} keyed>
        {(left) => (
          <div class="menu fp-menu" ref={fitMenu} style={{ left: `${left}px`, top: '25px' }} onPointerDown={(e) => e.stopPropagation()}>
            <div class="group">{footprintOptions()}</div>
          </div>
        )}
      </Show>

      <Show when={typeMenu()} keyed>
        {(left) => (
          <div class="menu type-menu" role="menu" style={{ left: `${Math.max(0, Math.min(left, box.clientWidth - 200))}px`, top: '25px' }} onPointerDown={(e) => e.stopPropagation()}>
            <For each={chartTypes()}>
              {(t) => (
                <button role="menuitemradio" aria-checked={chartType() === t.value} classList={{ cur: chartType() === t.value }} onClick={() => setChartType(t.value)}>
                  <Icon name={t.icon} size={14} />
                  <span>{tl(t.label)}</span>
                  <Show when={chartType() === t.value}>
                    <Icon name="check" size={13} stroke={2.2} />
                  </Show>
                </button>
              )}
            </For>
          </div>
        )}
      </Show>

      <Show when={tpoMenu()} keyed>
        {(left) => (
          <div class="menu" style={{ left: `${Math.max(0, Math.min(left - 170, box.clientWidth - 250))}px`, top: '25px', width: '240px' }} onPointerDown={(e) => e.stopPropagation()}>
            {/* How long a profile runs: the one picked is remembered for the next TPO chart. */}
            <div class="menu-head">{tl('Period')}</div>
            <div class="group tpo-periods">
              <For each={fittingSplits()}>
                {(sp) => (
                  <button classList={{ cur: split() === sp.value }} onClick={() => setTpoSplit(sp.value)}>
                    {tl(sp.label)}
                  </button>
                )}
              </For>
            </div>
            <hr />
            {/* A whole look in one click; "Custom" once anything is changed by hand. */}
            <div class="menu-head">
              {tl('Preset')}
              <span class="dim">{tl(tpoPreset(props.panel.tpoSettings) || 'Custom')}</span>
            </div>
            <div class="group tpo-periods">
              <For each={Object.keys(TPO_PRESETS)}>
                {(name) => (
                  <button classList={{ cur: tpoPreset(props.panel.tpoSettings) === name }} data-tip={TPO_PRESET_TIPS[name]} onClick={() => patchPanel(id, { tpoSettings: withTpoPreset(props.panel.tpoSettings, name) })}>
                    {tl(name)}
                  </button>
                )}
              </For>
            </div>
            <hr />
            {/* The options read most often, a click away; kept inside the panel. */}
            <For
              each={[
                { value: 'brightness', label: 'Brightness' },
                { value: 'solid', label: 'Solid colour' },
                { value: 'heatmap', label: 'Heat map' },
                { value: 'candle', label: 'Candle up/down' },
              ]}
            >
              {(mode) => (
                <button classList={{ cur: tpoValue(props.panel.tpoSettings, 'blockMode') === mode.value }} onClick={() => tpoSet('blockMode', mode.value)}>
                  {tl(mode.label)}
                </button>
              )}
            </For>
            {/* Levels first, each with its own options indented under it and off while it is; then how the profile is drawn. */}
            <For
              each={[
                { head: 'Levels' },
                { key: 'poc', label: 'Point of control', tip: 'The price most brackets traded at' },
                { key: 'nakedPoc', label: 'Naked POC', tip: NAKED_TIP, of: 'poc' },
                { key: 'vaRays', label: 'Value area rays', tip: 'Lines at the value area high and low' },
                { key: 'singlePrints', label: 'Single prints', tip: 'Rows only one bracket traded, inside the profile: gaps price tends to come back and fill' },
                { key: 'spLabels', label: 'Single print labels', tip: 'Each run’s price range and rows beside it', of: 'singlePrints' },
                { key: 'tailLabels', label: 'Tails', tip: 'Two or more single prints at the very low (BT) or high (ST), named with their range' },
                { key: 'poor', label: 'Poor high low', tip: 'A high or low two brackets or more share, with no tail: unfinished business' },
                { key: 'ib', label: 'Initial balance', tip: 'The first hour’s range on 30-minute bars' },
                { key: 'ibTargets', label: 'IB targets', tip: '1.5× and 2× the range out from the high and the low', of: 'ib' },
                { head: 'Display' },
                { key: 'letters', label: 'Letters in blocks', tip: 'Each block’s bracket letter, once zoomed in far enough to read' },
                { key: 'highlight', label: 'Highlight start end', tip: 'The open’s block and the close’s block in their own colours' },
                { key: 'sessionHeader', label: 'Session header', tip: 'Each profile’s session or day written over it' },
                { key: 'stats', label: 'Header stats', tip: 'A few lines over each profile: its shape, range and rotation, and where it opened' },
                { key: 'statShape', label: 'Shape', tip: 'D, P, b or DD: where the brackets sit in the range', of: 'stats' },
                { key: 'statRange', label: 'Range and rotation', tip: 'The high to low, and the rotation factor: each bracket’s high and low against the one before, +1 up, −1 down', of: 'stats' },
                { key: 'statOpen', label: 'Open and 80% rule', tip: 'Where it opened against the last profile’s value area; the 80% rule once it is back inside for an hour, ✓ once at the far side', of: 'stats' },
                { key: 'dayType', label: 'Day type', tip: 'Each day’s type, from its initial balance and how far price went past it' },
                { key: 'vp', label: 'Volume profile', tip: 'Volume against time, beside each profile' },
              ]}
            >
              {(item) =>
                item.key === undefined ? (
                  <>
                    <hr />
                    <div class="menu-head">{tl(item.head)}</div>
                  </>
                ) : (
                  <button classList={{ sub: !!item.of }} disabled={!!item.of && !tpoOn(item.of)} data-tip={item.tip} onClick={() => tpoSet(item.key, tpoOn(item.key) ? '0' : '1')}>
                    {tl(item.label)}
                    <span class={tpoOn(item.key) ? 'bull' : 'dim'}>{tl(tpoOn(item.key) ? 'on' : 'off')}</span>
                  </button>
                )
              }
            </For>
            <hr />
            <button
              onClick={() => {
                setTpoMenu(null);
                setOverlay({ kind: 'tpoSettings', panelId: id });
              }}
            >
              {tl('TPO settings…')}
            </button>
          </div>
        )}
      </Show>

      <Show when={tfMenu()} keyed>
        {(left) => (
          <TimeframeMenu
            current={timeframe()}
            up={mobile()}
            pinned={props.paired}
            left={left}
            fit={fitMenu}
            onPick={(tf) => {
              setPanelTimeframe(id, tf);
              setTfMenu(null);
            }}
          />
        )}
      </Show>

      <div class="chartwrap">
        {/* Its own rail when it is the only chart; several share one at the workspace's left. */}
        <Show when={(props.training || !sharedRail()) && !mobile()}>
          <DrawingRail target={() => (controllersChanged(), chartControllers.get(id))} />
        </Show>

        <div
          ref={box}
          class="canvasbox"
          classList={{ 'replay-picking': replayPicking(), 'price-picking': !!pricePick() }}
          style={{ cursor: pricePick() ? 'crosshair' : cursor() }}
          onPointerDown={(e) => {
            if (e.button === 2) return;
            replayPress = local(e);
            box.setPointerCapture(e.pointerId);
            fingerLast = e.pointerType === 'touch';
            setFingered(fingerLast);
            setHolding(null);
            dropHold();
            keepCrosshair = false;
            if (e.pointerType === 'touch') {
              fingers.set(e.pointerId, local(e));
              if (fingers.size === 1) {
                const at = local(e);
                holdFrom = at;
                holdTimer = setTimeout(() => {
                  holdTimer = undefined;
                  send({ t: 'pointer', id: sid, kind: 'hold', x: at.x, y: at.y, button: 0, touch: true });
                  keepCrosshair = true;
                  setHolding(at);
                  navigator.vibrate?.(8);
                }, HOLD_MS);
              }
              if (fingers.size >= 2) {
                // The first finger was panning or drawing: it is let go where
                // it stands rather than finishing whatever it began.
                if (!spent) pointer('leave', e);
                spent = true;
                const now = between();
                pinch = now && { spread: now.spread, x: now.x };
                return;
              }
              if (spent) return;
            }
            pointer('down', e);
          }}
          onPointerMove={(e) => {
            setPointerX(local(e).x);
            if (e.pointerType !== 'touch') setFingered(false);
            if (e.pointerType === 'touch') {
              if (!fingers.has(e.pointerId)) return;
              fingers.set(e.pointerId, local(e));
              // Moved before the hold came due: a pan, not a hold.
              const p = local(e);
              if (holdFrom && Math.hypot(p.x - holdFrom.x, p.y - holdFrom.y) > HOLD_SLOP) dropHold();
              if (keepCrosshair && fingers.size === 1) setHolding(p);
              const now = between();
              if (now && pinch) {
                if (pinch.spread > 0 && now.spread > 0) {
                  const dy = -Math.log(now.spread / pinch.spread) / 0.002;
                  if (Math.abs(dy) > 0.5) send({ t: 'wheel', id: sid, x: now.x, y: now.y, dx: 0, dy });
                }
                // A wheel carries one or the other: the engine pans when dx
                // leads and zooms when dy does, so the slide goes on its own.
                const slide = now.x - pinch.x;
                if (Math.abs(slide) >= 1) send({ t: 'wheel', id: sid, x: now.x, y: now.y, dx: -slide, dy: 0 });
                pinch = { spread: now.spread, x: now.x };
                return;
              }
              if (spent) return;
            }
            pointer('move', e);
          }}
          onPointerUp={(e) => {
            if (box.hasPointerCapture(e.pointerId)) box.releasePointerCapture(e.pointerId);
            dropHold();
            setHolding(null);
            if (e.pointerType === 'touch' && lift(e)) return;
            if (e.button !== 2) pointer('up', e);
            const p = local(e);
            // A price field waiting for one: a click (not a drag, which still pans) fills it.
            const pick = pricePick();
            const at = legend()?.cursor?.price;
            if (pick && e.button === 0 && at && at > 0 && replayPress && Math.hypot(p.x - replayPress.x, p.y - replayPress.y) <= REPLAY_CLICK_SLOP) pick.set(at);
            if (replayPicking() && e.button === 0 && replayPress && Math.hypot(p.x - replayPress.x, p.y - replayPress.y) <= REPLAY_CLICK_SLOP && p.x >= plotLeft() && p.x < plotRight()) replayFrom(p.x);
          }}
          onPointerCancel={(e) => {
            dropHold();
            setHolding(null);
            keepCrosshair = false;
            if (e.pointerType !== 'touch' || !lift(e)) pointer('leave', e);
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === 'touch' && keepCrosshair) {
              keepCrosshair = false;
              return;
            }
            pointer('leave', e);
          }}
          onDblClick={(e) => pointer('dblclick', e)}
          onContextMenu={(e) => {
            e.preventDefault();
            if (fingerLast) return;
            // While drawing, a right-click cancels it, and puts the tool down.
            if (tool() !== '') {
              setTool('');
              return;
            }
            const p = local(e);
            setDrawMenu(null);
            // On an alert's line or badge: that alert's own menu, not the chart's.
            const over = hoveredAlert();
            if (over) {
              setMenu(null);
              setAlertMenu({ id: over.alert.id, x: Math.max(0, Math.min(p.x, box.clientWidth - 200)), y: Math.max(0, Math.min(p.y, box.clientHeight - 80)) });
              return;
            }
            // On the price scale: the scale's own menu.
            if (axisX() > 0 && (p.x < plotLeft() || p.x >= plotRight())) {
              setMenu({ x: Math.max(0, Math.min(p.x, box.clientWidth - 220)), y: Math.max(0, Math.min(p.y, box.clientHeight - 170)), axis: true });
              return;
            }
            // On a drawing: that drawing's own menu, a locked one's too; else the chart's.
            void call('drawingAt', { id: sid, x: p.x, y: p.y }).then((hit) => {
              if (hit !== null && drawings().some((d) => d.id === hit)) {
                setMenu(null);
                setOrderOpen(false);
                setDrawMenu({ id: hit, x: Math.max(0, Math.min(p.x, box.clientWidth - 200)), y: Math.max(0, Math.min(p.y, box.clientHeight - 290)) });
                return;
              }
              // On a TPO profile: that profile's own menu, over the chart's.
              const profile = tpoShown() ? (legend()?.tpo ?? undefined) : undefined;
              const fill = fillable();
              setMenu({ x: Math.max(0, Math.min(p.x, box.clientWidth - 220)), y: Math.max(0, Math.min(p.y, box.clientHeight - (profile ? 300 : fill === undefined ? 120 : 150))), tpo: profile, fill });
            });
          }}
        >
          {/* A hairline over the chart while the footprint is fetched or filled: how far, or that something is under way. */}
          <Show when={hand()?.error()} keyed>
            {(e) => <div class="fp-error" role="status">{tl(e.text)}</div>}
          </Show>
          <Show when={fpProgress()}>
            {(p) => <div class="fp-progress" classList={{ busy: p().share === 'busy' }} style={{ width: p().share === 'busy' ? undefined : `${Math.max(2, Math.round((p().share as number) * 100))}%` }} />}
          </Show>
          <Show when={DEBUG}>
            <div class="debug-line">
              {(tick(), `${sid} · panel ${market()} ${timeframe()} · engine ${status().market ?? '–'} ${status().timeframe ?? ''} ${status().loading ? 'loading' : 'ready'} ${status().bars} bars${status().error ? ` · ${status().error}` : ''} · sent ${marketSends} · worker ${((Date.now() - heardAt) / 1000).toFixed(1)}s ago · ${ping()}`)}
            </div>
          </Show>
          <Show when={replayPicking() && legend()?.barX}>
            {(x) => (
              <>
                <div class="replay-after" style={{ left: `${x()}px`, width: `${Math.max(0, plotRight() - x())}px` }} />
                <div class="replay-line" style={{ left: `${x()}px` }} />
              </>
            )}
          </Show>
          <Show when={replayOpen()}>
            <div class="replay-bar" classList={{ top: footprintOn() && props.panel.footprintStats === true }} onPointerDown={(e) => e.stopPropagation()}>
              <button class="tb" classList={{ on: replayPicking() }} data-tip="Pick the bar to replay from" onClick={pickReplayBar}>
                <Icon name="replay" size={13} />
                <span class="label">{tl('Select bar')}</span>
              </button>
              <span class="sep" />
              <button
                class="tb"
                aria-label={replayPlaying() ? tl('Pause') : tl('Play')}
                data-tip={replayPlaying() ? 'Pause' : 'Play'}
                disabled={!replaying() || replayState().ended}
                onClick={() => setReplayPlaying((v) => !v)}
              >
                <Icon name={replayPlaying() ? 'pause' : 'play'} size={13} />
              </button>
              <button class="tb" aria-label={tl('Forward one step')} data-tip="Forward one step" disabled={!replaying() || replayState().ended} onClick={() => send({ t: 'replayStep', id: sid, ms: replayStepMs() })}>
                <Icon name="stepForward" size={13} />
              </button>
              <select class="box num" aria-label={tl('Replay speed')} data-tip="Steps a second" value={String(replaySpeed())} onChange={(e) => setReplaySpeed(Number(e.currentTarget.value))}>
                <For each={REPLAY_SPEEDS}>{(speed) => <option value={String(speed)} selected={speed === replaySpeed()}>{speed}{tl('x')}</option>}</For>
              </select>
              <Show when={replaySteps().length > 0}>
                <select class="box num" aria-label={tl('Replay step')} data-tip="How far a step goes: a whole bar of the chart, or part of one" onChange={(e) => setReplayStepMs(Number(e.currentTarget.value))}>
                  <option value="0" selected={replayStepMs() === 0}>
                    {tfLabel(timeframe())}
                  </option>
                  <For each={replaySteps()}>{(step) => <option value={String(step.ms)} selected={step.ms === replayStepMs()}>{tl(step.label)}</option>}</For>
                </select>
              </Show>
              <Show when={replayAt()}>{(at) => <span class="num when">{formatDateTime(at()).slice(0, 16)}</span>}</Show>
              <span class="sep" />
              <button class="tb" data-tip="Jump to real-time" aria-label={tl('Jump to real-time')} disabled={!replaying()} onClick={() => replayToRealTime(false)}>
                <Icon name="realTime" size={13} />
              </button>
              <button class="iconbtn" aria-label={tl('Close replay')} data-tip="Close the replay and go back to real-time" onClick={() => replayToRealTime(true)}>
                <Icon name="close" size={11} />
              </button>
            </div>
          </Show>
          <Show when={tool() !== '' || selected() !== null || drawError() || replayPicking()}>
            <div class="hint" classList={{ 'over-replay': replayOpen() && !(footprintOn() && props.panel.footprintStats === true) }}>
              {replayPicking() ? tlf('{0} the bar to replay from: every bar after it is hidden{1}', mobile() ? tl('Tap') : tl('Click'), mobile() ? '' : ' · esc cancels') : tool() ? tl(mobile() && engineKind(tool()) !== 'brush' ? TOUCH_STEPS : TOOL_STEPS[tool()]) : selected() !== null ? tl('Drawing selected · double-click for settings · Delete removes it, esc deselects') : ''}
              <Show when={drawError()}>{(err) => <span class="warn"> ▲ {err()}</span>}</Show>
            </div>
          </Show>
          <Show when={pattern()}>
            {(p) => (
              <div class="pattern-bar" onPointerDown={(e) => e.stopPropagation()}>
                <span class={p().side === 'bear' ? 'bear' : 'bull'}>{p().side === 'bear' ? '▼' : '▲'} {tl('Three drives')}</span>
                <span class="dim">
                  {p().stage === 'line' ? tl('at the line · not confirmed yet') : tlf('score {0}{1}', p().score, p().divergence ? ' · RSI divergence' : '')}
                  {p().limit ? tlf(' · limit {0}', formatPrice(p().limit!.price, digitsFor(p().market, p().limit!.price))) : ''}
                </span>
                <button class="tb" data-tip="Save the line and the circles as drawings on this chart" onClick={() => keepPattern(p())}>
                  {tl('Keep drawings')}
                </button>
                <button class="iconbtn" aria-label={tl('Close the pattern')} data-tip="Close — nothing is saved" onClick={() => setShownPattern(null)}>
                  <Icon name="close" size={11} />
                </button>
              </div>
            )}
          </Show>
          <Show when={traded()}>
            {(s) => (
              <div class="pattern-bar" onPointerDown={(e) => e.stopPropagation()}>
                <span>{tl(s().title)}</span>
                <span class={s().tone}>{s().summary}</span>
                <button class="tb" data-tip="Save them as drawings on this chart: pictures of these trades, not new ones" onClick={() => keepTrades(s())}>
                  {tl('Save drawings')}
                </button>
                <button class="iconbtn" aria-label={tl('Close the trades')} data-tip="Close — nothing is saved" onClick={() => setShownTrades(null)}>
                  <Icon name="close" size={11} />
                </button>
              </div>
            )}
          </Show>
          <Show when={editing() === null && selectedDrawing()}>
            {(d) => <DrawingToolbar drawing={d()} onRestyle={(patch) => restyle(d(), patch)} onSettings={() => setEditing(d().id)} onDelete={() => void deleteDrawing(d().id)} />}
          </Show>
          <Show when={legend()?.mark}>{(m) => <ChartMark x={m().x} y={m().y} paused={paused()} />}</Show>
          <Show when={clock()}>
            {(c) => (
              <button
                class="alert-add"
                style={{ left: `${props.panel.axisLeft ? plotLeft() + 4 : axisX() - 22}px`, top: `${c().y - 9}px` }}
                data-tip={tlf('Add alert at {0}', formatPrice(c().price, digitsFor(market(), c().price)))}
                onPointerEnter={() => setOverClock(c())}
                onPointerLeave={() => setOverClock(null)}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  addAlertAt(c().price);
                  setOverClock(null);
                }}
              >
                <Icon name="alarm" size={13} />
              </button>
            )}
          </Show>
          <Show when={heatOn()}>
            <Heatmap sid={sid} panel={props.panel} gl={chart.gl} box={box} menu={heatMenu()} onMenu={setHeatMenu} finger={fingerCursor()} />
          </Show>
          <Show when={hoveredCell()}>
            {(h) => (
              <FootprintLens cell={h()} box={box} market={market()} />
            )}
          </Show>
          <Show when={trainingCard()}>
            {(card) => (
              <div class="trade-card" style={{ left: `${Math.min(pointerX() + 14, box.clientWidth - 250)}px`, top: `${legend()!.cursor!.y + 14}px` }}>
                {card()}
              </div>
            )}
          </Show>
          <Show when={hoveredFlow()}>{(h) => <FlowLens mark={h().mark} x={h().x} y={h().y} box={box} market={market()} />}</Show>
          <Show when={!props.training && hoveredEntry()}>
            {(h) => (
              <LiveEntry
                shape={(liveShapes()[market()] ?? [])[-2_000_000 - h().id]}
                market={market()}
                y={h().y}
                axisRight={(box?.clientWidth ?? 0) - plotRight()}
                onEnter={() => setOverEntry(h())}
                onLeave={() => dragging() || setOverEntry(null)}
                onDrag={(e, side) => startExitDrag(e, side, h())}
              />
            )}
          </Show>
          <Show when={exitDrag()}>
            {(d) => (
              <div class="live-ghost" classList={{ tp: d().side === 'tp', sl: d().side === 'sl' }} style={{ top: `${d().y}px`, left: `${plotLeft()}px`, width: `${axisX()}px` }}>
                <span>{tl(d().text)}</span>
              </div>
            )}
          </Show>
          <Show when={hoveredAlert()}>
            {(h) => (
              <div
                class="alert-label"
                // In the line's own colour, whole: a faint line's label must still read.
                style={{ right: `${(box?.clientWidth ?? 0) - plotRight() + 22}px`, top: `${h().y - 11}px`, '--al': h().alert.style?.color?.slice(0, 7) }}
                onPointerEnter={() => setOverAlert({ id: h().alert.id, y: h().y })}
                onPointerLeave={() => setOverAlert(null)}
                onPointerDown={(e) => e.stopPropagation()}
              >
                <span>{titleOf(h().alert)}</span>
                <button
                  data-tip="Line style — colour, opacity, thickness"
                  aria-label={tl('Style this alert\'s line')}
                  onClick={(e) => {
                    e.stopPropagation();
                    setAlertStyling(h().alert.id);
                  }}
                >
                  <Icon name="settings" size={12} />
                </button>
                <button
                  data-tip="Delete this alert"
                  aria-label={tl('Delete this alert')}
                  onClick={(e) => {
                    e.stopPropagation();
                    setOverAlert(null);
                    deleteAlert(h().alert.id).catch((err) => toast({ tone: 'warn', title: 'Alert not deleted', body: errorText(err) }));
                  }}
                >
                  <Icon name="trash" size={12} />
                </button>
              </div>
            )}
          </Show>
          {/* Faint, behind the bars' meaning: the market, its exchange and timeframe, and the reader's own line (Settings → General). */}
          <Show when={doc.theme[WATERMARK.on] === '1' && axisX() > 0 && paneShown('price')}>
            <Watermark market={market()} timeframe={timeframe()} left={plotLeft()} width={axisX()} top={priceTop()} height={priceBottom() - priceTop()} />
          </Show>
          <div class="legend" style={{ left: plotLeft() ? `${plotLeft() + 6}px` : undefined, top: priceTop() ? `${priceTop() + 4}px` : undefined, display: paneShown('price') ? undefined : 'none' }}>
            <div class="line">
              <span class="title" classList={{ inuse: props.paired && !props.barless }}>{symbolOf(market())}</span>
              <span class="dim where">
                <Show when={shows(LEGEND.bar)}>
                  {tfLabel(timeframe())}
                  {split() ? ` · TPO ${tl(TPO_SPLITS.find((t) => t.value === split())?.label)}` : ''} · {venueLabel(market())}
                </Show>
                <Show when={fpNote() ?? fillNote()}>
                  {(note) => (
                    <span class="dim" classList={{ warn: note().warn }} data-tip={note().tip}>
                      {` · ${tl(note().text)}`}
                    </span>
                  )}
                </Show>
              </span>
              <Show when={shows(LEGEND.bar) && legend()}>
                {(l) => (
                  <>
                    {/* Each figure apart from its letter, coloured as its bar: run together, O3.2316H… was hard to read. */}
                    <span class="num ohlc" classList={{ bull: l().up, bear: !l().up }}>
                      <For each={l().ohlc.split(/\s+/)}>
                        {(part) => (
                          <span>
                            <i>{part[0]}</i>
                            {part.slice(1)}
                          </span>
                        )}
                      </For>
                    </span>
                    <span class="num" classList={{ bull: l().up, bear: !l().up }}>
                      {l().change}
                    </span>
                    <span class="num dim vol">{l().volume}</span>
                  </>
                )}
              </Show>
            </div>
            <Show when={!props.panel.legendShut}>
              <For each={layers()}>{(layer) => <LayerRow label={named(layerLabel(layer.id, layer.label))} off={hidden().has(layer.id) || chartView().hideIndicators} locked={chartView().lockIndicators} onToggle={() => toggleLayer(layer.id)} onRemove={() => removeLayer(layer.id)} onSettings={() => editStudy(layer.id)} />}</For>
            </Show>
            <For each={props.panel.legendShut ? [] : topStudies()}>{(s) => studyRow(s)}</For>
            {/* The list's own handle, under it: folded, the count is all that
                says what is down there. */}
            <Show when={folded() > 0}>
              <button
                class="fold"
                classList={{ shut: props.panel.legendShut }}
                data-tip={props.panel.legendShut ? tlf('Show the {0} layers and indicators', folded()) : 'Hide them'}
                aria-label={props.panel.legendShut ? tlf('Show the {0} layers and indicators', folded()) : tl('Hide the layers and indicators')}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => patchPanel(id, { legendShut: !props.panel.legendShut })}
              >
                <Icon name="chevron" size={11} stroke={2.2} />
                <Show when={props.panel.legendShut}>
                  <span class="count num">{folded()}</span>
                </Show>
              </button>
            </Show>
          </div>
          {/* A pane's own studies at its own top; the one handle above folds them with the rest.
              Its buttons at its top right, by the price axis, fold with them. */}
          <For each={paneGroups().filter(paneShown)}>
            {(group) => (
              <>
                <Show when={!props.panel.legendShut}>
                  <div class="legend pane-legend" style={{ top: `${(paneTops().get(group) ?? 0) + 3}px`, left: plotLeft() ? `${plotLeft() + 6}px` : undefined }}>
                    <For each={paneStudies(group)}>{(s) => studyRow(s)}</For>
                  </div>
                <div class="pane-tools" classList={{ open: toolsOpen() === group }} style={{ top: `${(paneTops().get(group) ?? 0) + 3}px`, left: `${plotRight() - 4}px` }} onPointerDown={(e) => e.stopPropagation()}>
                  <button class="more" data-tip="Pane buttons" aria-label={tl('Pane buttons')} aria-expanded={toolsOpen() === group} onClick={() => setToolsOpen((g) => (g === group ? null : group))}>
                    <Icon name={toolsOpen() === group ? 'close' : 'more'} size={15} />
                  </button>
                  <Show when={paneMove(group)}>
                    {(m) => (
                      <button data-tip={m().tip} aria-label={m().tip} onClick={() => m().move()}>
                        <Icon name={m().icon} size={15} />
                      </button>
                    )}
                  </Show>
                  <Show when={!strips().includes(group)}>
                    <Show when={stacking().indexOf(group) > 0}>
                      <button data-tip="Move pane up" aria-label={tl('Move pane up')} onClick={() => movePane(group, -1)}>
                        <Icon name="up" size={15} />
                      </button>
                    </Show>
                    <Show when={stacking().indexOf(group) < stacking().length - 1}>
                      <button data-tip="Move pane down" aria-label={tl('Move pane down')} onClick={() => movePane(group, 1)}>
                        <Icon name="down" size={15} />
                      </button>
                    </Show>
                  </Show>
                  <button data-tip="Remove this pane's indicators" aria-label={tl('Remove this pane\'s indicators')} onClick={() => removePane(group)}>
                    <Icon name="trash" size={15} />
                  </button>
                  <Show when={!strips().includes(group)}>
                    <button classList={{ on: shut().includes(group) }} data-tip={shut().includes(group) ? 'Open pane' : 'Collapse pane'} aria-label={tl(shut().includes(group) ? 'Open pane' : 'Collapse pane')} onClick={() => toggleShut(group)}>
                      <Icon name="minimize" size={15} />
                    </button>
                    <button classList={{ on: maxed() === group }} data-tip={maxed() === group ? 'Restore panes' : 'Maximize pane'} aria-label={tl(maxed() === group ? 'Restore panes' : 'Maximize pane')} onClick={() => toggleMax(group)}>
                      <Icon name="maximize" size={15} />
                    </button>
                  </Show>
                </div>
                </Show>
              </>
            )}
          </For>
          <Show when={drawMenu() && drawings().find((d) => d.id === drawMenu()!.id)} keyed>
            {(d) => {
              const m = drawMenu()!;
              const act = (fn: () => void) => () => {
                setDrawMenu(null);
                fn();
              };
              const set = (patch: Style) => void changeDrawing(d.id, { style: { ...d.style, ...patch } });
              return (
                <div class="menu draw-menu" style={{ left: `${m.x}px`, top: `${m.y}px` }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
                  <button onClick={act(() => setEditing(d.id))}>
                    <Icon name="settings" size={14} />
                    {tl('Settings')}
                  </button>
                  <button onClick={act(() => void saveDrawing({ kind: d.kind, points: d.points, label: d.label, style: d.style, timeframe: d.timeframe }))}>
                    <Icon name="copy" size={14} />
                    {tl('Clone')}
                  </button>
                  <button onClick={act(() => copyDrawing(d))}>
                    <Icon name="clipboard" size={14} />
                    {tl('Copy')}<span class="dim">Ctrl+C</span>
                  </button>
                  <button classList={{ cur: orderOpen() }} onClick={() => setOrderOpen((v) => !v)}>
                    <Icon name="layers" size={14} />
                    {tl('Visual order')}<span class="dim">{orderOpen() ? '▾' : '▸'}</span>
                  </button>
                  <Show when={orderOpen()}>
                    <For each={ORDER_MOVES}>
                      {([move, label]) => (
                        <button class="sub" onClick={act(() => moveDrawing(d.id, move))}>
                          {tl(label)}
                        </button>
                      )}
                    </For>
                  </Show>
                  <hr />
                  <button onClick={act(() => set({ locked: !d.style.locked }))}>
                    <Icon name={d.style.locked ? 'unlock' : 'lock'} size={14} />
                    {d.style.locked ? tl('Unlock') : tl('Lock')}
                  </button>
                  <button
                    onClick={act(() => {
                      if (selected() === d.id) setSelected(null);
                      set({ hidden: true });
                    })}
                  >
                    <Icon name="eyeOff" size={14} />
                    {tl('Hide')}
                  </button>
                  <button onClick={act(() => void deleteDrawing(d.id))}>
                    <Icon name="trash" size={14} />
                    {tl('Remove')}<span class="dim">Del</span>
                  </button>
                </div>
              );
            }}
          </Show>
          <Show when={alertMenu()}>
            {(m) => (
              <div class="menu" style={{ left: `${m().x}px`, top: `${m().y}px` }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
                <button
                  onClick={() => {
                    setAlertStyling(m().id);
                    setAlertMenu(null);
                  }}
                >
                  {tl('Line style…')}<span class="dim">{tl('colour, opacity, thickness')}</span>
                </button>
                <hr />
                <button
                  onClick={() => {
                    const id = m().id;
                    setAlertMenu(null);
                    deleteAlert(id).catch((err) => toast({ tone: 'warn', title: 'Alert not deleted', body: errorText(err) }));
                  }}
                >
                  {tl('Delete alert')}
                </button>
              </div>
            )}
          </Show>
          <Show when={menu()}>
            {(m) => (
              <div class="menu" style={{ left: `${m().x}px`, top: `${m().y}px` }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
                <Show when={m().axis}>
                  <ScaleMenu
                    panel={props.panel}
                    auto={autoScale()}
                    autoScale={() => send({ t: 'autoScale', id: sid })}
                    pick={(patch) => patchPanel(id, patch)}
                    close={() => setMenu(null)}
                  />
                </Show>
                <Show when={!m().axis}>
                <Show when={m().tpo}>
                  {(h) => (
                    <>
                      <button onClick={() => tpoEdit('toggleExpanded', h())}>
                        {h().expanded ? tl('Collapse') : tl('Expand')}
                        <span class="dim">{h().expanded ? tl('back to its shape') : tl('a column a bracket')}</span>
                      </button>
                      <button disabled={h().next === null} onClick={() => tpoEdit('mergeRight', h())}>
                        {tl('Merge right')}<span class="dim">→|</span>
                      </button>
                      <button disabled={h().prev === null} onClick={() => tpoEdit('mergeLeft', h())}>
                        {tl('Merge left')}<span class="dim">|←</span>
                      </button>
                      <button disabled={!h().merged && h().splitAt === null} onClick={() => tpoEdit('splitProfile', h())}>
                        {tl('Split profile')}<span class="dim">{h().merged ? tl('into its sessions') : h().splitAt !== null ? tl('at the pointer') : tl('expand it first')}</span>
                      </button>
                      <button classList={{ cur: tpoPrices() }} onClick={() => setTpoPrices((v) => !v)}>
                        {tl('Prices')}<span class="dim">{tpoPrices() ? '▾' : '▸'}</span>
                      </button>
                      <Show when={tpoPrices()}>
                        <For each={h().prices}>
                          {([name, value]) => (
                            <button
                              class="sub"
                              data-tip="Copy it"
                              onClick={() => {
                                const text = formatPrice(value, digitsFor(market(), value));
                                void navigator.clipboard?.writeText(text).then(() => toast({ tone: 'info', title: tlf('{0} copied', name), body: text }, 2_500));
                                setMenu(null);
                              }}
                            >
                              {name}
                              <span class="num">{formatPrice(value, digitsFor(market(), value))}</span>
                            </button>
                          )}
                        </For>
                      </Show>
                      <button
                        onClick={() => {
                          patchPanel(id, { tpoEdits: '' });
                          send({ t: 'resetView', id: sid });
                          setMenu(null);
                        }}
                      >
                        {tl('Reset chart')}<span class="dim">{tl('every profile as it was')}</span>
                      </button>
                      <hr />
                    </>
                  )}
                </Show>
                <Show when={m().fill !== undefined}>
                  <button
                    onClick={() => {
                      const time = m().fill!;
                      setMenu(null);
                      void hand()?.fill(market(), time, tfMs(timeframe()), recorded().get(market()) ?? 0);
                    }}
                  >
                    {tl('Fill footprint')}<span class="dim">{formatClock(m().fill!).slice(0, 5)}</span>
                  </button>
                  <hr />
                </Show>
                <button
                  onClick={() => {
                    send({ t: 'resetView', id: sid });
                    setMenu(null);
                  }}
                >
                  {tl('Reset chart view')}<span class="dim">Alt+R</span>
                </button>
                <button
                  data-tip="A double-click on the time axis goes back to it"
                  disabled={!parseView(props.panel[VIEW_FIELD[viewKind()]])}
                  onClick={() => {
                    keepViewDefault(viewKind(), props.panel[VIEW_FIELD[viewKind()]] ?? null);
                    toast({ tone: 'info', title: tl('Default view set'), body: tl('Double-click the time axis to go back to it') }, 3_000);
                    setMenu(null);
                  }}
                >
                  {tl('Set zoom and offset as default')}
                </button>
                <Show when={viewDefaults()[viewKind()]}>
                  <button
                    onClick={() => {
                      keepViewDefault(viewKind(), null);
                      setMenu(null);
                    }}
                  >
                    {tl('Clear default view')}
                  </button>
                </Show>
                <Show when={!autoScale()}>
                  <button
                    onClick={() => {
                      send({ t: 'autoScale', id: sid });
                      setMenu(null);
                    }}
                  >
                    {tl('Auto-scale price')}<span class="dim">{tl('follow the bars')}</span>
                  </button>
                </Show>
                <button
                  onClick={() => {
                    patchPanel(id, { log: !props.panel.log });
                    setMenu(null);
                  }}
                >
                  {props.panel.log ? tl('Linear price scale') : tl('Logarithmic price scale')}
                </button>
                <button
                  onClick={() => {
                    setMenu(null);
                    setOverlay({ kind: 'indicators', panelId: id });
                  }}
                >
                  {tl('Add indicator…')}
                </button>
                <hr />
                <button
                  disabled={offline() !== null}
                  onClick={() => {
                    setMenu(null);
                    setTool('horizontal');
                  }}
                >
                  {tl('Draw a level')}<span class="dim">{tl('tool')}</span>
                </button>
                <Show when={copied()}>
                  <button
                    disabled={offline() !== null}
                    onClick={() => {
                      setMenu(null);
                      pasteDrawing();
                    }}
                  >
                    {tl('Paste drawing')}<span class="dim">Ctrl+V</span>
                  </button>
                </Show>
                </Show>
              </div>
            )}
          </Show>
        </div>
        <Show when={tester()?.open && testerBeside()}>{testerView()}</Show>
      </div>

      <Show when={studyEditing()?.panelId === id && studyEditing()!.id} keyed>
        {(target) => <StudySettings panel={props.panel} target={target} meta={(study) => studies().find((s) => s.id === study)} anchor={box} onClose={() => setStudyEditing(null)} />}
      </Show>
      {/* Keyed on the id, not the alert: the list is reloaded now and then, and
          a fresh copy of the same alert must not start the dialog over. */}
      <Show when={alertStyling()} keyed>
        {(alertId) => (
          <Show when={untrack(() => alertState.alerts.find((x) => x.id === alertId))}>
            {(a) => (
              <AlertStyleSettings
                title={titleOf(a())}
                style={a().style}
                onPreview={(style) => setAlertDraft({ id: alertId, style })}
                onApply={(style) => {
                  setAlertStyling(null);
                  // The draft stays drawn until the saved style replaces it, so the
                  // line does not flick back to its old look for the round trip.
                  setAlertDraft({ id: alertId, style });
                  styleAlert(alertId, style)
                    .catch((err) => toast({ tone: 'warn', title: 'Alert style not saved', body: errorText(err) }))
                    .finally(() => setAlertDraft((d) => (d?.style === style ? null : d)));
                }}
                onCancel={() => {
                  setAlertStyling(null);
                  setAlertDraft(null);
                }}
              />
            )}
          </Show>
        )}
      </Show>

      {/* Keyed on the id alone: each previewed change must not remount the dialog. */}
      <Show when={editing()} keyed>
        {(editId) => {
          const d = untrack(() => drawings().find((x) => x.id === editId));
          return (
            <Show when={d}>
              {(drawing) => (
                <DrawingSettings
                  drawing={drawing()}
                  points={() => drawings().find((x) => x.id === editId)?.points}
                  precision={untrack(() => price()?.precision ?? 2)}
                  timeframe={untrack(timeframe)}
                  onPreview={(patch) => previewDrawing(editId, patch)}
                  onCommit={(patch) => commitDrawing(drawing(), patch)}
                  onCancel={() => setEditing(null)}
                />
              )}
            </Show>
          );
        }}
      </Show>

      <Show when={layersOpen() === id}>
        <LayersPanel target={() => (controllersChanged(), chartControllers.get(id))} onClose={() => setLayersOpen(null)} />
      </Show>
      <Show when={drawSheet()}>
        <DrawingSheet target={() => (controllersChanged(), chartControllers.get(id))} onClose={() => setDrawSheet(false)} />
      </Show>
      <div class="rangebar" classList={{ mbar: mobile() }} hidden={props.barless}>
        <Show
          when={!mobile()}
          fallback={
            <>
              <Show when={!props.training}>
                {/* One button, the exchange's mark in it: a held finger opens the search, never selects the name. */}
                <button class="symbol sym-btn" aria-label={tl('Change symbol')} onClick={() => setOverlay({ kind: 'symbol', panelId: id, initial: '' })}>
                  <VenueTag market={market()} />
                  <span>{symbolOf(market())}</span>
                  <Icon name="chevron" size={10} />
                </button>
                <WatchlistToggle market={market()} />
                <button class="tb num on tf-now" aria-label={tlf('{0} — every timeframe', tfName(timeframe()))} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => openTfMenu(e.currentTarget)}>
                  <span>{tfLabel(timeframe())}</span>
                  <Icon name="chevron" size={10} />
                </button>
                <PhoneDesktops />
              </Show>
              <button class="tb draw-btn" aria-label={tl('Drawing tools')} onClick={() => setDrawSheet(true)}>
                <Icon name="tools" size={18} stroke={1.6} />
                <Icon name="chevron" size={10} />
              </button>
              <Show when={favsOnChart()}>
                <For each={drawFavs()}>
                  {(k) => (
                    <button class="tb draw-fav" classList={{ on: armedTool() === k }} aria-label={tl(toolName(k))} onClick={() => setArmedTool(armedTool() === k ? '' : k)}>
                      <Icon name={TOOLS.find((t) => t.kind === k)!.icon} size={16} />
                    </button>
                  )}
                </For>
              </Show>
            </>
          }
        >
          <For each={RANGES}>
            {(r) => (
              <button class="tb num range" data-tip={r.days === null ? 'Every loaded bar' : tlf('Zoom to the last {0}', r.label)} onClick={() => showRange(r.days)}>
                {tl(r.label)}
              </button>
            )}
          </For>
        </Show>
        <span class="spacer" />
        <Show when={status().error}>{(err) => <span class="warn" data-tip={err()}>▲ {err()} · </span>}</Show>
        <span class="dim num bars-info" data-tip={status().source === 'archive' ? 'Stored history, with the exchange filling the newest bars' : status().source === 'ratio' ? 'One market priced in the other: each bar of the first divided by the same bar of the second' : status().source === 'trades' ? 'Seconds: a month kept by the server for BTC and ETH, elsewhere built from live trades' : 'Candles from the exchange; this market is not archived here'}>
          {status().loading ? tl('loading… · ') : ''}
          {status().bars.toLocaleString('en-US')} {tl('bars')}{status().source ? ` · ${tlx('source', status().source!)}` : ''} · {zoneLabel()}
        </span>
        {/* With more than one thing on screen: this chart alone, and back. */}
        <Show when={!props.training && !mobile() && doc.root.kind === 'split'}>
          <button
            class="tb maxbtn"
            classList={{ on: isMaximized() }}
            aria-label={isMaximized() ? tl('Minimize, back to the layout') : tl('Maximize this chart')}
            data-tip={isMaximized() ? 'Back to the layout · alt ↵' : 'This chart alone, filling the workspace · alt ↵'}
            onClick={() => toggleMaximized(id)}
          >
            <Icon name={isMaximized() ? 'minimize' : 'maximize'} size={11} />
            <span>{isMaximized() ? tl('Minimize') : tl('Maximize')}</span>
          </button>
        </Show>
        <span class="sep" />
        <button
          class="tb"
          classList={{ on: autoScale() }}
          data-tip="Auto scale — the price axis follows the bars on screen. Dragging the chart up or down, or dragging the price axis, turns it off; click to turn it back on."
          onClick={() => send({ t: 'autoScale', id: sid })}
        >
          <span>AUTO</span>
        </button>
        <button class="tb" classList={{ on: !props.panel.log }} data-tip="Linear price axis" onClick={() => patchPanel(id, { log: false })}>
          <span>LIN</span>
        </button>
        <button class="tb" classList={{ on: props.panel.log }} data-tip="Logarithmic price axis — equal percentage moves take equal space" onClick={() => patchPanel(id, { log: true })}>
          <span>LOG</span>
        </button>
        <button class="tb" data-tip="Reset view — the last bars, every axis autoscaling" onClick={() => send({ t: 'resetView', id: sid })}>
          <Icon name="reset" size={11} />
        </button>
      </div>
      <Show when={tester()?.open && !testerBeside()}>{testerView()}</Show>
    </div>
  );
}

function LayerRow(props: {
  label: string;
  off: boolean;
  /** The rail's lock: the buttons put away and a double click opens nothing. */
  locked?: boolean;
  onToggle(): void;
  onRemove?: () => void;
  onSettings?: () => void;
  values?: { color: string; text: () => string }[];
  stats?: { label: string; value: string }[];
}) {
  return (
    <div class="layer" classList={{ off: props.off }}>
      <span
        class="name"
        onDblClick={(e) => {
          // Not the chart's own double click as well.
          e.stopPropagation();
          if (!props.locked) props.onSettings?.();
        }}
      >
        {tl(props.label)}
      </span>
      {/* After the first figure the rest are extra: a narrow chart leaves them out (styles.css). */}
      <For each={props.values ?? []}>
        {(v, i) => (
          <span class="val" classList={{ extra: i() > 0 }} style={{ color: v.color }}>
            {v.text()}
          </span>
        )}
      </For>
      <For each={props.stats ?? []}>
        {(s) => (
          <span class="dim">
            {tl(s.label)} <span class="val muted">{s.value}</span>
          </span>
        )}
      </For>
      {/* Only the buttons keep the press: a drag that starts on the legend text still pans. */}
      {/* Hide first, then settings. */}
      <Show when={!props.locked}>
        <span class="btns" onPointerDown={(e) => e.stopPropagation()}>
          {/* A script's error, copied whole: the legend's own text cannot be selected over the chart. */}
          <Show when={props.stats?.find((s) => s.label === 'Error')}>
            {(err) => (
              <button
                data-tip="Copy the error"
                aria-label={tl('Copy the error')}
                onClick={() =>
                  navigator.clipboard.writeText(`Frost Script error in ${props.label}: ${err().value}`).then(
                    () => toast({ tone: 'info', title: 'Copied the error' }),
                    (e) => toast({ tone: 'warn', title: 'Not copied', body: errorText(e) }),
                  )
                }
              >
                <Icon name="copy" size={15} />
              </button>
            )}
          </Show>
          <button data-tip={props.off ? 'Show' : 'Hide'} aria-label={props.off ? tl('Show') : tl('Hide')} onClick={() => props.onToggle()}>
            <Icon name={props.off ? 'eyeOff' : 'eye'} size={15} />
          </button>
          <Show when={props.onSettings}>
            {(open) => (
              <button data-tip="Settings" aria-label={tl('Settings')} onClick={() => open()()}>
                <Icon name="settings" size={15} />
              </button>
            )}
          </Show>
          <Show when={props.onRemove}>
            {(remove) => (
              <button data-tip="Remove" aria-label={tl('Remove')} onClick={() => remove()()}>
                <Icon name="trash" size={15} />
              </button>
            )}
          </Show>
        </span>
      </Show>
    </div>
  );
}

/**
 * Stream state and the last price. The decimals only ever grow, so the number
 * keeps its width as prints land on round prices, and it holds the colour of
 * the last change through unchanged prints.
 */
function LiveBadge(props: { market: string; live: LiveStatus; relayed: boolean; price: LastPrice | null; replay: boolean }) {
  let digits = 0;
  createEffect(
    on(
      () => props.market,
      () => {
        digits = 0;
      },
    ),
  );
  // The same move the tab title's arrow shows.
  const direction = () => props.price?.direction ?? 0;
  const text = () => {
    const p = props.price;
    if (!p || !Number.isFinite(p.price)) return '';
    // The chart's own precision stands, even past the cap that keeps float noise out.
    digits = Math.max(p.precision, Math.min(MAX_PRICE_DECIMALS, Math.max(digits, decimalsOf(p.price))));
    return marketPrice(props.market, p.price, digits);
  };
  const state = () => (props.replay ? REPLAY_BADGE : LIVE[props.live]);
  return (
    <span class="live" data-tip={props.relayed ? tlf('{0} Through the tradoor server, because this network blocks the exchange.', state().title) : state().title}>
      <span class={`state ${state().tone}`} classList={{ pulse: props.live === 'connecting' || props.live === 'retrying' }}>
        {tl(state().label)}
      </span>
      {/* Which way it came, where that is not the exchange itself. */}
      <Show when={props.relayed}>
        <span class="state dim">RELAY</span>
      </Show>
      <span class="num" classList={{ bull: direction() > 0, bear: direction() < 0, muted: direction() === 0 }}>
        {text()}
      </span>
    </span>
  );
}
