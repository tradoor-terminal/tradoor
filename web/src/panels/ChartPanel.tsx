// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * One chart. The canvases belong to the engine worker; this component owns
 * the DOM around them — toolbar, drawing rail, legend, menus — and forwards
 * pointer input.
 */
import { batch, createEffect, createMemo, createSignal, For, type JSX, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { lazy } from '../lib/lazy';
import { watchPixels } from '../lib/pixel-size';
import type { SnapAct } from '../lib/capture';
import { PartnerTurn } from '../components/PartnerTurn';
import { chartPrefs, setChartPrefs, setFillFocus, positionsPanels, fillOnChart, ladderPress, pricePick, armedTool, chartControllers, chartView, setChartView, controllersChanged, covered, drawingsChanged, layersOpen, liveShapes, setLiveShapes, magnet, mobile, ready, setArmedTool, setControllersChanged, setDrawingsChanged, setLayersOpen, setMobileMenu, setOverlay, setShownPattern, setShownTrades, setStudyEditing, sharedRail, shownPattern, type ShownPattern, shownTrades, type ShownTrades, smoothZoom, studyEditing, magnetHeld, magnetNow, setMagnetHeld, setStraightHeld, straightHeld, type ChartController } from '../app/ui';
import { Brand } from '../components/Brand';
import { DrawFavs, DrawingRail, favsOnChart, hintOf, pickTool } from './RailFrame';
import { call, debugClient, heardAt, holdChart, lastPrice, releaseChart, send, type SlotHandlers } from '../engine/client';
import type { ChartEvent, ChartStatus, DrawingPoint, Legend, LiveStatus, PointerKind, ReplayState, StudyMeta, TpoHover } from '../engine/protocol';
import type { BacktestState } from '../lib/backtest-state';
import { api, ApiError, catalog, errorText, type AlertCondition, type AlertStyle, type ChartKind, type Drawing, type Product } from '../lib/api';
import type { DrawingPatch } from '../components/DrawingSettings';
import { defaultStyle, engineKind, rememberLook, visibleOn, type Style } from '../lib/drawing-style';
import { caretIn, invited, midStyle, typable, typed, type Typing, WATCHED } from '../lib/drawing-text';
import { orderOf, painted, placed, reorder, type OrderMove } from '../lib/drawing-order';
import { authHeaders } from '../lib/owner';
import { arrived, DrawingSaves, trimmed, unreached } from '../lib/drawing-saves';
import { before, DrawingHistory, type DrawingChange, type DrawingRef, type Step } from '../lib/drawing-history';
import { demoRate, forceFlatRenderer } from '../lib/demo';
import { flowFlat, flowQuery, shortUsd } from '../lib/flow';
import { flowMarks, watchFlowMarks } from '../lib/flow-marks';
import type { Levels } from '../lib/footprint';
import type { Resume } from '../lib/fp-feed';
import { formulaRuns } from '../lib/formulas';
import { keepTouch } from '../lib/glass';
import { FRAME_MS, glideShare } from '../lib/glide';
import { recordable, recordedMarkets, recordedNow, recorderSettings, sizedMarkets } from '../lib/fp-settings';
/** The recorder, the trade streams and the minute book: a chunk of its own, loaded when a chart needs one (lib/fp-kit). */
type FpKit = typeof import('../lib/fp-kit');
/** The kit once loaded: a chart shown again has it from its first run. */
let kitLoaded: FpKit | null = null;
import { FOOTPRINT_MODES, FOOTPRINT_STATS, footprintMoreText, toggleFootprintUnder } from '../workspace/model';
import { useDismiss } from '../lib/dismiss';
import { decimalsOf, formatPrice, marketPrice, mostDecimals } from '../lib/format';
import type { LastPrice } from '../lib/last-price';
import { Icon, type IconName } from '../lib/icons';
import { lastSet, readJson, readPref, writePref } from '../lib/prefs';
import { parseView, VIEW_FIELD, VIEW_KINDS, viewDefaultKey, type ViewKind } from '../lib/chart-view';
import { alertLines } from '../lib/alert-lines';
import { scaleAs, scaleFlags, scaleOf } from '../lib/price-scale';
import { candleStyles, LEGEND, WATERMARK } from '../lib/theme';
/** Loaded once a watermark is turned on: most charts never need it. */
const Watermark = lazy(() => import('../components/Watermark'));
/** The price scale's right-click menu, loaded the first time it is opened. */
const ScaleMenu = lazy(() => import('../components/ScaleMenu'));
/** The plus button's menu, loaded the first time it is opened. */
const PlusMenu = lazy(() => import('../components/PlusMenu'));
/** The TPO quick settings, loaded the first time they are opened. */
const TpoMenu = lazy(() => import('../components/TpoMenu'));
/** The footprint's own settings, likewise. */
const FootprintMenu = lazy(() => import('../components/FootprintMenu'));
/** The camera's menu, loaded the first time it opens. */
const SnapshotMenu = lazy(() => import('../components/SnapshotMenu'));
import { VenueTag } from '../lib/exchanges';
import { WatchlistToggle } from '../components/WatchlistToggle';
import { liquidationVenues } from '../lib/liquidation-venues';
import { formatAlertTime, formatClock, formatDateTime, formatFileTime, formatHm, timeZone, zoneLabel } from '../lib/timezone';
import { changeIndicators, dropOwner, indicatorsOf, numberOf, plotStyle, serializeStyles, splitList, withoutLayer } from '../lib/study-style';
import { serializeTpo, tpoValue } from '../lib/tpo-settings';
import { isRatio, symbolOf, venueLabel } from '../lib/markets';
import { publishStudies } from '../lib/chart-studies';
import { alertState, createAlert, createDrawingAlert, deleteAlert, digitsFor, dropAlerts, editAlert, loadAlerts, styleAlert, titleOf } from '../lib/alerts';
import { holdLabel, isHeld, keyLabel, wheelWays } from '../lib/keys';
import { toast } from '../lib/toasts';
import { ofMinutes, tfLabel, tfMs } from '../lib/timeframes';
import { tfSay } from '../lib/timeframe-say';
import { blinkedOff, collapseFills } from '../lib/fill-marks';
import { tabsOf, TPO_SPLITS, tpoFits, type ChartPanelState } from '../workspace/model';
import { behindMaximized, doc, focusedPanelId, keptPaused, marketOf, maximized, minimapAt, onStopped, patchPanel, setPanelMarket, setPanelTimeframe, showMinimap, timeframeOf, toggleMaximized } from '../workspace/store';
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
const DraftCross = lazy(() => import('../trade/DraftCross'));
/** Under one chart here, or along the workspace's foot (workspace/Layout). */
export const Minimap = lazy(() => import('../workspace/Minimap').then((m) => ({ default: m.Minimap })));
const PhoneDesktops = lazy(() => import('../components/Desktops').then((m) => ({ default: m.PhoneDesktops })));
const DrawingSettings = lazy(() => import('../components/DrawingSettings').then((m) => ({ default: m.DrawingSettings })));
const StudySettings = lazy(() => import('../components/StudySettings').then((m) => ({ default: m.StudySettings })));
const AlertStyleSettings = lazy(() => import('../components/AlertStyleSettings').then((m) => ({ default: m.AlertStyleSettings })));
const ChartMark = lazy(() => import('../components/ChartMark').then((m) => ({ default: m.ChartMark })));
/** A drawing copied, on any chart: Ctrl+V or the chart's menu puts it on the chart in use. */
const [copied, setCopied] = createSignal<Pick<Drawing, 'kind' | 'points' | 'label' | 'style'> | null>(null);
const OrderMenu = lazy(() => import('../components/OrderMenu').then((m) => ({ default: m.OrderMenu })));
const DrawingToolbar = lazy(() => import('../components/DrawingToolbar').then((m) => ({ default: m.DrawingToolbar })));
const loadShapeText = () => import('../components/ShapeText');
const ShapeText = lazy(loadShapeText);
const LayersPanel = lazy(() => import('../components/LayersPanel').then((m) => ({ default: m.LayersPanel })));
const ZoomBox = lazy(() => import('../components/ZoomBox'));
const DrawingSheet = lazy(() => import('../components/DrawingSheet').then((m) => ({ default: m.DrawingSheet })));
const TimeframeMenu = lazy(() => import('../components/TimeframeMenu').then((m) => ({ default: m.TimeframeMenu })));
ready(DrawingSettings, StudySettings, TimeframeMenu);
/** The card over a flow mark: loaded the first time one is hovered. */
const FlowLens = lazy(() => import('../components/FlowLens'));
const FootprintLens = lazy(() => import('../components/FootprintLens').then((m) => ({ default: m.FootprintLens })));
const Heatmap = lazy(() => import('../components/Heatmap').then((m) => ({ default: m.Heatmap })));
/** Other coins as lines of per cent, for any script that says `compare(…)`. */
const Spaghetti = lazy(() => import('../components/Spaghetti').then((m) => ({ default: m.Spaghetti })));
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
  channel: 'Channel: click both ends of the first line, then where the parallel line runs · shift keeps it level · right-click or esc cancels',
  long: 'Long: click where the entry goes',
  short: 'Short: click where the entry goes',
};

/** A wheel delta this large is a mouse's notch, glided out when zoom is smooth; a trackpad's are smaller. */
const WHEEL_NOTCH = 40;

/** The reader's default views, one for each kind of chart, set from the chart menu; each chart is told the one for what it draws. */
const [viewDefaults, setViewDefaults] = createSignal(Object.fromEntries(VIEW_KINDS.map((k) => [k, parseView(readPref(viewDefaultKey(k))) ? readPref(viewDefaultKey(k)) : null])) as Record<ViewKind, string | null>);
function keepViewDefault(kind: ViewKind, raw: string | null): void {
  writePref(viewDefaultKey(kind), raw ?? '');
  setViewDefaults((d) => ({ ...d, [kind]: raw }));
}
/** The tools whose line a held key keeps level, or a trendline upright (the engine's `constrain`). */
const STRAIGHT = ['trendline', 'path', 'fib', 'measure', 'channel'];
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
 * The training view's chart: its markets alone, on any timeframe a chart
 * offers, candles only, its drawings its own — and the account's positions laid over them,
 * shown but not picked up.
 */
export interface TrainingChart {
  /** In place of the symbol: its own coins. */
  toolbar: JSX.Element;
  /** After the timeframes: its own buttons. */
  tools: JSX.Element;
  overlay: () => { kind: string; points: DrawingPoint[]; label: string | null; style: Style }[];
  /** What to say over the candle under the pointer (or a finger), if anything. */
  hover: (time: number) => JSX.Element | null;
}

/** When the reader last pointed, scrolled or typed: for a second after, a legend follows every frame. */
let touchedAt = 0;
/** The Ctrl key itself is down: a wheel's own `ctrlKey` is true for a trackpad's pinch too. */
let ctrlHeld = false;
for (const type of ['pointerdown', 'pointermove', 'wheel', 'keydown', 'keyup', 'blur'])
  addEventListener(
    type,
    (e) => {
      touchedAt = Date.now();
      if (type === 'wheel') return;
      // A window left with it down has no keys: a blur says it is up.
      ctrlHeld = (e as KeyboardEvent).ctrlKey ?? false;
      setMagnetHeld(isHeld('magnet', e as KeyboardEvent));
      setStraightHeld(isHeld('straight', e as KeyboardEvent));
    },
    { capture: true, passive: true },
  );

/**
 * Of a phone's two charts (`paired`): `lower`, the second, under the first,
 * which alone carries the menu; `barless`, the one not in use, the single
 * bottom bar being the other's. The one in use has its ticker in the accent.
 */
type ChartPanelProps = { panel: ChartPanelState; training?: TrainingChart; lower?: boolean; barless?: boolean; paired?: boolean };

/** A chart panel, mounted afresh if the engine lets its chart go while it is on screen (see engine/client's `lost`). */
export function ChartPanel(props: ChartPanelProps) {
  const [mount, setMount] = createSignal(1);
  return <Show when={mount()} keyed>{(_mount) => <ChartPanelMount {...props} lost={() => setMount((n) => n + 1)} />}</Show>;
}

