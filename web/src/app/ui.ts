// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/** Page-wide UI state that is not part of the saved workspace. */
import { createEffect, createRoot, createSignal, type JSX } from 'solid-js';
import type { DrawingPoint, MagnetMode } from '../engine/protocol';
import type { ChartKind, Drawing } from '../lib/api';
import type { SnapAct } from '../lib/capture';
import type { Style } from '../lib/drawing-style';
import { readJson, readPref, writePref } from '../lib/prefs';

export type Overlay =
  | { kind: 'symbol'; panelId: string | null; initial: string; /** Where in a watchlist to add it. */ at?: number; /** The exchange the search opens on: a trading account's. */ exchange?: string; /** Perpetuals only at first. */ perp?: boolean; title?: string; /** Where the pick goes in place of a panel: an order's leg. */ pick?(market: string): void }
  | { kind: 'indicators'; panelId: string }
  | { kind: 'tpoSettings'; panelId: string }
  | { kind: 'palette' }
  | { kind: 'settings' }
  | { kind: 'help' }
  | { kind: 'referrals' }
  | { kind: 'note'; of: string; save(label: string): void }
  /** One drawn by a file fetched for it. */
  | { kind: 'view'; view(): JSX.Element };

export const [overlay, setOverlay] = createSignal<Overlay | null>(null);

/** Dialogs whose code is made ready once the page has come up and gone quiet, each in an idle moment of its
 *  own, so the first open draws at once (their files are prefetched: preload.ts). */
export const ready = (...dialogs: { preload(): unknown }[]): void =>
  addEventListener('load', () => setTimeout(() => dialogs.forEach((d) => idle(() => d.preload())), 3000), { once: true });
/** In a quiet moment, or within two seconds: a page drawing charts all the time may have none. */
export const idle = (run: () => void): unknown => ('requestIdleCallback' in self ? requestIdleCallback(run, { timeout: 2000 }) : setTimeout(run, 50));
export const closeOverlay = (): void => void setOverlay(null);

/** The study or layer whose settings are open, on which chart. They stay beside the chart rather than over it, so a change is seen as it lands. */
export const [studyEditing, setStudyEditing] = createSignal<{ panelId: string; id: string } | null>(null);

/** What the keyboard and the command palette can ask of a mounted chart. */
export interface ChartController {
  key(key: string): Promise<boolean>;
  /** Arm a drawing tool, or disarm it when it is the one armed. */
  tool(kind: string): void;
  resetView(): void;
  showRange(days: number | null): void;
  /** Undo or redo the last change to the drawings, or indicators taken off; false when there was none. */
  undo(): boolean;
  redo(): boolean;
  /** A picture of the chart, copied, saved or passed on (lib/capture). */
  capture(act: SnapAct): void;
  /** For the drawing rail: why drawing is off — the server out of reach — or null. */
  offline(): string | null;
  canUndo(): boolean;
  canRedo(): boolean;
  /** The drawing selected, to delete; and how many there are on this market, to clear. */
  selected(): number | null;
  deleteSelected(): void;
  drawingCount(): number;
  clearDrawings(): void;
  /** Drawings Clear took off this market in the last day, kept in this browser, and putting them back. */
  clearedCount(): number;
  restoreCleared(): void;
  /** The indicators and built-in layers in the chart's legend, and taking them all off it. */
  indicatorCount(): number;
  clearIndicators(withDrawings?: boolean): void;
  /** The chart's id, and its drawings for the layers panel: each one shown,
   *  restyled (hidden, grouped), copied or deleted from there. */
  id: string;
  drawings(): { id: number; kind: string; label: string | null; style: Record<string, string | number | boolean>; createdAt: number }[];
  selectDrawing(id: number | null): void;
  restyleDrawing(id: number, patch: Record<string, string | number | boolean>): void;
  cloneDrawing(id: number): void;
  removeDrawing(id: number): void;
  /** Ctrl+C on the selected drawing, Ctrl+V of the one copied: false when there was none. */
  copySelected(): boolean;
  paste(): boolean;
  /** A picture pasted or chosen, put where the pointer is, or in the middle. */
  addPicture(file: Blob): void;
  /** How many boxes the view was zoomed in on, and back out of the last. */
  zoomed(): number;
  zoomOut(): void;
}

/**
 * A price field waiting for a chart click: while one has focus (and until
 * another field takes it), a click on a chart fills it with the price there
 * instead of panning. `pickPrice` wires a field to it. A sticky one (the
 * Scaler's chart clicks) stays until it is turned off or Esc is pressed.
 * An order book and the DOM give their prices too, of a market the field says
 * it is for (`fits`): another coin's are never a price for this one, nor
 * testnet's for a mainnet account. `at`: the field, marked while it waits
 * (`data-pick="on"`): the click takes the cursor out of it.
 */
export const [pricePick, setPricePick] = createSignal<{ set(price: number): void; fits?(market: string, testnet?: boolean): boolean; at?: HTMLElement; sticky?: boolean; ladder?: boolean; hover?(price: number | null): void; clear?(): boolean } | null>(null);

/** The press on a chart lays out a ladder (the Scale tab's drag), or drags a preview's line, which the page moves
 *  and not the engine: the order system's lines keep going to the chart under it, so what is drawn follows the
 *  pointer. Reset at each press. */
export const ladderPress = { on: false };

/** Props for an <input> whose price a chart click can fill: `{...pickPrice(setX)}`. */
export const pickPrice = (set: (price: number) => void, fits?: (market: string, testnet?: boolean) => boolean) => ({
  'data-pick': '',
  onFocus: (e: FocusEvent) => setPricePick({ set, fits, at: e.currentTarget as HTMLElement }),
});

// Another field taken leaves the chart to its own clicks again; a click on a chart takes no focus.
if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (e) => {
    if (pricePick() && !pricePick()!.sticky && !(e.target instanceof HTMLElement && e.target.hasAttribute('data-pick'))) setPricePick(null);
  });
  document.addEventListener('keydown', (e) => e.key === 'Escape' && pricePick() && setPricePick(null));
  createRoot(() => createEffect<HTMLElement | undefined>((was) => {
    const now = pricePick()?.at;
    if (now !== was) was?.setAttribute('data-pick', ''), now?.setAttribute('data-pick', 'on');
    return now;
  }));
}

/** The section Settings opens on: the last one, or the one asked for (a Trade panel asks for trading). */
export const [settingsSection, setSettingsSection] = createSignal('account');

/** The chart whose layers panel is open, by id. */
export const [layersOpen, setLayersOpen] = createSignal<string | null>(null);

export const chartControllers = new Map<string, ChartController>();
/**
 * A market's drawings changed somewhere else: on another chart of it, which says
 * what became of one and which it was, or in the journal, whose word is to read
 * them again. Charts of a market all show its drawings, on every timeframe.
 */
export interface DrawingNews {
  market: string;
  /** Candles and TPO keep their drawings apart; left out, either. */
  chart?: ChartKind;
  /** The panel it happened on, which has it already. */
  from?: string;
  saved?: Drawing;
  gone?: number;
}
export const [drawingsChanged, setDrawingsChanged] = createSignal<DrawingNews | null>(null, { equals: false });
/** Bumped as charts come and go, so a rail looking a chart up finds it. */
export const [controllersChanged, setControllersChanged] = createSignal(0);

/**
 * The drawing tool armed, one for every chart: a tool picked on the rail draws
 * on whichever chart is clicked next, and is put down once that drawing is done.
 */
export const [armedTool, setArmedTool] = createSignal('');
/** One rail at the workspace's left for its charts, once it shows more than one; each chart then keeps none of its own. */
export const [sharedRail, setSharedRail] = createSignal(false);

export type { MagnetMode };

/** Up and Down in a panel with a list of its own to walk, by the panel's id: true when it took the key. */
export const panelSteps = new Map<string, (step: number) => boolean>();

/** A phone, where the workspace is one chart and a menu (Layout's MobileShell).
 *  Set by the layout, read by the chart, whose toolbar carries the button. */