function ChartPanelMount(props: ChartPanelProps & { lost: () => void }) {
  const id = props.panel.id;
  const market = () => marketOf(props.panel);
  const timeframe = () => timeframeOf(props.panel);
  /** The TPO period drawn now: chosen, and longer than the candles it stacks. */
  const split = () => (!props.training && props.panel.tpo && tpoFits(props.panel.tpo, timeframe()) ? props.panel.tpo : null);
  const tpoShown = () => split() !== null;
  const splitName = () => tl(TPO_SPLITS.find((t) => t.value === split())?.label);
  const tpoWords = () => (split() ? ` · TPO ${splitName()}` : '');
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
  /** The indicator picked, by a click on its line or its name: its line thicker on the chart, its buttons in the legend. */
  const [pickedStudy, pickStudy] = createSignal('');
  /** The legend row a press began on: a click there picks its indicator, not what lies under it. */
  let rowPress = '';
  const rowOf = (e: PointerEvent) => (e.target as Element).closest<HTMLElement>('.layer')?.dataset.study ?? '';
  /** The last click was on a legend row: a double click there is that row's. */
  let rowClicked = false;
  /** Whose Spaghetti line is at a point, while such lines are on: the engine draws none of them. And whether the last click was on one. */
  let lineAt: ((x: number, y: number) => Promise<string>) | null = null;
  let lineClicked = false;
  /** The indicator at a click: the engine's word, and where it has none, and no drawing either, the Spaghetti Chart's. */
  const clickedStudy = async (x: number, y: number): Promise<string> => {
    const at = { id: sid, x, y };
    const [study, line] = await Promise.all([call('studyAt', at), lineAt ? Promise.all([call('drawingAt', at), lineAt(x, y)]).then(([drawing, key]) => (drawing === null ? key : '')) : '']);
    lineClicked = study === '' && line !== '';
    return study || line;
  };
  const [drawings, setDrawings] = createSignal<Drawing[]>([]);
  const [offline, setOffline] = createSignal<string | null>(null);
  const [drawError, setDrawError] = createSignal<string | null>(null);
  /** The drawing whose settings dialog is open. */
  const [editing, setEditing] = createSignal<number | null>(null);
  /** A drawing's words while they are typed on the chart (ShapeText). */
  const [typing, setTyping] = createSignal<Typing | null>(null);
  const typingId = createMemo(() => typing()?.id);
  /** The drawing an alert is being set on, in its bar. */
  const [alerting, setAlerting] = createSignal<number | null>(null);
  const [snapping, setSnapping] = createSignal(false);
  /** The chart's menu, the TPO profile it was opened on, if any, and the bar with no footprint it may fill. */
  let menuBox: HTMLDivElement | undefined;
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
  /** The camera, while its menu is open under it. */
  const [snapMenu, setSnapMenu] = createSignal<HTMLElement | null>(null);
  /** The footprint's settings, all of them, open at this x in the panel. */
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
  const handlers: SlotHandlers = {
    lost: () => props.lost(),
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
  };
  const chart = holdChart(id, handlers);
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
  // keeps two days; which minutes count is the size set in the study's settings,
  // else in the flow panel.
  const studyOn = (id: string) => !isRatio(market()) && splitList(props.panel.studies).some((s) => s.split(':')[0] === id);
  const flowOn = () => studyOn('flow');
  const flowSetting = (key: string, none: number) => numberOf(props.panel.studyStyles, 'flow', key, none);
  const flowCoins = () => flowSetting('coins', 0) === 1;
  /** Single orders, over some screens of the chart's bars; none for the net flow of minutes. */
  const flowDays = () => (flowSetting('orders', 0) ? Math.ceil(tfMs(timeframe()) / 180_000) : 0);
  const flowAsked = createMemo(() => (flowOn() ? flowQuery(market(), flowCoins(), flowSetting(flowCoins() ? 'minCoins' : 'minUsd', NaN), flowDays()) : ''));
  createEffect(() => {
    if (flowAsked()) onCleanup(watchFlowMarks(flowAsked()));
  });
  /** Those drawn, as the engine counts them. */
  const flowDrawn = createMemo(() => {
    const at = replayAt();
    return flowMarks(flowAsked()).filter((m) => at === null || m.at < at);
  });
  // The Liquidations indicator sounds as the panel does, from the panel's shared
  // tape, so a hit both show plays once. Loaded only with the indicator on.
  createEffect(() => {
    if (props.training || !studyOn('liquidations')) return;
    const m = market();
    const off = import('../lib/liquidation-sound').then((l) => l.soundIndicator(m));
    onCleanup(() => void off.then((f) => f()));
  });
  createEffect(() => send({ t: 'flow', id: sid, flat: flowFlat(flowDrawn(), flowCoins()) }));
  /** The row under the pointer, with the numbers that made it. */
  const hoveredCell = () => {
    const c = legend()?.footprint;
    return c ? { at: c.time, price: c.price, step: c.step, buy: c.buy, sell: c.sell, x: c.x, y: c.y } : null;
  };

  const hoveredFlow = () => {
    const at = legend()?.flow;
    const mark = at && flowDrawn()[at.index];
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
  const footprintable = () => ofMinutes(timeframe()) && (recorded().has(market()) || browserFootprint());
  // Every chart's market recorded here while it is open, so its footprint is there when asked for.
  createEffect(() => {
    const k = kit();
    if (props.training || !k) return;
    onCleanup(k.want(market()));
  });
  const footprintOn = () => !props.training && props.panel.footprint === true && footprintable() && !tpoShown();
  /** The least an order counted in the footprint is worth: every trade, where none is set or the server does not tell them apart here. */
  const fpOrders = createMemo(() => (footprintOn() && recorded().has(market()) && sizedMarkets.has(market()) ? props.panel.footprintMore?.orders : undefined));
  /** The order book heatmap: under candles or a line, where the venue has a book. */
  /** The heatmap's settings, open under its button. */
  const [heatMenu, setHeatMenu] = createSignal(false);
  const heatOn = () => props.panel.heat === true && !props.training && !tpoShown() && !footprintOn() && !widthsOn() && !isRatio(market()) && !forceFlatRenderer();
  const lineOn = () => props.panel.line === true && !tpoShown() && !footprintOn();
  /** Candles as wide as they traded. The heatmap and the Spaghetti Chart's lines go by bars all as wide: neither is drawn with them. */
  const widthsOn = () => props.panel.look === 'volume' && !tpoShown() && !footprintOn() && !comparing();
  /** What the chart draws its bars as. TPO is one type: its period is picked in its quick settings. */
  const chartType = () => (tpoShown() ? 'tpo' : footprintOn() ? 'footprint' : lineOn() ? (props.panel.look ?? 'line') : widthsOn() ? 'volume' : 'candles');
  const fittingSplits = () => TPO_SPLITS.filter((s) => tpoFits(s.value, timeframe()));
  const chartTypes = (): { value: string; label: string; icon: IconName }[] => [
    { value: 'candles', label: 'Candles', icon: 'candles' },
    ...(comparing() ? [] : [{ value: 'volume', label: 'Volume candles', icon: 'volumecandles' as const }]),
    { value: 'line', label: 'Line', icon: 'linechart' },
    { value: 'step', label: 'Step line', icon: 'stepline' },
    { value: 'area', label: 'Area', icon: 'areachart' },
    ...(footprintable() ? [{ value: 'footprint', label: 'Footprint', icon: 'footprint' as const }] : []),
    ...(fittingSplits().length > 0 ? [{ value: 'tpo', label: 'TPO', icon: 'tpo' as const }] : []),
  ];
  const typeShown = () => chartTypes().find((t) => t.value === chartType()) ?? chartTypes()[0]!;
  /** TPO in the period last picked, in this browser, where this timeframe can stack it; Daily to begin with. */
  const setChartType = (type: string) => {
    const fits = fittingSplits();
    const tpo = type === 'tpo' ? (fits.find((s) => s.value === readPref('tpoSplit')) ?? fits.find((s) => s.value === '1d') ?? fits[0])?.value ?? '' : '';
    const look = type === 'step' || type === 'area' || type === 'volume' ? type : undefined;
    patchPanel(id, { tpo, footprint: type === 'footprint', line: type === 'line' || (!!look && look !== 'volume'), look });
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
  const fpSizes = () => tlf('orders of {0} and up', `$${shortUsd(fpOrders()!)}`);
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
    if (!browserFootprint()) return fpLoading() ? { text: 'loading footprint…', tip: "The server's recorded footprint for these bars", progress: 'busy' } : fpOrders() ? { text: fpSizes(), tip: 'Smaller ones are left out of the footprint. Its settings, on the toolbar, say from what size', progress: null } : null;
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
    if (fpOrders() || !footprintOn() || replaying() || fpLoading() || !at || at.index === null || at.time > Date.now()) return undefined;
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
      settings: flow ? { ticks: 0, unit: 'coins' } : { ticks: props.panel.footprintTicks, unit: props.panel.footprintUnit === 'usd' ? 'usd' : 'coins', min: fpOrders() },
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
  // The market's active alerts, drawn by the engine as levels.
  createEffect(() => {
    const draft = alertDraft();
    const list = alertState.alerts
      .filter((a) => a.active && a.condition !== 'rule' && a.condition !== 'script' && !a.drawing && a.market === market())
      .map((a) => ({ id: a.id, price: a.price, style: draft?.id === a.id ? draft.style : a.style }));
    send({ t: 'alerts', id: sid, flat: alertLines(list) });
  });
  /** The plus button's menu, and the price and bar it was opened at. */
  const [plus, setPlus] = createSignal<{ y: number; price: number; time: number } | null>(null);
  useDismiss(plus, () => setPlus(null));
  /** Beside the price scale at the crosshair: `1` the plus and its menu, `0` nothing, else an alert at a click. */
  const crossButton = () => doc.theme.crossButton;
  /** Its top, its middle row on the very pixels the engine draws the crosshair's line on. */
  const crossTop = (y: number) => Math.round((y - 0.5) * devicePixelRatio) / devicePixelRatio - 9;
  /** An alert's label stays while the pointer is on it, though off its line by then. */
  const [overAlert, setOverAlert] = createSignal<{ id: number; y: number } | null>(null);
  const axisX = () => legend()?.axisX ?? 0;
  /** The plot's edges on the page: the price scale on its right, or on its left. */
  const plotLeft = () => (props.panel.axisLeft && axisX() > 0 ? (box?.clientWidth ?? 0) - axisX() : 0);
  const plotRight = () => plotLeft() + axisX();
  // Not over an alert's line: its own label is there, with its own delete.
  // A ratio is no market an alert can watch: no clock on its axis.
  // It goes with the crosshair's line under the pointer too: held where the pointer came on, it set its alert there.
  const clock = () => (!isRatio(market()) && !replayPicking() && tool() === '' && !legend()?.alert && !overAlert() ? (legend()?.cursor ?? null) : null);
  /** The crosshair is on the move under a mouse: its clock comes once it rests, and is not dragged along with it. */
  const [crossMoving, setCrossMoving] = createSignal(false);
  let crossRest: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(crossRest));
  // The order system's lines on this chart, under the ids trade/chart-live gives them: each keeps its own
  // as fills and orders come and go (a TWAP), so the line under the pointer is still itself.
  /** A fill picked in the Trades tab, for this chart on its market: its bar in the middle, marked a few seconds. */
  const pickedFill = () => {
    const f = fillOnChart();
    return f && f.chart === id && f.market === market() ? f : null;
  };
  /** Its arrow blinking a moment after its bar comes into view: false while blinked off. It stays after. */
  const [fillLit, setFillLit] = createSignal(true);
  /** The order system's shapes on this chart: its fills one mark a bar and a side unless stacked (the right-click menu). */
  /** The training chart's lines are its paper account's, under their own key; a workspace chart's never are. */
  const liveKey = () => (props.training ? `training:${market()}` : market());
  const liveList = () => {
    // In a replay, none from its moment on: they stood in the space ahead of its last bar, where the market is not yet.
    const until = replayAt() ?? Infinity;
    const all = collapseFills((liveShapes()[liveKey()] ?? []).filter((s) => !s.style.fill || s.points[0]!.time < until), timeframe(), chartPrefs().stackFills);
    // A fill picked in Trades: its arrow (a trade's, its entry's) blinks a moment, off and on.
    const f = fillLit() ? null : pickedFill();
    return (f ? blinkedOff(all, f) : all).map((shape, i) => ({ id: shape.id ?? -2_000_000 - i, shape }));
  };
  /** The same for the chart: the order system tells its lines again at every price, and none told again is not news. */
  const liveDrawn = createMemo(liveList, [], { equals: (a, b) => !a.length && !b.length });
  const liveById = createMemo(() => new Map(liveList().map((x) => [x.id, x.shape])));
  const liveShape = (id: number) => liveById().get(id);
  /** The price at a height on the chart: the crosshair's when it is there already (the pointer at rest), at
   *  once; else the engine's, a round trip to the worker away. */
  const priceAtY = (y: number): Promise<number | null> => call('priceAt', { id: sid, y });
  /** The order system lines' drags (live-drag), loaded the first time one is: one place asks for it. */
  const liveDragOf = () => import('../trade/live-drag');
  const priceHere = (y: number): Promise<number | null> => {
    const cur = legend()?.cursor;
    return cur && cur.price > 0 && Math.abs(cur.y - y) < 1 ? Promise.resolve(cur.price) : priceAtY(y);
  };
  /** A preview's line is under the pointer that is down: its drag is the page's (live-drag), and the chart hears nothing of it. */
  let draftHeld = false;
  const takeDraft = (h: { id: number; y: number }, press: number, pointer: number) => {
    draftHeld = true;
    // Its lines are drawn again as it goes: no line is the engine's to drag meanwhile.
    ladderPress.on = true;
    setGrabbing(true);
    pricePick()?.hover?.(null);
    void liveDragOf().then((m) => void (draftHeld && m.dragDraft({ ...h, lines: liveList(), last: price()?.price, pointer, press, touch: fingers.size > 0, cancel: callOff, top: box.getBoundingClientRect().top, priceAt: priceAtY, show: setExitDrag, begun: () => (onLive = true) })));
  };
  /** A held line's drag called off (a right press or Escape while it is held: live-drag). The engine lets go of the
   *  line with nothing dropped, so no order moves, and is sent the lines again, which puts it back where it was;
   *  what is left of the press, its release too, is nobody's. `at`: the pointer, its crosshair and hand as ever there. */
  const callOff = (at?: MouseEvent) => {
    held_ = null;
    held = draftHeld = false;
    onLive = true;
    pressFill = null;
    setGrabbing(false);
    if (picked !== null) (picked = null), send({ t: 'selected', id: sid, value: selected() });
    unpin();
    ladderPress.on = true;
    setLiveShapes({ ...liveShapes() });
    if (at) pointer('move', at);
  };
  /** An order's, a position's or a preview's line under the pointer: it moves when held (a position's draws out
   *  a TP or an SL), so the pointer is a hand. */
  const overLiveLine = () => {
    const l = liveShape(legend()?.live?.id ?? 0)?.style.live;
    // The Scale tab's preview follows the pointer: over it is still a click for the ladder.
    return l === 'order' || l === 'entry' || (l === 'draft' && !pricePick()?.sticky);
  };
  // Its drag is loaded as the pointer comes over it: the first one has its band, and can be called off, from the press on.
  createEffect(() => overLiveLine() && void liveDragOf());
  const overFill = () => hoverFill() !== null;
  /** A fill's mark under the pointer (several, merged on one bar): the side, how much at what price and when, said beside it. Its coin and
   *  its day are the chart's, and the hand over it says it is clicked (its trades, in Trades). */
  const hoverFill = () => {
    const l = legend()?.live;
    const sh = l && !dragging() ? liveShape(l.id) : undefined;
    const st = sh?.style;
    if (!sh || !st || (st.fill !== 'b' && st.fill !== 's') || !st.tid) return null;
    const n = Number(st.n ?? 1);
    const size = Number(Number(st.size ?? 0).toPrecision(6));
    const at = sh.points[0]!;
    return {
      y: l!.y,
      account: String(st.account),
      tids: String(st.tid).split(','),
      side: st.fill,
      what: `${size} @ ${formatPrice(Number(at.price.toPrecision(7)))}`,
      when: n > 1 ? `${tl('avg')} · ${tlf('{0} fills', n)}` : formatHm(Number(st.at ?? at.time)),
    };
  };
  /** Where a left press began: let go there over a fill's mark, its trades are shown. */
  let pressFill: { x: number; y: number } | null = null;
  // A press the engine has not yet said what is under (its last read-out is of somewhere else: a pointer that
  // jumped there, or came fast): held while it is asked, then sent again as it was, with what the pointer did
  // meanwhile. Pressed straight away, an order's tag was a pan, and the order stayed (2026-12-20 stress test).
  let held_: { e: PointerEvent; move: PointerEvent | null; up: PointerEvent | null; after: PointerEvent | null } | null = null;
  let resending = false;
  /** Held for the box; a pointer already gone (a pen lifted before a held press went on) throws, and is let be. */
  const holdPointer = (id: number) => {
    try {
      box.setPointerCapture(id);
    } catch {
      // No such pointer any more: nothing to hold.
    }
  };
  const again = (type: string, e: PointerEvent) =>
    box.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: e.clientX, clientY: e.clientY, button: e.button, buttons: e.buttons, pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, altKey: e.altKey, metaKey: e.metaKey }));
  /** The press held, sent on now, with what the pointer did while it waited. */
  const sendHeld = () => {
    const h = held_;
    if (!h) return;
    held_ = null;
    resending = true;
    try {
      // Sent again it is on the chart, not on the legend row it was made on.
      rowPress = rowOf(h.e);
      again('pointerdown', h.e);
      if (h.move) again('pointermove', h.move);
      if (h.up) again('pointerup', h.up);
      // Moved on since it was let go: where the pointer is now comes last.
      if (h.after) again('pointermove', h.after);
    } finally {
      resending = false;
    }
  };
  /** Whether the press waits for the engine's read-out of where it is. */
  const holdPress = (e: PointerEvent): boolean => {
    if (resending) return false;
    // A second press while one waits (a quick double click): the first goes on first, whole. Replaced, the
    // engine had a press with no let-go, took the next move for a drag and turned autoscale off.
    sendHeld();
    // A mouse's: a pen hovers too, and its press is sent on as it comes (`holdPointer` would find it gone).
    if (e.button !== 0 || e.pointerType !== 'mouse') return false;
    const at = local(e);
    const c = legend()?.cursor;
    // Only on the plot, where lines are: the scales and their drags are the engine's own.
    if (axisX() > 0 && (at.x < plotLeft() || at.x >= plotRight())) return false;
    if (c && Math.abs(c.y - at.y) < 3) return false;
    const mine = { e, move: null, up: null, after: null };
    held_ = mine;
    holdPointer(e.pointerId);
    pointer('move', e);
    let frames = 6;
    const go = () => {
      if (held_ !== mine) return;
      const now = legend()?.cursor;
      if ((!now || Math.abs(now.y - at.y) >= 3) && frames-- > 0) return void requestAnimationFrame(go);
      sendHeld();
    };
    requestAnimationFrame(go);
    return true;
  };
  const [grabbing, setGrabbing] = createSignal(false);
  /** The order system's entry line under the pointer, or under the TP / SL buttons the pointer is on. */
  const [overEntry, setOverEntry] = createSignal<{ id: number; y: number } | null>(null);
  /** The entry line last under the pointer: its TP / SL buttons stay while the pointer is in a band about the
   *  line (they sit at its left, above it; heading there off the line took them away before it got there). */
  const [nearEntry, setNearEntry] = createSignal<{ id: number; y: number } | null>(null);
  const ENTRY_BAND = 30;
  /** A position's line or an order's (a TP, an SL, a limit) under the pointer, or near it as above. */
  const isLine = (id: number) => {
    const l = liveShape(id)?.style.live;
    return l === 'entry' || l === 'order';
  };
  const hoveredLive = () => {
    const h = overEntry() ?? legend()?.live ?? null;
    if (h && isLine(h.id)) return h;
    const n = nearEntry();
    const cy = legend()?.cursor?.y;
    return n && cy !== undefined && Math.abs(cy - n.y) <= ENTRY_BAND && isLine(n.id) ? n : null;
  };
  createEffect(() => {
    const h = overEntry() ?? legend()?.live ?? null;
    if (h && isLine(h.id)) setNearEntry({ id: h.id, y: h.y });
    else if (!legend()?.cursor && !overEntry()) setNearEntry(null);
  });
  /** A TP or SL dragged out of the entry line: where it is, and the price there. */
  const [exitDrag, setExitDrag] = createSignal<{ side: 'tp' | 'sl'; y: number; from: number; text: string } | null>(null);
  const dragging = () => exitDrag() !== null;
  /** The band's left and width, as Settings › Trading › Chart has it: the whole plot, half or a quarter, at its left or right. */
  const bandSpan = () => {
    const { band, bandSide } = chartPrefs();
    const w = axisX() * (band === 'half' ? 0.5 : band === 'quarter' ? 0.25 : 1);
    return { left: plotLeft() + (bandSide === 'right' ? axisX() - w : 0), w };
  };
  const bandAt = () => ({ left: `${bandSpan().left}px`, width: `${bandSpan().w}px` });
  /** A TP or SL let go: how much of the position it closes, picked from buttons where it was let go. */
  const [sharePick, setSharePick] = createSignal<{ x: number; y: number; side: 'tp' | 'sl'; pick(share: number | null): void } | null>(null);
  const askShare = (side: 'tp' | 'sl') => (x: number, y: number) =>
    new Promise<number | null>((resolve) => {
      const left = box.getBoundingClientRect().left;
      const done = (share: number | null) => {
        removeEventListener('keydown', key, true);
        removeEventListener('pointerdown', away, true);
        setSharePick(null);
        resolve(share);
      };
      // 1 to 4 or Enter (all of it) pick from the keyboard; Escape or a press elsewhere sends nothing.
      const key = (k: KeyboardEvent) => {
        const n = { '1': 0.25, '2': 0.5, '3': 0.75, '4': 1, Enter: 1 }[k.key];
        if (n || k.key === 'Escape') k.preventDefault(), k.stopPropagation(), done(n ?? null);
      };
      const away = (p: PointerEvent) => (p.target instanceof Element && p.target.closest('.share-pick') ? undefined : done(null));
      addEventListener('keydown', key, true);
      addEventListener('pointerdown', away, true);
      setSharePick({ x: x - left, y, side, pick: done });
    });
  const startExitDrag = (e: PointerEvent | null, side: 'tp' | 'sl' | 'auto', h: { id: number; y: number }, press?: number) => {
    e?.preventDefault();
    e?.stopPropagation();
    const style = liveShape(h.id)?.style;
    const top = box.getBoundingClientRect().top;
    if (style) void liveDragOf().then((m) => m.dragExit({ side, press, from: h.y, style, top, priceAt: priceAtY, show: setExitDrag, done: () => setOverEntry(null), share: askShare(side === 'auto' ? 'tp' : side) }));
  };
  /**
   * A finger held still on an order system line picks it up (a phone has no pointer over it before the press):
   * slid then, the order moves, or from the position's line, a take profit or a stop is set. A swipe that only
   * begins on a line pans, as lines cover a phone's small chart. The line is found by its price (live-drag's
   * lineAt): the engine names no line under a finger that is down.
   */
  /** A crosshair a tap left pinned is put away. While one stands, the engine takes a finger's moves for it: a line
   *  picked up stayed where it was, and its order with it, until a second tap (2026-12-25, a phone). */
  const unpin = () => send({ t: 'pointer', id: sid, kind: 'leave', x: 0, y: 0, button: 0, touch: false });
  /** A finger's tap on an order's line: the crosshair is left on it, as a mouse over it leaves one, so its ✕ comes. */
  const tapOrder = async (at: { x: number; y: number }): Promise<boolean> => {
    if (tool() !== '' || keepCrosshair || !liveList().some((x) => x.shape.style.live === 'order')) return false;
    const h = await (await liveDragOf()).lineAt(at.y, liveList(), priceAtY);
    if (!h || liveShape(h.id)?.style.live !== 'order' || fingers.size) return false;
    unpin();
    for (const kind of ['down', 'hold', 'up'] as const) finger(kind, { x: at.x, y: h.y });
    return true;
  };
  /** The previews' lines a finger's ✕ goes beside: it has no right-click to take them off the chart with. */
  const drops = createMemo(() => [...liveById().values()].filter((s) => s.style.drop));
  /** `draft`: a finger just down where a preview's line moves a field (the Scale tab's ends, a ticket's TP or SL).
   *  The engine has not had the press yet: with a line near the finger the page drags it at once, as a drawing's
   *  handle; with none near, the engine gets the press now, and it pans as ever. */
  const pickUp = (at: { x: number; y: number }, draft = false) =>
    void liveDragOf().then(async (m) => {
      const priceAt = priceAtY;
      const lh = await m.lineAt(at.y, liveList(), priceAt, draft);
      const ls = lh && liveShape(lh.id)?.style;
      if (draft && fingers.size === 1) {
        if (!lh) return finger('down', at);
        dropHold();
        unpin();
        exitFinger = true;
        return takeDraft(lh, at.y, [...fingers.keys()][0]!);
      }
      if (!lh || !ls || fingers.size !== 1 || holding() === null) return;
      if (ls.live === 'entry') {
        // The hold's crosshair goes: the finger sets a take profit or stop now, and the chart hears no more of it
        // until it lifts (its time and price under the finger only cluttered the line being placed).
        unpin();
        keepCrosshair = false;
        setHolding(null);
        exitFinger = true;
        return startExitDrag(null, 'auto', lh, at.y);
      }
      // The engine took the press as the chart's: it is let go, the line picked, and pressed again where the
      // finger is, so the engine drags the line from here on.
      unpin();
      send({ t: 'selected', id: sid, value: (picked = lh.id) });
      finger('down', at);
      setGrabbing(true);
      void m.dragOrder({ style: ls, from: lh.y, press: at.y, touch: true, cancel: callOff, top: box.getBoundingClientRect().top, priceAt, show: setExitDrag });
    });
  const activeAlert = (id: number) => alertState.alerts.find((x) => x.id === id && x.active);
  const hoveredAlert = () => {
    const h = overAlert() ?? legend()?.alert ?? null;
    const a = h && activeAlert(h.id);
    return a && h ? { alert: a, y: h.y } : null;
  };
  /** Gone from under the pointer (an order cancelled by its own ✕, a position closed, an alert that fired), a line takes
   *  its buttons with it, and a button removed says no leave: it stayed the one pointed at, and no other had its own. */
  createEffect(() => {
    const [line, near, alert] = [overEntry(), nearEntry(), overAlert()];
    if (line && !isLine(line.id)) setOverEntry(null);
    if (near && !isLine(near.id)) setNearEntry(null);
    if (alert && !activeAlert(alert.id)) setOverAlert(null);
  });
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
  /** A finger's press, hold or leave where it is, for the engine. */
  const finger = (kind: PointerKind, at: { x: number; y: number }) => send({ t: 'pointer', id: sid, kind, x: at.x, y: at.y, button: 0, touch: true });
  const pointer = (kind: PointerKind, e: MouseEvent) => {
    const p = local(e);
    const touch = 'pointerType' in e && (e as PointerEvent).pointerType === 'touch';
    send({ t: 'pointer', id: sid, kind, x: p.x, y: p.y, button: e.button, shift: isHeld('straight', e), ctrl: isHeld('magnet', e), touch });
    pointed = kind !== 'leave' && !touch ? p : null;
  };
  /** Where the mouse last moved to over this chart, while it is there. */
  let pointed: { x: number; y: number } | null = null;
  // A key held while drawing pressed or let go with a tool in hand: what is drawn follows at once, without waiting for the mouse.
  createEffect(on([magnetHeld, straightHeld], ([ctrl, shift]) => pointed && tool() && send({ t: 'pointer', id: sid, kind: 'move', button: 0, ...pointed, shift, ctrl }), { defer: true }));

  // ---- hold: one finger kept still is the crosshair.
  // A press pans a phone's chart, so the crosshair cannot be what a press
  // gives; the engine is told when a finger has stayed put, and decides what
  // a hold means where it is (the crosshair, an alert taken, a tool aiming).
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let holdFrom: { x: number; y: number } | null = null;
  /** The finger lifted was a hold: its crosshair stays to be read, so the
   *  pointerleave that follows a lifted finger is not passed on. */
  let keepCrosshair = false;
  /** A finger setting a take profit or stop from the position's line, or dragging a preview's: its moves and lift are that drag's alone. */
  let exitFinger = false;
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
  // A price picker that previews where it would go (the Scale tab's ladder) follows the pointer over this chart.
  // The engine reports no cursor while the chart is dragged: the preview keeps where it was until the
  // button is let go, or it would blink off and on as the chart moves. Off only when the pointer leaves.
  let pickHover = false;
  let held = false;
  /** The press began on an order system line (an order, the position, a preview): it is not a price pick. */
  let onLive = false;
  /** An order system line picked for its drag, to be let go with the button. */
  let picked: number | null = null;
  /** Where a ladder's drag began (the Scale tab's chart clicks): its other end is where it is let go. */
  let ladderFrom: { x: number; y: number } | null = null;
  createEffect(() => {
    const pick = pricePick();
    const at = legend()?.cursor?.price;
    // Nor while a line of it is dragged: it is where the pointer is already.
    if (!pick?.hover || grabbing()) return;
    if (at && at > 0) (pickHover = true), pick.hover(at);
    else if (pickHover && !held) (pickHover = false), pick.hover(null);
  });
  const trainingCard = createMemo(() => {
    const t = hoverTime();
    return t === null ? null : props.training!.hover(t);
  });
  // Under the journal or training, or behind a maximized chart, a workspace chart keeps its market live and draws nothing until it is seen again.
  const paused = createMemo(() => !props.training && (covered() || behindMaximized(id)));
  createEffect(on(paused, (p) => chart.created && send({ t: 'visible', id: sid, value: !p }), { defer: true }));
  onMount(() => {
    box.prepend(chart.gl, chart.text, ...(chart.layer ? [chart.layer] : []), chart.feed);
    keepTouch(box);
    for (const c of [chart.gl, chart.text, chart.feed]) c.className = 'drawn';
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
    // Sized in the screen's own pixels: a chart in a split layout or at 125% scaling is drawn 1:1, not stretched soft.
    // The box, not the canvas in it, which is taller while a phone's sheet is dragged (styles.css).
    const unwatch = watchPixels(box, (r) => send({ t: 'resize', id: sid, width: r.width, height: r.height, dpr: r.dpr }));
    /**
     * With Smooth zoom (Settings, General), a mouse wheel's notch is glided out over
     * a few frames: each takes a share of what is left, so it eases out and adds up
     * to the notch. A trackpad's small deltas go straight through either way.
     * `at` is when the last frame came; the first has none before it, and counts as
     * long as the last one of the glide before (`ms`).
     */
    const glide = { x: 0, y: 0, dx: 0, dy: 0, all: false, pin: false, frame: 0, at: 0, ms: FRAME_MS };
    const glideStep = (now: number) => {
      const share = glideShare(glide.at ? now - glide.at : glide.ms);
      if (glide.at) glide.ms = Math.min(now - glide.at, FRAME_MS);
      glide.at = now;
      const take = (v: number) => (Math.abs(v) < 1 ? v : v * share);
      const [dx, dy] = [take(glide.dx), take(glide.dy)];
      glide.dx -= dx;
      glide.dy -= dy;
      send({ t: 'wheel', id: sid, x: glide.x, y: glide.y, dx, dy, all: glide.all, pin: glide.pin });
      if (glide.dx !== 0 || glide.dy !== 0) glide.frame = requestAnimationFrame(glideStep);
      else glide.frame = glide.at = 0;
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = local(e);
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? box.clientHeight : 1;
      let [dx, dy] = [e.deltaX * unit, e.deltaY * unit];
      // Ctrl and Alt as Settings, Shortcuts has them: Ctrl pans time and Alt zooms about the pointer, prices
      // with it, unless changed. A trackpad's pinch says ctrl too, with no key down: that stays a zoom.
      const way = ctrlHeld && e.ctrlKey && !e.altKey ? wheelWays().ctrl : e.altKey ? wheelWays().alt : null;
      if (way === 'pan') [dx, dy] = [dx || dy, 0];
      else if (way) [dx, dy] = [0, dy || dx];
      // With Shift, which may turn the wheel sideways, an Alt zoom goes to every chart.
      const all = e.altKey && e.shiftKey && way !== 'pan';
      const pin = way === 'pin' && !all;
      if (!smoothZoom() || (Math.abs(dx) < WHEEL_NOTCH && Math.abs(dy) < WHEEL_NOTCH && glide.frame === 0)) {
        send({ t: 'wheel', id: sid, x: p.x, y: p.y, dx, dy, all, pin });
        return;
      }
      // What is left of a glide the other way is dropped: a zoom does not run on into a pan.
      Object.assign(glide, { x: p.x, y: p.y, dx: dx && glide.dx + dx, dy: dy && glide.dy + dy, all, pin });
      if (glide.frame === 0) glide.frame = requestAnimationFrame(glideStep);
    };
    box.addEventListener('wheel', onWheel, { passive: false });
    // `?liqdemo=30` invents thirty liquidations a minute, for judging the feed.
    if (demoRate() > 0) send({ t: 'demoLiquidations', id: sid, perMinute: demoRate() });
    const controller: ChartController = {
      key: (key) => {
        if (key === 'Escape' && replayPicking()) {
          cancelReplayPick();
          return Promise.resolve(true);
        }
        if (key === 'Escape' && tool() === 'zoom') setTool('');
        // A picked indicator, as a drawing: Escape lets it go, Delete takes it off, and Undo brings it back.
        const at = tool() === '' && key !== 'Enter' && pickedStudy();
        if (at) {
          if (key === 'Escape') pickStudy('');
          else if (!chartView().lockIndicators) dropRow(at);
          return Promise.resolve(true);
        }
        return call('key', { id: sid, key });
      },
      tool: (kind) => {
        if (offline() === null || kind === 'zoom') pickTool(kind, controller);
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
      indicatorCount: () => layers().length + studyCount(),
      clearIndicators,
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
        // On the clipboard too, over a picture copied before it: Ctrl+V pastes the last one copied.
        if (d) void navigator.clipboard?.writeText(d.label || d.kind).catch(() => {});
        return d !== null;
      },
      paste: () => {
        if (!copied() || offline() !== null) return false;
        pasteDrawing();
        return true;
      },
      addPicture: (file) => {
        if (offline() === null) void stamps().then((m) => m.addPicture(file, drawings().filter((d) => d.kind === 'image').length, { w: plotRight() - plotLeft(), h: priceBottom() - priceTop() }, place));
      },
      zoomed,
      zoomOut: () => zoom(),
    };
    chartControllers.set(id, controller);
    setControllersChanged((n) => n + 1);
    onCleanup(() => {
      unwatch();
      box.removeEventListener('wheel', onWheel);
      cancelAnimationFrame(glide.frame);
      // A newer mount of the same panel may hold it already: only ours is let go.
      if (chartControllers.get(id) === controller) chartControllers.delete(id);
      setControllersChanged((n) => n + 1);
      // A tab switched away, or a desktop left lately, keeps its chart; a closed panel frees it.
      releaseChart(id, id in doc.panels || keptPaused(id), handlers);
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
  const scripts = createMemo(() => formulaRuns(props.panel.studies));
  createEffect(() => send({ t: 'formulas', id: sid, value: scripts() }));
  const comparing = createMemo(() => !props.training && !forceFlatRenderer() && scripts().some((s) => s.source.includes('compare(')));
  // The long EMA is no longer a layer: an EMA study of 200 draws it where it is wanted, so the engine's own stays off.
  // The rail's eye can hide every indicator at once: only what is sent, the workspace keeps its own.
  createEffect(() => send({ t: 'hidden', id: sid, value: [props.panel.hidden, 'ema200', ...(chartView().hideIndicators ? [props.panel.studies, ...LAYERS.map((l) => l.id), 'bt', 'bt-trades'] : [])].filter(Boolean).join(',') }));
  // The line chart rides with the styles: the engine draws the closes as a line where `price/line` has a width, in the theme's colour
  // and as steps (3) or shaded (5) by its pattern. So do the volume candles.
  // The crosshair keeps its level line with an order preview on the chart: it shows the price under the pointer.
  createEffect(() => send({ t: 'studyStyles', id: sid, value: [serializeStyles(props.panel.studyStyles), lineOn() ? `price/line=${doc.theme.line ?? '#2962ff'},2${props.panel.look ? `,,${props.panel.look === 'step' ? 3 : 5}` : ''}` : widthsOn() ? 'price/volume=1' : '', candleStyles(doc.theme)].filter(Boolean).join(';') }));
  createEffect(() => send({ t: 'log', id: sid, value: scaleFlags(props.panel) }));
  /** Auto scale and the lock both say how tall the prices stand: Auto takes the lock off, and the engine then fits the bars. */
  const setAuto = (on: boolean) => (props.panel.ratioLock ? patchPanel(id, { ratioLock: undefined }) : send({ t: 'autoScale', id: sid, on }));
  // The best bid and ask, while a label or a line of theirs is on and the chart is seen: the book is let go of again after.
  const quotesOn = createMemo(() => !props.training && !paused() && !isRatio(market()) && (doc.theme.bidAsk === '1' || doc.theme.bidAskLines === '1'));
  createEffect(() => {
    if (!quotesOn()) return;
    const m = market();
    const off = import('../lib/quotes').then((q) => (gone ? undefined : q.followQuotes(m, (bid, ask) => send({ t: 'quote', id: sid, bid, ask }))), () => undefined);
    let gone = false;
    onCleanup(() => {
      gone = true;
      void off.then((f) => f?.());
    });
  });
  createEffect(() => send({ t: 'tpo', id: sid, value: split() ?? '' }));
  createEffect(() => send({ t: 'tpoSettings', id: sid, value: serializeTpo(props.panel.tpoSettings) }));
  createEffect(() => send({ t: 'tpoEdits', id: sid, value: props.panel.tpoEdits ?? '' }));
  // The profile's own menu, loaded when one of its edits is picked: out of the page's first load.
  const tpoEdit = (change: 'toggleExpanded' | 'mergeLeft' | 'mergeRight' | 'splitProfile', h: TpoHover) => {
    setMenu(null);
    void import('../lib/tpo-edits').then((m) => patchPanel(id, { tpoEdits: m[change](props.panel.tpoEdits ?? '', h) }));
  };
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
      value: [props.panel.footprintMode, props.panel.footprintValueArea, props.panel.footprintStats, props.panel.footprintProfile, props.panel.footprintStatsRow ?? '', FOOTPRINT_STATS.reduce((bits, s, i) => (props.panel.footprintStatsOff?.includes(s.key) ? bits | (1 << i) : bits), 0), footprintMoreText(props.panel)]
        .map((v) => (v === true ? '1' : v === false ? '0' : v))
        .join(';'),
    }),
  );
  // The box to zoom in on is the page's own (ZoomBox): the engine has no tool for it.
  createEffect(() => send({ t: 'tool', id: sid, value: offline() === null && tool() !== 'zoom' ? engineKind(tool()) : '', style: tool() ? defaultStyle(tool()) : {} }));
  createEffect(() => send({ t: 'magnet', id: sid, value: magnet() }));
  createEffect(() => send({ t: 'selected', id: sid, value: selected() }));
  /** The shape picked that has no words yet: it offers to take some. Not in a picture of the chart. */
  const inviting = createMemo(() => {
    const d = typingId() !== undefined || editing() !== null || snapping() || mobile() || tool() !== '' || chartView().lockDrawings ? null : drawings().find((x) => x.id === selected());
    return d && !d.label && typable(d) ? d.id : null;
  });
  createEffect(() => inviting() !== null && void loadShapeText());
  createEffect(() => typingId() !== undefined && selected() !== typingId() && endTyping());
  // One thing is picked at a time: an indicator lets a drawing go, and a drawing the indicator.
  createEffect(() => selected() !== null && pickStudy(''));
  createEffect(on(pickedStudy, (value) => (value && setSelected(null), send({ t: 'pickStudy', id: sid, value })), { defer: true }));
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
          .map((d) => {
            // Each letter typed goes to the engine alone (`words`): all of them are not sent again for it.
            const { label, style } = typingId() === d.id ? typed(d, untrack(typing)!) : inviting() === d.id ? invited(d, tl('Add text')) : previewed && untrack(editing) === d.id ? { ...d, label: previewed.label } : d;
            return { id: d.id, kind: d.kind, points: d.points, label, style: view.lockDrawings ? { ...style, locked: true } : style, timeframe: d.timeframe };
          }),
        ...(p ? patternParts(p).map((d, i) => ({ id: -1_000_000 - i, ...d, style: { ...d.style, locked: true } })) : []),
        ...(view.hidePositions ? [] : (traded()?.parts ?? [])).map((d, i) => ({ id: -3_000_000 - i, ...d, style: { ...d.style, locked: true } })),
        // The order system's lines that a drag acts on stay unlocked (`live`), and its fills' marks (`tid`), which a
        // hover reads and a click shows in Trades; the rest the pointer passes through.
        ...(view.hidePositions ? [] : liveDrawn().map(({ id, shape: d }) => ({ id, ...d, style: { ...d.style, locked: !d.style.live && !d.style.tid } }))),
        // Training's closed trades, beside the order system's lines of its account.
        ...(props.training?.overlay() ?? []).map((d, i) => ({ id: -4_000_000 - i, ...d, style: { ...d.style, locked: true } })),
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
    void loadKit().then((k) => patchPanel(id, { backtest: k.toggled(tester()) }));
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
            onClose={toggleTester}
            onShowSpan={(from, to) => send({ t: 'span', id: sid, from, to })}
            onOpenMarket={(m) => setPanelMarket(id, m)}
          />
  );

  // ---------------------------------------------------------------- journal trades shown

  let framedFill: ReturnType<typeof fillOnChart> = null;
  let fillBlink: ReturnType<typeof setInterval> | undefined;
  onCleanup(() => clearInterval(fillBlink));
  createEffect(() => {
    const f = pickedFill();
    const st = status();
    if (!f || f === framedFill || st.loading || st.bars === 0 || st.market !== f.market || st.timeframe !== timeframe()) return;
    framedFill = f;
    const bar = tfMs(timeframe());
    send({ t: 'span', id: sid, from: f.time - 40 * bar, to: f.time + 40 * bar });
    // Off and on five times, a third of a second each, and left on.
    let phase = 0;
    clearInterval(fillBlink);
    setFillLit(false);
    fillBlink = setInterval(() => {
      phase++;
      setFillLit(phase % 2 === 1);
      if (phase >= 9) clearInterval(fillBlink);
    }, 330);
  });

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
  let drawingsRead = false;
  onCleanup(() => drawingsRequest++);
  async function loadDrawings(): Promise<void> {
    const req = ++drawingsRequest;
    const before = new Set(given);
    try {
      const res = await api.drawings(market(), timeframe(), chartKind());
      if (req !== drawingsRequest) return;
      drawingsRead = true;
      batch(() => {
        // What has yet to reach the server stands over what it read; one not there yet, or saved since it was asked, stays.
        const read = new Set(res.drawings.map((d) => d.id));
        setDrawings((list) => [...res.drawings.flatMap((d) => saves.current(d)), ...list.filter((d) => d.id < 0 || (given.has(d.id) && !before.has(d.id) && !read.has(d.id)))]);
        setOffline(null);
      });
    } catch (e) {
      if (req !== drawingsRequest) return;
      // Read before, they stay as they are; a chart whose drawings were never read takes no new ones, and asks again.
      if (!drawingsRead) setOffline(errorText(e));
      if (unreached(e)) setTimeout(() => req === drawingsRequest && void loadDrawings(), 5_000);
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
        drawingsRead = false;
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
     under the pointer the moment it is placed rather than a round trip later. One
     the server cannot be reached for is kept and tried again (DrawingSaves); one
     it refuses is rolled back: its list is re-read. */
  const saves = new DrawingSaves<ChartKind>({
    update: async (drawingId, patch) => (await api.updateDrawing(drawingId, patch)).drawing,
    remove: (drawingId) => api.deleteDrawing(drawingId),
    saved(drawing, kind) {
      setDrawError(null);
      // As it is shown already, all but always: the chart is not drawn again for it.
      const look = (d: Drawing) => JSON.stringify([d.points, d.style, d.label]);
      if (drawings().some((d) => d.id === drawing.id && look(d) !== look(drawing))) setDrawings((list) => list.map((d) => (d.id === drawing.id ? drawing : d)));
      tellCharts(drawing.market, kind, { saved: drawing });
      if (alertState.alerts.some((a) => a.drawing === drawing.id)) void loadAlerts();
    },
    refused(e, kind) {
      // One deleted from another device goes, without a word.
      if (!(e instanceof ApiError && e.status === 404)) setDrawError(errorText(e));
      void loadDrawings();
      tellCharts(market(), kind, {});
    },
    away: (is) => setDrawError(is ? tl('Not saved yet: the server cannot be reached. Trying again…') : null),
  });
  let pending = 0;
  /** Drawings the server has yet to take, as they are now: one undone meanwhile is not here. */
  const drafts = new Map<number, Drawing>();
  /** The ids it gave. */
  const given = new Set<number>();
  /** A clear on its way: what is drawn after it is sent after it, or it would go with the rest. */
  let clearing: Promise<unknown> | undefined;
  const onSameChart = (m: string, kind: ChartKind = chartKind()) => m === market() && kind === chartKind();
  // Read again by the undo and redo buttons whenever the history moves.
  const [moved, setMoved] = createSignal(0);
  const history = new DrawingHistory(() => setMoved((n) => n + 1));

  /** The one a tool has just drawn. */
  let fresh = 0;

  /** Save a drawing. `ref`: one undo is bringing back, which keeps its steps. */
  async function saveDrawing(input: { kind: string; points: DrawingPoint[]; label?: string | null; style: Style; timeframe?: string }, ref?: DrawingRef): Promise<void> {
    input = { ...input, points: trimmed(input.points) };
    const m = market();
    const kind = chartKind();
    const tf = input.timeframe ?? timeframe();
    const temporary: Drawing = { id: --pending, market: m, timeframe: tf, kind: input.kind, points: input.points, style: input.style, label: input.label ?? null, createdAt: Date.now() };
    const r = ref ?? history.ref(temporary.id);
    history.rekey(r, temporary.id);
    if (!ref) history.record({ kind: 'create', ref: r, drawing: temporary });
    drafts.set(temporary.id, temporary);
    setDrawings((list) => [...list, temporary]);
    try {
      const known = drawings().map((d) => d.id);
      await clearing?.catch(() => {});
      let asked = false;
      const drawing = await saves.reach(async () => {
        // Asked before and no answer heard: it may be there all the same.
        const there = asked ? arrived((await api.drawings(m, tf, kind)).drawings, input, new Set([...known, ...given])) : undefined;
        asked = true;
        return there ?? (await api.createDrawing(m, tf, kind, { kind: input.kind, points: input.points, label: input.label ?? undefined, style: input.style })).drawing;
      });
      given.add(drawing.id);
      setDrawError(null);
      const now = drafts.get(temporary.id);
      // Undone before the server answered.
      if (!now) return saves.remove(drawing.id, kind);
      drafts.delete(temporary.id);
      // Moved or restyled before the server answered: that change stands, and is sent now under its id.
      const { points, style, label } = now;
      const changed = points !== temporary.points || style !== temporary.style || label !== temporary.label;
      if (changed) saves.change(drawing.id, { points, style, label }, kind);
      const saved = changed ? { ...drawing, points, style, label } : drawing;
      tellCharts(m, kind, { saved });
      if (!onSameChart(m, kind)) return;
      history.rekey(r, drawing.id);
      batch(() => {
        // Gone to another market and back meanwhile, the chart has read it, or not yet.
        setDrawings((list) => {
          const rest = list.filter((d) => d.id !== drawing.id);
          return rest.some((d) => d.id === temporary.id) ? rest.map((d) => (d.id === temporary.id ? saved : d)) : [...rest, saved];
        });
        // Words begun in it go on under its id.
        setTyping((t) => (t?.id === temporary.id ? { ...t, id: drawing.id } : t));
        if (selected() === temporary.id) setSelected(drawing.id);
      });
      if (wordsAsked === temporary.id && selected() === drawing.id) typeOf(saved);
      for (const a of r.alerts?.splice(0) ?? []) void createDrawingAlert(m, { id: drawing.id, log: a.line?.[4] === 1 }, a.condition as AlertCondition, a.message, price()?.price, a.repeat).catch(() => {});
    } catch (e) {
      drafts.delete(temporary.id);
      if (typingId() === temporary.id) setTyping(null);
      setDrawError(errorText(e));
      history.forget(r);
      if (onSameChart(m, kind)) setDrawings((list) => list.filter((d) => d.id !== temporary.id));
    }
  }

  /** `pane`: the study pane it was drawn in, kept in its style; none for the candles. */
  const createDrawing = (kind: string, points: DrawingPoint[], label?: string, pane?: string, look = kind, style?: Style) => saveDrawing({ kind, points, label, style: { ...defaultStyle(look), ...(pane && { pane }), ...style } });

  /** `previous`: what the change replaces, when the list already shows it (a dialog's preview). */
  function changeDrawing(drawingId: number, patch: DrawingChange, record = true, previous?: DrawingChange): void {
    if (patch.points) patch = { ...patch, points: trimmed(patch.points) };
    const current = drawings().find((d) => d.id === drawingId);
    // An undo of a step on one deleted since, on another chart.
    if (!current) return;
    if (record) history.record({ kind: 'change', ref: history.ref(drawingId), before: previous ?? before(current, patch), after: patch });
    setDrawings((list) => list.map((d) => (d.id === drawingId ? { ...d, ...patch } : d)));
    if (drawingId >= 0) return saves.change(drawingId, patch, chartKind());
    // Still being created: sent once it has an id.
    const draft = drafts.get(drawingId);
    if (draft) drafts.set(drawingId, { ...draft, ...patch });
  }

  /** The alerts a drawing goes with, kept for it to come back with. */
  const takeAlerts = (drawingId: number) => {
    const on = alertState.alerts.filter((a) => a.drawing === drawingId);
    if (!on.length) return;
    history.ref(drawingId).alerts = on.filter((a) => a.active);
    dropAlerts(drawingId);
  };

  function deleteDrawing(drawingId: number, record = true): void {
    const current = drawings().find((d) => d.id === drawingId);
    if (!current) return;
    if (record) history.record({ kind: 'delete', ref: history.ref(drawingId), drawing: current });
    setDrawings((list) => list.filter((d) => d.id !== drawingId));
    if (selected() === drawingId) setSelected(null);
    if (editing() === drawingId) setEditing(null);
    if (drawingId < 0) return void drafts.delete(drawingId);
    takeAlerts(drawingId);
    // Off the other charts with it, at once; should the server refuse, they read it back.
    tellCharts(market(), chartKind(), { gone: drawingId });
    saves.remove(drawingId, chartKind());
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
      case 'indicators':
        patchPanel(id, back ? changeIndicators(indicatorsOf(props.panel), step.after, step.before) : changeIndicators(indicatorsOf(props.panel), step.before, step.after));
        break;
    }
  }

  /** A picture of this chart: copied, saved, opened, or passed on by link. */
  const capture = (act: SnapAct) => {
    const l = legend();
    const at = replayAt();
    const title = {
      symbol: symbolOf(market()),
      detail: `${tfLabel(timeframe())}${tpoWords()} · ${venueLabel(market())}`,
      ohlc: l?.ohlc ?? '',
      change: l?.change ?? '',
      up: l?.up !== false,
      time: `${at === null ? '' : 'Replay · '}${formatAlertTime(at ?? Date.now())} ${zoneLabel(timeZone())}`,
      mark: l?.mark ? { x: l.mark.x, y: l.mark.y } : undefined,
    };
    const name = `tradoor ${symbolOf(market())} ${tfLabel(timeframe())} ${formatFileTime(Date.now())}.png`;
    // Its code comes when first asked for, prefetched once the page is idle.
    const chart = { market: market(), tf: timeframe() };
    void import('../lib/capture').then((m) => {
      const take = m.chartShot(sid);
      m.snapshot(act, { take: (wide) => (setSnapping(true), take(wide).finally(() => setSnapping(false))), name, title, chart });
    });
  };

  const undo = () => {
    const steps = history.takeUndo();
    for (const step of steps) replay(step, true);
    return steps.length > 0;
  };
  const redo = () => {
    const steps = history.takeRedo();
    for (const step of steps) replay(step, false);
    return steps.length > 0;
  };

  // ---------------------------------------------------------------- boxes zoomed in on
  const [zoomed, setZoomed] = createSignal(0);
  /** In on a box, or back out of the last one. */
  const zoom = (at?: readonly [number, number, number, number]): void => {
    setTool('');
    if (!at && zoomed() === 0) return;
    setZoomed((n) => n + (at ? 1 : -1));
    send({ t: 'zoomBox', id: sid, box: at });
  };
  // Another market's or timeframe's view is its own.
  createEffect(on([market, timeframe, chartKind], () => setZoomed(0), { defer: true }));

  const stamps = () => import('../components/Stamps');
  /** A picture put down where the pointer is over the chart, or in the middle of its candles: as a click with its tool. */
  const place = () => {
    const over = legend()?.cursor;
    const [x, y] = over ? [pointerX(), over.y] : [(plotLeft() + plotRight()) / 2, (priceTop() + priceBottom()) / 2];
    send({ t: 'tool', id: sid, value: 'image', style: {} });
    for (const kind of ['down', 'up'] as const) send({ t: 'pointer', id: sid, kind, x, y, button: 0 });
  };

  const selectedDrawing = () => {
    const s = selected();
    const d = s === null ? undefined : drawings().find((x) => x.id === s);
    return d ?? null;
  };
  const startTyping = (d: Drawing) => setTyping({ id: d.id, text: d.label ?? '', at: d.label?.length ?? 0 });
  /** What the settings dialog last showed on the chart. */
  let previewed: DrawingPatch | undefined;
  /** The tab its settings open on: none is its first. */
  const [editTab, setEditTab] = createSignal<string>();
  createEffect(() => editing() === null && ((previewed = undefined), setEditTab(undefined)));
  /** Its words, asked for from its bar: typed on the chart, or in its settings where they stand in a box of their own, and on a phone, whose keyboard would cover them. */
  const typeOf = (d: Drawing) => {
    if (!mobile() && !/^(text|note|callout|signpost|comment)$/.test(d.kind)) return startTyping(d);
    // Its settings need it saved: they open as soon as it is.
    if (d.id < 0) return void (wordsAsked = d.id);
    setEditTab('text');
    setEditing(d.id);
  };
  let wordsAsked = 0;
  const cloneDrawing = (d: Drawing) => void saveDrawing({ kind: d.kind, points: d.points, label: d.label, style: d.style, timeframe: d.timeframe });
  const hideDrawing = (d: Drawing) => {
    if (selected() === d.id) setSelected(null);
    void changeDrawing(d.id, { style: { ...d.style, hidden: true } });
  };
  const typeOn = (id: number, text: string, at: number) => {
    const t = { id, text, at };
    setTyping(t);
    send({ t: 'words', id: sid, drawing: id, label: caretIn(t) });
  };
  function endTyping(keep = true): void {
    const t = typing();
    setTyping(null);
    const d = keep && t ? drawings().find((x) => x.id === t.id) : undefined;
    const label = t?.text.trim() ? t.text : null;
    if (d && label !== (d.label || null)) void changeDrawing(d.id, { label, style: midStyle(d) });
  }
  const copyDrawing = (d: Drawing) => setCopied({ kind: d.kind, points: d.points, label: d.label, style: d.style });
  /** The copy goes on top of what is there, on the timeframe in view. */
  function pasteDrawing(): void {
    const c = copied();
    if (!c) return;
    const top = drawings().reduce((m, d) => Math.max(m, orderOf(d)), -Infinity);
    const { order: _, ...style } = c.style;
    void saveDrawing({ kind: c.kind, points: c.points, label: c.label, style: Number.isFinite(top) && top !== 0 ? { ...style, order: top } : style });
  }
  /** A drawing to the front or under the candles, or a step either way; only the moved one is an undo step. */
  function moveDrawing(drawingId: number, move: OrderMove): void {
    for (const [other, place] of reorder(drawings(), drawingId, move)) {
      const d = drawings().find((x) => x.id === other);
      if (d) void changeDrawing(other, { style: placed(d.style, place) }, other === drawingId);
    }
  }
  const canMove = (drawingId: number, move: OrderMove) => reorder(drawings(), drawingId, move).size > 0;
  /** Restyled, a drawing sets how the next of its kind looks. */
  const restyle = (d: Drawing, patch: Style) => dress(d, { ...d.style, ...patch });
  const dress = (d: Drawing, style: Style) => {
    rememberLook(d.kind, style);
    void changeDrawing(d.id, { style });
  };

  /** The settings dialog shows each change on the chart before it is saved. */
  const previewDrawing = (drawingId: number, patch: DrawingPatch) => {
    const was = previewed;
    previewed = patch;
    // A letter more in its words goes to the engine alone, as one typed on the chart does.
    if (was?.label && patch.label && was.style === patch.style && was.points === patch.points) return send({ t: 'words', id: sid, drawing: drawingId, label: patch.label });
    setDrawings((list) => list.map((d) => (d.id === drawingId ? { ...d, style: patch.style, label: patch.label, points: patch.points } : d)));
  };

  function commitDrawing(d: Drawing, patch: DrawingPatch): Promise<void> {
    setEditing(null);
    // A note cannot lose its text: an emptied one keeps what it had.
    const label = /^(text|table|emoji)$/.test(d.kind) && patch.label === null ? d.label : patch.label;
    if (patch.style) rememberLook(d.kind, patch.style);
    // `d` is the drawing as the dialog opened on it: what undo goes back to.
    changeDrawing(d.id, { style: patch.style, points: patch.points, label }, true, { style: d.style, points: d.points, label: d.label });
    return saves.settled(d.id);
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
    for (const d of list) d.id < 0 ? drafts.delete(d.id) : takeAlerts(d.id);
    setDrawings([]);
    setSelected(null);
    const [m, kind] = [market(), chartKind()];
    try {
      const tf = timeframe();
      await (clearing = saves.reach(() => api.clearDrawings(m, tf, kind)));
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
    const style = liveShape(drawingId)?.style;
    await (await liveDragOf()).dropLine(style, at);
    setLiveShapes({ ...liveShapes() });
  }

  function onEvent(e: ChartEvent): void {
    switch (e.type) {
      case 'drawingCreated': {
        const { points, pane } = e;
        // A text and a callout ask for their words first.
        if (/^(text|note|callout|signpost|comment)$/.test(e.kind)) setOverlay({ kind: 'note', of: e.kind, save: (label) => void createDrawing(e.kind, points, label, pane) });
        // One set up by the page (Stamps.tsx), and picked once it stands, for its corners to be sized by.
        else if (/^(polyline|table|emoji|image)$/.test(e.kind))
          void stamps().then((m) =>
            m.made(e.kind, points, (at, label, style) => {
              void createDrawing(e.kind, at, label, pane, undefined, style);
              if (e.kind === 'image') setSelected(pending);
            }),
          );
        // A preset (a ray, an extended line) is saved as its kind with the preset's look.
        else {
          void createDrawing(e.kind, points, undefined, pane, engineKind(tool()) === e.kind ? tool() : e.kind);
          // The brush draws on.
          if (e.kind !== 'brush') fresh = pending;
        }
        break;
      }
      case 'selection': {
        const s = e.id !== null && e.id <= -2_000_000 && e.id > -3_000_000 ? liveShape(e.id)?.style : undefined;
        // An order's line is held and moved, never picked as a drawing is: no anchor dot on it; a fill's mark is clicked for its trades.
        // A finger's tap picked it: let go, or a swipe that only begins on it would move the order.
        if (s?.live) setSelected(null), fingered() && picked === null && send({ t: 'selected', id: sid, value: null });
        // The engine is told outright: the page's pick may be none already, and the engine would drag the mark.
        else if (s?.tid) setSelected(null), send({ t: 'selected', id: sid, value: null });
        // A click that names a price or a bar is that field's: the zone it landed in is not picked.
        else if (e.id !== null && (pricePick() || replayPicking())) send({ t: 'selected', id: sid, value: selected() });
        else setSelected(e.id);
        break;
      }
      case 'inside': {
        const d = drawings().find((x) => x.id === e.id);
        if (d && typable(d) && e.id === selected() && editing() === null && !pricePick() && !replayPicking() && !chartView().lockDrawings) startTyping(d);
        break;
      }
      case 'drawingChanged':
        if (e.id <= -2_000_000 && e.id > -3_000_000) void liveDrag(e.id, e.points[0]?.price);
        else void changeDrawing(e.id, { points: e.points });
        break;
      case 'drawingSized': {
        const d = drawings().find((x) => x.id === e.id);
        if (d) void changeDrawing(e.id, { style: { ...d.style, size: e.size } });
        break;
      }
      case 'layer': {
        // Under the liquidation feed, over the rest: made once, and kept with the chart.
        if (chart.layer) break;
        const layer = (chart.layer = document.createElement('canvas'));
        layer.className = 'drawn';
        chart.feed.before(layer);
        const canvas = layer.transferControlToOffscreen();
        send({ t: 'layer', id: sid, canvas, auth: authHeaders() }, [canvas]);
        break;
      }
      case 'editRequested':
        // The second click of two inside a shape is not for its settings: its words are being typed.
        if (typingId() === e.id) break;
        endTyping();
        if (e.id >= 0) setEditing(e.id);
        break;
      case 'delete':
        if (editing() === e.id) setEditing(null);
        void deleteDrawing(e.id);
        break;
      case 'toolFinished':
        setTool('');
        // One just drawn is picked: its bar is there, and a click in it is for its words.
        if (fresh) setSelected(fresh);
        fresh = 0;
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

  /** Take indicators off as one step that Undo brings back, with their settings. */
  const takeOff = (remove: () => void, cleared = false): Step => {
    const before = indicatorsOf(props.panel);
    batch(remove);
    const step: Step = { kind: 'indicators', before, after: indicatorsOf(props.panel), cleared };
    if (step.after.studies !== before.studies || step.after.removed !== before.removed) history.record(step);
    return step;
  };

  /** Every indicator and layer off this chart, put back as they were from the notice or Undo. `withDrawings`: its drawings went just before, and come back with them. */
  const clearIndicators = (withDrawings = false) => {
    const n = layers().length + studyCount();
    if (n === 0) return;
    const step = takeOff(() => {
      for (const layer of layers()) removeLayer(layer.id);
      for (const study of splitList(props.panel.studies)) removeStudy(study);
    }, withDrawings);
    toast({ tone: 'info', title: tlf('{0} indicators removed from this chart', n), body: tl('Tap here to bring them back'), action: () => void (history.last === step ? undo() : replay(step, true)) }, 8_000);
  };

  const editStudy = (study: string) => setStudyEditing({ panelId: id, id: study });

  /** The built-in layers with a row in the legend. */
  const layers = () => {
    const removed = splitList(props.panel.removed);
    return LAYERS.filter((layer) => !removed.includes(layer.id) && !(tpoShown() && layer.candles));
  };

  /** The bar's volume beside the Volume row, as any indicator's value is: removed, Volume takes it with it. */
  const barVolume = () => {
    const l = shows(LEGEND.bar) ? legend() : null;
    return l?.volume ? [{ color: `var(--${l.up ? 'bull' : 'bear'})`, text: () => l.volume.replace(/^Vol\s*/, '') }] : undefined;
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
  const removePane = (group: string) => takeOff(() => paneStudies(group).forEach((s) => removeStudy(s.id)));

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

  /** A study's figures in its legend row. SuperTrend's two sides take turns: the one in force alone, as a narrow chart has room for no more. */
  const figures = (s: StudyMeta) => {
    // VWAP levels are read off their labels: two dozen figures would fill the row. So is the flow per candle: its figures would be the bar's close, or none.
    if (s.hidden || !shows(LEGEND.values) || /^(vwaplevels|fx-tradoor\.flowmarks)/.test(s.id)) return [];
    const lines = s.lines.filter((line) => !plotStyle(props.panel.studyStyles, s.id, line.id.slice(s.id.length + 1)).off);
    const said = (id: string) => legend()?.values[id];
    if (lines.length < 2 || !s.id.startsWith('supertrend')) return lines.map((line) => ({ color: line.color, text: () => said(line.id) ?? '—' }));
    const held = () => lines.find((line) => (said(line.id) ?? '—') !== '—') ?? lines[0]!;
    return [{ get color() { return held().color; }, text: () => said(held().id) ?? '—' }];
  };
  /** An indicator's own row, by its id: taken off, or its settings opened. The strategy tester's are set in it. */
  const dropRow = (at: string) => (at === 'bt' ? patchTester(btKit()!.OFF) : at === 'bt-trades' ? patchTester({ draw: false }) : takeOff(() => (LAYERS.some((l) => l.id === at) ? removeLayer(at) : removeStudy(at))));
  const setRow = (at: string) => (at.startsWith('bt') ? patchTester({ open: true, tab: 'strategy' }) : editStudy(at));
  /** The legend folded: the picked one's row alone, its buttons at hand. */
  const rows = <T extends { id: string }>(list: readonly T[]) => (props.panel.legendShut ? list.filter((s) => s.id === pickedStudy()) : list);
  // Its settings changed its id (EMA 50 to 21): picked still. Taken off: let go.
  createEffect(
    on(
      () => [...layers(), ...studies()].map((s) => s.id),
      (now, before) => {
        const at = pickedStudy();
        if (at && before && !now.includes(at)) pickStudy(now.length === before.length ? (now[before.indexOf(at)] ?? '') : '');
      },
    ),
  );
  /** A study's row in a legend: its name, its figures, and its buttons. */
  const studyRow = (s: StudyMeta) => (
    <LayerRow
      label={named(tl(s.label))}
      id={s.id}
      picked={pickedStudy() === s.id}
      off={s.hidden}
      locked={chartView().lockIndicators}
      onToggle={() => toggleLayer(s.id)}
      onRemove={() => dropRow(s.id)}
      onSettings={() => setRow(s.id)}
      values={figures(s)}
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
   * timeframes into the one shown, a footprint's mode into its icon, the
   * labels to their icons (styles.css). Past that it scrolls, under the wheel
   * or a finger, so nothing on it is ever out of reach.
   */
  let bar!: HTMLDivElement;
  const fitToolbar = () => {
    for (let n = 0; n <= TOOLBAR_FOLDS; n += 1) {
      for (let i = 1; i <= TOOLBAR_FOLDS; i += 1) bar.classList.toggle(`fold${i}`, i <= n);
      if (bar.scrollWidth <= bar.clientWidth) break;
    }
  };
  onMount(() => {
    const observer = new ResizeObserver(fitToolbar);
    observer.observe(bar);
    onCleanup(() => observer.disconnect());
  });
  // What it holds changed, with the width it had.
  createEffect(
    on(
      [() => doc.timeframes.length, timeframe, market, footprintOn, () => props.panel.footprintMode, tpoShown, studyCount, () => status().live, () => status().relayed, () => price() !== null, replaying],
      () => queueMicrotask(fitToolbar),
      { defer: true },
    ),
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
        <Show when={mobile() && !props.lower && !props.training}>
          {/* Training covers the workspace, so its menu would open behind it. */}
          <button class="iconbtn burger" aria-label={tl('Menu')} onClick={() => setMobileMenu(true)}>
            <Icon name="menu" size={17} />
          </button>
          <Brand />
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
        </Show>
        {/* Training's chart offers the same timeframes as every other: the starred ones, and the menu of them all. */}
        <Show when={props.training || !mobile()}>
        <For each={doc.timeframes}>
          {(tf) => (
            <button class="tb num tf-fav" classList={{ on: timeframe() === tf }} data-tip={tfSay(tf)} onClick={() => setPanelTimeframe(id, tf)}>
              {tfLabel(tf)}
            </button>
          )}
        </For>
        <Show when={!doc.timeframes.includes(timeframe())}>
          <button class="tb num on tf-fav" data-tip={tfSay(timeframe())}>
            {tfLabel(timeframe())}
          </button>
        </Show>
        {/* A narrow chart folds the buttons into the timeframe shown, which opens them all (styles.css). */}
        <button class="tb num on tf-now" data-tip={tlf('{0} — every timeframe', tfSay(timeframe()))} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => openTfMenu(e.currentTarget)}>
          {tfLabel(timeframe())}
          <Icon name="chevron" size={10} />
        </button>
        <button class="tb tf-more" data-tip="Every timeframe — star one to keep it here" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => openTfMenu(e.currentTarget)}>
          <Icon name="chevron" size={11} />
        </button>
        </Show>
        <span class="sep" />
        {props.training?.tools}
        <Show when={!props.training}>
        <button
          ref={typeButton}
          class="tb chart-type"
          data-tip="How the bars are drawn: candles, candles as wide as their volume, a line, step line or area through the closes, the footprint's volume by price, or TPO profiles"
          aria-haspopup="menu"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => setTypeMenu((v) => (v === null ? typeButton.offsetLeft - bar.scrollLeft : null))}
        >
          <Icon name={typeShown().icon} size={14} />
          <span class="tb-word">{tl(typeShown().label)}</span>
          <Icon name="chevron" size={10} />
        </button>
{/* Gone on a footprint or TPO chart, whose cells and profiles the heatmap would only crowd, and on volume candles. */}
        <Show when={!tpoShown() && !footprintOn() && !widthsOn()}>
                <button class="tb heat-btn" classList={{ on: heatOn() }} onPointerDown={(e) => e.stopPropagation()} onClick={() => (heatOn() ? setHeatMenu((v) => !v) : patchPanel(id, { ...(!props.panel.heatSettings && lastSet('heat')), heat: true }))}>
          <Icon name="flame" size={13} />
          <span class="tb-word">{tl('Heatmap')}</span>
        </button>
        </Show>
        </Show>
        <Show when={footprintOn()}>
          <span class="sep" />
          {/* One button, as TPO has: named after the mode it is in, with every setting behind it. */}
          <button
            class="tb"
            aria-label={tl("The footprint's options")}
            aria-haspopup="dialog"
            aria-expanded={footprintMenu() !== null}
            data-tip="The footprint's options"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              const left = e.currentTarget.offsetLeft - bar.scrollLeft;
              setFootprintMenu((v) => (v === null ? left : null));
            }}
          >
            <Icon name="settings" size={13} />
            <span class="fp-mode">{tl(FOOTPRINT_MODES.find((m) => m.value === props.panel.footprintMode)?.label ?? 'Footprint')}</span>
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
            <span>{splitName()}</span>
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
          data-tip="Chart snapshot"
          aria-label={tl('Chart snapshot')}
          aria-haspopup="menu"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => (e.shiftKey ? capture('save') : setSnapMenu(snapMenu() ? null : e.currentTarget))}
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
        {(left) => <FootprintMenu ref={fitMenu} left={left} top={bar.offsetHeight - 1} panel={props.panel} market={market()} tick={recorded().get(market()) ?? 1} onChange={(patch) => patchPanel(id, patch)} />}
      </Show>

      <Show when={snapMenu()}>{(under) => <SnapshotMenu under={under()} keys onPick={(act) => (setSnapMenu(null), capture(act))} onClose={() => setSnapMenu(null)} />}</Show>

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
          <TpoMenu
            left={Math.max(0, Math.min(left - 170, box.clientWidth - 250))}
            splits={fittingSplits()}
            split={split()}
            settings={props.panel.tpoSettings}
            onSplit={setTpoSplit}
            onChange={(tpoSettings) => patchPanel(id, { tpoSettings })}
            onAll={() => {
              setTpoMenu(null);
              setOverlay({ kind: 'tpoSettings', panelId: id });
            }}
          />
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
          style={{ cursor: grabbing() || dragging() ? 'ns-resize' : overLiveLine() ? 'grab' : overFill() ? 'pointer' : pricePick() ? 'crosshair' : cursor() }}
          // The wheel pressed is the market preview's switch, not the browser's scroll-by-dragging.
          onMouseDown={(e) => e.button === 1 && e.preventDefault()}
          onPointerDown={(e) => {
            if (holdPress(e)) return;
            if (!resending) rowPress = rowOf(e);
            if (e.button === 2) return;
            // The wheel pressed: a market order's preview lines shown or hidden (the Trade panel's Preview box).
            if (e.button === 1) return setChartPrefs({ marketLines: !chartPrefs().marketLines });
            held = true;
            // An order's line held: a hand closing on it, and the band saying where it would go. Only as the
            // engine read it where the press is, and never a finger's: a finger's press pans, as lines cover a
            // phone's chart, and a finger held still picks a line up (pickUp).
            const seen = legend()?.cursor;
            const lh = e.pointerType !== 'touch' && (!seen || Math.abs(seen.y - local(e).y) < 3) ? legend()?.live : null;
            // A press on an order system line is the line's: the click does not go on to a price field.
            // A ladder picked on the chart (the Scale tab's, a sticky pick): with Shift held, the press is its
            // first end and where the button is let go its other, so a Shift-drag lays the ladder out. The chart does not pan
            // under it; a click is one end, as before. Its own preview follows the pointer, so a line is
            // always under it: that one is not a line held, or no click would ever land.
            const sticky = pricePick();
            onLive = !!lh && !(sticky?.sticky && liveShape(lh.id)?.style.live === 'draft');
            pressFill = e.button === 0 ? local(e) : null;
            // Only with Shift held, and on the plot: a plain drag pans the chart, and the price scale stays the scale's.
            const inPlot = (x: number) => axisX() <= 0 || (x >= plotLeft() && x < plotRight());
            if (sticky?.ladder && e.shiftKey && inPlot(local(e).x) && !onLive && e.button === 0 && e.pointerType !== 'touch' && !props.training) {
              ladderFrom = local(e);
              ladderPress.on = true;
              holdPointer(e.pointerId);
              void priceHere(ladderFrom.y).then((at) => at && at > 0 && pricePick() === sticky && sticky.set(at));
              return;
            }
            const ls = lh ? liveShape(lh.id)?.style : undefined;
            // A position's line held: dragged up or down, a take profit or a stop where it is let go (live-drag).
            // The line itself stays: the chart neither drags it nor pans.
            if (ls?.live === 'entry' && lh && e.button === 0) {
              held = false;
              return startExitDrag(e, 'auto', lh);
            }
            // The engine drags only a line already picked, so an order's is picked as it is pressed (sent
            // before the press itself) and let go again when the button is: no dot stays on it.
            if (ls?.live === 'order' && lh) send({ t: 'selected', id: sid, value: (picked = lh.id) });
            if (ls?.live === 'order' && lh) {
              setGrabbing(true);
              const top = box.getBoundingClientRect().top;
              void liveDragOf().then((m) => void (grabbing() && m.dragOrder({ style: ls, from: lh.y, press: local(e).y, touch: false, cancel: callOff, top, priceAt: priceAtY, show: setExitDrag })));
            }
            replayPress = local(e);
            holdPointer(e.pointerId);
            fingerLast = e.pointerType === 'touch';
            setFingered(fingerLast);
            setHolding(null);
            dropHold();
            keepCrosshair = false;
            draftHeld = false;
            if (ls?.live === 'draft' && ls.field && lh && e.button === 0) return takeDraft(lh, local(e).y, e.pointerId);
            if (e.pointerType === 'touch') {
              fingers.set(e.pointerId, local(e));
              if (fingers.size === 1) {
                const at = local(e);
                holdFrom = at;
                holdTimer = setTimeout(() => {
                  holdTimer = undefined;
                  finger('hold', at);
                  keepCrosshair = true;
                  setHolding(at);
                  navigator.vibrate?.(8);
                  pickUp(at);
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
              // Preview lines that drag on the chart: the press waits for the one near the finger (pickUp).
              if (fingers.size === 1 && local(e).x < plotRight() && liveList().some((x) => x.shape.style.field)) return pickUp(local(e), true);
            }
            pointer('down', e);
          }}
          onPointerMove={(e) => {
            if (held_ && e.pointerType !== 'touch') return void (held_[held_.up ? 'after' : 'move'] = e);
            setPointerX(local(e).x);
            if (e.pointerType !== 'touch') {
              setFingered(false);
              // On the clock itself it stays, or it could not be clicked.
              if (!(e.target as Element).closest('.alert-add')) {
                setCrossMoving(true);
                clearTimeout(crossRest);
                crossRest = setTimeout(setCrossMoving, 120, false);
              }
            } else {
              if (!fingers.has(e.pointerId) || exitFinger) return;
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
            if (held_ && e.pointerType !== 'touch') return void (held_.up = e);
            // The wheel's press was the market preview's switch (onPointerDown): its release is not the engine's.
            if (e.button === 1) return;
            if (ladderFrom) {
              const from = ladderFrom;
              const to = local(e);
              const pick = pricePick();
              ladderFrom = null;
              if (box.hasPointerCapture(e.pointerId)) box.releasePointerCapture(e.pointerId);
              if (pick?.sticky && Math.hypot(to.x - from.x, to.y - from.y) > REPLAY_CLICK_SLOP) void priceHere(to.y).then((at) => at && at > 0 && pricePick() === pick && pick.set(at));
              return;
            }
            held = false;
            setGrabbing(false);
            if (picked !== null) queueMicrotask(() => ((picked = null), send({ t: 'selected', id: sid, value: selected() })));
            if (box.hasPointerCapture(e.pointerId)) box.releasePointerCapture(e.pointerId);
            dropHold();
            setHolding(null);
            if (e.pointerType === 'touch' && exitFinger) {
              exitFinger = false;
              keepCrosshair = false;
              // A preview's line tapped, not dragged: the tap is a price's, as one beside it is.
              if (lift(e) || !draftHeld) return;
            } else if (e.pointerType === 'touch' && lift(e)) return;
            draftHeld = false;
            const p = local(e);
            // A click, not a drag, picks the indicator it is on, or lets the picked one go. What is there is asked
            // before the engine has the click. One with a tool in hand, one that names a price or a bar, or one on an
            // order's line is theirs.
            const clicked = e.button === 0 && tool() === '' && !onLive && !pricePick() && !replayPicking() && !!replayPress && Math.hypot(p.x - replayPress.x, p.y - replayPress.y) <= REPLAY_CLICK_SLOP;
            rowClicked = clicked && rowPress !== '';
            if (rowClicked) pickStudy(rowPress);
            else if (clicked) void clickedStudy(p.x, p.y).then(pickStudy, () => {});
            // On a legend row it is not the chart's: nothing under it is picked, and no crosshair pinned.
            if (e.button !== 2) pointer(rowClicked ? 'leave' : 'up', e);
            // A fill's mark clicked (not dragged): its trades, in the Positions panel's Trades tab.
            // The read-out comes a move behind the pointer: the mark under it now, read where the click is, is the one.
            const press = pressFill;
            pressFill = null;
            if (press && e.button === 0 && Math.hypot(p.x - press.x, p.y - press.y) <= REPLAY_CLICK_SLOP) {
              // A few frames at most, for the read-out to reach the click (one straight after the pointer came).
              let frames = 8;
              if (Math.abs((legend()?.cursor?.y ?? -99) - p.y) >= 3) pointer('move', e);
              const look = () => {
                if (Math.abs((legend()?.cursor?.y ?? -99) - p.y) >= 3 && frames-- > 0) return void requestAnimationFrame(look);
                const fill = hoverFill();
                if (!fill) return;
                if (!positionsPanels()) toast({ tone: 'info', title: tl('No Positions panel open'), body: tl('Add one to see this fill in its Trades tab') });
                setFillFocus({ account: fill.account, tids: fill.tids, at: Date.now() });
              };
              look();
            }
            // A price field waiting for one: a click (not a drag, which still pans) fills it.
            const pick = pricePick();
            const touch = e.pointerType === 'touch';
            const tapped = !!replayPress && Math.hypot(p.x - replayPress.x, p.y - replayPress.y) <= REPLAY_CLICK_SLOP && (axisX() <= 0 || (p.x >= plotLeft() && p.x < plotRight()));
            // The price under the click itself, asked of the engine: the crosshair's read-out comes a
            // move behind, and is not there yet for a click straight after the pointer arrives.
            if (pick && !onLive && e.button === 0 && tapped) {
              const shown = legend()?.cursor?.price;
              const take = () => priceHere(p.y).then((at) => {
                const px = at && at > 0 ? at : shown;
                if (px && px > 0 && pricePick() === pick) pick.set(px);
              }, () => shown && shown > 0 && pick.set(shown));
              // A finger on an order's line has its ✕, as a mouse's press there is the line's. The Scale tab's taps are
              // all its own, and pin no crosshair: the chart pans on to where the other end goes.
              if (touch && !pick.ladder) void tapOrder(p).then((order) => void (order || take()));
              else void take().then(() => touch && unpin());
            } else if (touch && tapped && !onLive) void tapOrder(p);
            if (replayPicking() && e.button === 0 && replayPress && Math.hypot(p.x - replayPress.x, p.y - replayPress.y) <= REPLAY_CLICK_SLOP && p.x >= plotLeft() && p.x < plotRight()) replayFrom(p.x);
          }}
          onPointerCancel={(e) => {
            held_ = null;
            ladderFrom = null;
            held = false;
            setGrabbing(false);
            dropHold();
            setHolding(null);
            keepCrosshair = false;
            exitFinger = false;
            draftHeld = false;
            if (e.pointerType !== 'touch' || !lift(e)) pointer('leave', e);
          }}
          onPointerLeave={(e) => {
            if (e.pointerType === 'touch' && keepCrosshair) {
              keepCrosshair = false;
              return;
            }
            pointer('leave', e);
          }}
          onDblClick={(e) => {
            if (!rowClicked) pointer('dblclick', e);
            // On an indicator, or its name: its settings. The first click picked it, and the hand says the pointer is
            // still on it. A name's comes here too: the chart holds every press.
            if (pickedStudy() && (rowClicked || lineClicked || cursor() === 'pointer') && !chartView().lockIndicators) setRow(pickedStudy());
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            if (fingerLast) return;
            // A line held, its drag not loaded yet: let go all the same (else live-drag hears this first).
            if (e.button === 2 && (held_ || grabbing())) return callOff(e);
            // While drawing, a right-click cancels it, and puts the tool down.
            if (tool() !== '') {
              setTool('');
              return;
            }
            // A price picked for the ticket (a limit, the Scale tab's clicks) is taken back first; with none, the menu.
            if (pricePick()?.clear?.()) return;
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
              // Whole on the chart, however many rows it has.
              if (menuBox) menuBox.style.top = `${Math.max(0, Math.min(p.y, box.clientHeight - menuBox.offsetHeight - (profile ? 100 : 0)))}px`;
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
              <span class="say">{replayPicking() ? tlf('{0} the bar to replay from: every bar after it is hidden{1}', mobile() ? tl('Tap') : tl('Click'), mobile() ? '' : ' · esc cancels') : tool() ? tl(mobile() && engineKind(tool()) !== 'brush' ? TOUCH_STEPS : (TOOL_STEPS[tool()] ?? '')) || hintOf()(tool()) : selected() !== null ? tl('Drawing selected · double-click for settings · Delete removes it, esc deselects') : ''}</span>
              <Show when={tool() && (magnetNow() === 'strong' || (!mobile() && holdLabel('magnet') && !['brush', 'zoom'].includes(engineKind(tool()))))}>
                <span class="hold" classList={{ held: magnetNow() === 'strong' }}>
                  <Show when={!mobile() && magnet() !== 'strong' && holdLabel('magnet')}>{(key) => <kbd>{key()}</kbd>}</Show>
                  <Icon name="magnetStrong" size={13} /> {tl('Strong magnet')}
                </span>
              </Show>
              <Show when={!mobile() && STRAIGHT.includes(engineKind(tool())) && holdLabel('straight')}>
                {(key) => (
                  <span class="hold" classList={{ held: straightHeld() }}>
                    <kbd>{key()}</kbd> {tl('Straight line')}
                  </span>
                )}
              </Show>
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
            {(d) => (
              <DrawingToolbar
                drawing={d()}
                // A ratio is no market an alert can watch, and a training chart's prices are played back.
                alerts={props.training || isRatio(market()) ? null : { log: scaleOf(props.panel) === 'log', price: price()?.price }}
                alerting={alerting() === d().id}
                onAlerting={(on) => setAlerting(on ? d().id : null)}
                onRestyle={(patch) => restyle(d(), patch)}
                onPreset={(style) => dress(d(), style)}
                onSettings={() => setEditing(d().id)}
                onType={() => typeOf(d())}
                canMove={(move) => canMove(d().id, move)}
                onMove={(move) => moveDrawing(d().id, move)}
                onClone={() => cloneDrawing(d())}
                onCopy={() => copyDrawing(d())}
                onHide={() => hideDrawing(d())}
                onDelete={() => deleteDrawing(d().id)}
              />
            )}
          </Show>
          <Show when={typingId() !== undefined}>
            <ShapeText
              text={typing()!.text}
              onType={(text, at) => typing() && typeOn(typing()!.id, text, at)}
              onEnd={endTyping}
              onDelete={() => {
                const of = typingId();
                endTyping(false);
                if (of !== undefined) deleteDrawing(of);
              }}
            />
          </Show>
          <Show when={tool() === 'zoom'}>
            <ZoomBox left={plotLeft()} right={plotRight()} bottom={box.clientHeight - 26} tops={[...paneTops().values()].sort((a, b) => a - b)} onZoom={zoom} />
          </Show>
          <Show when={legend()?.mark}>{(m) => <ChartMark x={m().x} y={m().y} paused={paused()} />}</Show>
          <Show when={crossButton() !== '0' && !crossMoving() && clock()}>
            {(c) => (
              <button
                class="alert-add"
                style={{ left: `${Math.round(props.panel.axisLeft ? plotLeft() + 4 : axisX() - 23)}px`, top: `${crossTop(c().lineY)}px` }}
                data-tip={crossButton() === '1' ? 'Alert or line at this price' : tlf('Add alert at {0}', formatPrice(c().linePrice, digitsFor(market(), c().linePrice)))}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  const { lineY: y, linePrice } = c();
                  const time = legend()?.time ?? Date.now();
                  const take = (at: number | null) => {
                    if (!at || at <= 0) return;
                    if (crossButton() === '1') setPlus({ y, price: at, time });
                    else addAlertAt(at);
                  };
                  // A finger's crosshair stands where it was left, wherever on the button the tap is, and a key has
                  // no place at all. Under a mouse the engine is asked: the read-out comes a moment behind it.
                  if (fingered() || e.detail === 0) take(linePrice);
                  else void call('priceAt', { id: sid, ...local(e) }).then(take);
                }}
              >
                {/* The circle and what is in it in one drawing about one middle, a whole pixel wide: no scale of the screen can part them. */}
                <svg width="19" height="19" viewBox="0 0 19 19" aria-hidden="true">
                  <circle cx="9.5" cy="9.5" r="9" />
                  <path d={crossButton() === '1' ? 'M9.5 5.5v8M5.5 9.5h8' : 'M9.5 13.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM9.5 7.5v2h1.5M4.9 6.4l1.5-1.5M14.1 6.4l-1.5-1.5M6.2 13.2l-.9.9M12.8 13.2l.9.9'} />
                </svg>
              </button>
            )}
          </Show>
          <Show when={plus()}>
            {(p) => {
              const digits = () => digitsFor(market(), p().price);
              return (
                <PlusMenu
                  price={formatPrice(p().price, digits())}
                  y={p().y}
                  left={props.panel.axisLeft ? plotLeft() + 26 : undefined}
                  right={props.panel.axisLeft ? undefined : box.clientWidth - axisX() + 26}
                  noDrawing={offline() !== null}
                  alert={() => {
                    addAlertAt(p().price);
                    setPlus(null);
                  }}
                  line={() => {
                    void createDrawing('horizontal', [{ time: p().time, price: Number(p().price.toFixed(digits())) }]);
                    setPlus(null);
                  }}
                />
              );
            }}
          </Show>
          <Show when={heatOn()}>
            <Heatmap sid={sid} panel={props.panel} gl={chart.gl} box={box} menu={heatMenu()} onMenu={setHeatMenu} finger={fingerCursor()} />
          </Show>
          <Show when={comparing()}>
            <Spaghetti sid={sid} panel={props.panel} scripts={scripts()} studies={studies()} legend={legend()} box={box} under={chart.feed} paused={paused()} heat={heatOn()} finger={fingerCursor()} cursor={cursor()} picked={pickedStudy()} asks={(f) => (lineAt = f)} />
          </Show>
          <Show when={hoveredCell()}>
            {(h) => (
              <FootprintLens cell={h()} box={box} market={market()} />
            )}
          </Show>
          <Show when={trainingCard()}>
            {(card) => (
              <div class="trade-card" classList={{ up: legend()!.cursor!.y > box.clientHeight / 2 }} style={{ left: `${Math.max(4, Math.min(pointerX() + 14, box.clientWidth - 250))}px`, top: `${legend()!.cursor!.y}px` }}>
                {card()}
              </div>
            )}
          </Show>
          <Show when={hoveredFlow()}>{(h) => <FlowLens mark={h().mark} x={h().x} y={h().y} box={box} market={market()} coins={flowCoins()} order={flowDays() > 0} />}</Show>
          <Show when={hoveredLive()}>
            {(h) => (
              <LiveEntry
                shape={liveShape(h().id)}
                market={market()}
                y={h().y}
                grip={!dragging() && !grabbing()}
                plotLeft={bandSpan().left}
                plotRight={bandSpan().left + bandSpan().w}
                onEnter={() => setOverEntry(h())}
                onLeave={() => dragging() || setOverEntry(null)}
                onDrag={(e, side) => startExitDrag(e, side, h())}
              />
            )}
          </Show>
          <Show when={drops().length}>
            <DraftCross lines={drops()} priceAt={priceAtY} left={bandSpan().left} right={bandSpan().left + bandSpan().w} top={priceTop()} bottom={priceBottom()} />
          </Show>
          <Show when={exitDrag()}>
            {(d) => (
              <div class="live-ghost" classList={{ tp: d().side === 'tp', sl: d().side === 'sl', down: d().y > d().from, right: chartPrefs().bandSide === 'left' }} style={{ top: `${Math.min(d().y, d().from)}px`, height: `${Math.abs(d().y - d().from)}px`, ...bandAt() }}>
                <span>{tl(d().text)}</span>
              </div>
            )}
          </Show>
          <Show when={hoverFill()}>
            {(f) => (
              <div class="fill-tip num" classList={{ before: pointerX() > (plotLeft() + plotRight()) / 2 }} style={{ left: `${pointerX() > (plotLeft() + plotRight()) / 2 ? pointerX() - 14 : pointerX() + 14}px`, top: `${f().y - 28}px` }}>
                <b class={f().side}>{tl(f().side === 'b' ? 'Bought' : 'Sold')}</b>
                <span>{f().what}</span>
                <span class="dim">{f().when}</span>
              </div>
            )}
          </Show>
          <Show when={sharePick()}>
            {(q) => (
              <div class="share-pick" onPointerDown={(e) => e.stopPropagation()} classList={{ tp: q().side === 'tp', sl: q().side === 'sl' }} style={{ left: `${Math.max(plotLeft() + 4, Math.min(q().x - 70, plotRight() - 190))}px`, top: `${(exitDrag()?.y ?? 0) > (exitDrag()?.from ?? 0) ? q().y - 33 : q().y + 7}px` }}>
                {/* On the far side of the line from the band's words, so both read. */}
                {/* Its press stays its own (above): the chart under it would take the pointer to pan, and no click would land. */}
                <b>{q().side === 'tp' ? tl('Take profit') : tl('Stop')}</b>
                <For each={[0.25, 0.5, 0.75, 1]}>
                  {(n, i) => (
                    <button classList={{ all: n === 1 }} data-tip={tlf('Key {0}', i() + 1)} onClick={() => q().pick(n)}>
                      {n === 1 ? tl('All') : `${n * 100}%`}
                    </button>
                  )}
                </For>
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
                  {tpoWords()} · {venueLabel(market())}
                </Show>
                <Show when={fpNote() ?? fillNote()}>
                  {(note) => (
                    <span class="dim" classList={{ warn: note().warn }} data-tip={note().tip}>
                      {` · ${tl(note().text)}`}
                    </span>
                  )}
                </Show>
              </span>
              {/* A narrow chart leaves out the line above: that small orders are left out is said there still. */}
              <Show when={fpOrders()}>
                <span class="dim sizes">{fpSizes()}</span>
              </Show>
              <Show when={shows(LEGEND.bar) && legend()}>
                {(l) => (
                  <>
                    {/* Each figure apart from its letter, coloured as its bar: run together, O3.2316H… was hard to read. */}
                    <span class="num ohlc" classList={{ bull: l().up, bear: !l().up, long: l().ohlc.length > 50 }}>
                      <For each={l().ohlc.split(/\s+/)}>
                        {(part) => (
                          <span>
                            <i>{part[0]}</i>
                            {part.slice(1)}
                          </span>
                        )}
                      </For>
                    </span>
                    <span class="num chg" classList={{ bull: l().up, bear: !l().up }}>
                      {l().change}
                    </span>
                  </>
                )}
              </Show>
            </div>
            <For each={rows(layers())}>{(layer) => <LayerRow label={named(layerLabel(layer.id, layer.label))} id={layer.id} picked={pickedStudy() === layer.id} values={layer.id === 'volume' ? barVolume() : undefined} off={hidden().has(layer.id) || chartView().hideIndicators} locked={chartView().lockIndicators} onToggle={() => toggleLayer(layer.id)} onRemove={() => dropRow(layer.id)} onSettings={() => editStudy(layer.id)} />}</For>
            <For each={rows(topStudies())}>{(s) => studyRow(s)}</For>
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
              Its buttons at its top right, by the price axis, fold with them, but for a maximised pane's: the one
              handle is away with the price's pane then, and these are the way back. */}
          <For each={paneGroups().filter(paneShown)}>
            {(group) => (
              <>
                <div class="legend pane-legend" style={{ top: `${(paneTops().get(group) ?? 0) + 3}px`, left: plotLeft() ? `${plotLeft() + 6}px` : undefined }}>
                  <For each={rows(paneStudies(group))}>{(s) => studyRow(s)}</For>
                </div>
                <Show when={!props.panel.legendShut || maxed() === group}>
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
                  <Show when={WATCHED.test(d.kind) && !d.style.pane && d.id >= 0 && !props.training && !isRatio(market())}>
                    <button onClick={act(() => (setSelected(d.id), setAlerting(d.id)))}>
                      <Icon name="alarm" size={14} />
                      {tl('Add alert')}
                    </button>
                  </Show>
                  <button onClick={act(() => cloneDrawing(d))}>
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
                    <OrderMenu can={(move) => canMove(d.id, move)} onMove={(move) => act(() => moveDrawing(d.id, move))()} />
                  </Show>
                  <hr />
                  <button onClick={act(() => set({ locked: !d.style.locked }))}>
                    <Icon name={d.style.locked ? 'unlock' : 'lock'} size={14} />
                    {d.style.locked ? tl('Unlock') : tl('Lock')}
                  </button>
                  <button onClick={act(() => hideDrawing(d))}>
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
              <div ref={menuBox} class="menu" classList={{ ctx: !m().axis }} style={{ left: `${m().x}px`, top: `${m().y}px` }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
                <Show when={m().axis}>
                  <ScaleMenu
                    panel={props.panel}
                    auto={autoScale()}
                    autoScale={setAuto}
                    refit={() => send({ t: 'autoScale', id: sid, on: true })}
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
                {/* How the chart is viewed, its price axis, what to put on it, its fills: what is on has a tick. */}
                <button
                  onClick={() => {
                    send({ t: 'resetView', id: sid });
                    setMenu(null);
                  }}
                >
                  <Icon name="reset" size={13} />
                  <span>{tl('Reset chart view')}</span>
                  <span class="dim">{keyLabel('reset')}</span>
                </button>
                <button
                  data-tip="The zoom and offset as they are now; a double-click on the time axis goes back to them"
                  disabled={!parseView(props.panel[VIEW_FIELD[viewKind()]])}
                  onClick={() => {
                    keepViewDefault(viewKind(), props.panel[VIEW_FIELD[viewKind()]] ?? null);
                    toast({ tone: 'info', title: tl('Default view set'), body: tl('Double-click the time axis to go back to it') }, 3_000);
                    setMenu(null);
                  }}
                >
                  <Icon name="pin" size={13} />
                  <span>{tl('Save this view as default')}</span>
                </button>
                <Show when={viewDefaults()[viewKind()]}>
                  <button
                    onClick={() => {
                      keepViewDefault(viewKind(), null);
                      setMenu(null);
                    }}
                  >
                    <Icon name="close" size={13} />
                    <span>{tl('Clear default view')}</span>
                  </button>
                </Show>
                <hr />
                <Show when={!autoScale()}>
                  <button
                    onClick={() => {
                      setAuto(true);
                      setMenu(null);
                    }}
                  >
                    <Icon name="pricerange" size={13} />
                    <span>{tl('Auto-scale price')}</span>
                  </button>
                </Show>
                <button
                  role="menuitemcheckbox"
                  aria-checked={!!props.panel.log}
                  onClick={() => {
                    patchPanel(id, scaleAs(props.panel.log ? 'regular' : 'log'));
                    setMenu(null);
                  }}
                >
                  <Icon name="check" size={13} />
                  <span>{tl('Logarithmic price scale')}</span>
                </button>
                <hr />
                <button
                  onClick={() => {
                    setMenu(null);
                    setOverlay({ kind: 'indicators', panelId: id });
                  }}
                >
                  <Icon name="indicators" size={13} />
                  <span>{tl('Add indicator…')}</span>
                </button>
                <button
                  disabled={offline() !== null}
                  onClick={() => {
                    setMenu(null);
                    setTool('horizontal');
                  }}
                >
                  <Icon name="horizontal" size={13} />
                  <span>{tl('Draw a level')}</span>
                </button>
                <Show when={copied()}>
                  <button
                    disabled={offline() !== null}
                    onClick={() => {
                      setMenu(null);
                      pasteDrawing();
                    }}
                  >
                    <Icon name="clipboard" size={13} />
                    <span>{tl('Paste drawing')}</span>
                    <span class="dim">Ctrl+V</span>
                  </button>
                </Show>
                <Show when={Object.values(doc.panels).some((p) => p.type === 'trade') || (liveShapes()[liveKey()] ?? []).some((d) => d.style.fill)}>
                  <hr />
                  {/* With a Trade panel open, or fills on this chart: the fills (arrows, B S boxes) shown or not on the charts. */}
                  <button
                    role="menuitemcheckbox"
                    aria-checked={!chartPrefs().noFills}
                    onClick={() => {
                      setChartPrefs({ noFills: !chartPrefs().noFills });
                      setMenu(null);
                    }}
                  >
                    <Icon name="check" size={13} />
                    <span>{tl('Show fills')}</span>
                  </button>
                  {/* Fills on this chart: each its own mark up its bar, or one mark a bar and a side with their count. */}
                  <Show when={!chartPrefs().noFills && (liveShapes()[liveKey()] ?? []).some((d) => d.style.fill)}>
                    <button
                      role="menuitemcheckbox"
                      aria-checked={!!chartPrefs().stackFills}
                      data-tip="On: each fill has its own mark. Off: one mark per candle, with the count"
                      onClick={() => {
                        setChartPrefs({ stackFills: !chartPrefs().stackFills });
                        setMenu(null);
                      }}
                    >
                      <Icon name="check" size={13} />
                      <span>{tl('Stack every fill')}</span>
                    </button>
                  </Show>
                </Show>
                <hr />
                <button
                  onClick={() => {
                    setMenu(null);
                    setOverlay({ kind: 'settings' });
                  }}
                >
                  <Icon name="settings" size={13} />
                  <span>{tl('Settings')}</span>
                </button>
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
                  tab={untrack(editTab)}
                  points={() => drawings().find((x) => x.id === editId)?.points}
                  precision={untrack(() => price()?.precision ?? 2)}
                  tradable={!props.training && !isRatio(market())}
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
      <Show when={minimapAt(id) && !mobile()}>
        <Minimap of={id} />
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
                <button class="tb num on tf-now" aria-label={tlf('{0} — every timeframe', tfSay(timeframe()))} onPointerDown={(e) => e.stopPropagation()} onClick={(e) => openTfMenu(e.currentTarget)}>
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
                <DrawFavs target={() => chartControllers.get(id)} />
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
          <Show when={!props.training}>
            <span class="sep" />
            <button
              class="tb mini-btn"
              classList={{ on: minimapAt(id) }}
              aria-pressed={minimapAt(id)}
              aria-label={tl('Minimap')}
              data-tip={minimapAt(id) ? 'Hide the minimap' : 'Minimap: see where you are in the history and jump to a date'}
              onClick={() => showMinimap(id, !minimapAt(id))}
            >
              <Icon name="minimap" size={11} />
              <span>{tl('Minimap')}</span>
            </button>
          </Show>
        </Show>
        <span class="spacer" />
        <Show when={status().error}>{(err) => <span class="warn" data-tip={err()}>▲ {err()} · </span>}</Show>
        <span class="dim num bars-info" data-tip={status().source === 'archive' ? 'Stored history, with the exchange filling the newest bars' : status().source === 'ratio' ? 'One market priced in the other: each bar of the first divided by the same bar of the second' : status().source === 'trades' ? 'Seconds: a month kept by the server for BTC and ETH, elsewhere built from live trades' : status().source === 'bars' ? 'Cut from trades: a day back on BTC, ETH, SOL and gold (Binance futures), elsewhere since the chart opened' : 'Candles from the exchange; this market is not archived here'}>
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
          data-tip="Auto scale — the price axis follows the bars on screen, while you pan too. Click to turn it on or off; scaling the price axis by hand turns it off."
          aria-pressed={autoScale()}
          onClick={() => setAuto(!autoScale())}
        >
          <span>AUTO</span>
        </button>
        <button class="tb" classList={{ on: scaleOf(props.panel) === 'regular' }} data-tip="Linear price axis" onClick={() => patchPanel(id, scaleAs('regular'))}>
          <span>LIN</span>
        </button>
        <button class="tb" classList={{ on: props.panel.log }} data-tip="Logarithmic price axis — equal percentage moves take equal space" onClick={() => patchPanel(id, scaleAs('log'))}>
          <span>LOG</span>
        </button>
        <button class="tb" data-tip="Reset view — the last bars, every axis autoscaling" onClick={() => send({ t: 'resetView', id: sid })}>
          <Icon name="reset" size={11} />
        </button>
        {/* A phone's status bar has no room for them: here, at the far end of the bar that scrolls. */}
        <Show when={mobile() && !props.training}>
          <span class="sep" />
          <PartnerTurn />
        </Show>
      </div>
      <Show when={tester()?.open && !testerBeside()}>{testerView()}</Show>
    </div>
  );
}

function LayerRow(props: {
  label: string;
  off: boolean;
  /** The rail's lock: the buttons put away. */
  locked?: boolean;
  /** Whose row it is, read by the chart as it is pressed. */
  id: string;
  picked: boolean;
  onToggle(): void;
  onRemove?: () => void;
  onSettings?: () => void;
  values?: { color: string; text: () => string }[];
  stats?: { label: string; value: string }[];
}) {
  return (
    <div
      class="layer"
      classList={{ off: props.off, picked: props.picked, 'btns-first': doc.theme[LEGEND.buttonsFirst] !== '0' }}
      data-study={props.id}
    >
      <span class="name">{tl(props.label)}</span>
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
        <span class="btns" onPointerDown={(e) => e.stopPropagation()} onDblClick={(e) => e.stopPropagation()}>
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
    digits = Math.max(p.precision, Math.min(mostDecimals(p.price), Math.max(digits, decimalsOf(p.price))));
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
      <span class="num" classList={{ bull: direction() > 0, bear: direction() < 0, muted: direction() === 0, long: text().length > 12 }}>
        {text()}
      </span>
    </span>
  );
}