export const [mobile, setMobile] = createSignal(false);
/** Whether that menu is open. */
export const [mobileMenu, setMobileMenu] = createSignal(false);
/** Whether a real account (no testnet, demo or Training) is connected in this browser: kept by trade/client, read before it loads. */
export const [liveAccount, setLiveAccount] = createSignal(Number(readPref('tradeLiveAccounts')) > 0);
/** Whether the trading journal covers the workspace. */
export const [journalOpen, setJournalOpen] = createSignal(false);
/** The training view over the workspace, and the id its chart goes by. */
export const [trainingOpen, setTrainingOpen] = createSignal(false);
export const TRAINING_CHART = 'training-chart';
/** The workspace is under one of them: unseen, its charts stop drawing and its panels are not laid out. */
export const covered = (): boolean => journalOpen() || trainingOpen();

/** The drawing magnet, one setting for every chart, remembered by this browser. */
const MAGNETS: readonly MagnetMode[] = ['off', 'weak', 'strong'];
const storedMagnet = readPref('magnet');
export const [magnet, setMagnetSignal] = createSignal<MagnetMode>(MAGNETS.includes(storedMagnet as MagnetMode) ? (storedMagnet as MagnetMode) : 'off');
/** The keys held while drawing are down (lib/keys, `holds`): the one for a strong magnet, and the one for a straight line. */
export const [magnetHeld, setMagnetHeld] = createSignal(false);
export const [straightHeld, setStraightHeld] = createSignal(false);
/** The magnet a drawing being made is under: the chosen one, or the held key's. */
export const magnetNow = (): MagnetMode => (magnetHeld() && armedTool() ? 'strong' : magnet());
export function setMagnet(mode: MagnetMode): void {
  setMagnetSignal(mode);
  writePref('magnet', mode);
}
/** A mouse wheel's notch zooms in one step (the default), or glides out over a few frames. One setting for every chart, in this browser. */
export const [smoothZoom, setSmoothZoomSignal] = createSignal(readPref('smoothZoom') === '1');
export function setSmoothZoom(on: boolean): void {
  setSmoothZoomSignal(on);
  writePref('smoothZoom', on ? '1' : '0');
}

/** Off, weak, strong, off again. */
export const cycleMagnet = (): void => setMagnet(MAGNETS[(MAGNETS.indexOf(magnet()) + 1) % MAGNETS.length]!);

/**
 * What every chart leaves out or holds still, from the rail's eye and lock:
 * drawings, indicators, and the positions and orders on it hidden; drawings
 * the pointer passes through, indicators whose legend buttons are put away.
 * Only a view: nothing on the drawings or the workspace changes. Remembered by this browser.
 */
export interface ChartView {
  hideDrawings: boolean;
  hideIndicators: boolean;
  hidePositions: boolean;
  lockDrawings: boolean;
  lockIndicators: boolean;
}
const storedView = readJson('chartView');
const viewKey = (k: keyof ChartView) => !!storedView && typeof storedView === 'object' && (storedView as Record<string, unknown>)[k] === true;
export const [chartView, setChartViewSignal] = createSignal<ChartView>({
  hideDrawings: viewKey('hideDrawings'),
  hideIndicators: viewKey('hideIndicators'),
  hidePositions: viewKey('hidePositions'),
  lockDrawings: viewKey('lockDrawings'),
  lockIndicators: viewKey('lockIndicators'),
});
export function setChartView(patch: Partial<ChartView>): void {
  const next = { ...chartView(), ...patch };
  setChartViewSignal(next);
  writePref('chartView', JSON.stringify(next));
}

/** A pattern the Signal panel opened, drawn on the charts of its market until
 *  it is closed or kept (ChartPanel). Shown, not saved. */
export interface ShownPattern {
  market: string;
  side: 'bear' | 'bull';
  drives: { at: number; price: number }[];
  score: number;
  divergence: boolean;
  /** At the line: the third drive is price reaching it now, not yet a closed bar. */
  stage?: 'line';
  /** The trade, from the bar it was entered on: take-profits and the stop. */
  levels?: { tp: number[]; sl: number };
  enteredAt?: number;
  /** The length of bar it was found on, which the chart frames it at; four hours where not said. */
  timeframe?: string;
  /** The limit entry, from the bar it was set on to the end of its two days. */
  limit?: { price: number; from: number; until: number };
}
export const [shownPattern, setShownPattern] = createSignal<ShownPattern | null>(null);

/** Journal trades drawn where each was entered and closed (journal/picture.ts), on
 *  the charts of their market until closed or saved (ChartPanel). Shown, not saved. */
export interface ShownTrades {
  market: string;
  /** The length of bar the chart frames them at. */
  timeframe: string;
  /** The first entry and the last close. */
  from: number;
  to: number;
  /** `id`: an order system line's own (trade/chart-live), the same from one drawing to the next. */
  parts: { kind: string; points: DrawingPoint[]; label: string | null; style: Style; id?: number }[];
  /** Over the chart: the pair, and how the trades went. */
  title: string;
  summary: string;
  tone: 'bull' | 'bear' | '';
}
export const [shownTrades, setShownTrades] = createSignal<ShownTrades | null>(null);

/** What the order system lays over a market's charts — its orders, positions, fills and algos — by market (trade/chart-live). */
export const [liveShapes, setLiveShapes] = createSignal<Record<string, ShownTrades['parts']>>({});

/** The panel whose tab is being dragged, while it is. */
export const [dragging, setDragging] = createSignal<string | null>(null);

/** A bare-letter shortcut must never fire while someone is typing. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

// How the order system draws on the chart: fills as arrows, B / S badges or their price; and
// amounts (sizes, P&L) shown or hidden, for a screen that is shared; fills off altogether (`noFills`,
// from the chart's right-click menu). Kept in this browser.
const CHART_KEY = 'tradeChart';
export type FillMarks = 'arrows' | 'triangles' | 'badges' | 'quote';
export interface ChartPrefs {
  fills: FillMarks;
  hide: boolean;
  noFills: boolean;
  /** The band a TP or SL dragged shades: across the chart, half of it or a quarter, from its left or its right. */
  band: 'full' | 'half' | 'quarter';
  bandSide: 'left' | 'right';
  /** Every fill its own mark up its bar, not one mark a bar and a side (the chart's right-click menu). */
  stackFills: boolean;
  /** A market order's two lines on the chart, where a long and a short would fill: off unless asked for. */
  marketLines: boolean;
}
const readChart = (): ChartPrefs => {
  const j = readJson(CHART_KEY) as Partial<ChartPrefs> | null;
  return { fills: j?.fills === 'badges' || j?.fills === 'quote' || j?.fills === 'triangles' ? j.fills : 'arrows', hide: j?.hide === true, noFills: j?.noFills === true, band: j?.band === 'half' || j?.band === 'quarter' ? j.band : 'full', bandSide: j?.bandSide === 'left' ? 'left' : 'right', stackFills: j?.stackFills === true, marketLines: j?.marketLines === true };
};
const [chartLook, setChartLook] = createSignal<ChartPrefs>(readChart());
/** How the order system draws on the chart. */
export const chartPrefs = chartLook;
export function setChartPrefs(p: Partial<ChartPrefs>): void {
  const next = { ...chartLook(), ...p };
  setChartLook(next);
  writePref(CHART_KEY, JSON.stringify(next));
}

/** Fills picked on a chart (a click on their mark): the Positions panel shows them in its Trades tab. */
export const [fillFocus, setFillFocus] = createSignal<{ account: string; tids: string[]; at: number } | null>(null);
/** How many Positions panels are open: a fill's mark clicked with none says where its trades would show. */
export const [positionsPanels, setPositionsPanels] = createSignal(0);
/** A fill picked in the Trades tab: the chart it goes to brings its bar into view and blinks its arrow a moment.
 *  `tids`, a trade's: all its fills drawn, however old, `tid` (its entry) the one in the middle. Each account numbers
 *  its fills from one, so a number alone is another account's fill too. */
export const [fillOnChart, setFillOnChart] = createSignal<{ chart: string; market: string; time: number; account: string; tid: string; tids?: string[] } | null>(null);

/** Whether the page was opened by a link to a chart, a signal or a script (lib/deeplink). */
export const linked = (): boolean => /[?&](signal|market|script|indicator|bt)=/.test(location.search);
