/**
 * The live workspace. Kept in localStorage so the page opens instantly and
 * offline, and on the server so it follows the reader to another browser.
 * Whichever copy changed last wins; writes carry the server version they were
 * based on, so two tabs cannot silently overwrite each other.
 */
import { batch, createSignal } from 'solid-js';
import { createStore, reconcile, unwrap } from 'solid-js/store';
import { api, ApiError } from '../lib/api';
import { identity } from '../lib/owner';
import { readJson, readPref, writePref } from '../lib/prefs';
import { panelTimeframe, tabsOf, validate, type ChartPanelState, type LinkColor, type Panel, type SyncState, type WorkspaceDoc } from './model';
import { firstWorkspace } from './first';
import { aheadOf, keepMarkets, merge, merge3, moveTo, pack, sameDoc, unpack } from './desktops';
import { allTimeframes } from '../lib/timeframes';

const LOCAL_KEY = 'workspace';
/** Whose the local copy is, written beside it. */
const LOCAL_OWNER_KEY = 'workspace-owner';
const SERVER_ID = 'default';

/**
 * Whether the copy in this browser is this browser's own to open with. Taking
 * another browser's id means asking for their layout, and theirs is on the
 * server: this one is a stranger's now, and opening with it would not only
 * show the wrong workspace but save it over the one that was asked for, since
 * whichever copy changed last wins. A copy from before the stamp existed has
 * no owner written beside it and is this browser's own.
 */
export const localIsOurs = (stamped: string | null, owner: string): boolean => stamped === null || stamped === owner;

/** The desktop this tab shows: the tab's own across a reload, a new tab opening on the one last used in this browser. */
const DESKTOP_KEY = 'tradoor:desktop';
function readSession(): string | null {
  try {
    return sessionStorage.getItem(DESKTOP_KEY);
  } catch {
    return null;
  }
}

const opened = unpack(
  (localIsOurs(readPref(LOCAL_OWNER_KEY), identity()) ? validate(readJson(LOCAL_KEY)) : null) ?? firstWorkspace(),
  readSession() ?? readPref('desktop'),
);
const [doc, setDoc] = createStore<WorkspaceDoc>(opened.doc);
const [activeDesktop, setActiveDesktop] = createSignal(opened.active);
export { activeDesktop, doc };

function rememberDesktop(id: string): void {
  setActiveDesktop(id);
  writePref('desktop', id);
  try {
    sessionStorage.setItem(DESKTOP_KEY, id);
  } catch {
    // Blocked: this tab still shows it.
  }
}

/** The document as stored: every desktop's layout in its entry. */
const packed = (): WorkspaceDoc => pack(unwrap(doc), activeDesktop());

/**
 * Charts outside the layout — the training view's — kept beside the workspace
 * rather than in it, which drops any panel its tree does not place. The panel
 * setters below reach them by id all the same; whoever holds one saves it.
 */
const [detached, setDetached] = createStore<Record<string, ChartPanelState>>({});
export { detached };

export function holdDetached(panel: ChartPanelState): void {
  setDetached(panel.id, panel);
}

export type SaveState = 'saved' | 'pending' | 'saving' | 'local' | 'conflict';
const [saveState, setSaveState] = createSignal<SaveState>('saved');
export { saveState };

const [focused, setFocused] = createSignal<string | null>(null);
const [lastChart, setLastChart] = createSignal<string | null>(null);
export const focusedPanelId = focused;

export function focusPanel(id: string): void {
  if (focused() !== id) setFocused(id);
  if (doc.panels[id]?.type === 'chart' && lastChart() !== id) setLastChart(id);
}

export function focusedPanel(): Panel | null {
  const id = focused();
  return (id && doc.panels[id]) || null;
}

/**
 * The panel whose tab group fills the workspace, the layout kept as it is behind
 * it: where this browser is looking for now, and no part of the layout saved.
 */
export const [maximized, setMaximized] = createSignal<string | null>(null);

/** One chart at full size, and the same again back to the layout. */
export function toggleMaximized(id: string): void {
  focusPanel(id);
  setMaximized((m) => (m !== null && tabsOf(doc.root, m)?.panels.includes(id) ? null : id));
}

/** Along the workspace's foot, of whichever chart is in use. */
export const FOOT = '1';
/** Where minimaps stand (workspace/Minimap), by this browser: the foot, or under each chart whose id is here. */
const [minimaps, setMinimaps] = createSignal((readPref('minimap') ?? '').split(' ').filter((w) => w && w !== '0'));
const keepMinimaps = (at: string[]): void => writePref('minimap', setMinimaps(at.slice(-40)).join(' ') || '0');
/** Whether one stands there: at the foot, or under that chart. */
export const minimapAt = (where: string): boolean => minimaps().includes(where);
/** The charts here with one of their own. */
export const minimapCharts = (): string[] => minimaps().filter((w) => doc.panels[w]);
/** One put there or taken away. The foot's is of the chart in use, which would have two of the same with one of its own: it is there or under charts. */
export const showMinimap = (where: string, on: boolean): void => {
  const rest = minimaps().filter((w) => w !== where && w !== FOOT);
  keepMinimaps(!on ? rest : where === FOOT ? [FOOT] : [...rest, where]);
};
/** Whether any is to be seen: under a chart since closed, or of another desktop, none is. */
export const minimapOn = (): boolean => minimapAt(FOOT) || minimapCharts().length > 0;
/** For a switch of them all: every one here taken away, or the foot's put there. */
export const switchMinimap = (on = !minimapOn()): void => (on ? showMinimap(FOOT, true) : keepMinimaps(minimaps().filter((w) => w !== FOOT && !doc.panels[w])));

/** Out of sight behind a maximized group. */
export function behindMaximized(id: string): boolean {
  const m = maximized();
  return m !== null && !tabsOf(doc.root, m)?.panels.includes(id);
}

/** The tab its group has open, in the layout rather than the dock. */
export function onShow(p: Panel): boolean {
  const tabs = tabsOf(doc.root, p.id);
  return tabs?.active === p.id && !tabs.dock;
}

/** The docked group slid out over the layout, by its id (workspace/Dock). */
export const [dockOpen, setDockOpen] = createSignal<string | null>(null);

/** The chart a watchlist that is not linked should drive: the last one used. */
export function targetChart(): ChartPanelState | null {
  const id = lastChart();
  const last = id ? doc.panels[id] : undefined;
  if (last?.type === 'chart') return last;
  const charts = Object.values(doc.panels).filter((p): p is ChartPanelState => p.type === 'chart');
  // Before one is used, the first on screen: a chart behind another tab has drawn nothing, not even a price.
  return charts.find(onShow) ?? charts[0] ?? null;
}

export const marketOf = (p: Panel): string => (p.link ? doc.links[p.link].market : p.market);
export const timeframeOf = (p: Panel): string => panelTimeframe(doc.links, p);

// ---------------------------------------------------------------- changes

let serverVersion = 0;
/** The last copy this page and the server agreed on: what each side changed since is told against it. */
let base: WorkspaceDoc | null = null;
let localTimer: ReturnType<typeof setTimeout> | undefined;
let serverTimer: ReturnType<typeof setTimeout> | undefined;

function saveLocal(): void {
  clearTimeout(localTimer);
  writePref(LOCAL_KEY, JSON.stringify(packed()));
  writePref(LOCAL_OWNER_KEY, identity());
}

function touched(): void {
  const now = Date.now();
  batch(() => {
    setDoc('savedAt', now);
    const i = doc.desktops.findIndex((d) => d.id === activeDesktop());
    if (i >= 0) setDoc('desktops', i, 'savedAt', now);
  });
  clearTimeout(localTimer);
  localTimer = setTimeout(saveLocal, 300);
  clearTimeout(serverTimer);
  if (saveState() !== 'local') setSaveState('pending');
  serverTimer = setTimeout(() => void saveServer(), 1500);
}

/** Write the workspace this instant. It saves itself a second or so after every
 *  change; this only brings that forward, for a reader who reached for Ctrl+S. */
export function saveNow(): void {
  clearTimeout(localTimer);
  saveLocal();
  clearTimeout(serverTimer);
  void saveServer();
}

/** Structural changes: clone, mutate, reconcile. */
export function update(mutate: (draft: WorkspaceDoc) => void): void {
  const draft = structuredClone(unwrap(doc));
  mutate(draft);
  // A reset brings a list of its own, stored-form: open its first.
  if (!draft.desktops.some((d) => d.id === activeDesktop() && !d.root)) {
    const next = unpack(draft, activeDesktop());
    rememberDesktop(next.active);
    setDoc(reconcile(next.doc));
  } else {
    setDoc(reconcile(draft));
  }
  rewarm(unwrap(doc));
  touched();
}

// ---------------------------------------------------------------- desktops

/**
 * The desktops left lately, newest first: their charts stay parked, bars
 * loaded and nothing drawn, so going back is instant. Older ones are stopped
 * and built again when shown. The engine may still let a parked chart go when
 * it needs the room (engine/worker MAX_PARKED, its graphics budget).
 */
const WARM = 2;
let left: string[] = [];
let warm = new Set<string>();
let freeCold: (panelIds: string[]) => void = () => {};

/** Whether a panel off screen belongs to a desktop kept paused, so its chart is kept. */
export const keptPaused = (panelId: string): boolean => warm.has(panelId);
/** Told the panels whose desktop stopped being kept: their charts are freed. */
export const onStopped = (free: (panelIds: string[]) => void): void => void (freeCold = free);

function rewarm(d: WorkspaceDoc): void {
  left = left.filter((id) => id !== activeDesktop() && d.desktops.some((x) => x.id === id)).slice(0, WARM);
  const next = new Set(left.flatMap((id) => Object.keys(d.desktops.find((x) => x.id === id)?.panels ?? {})));
  const cold = [...warm].filter((p) => !next.has(p) && !(p in d.panels));
  warm = next;
  if (cold.length > 0) freeCold(cold);
}

/** Another desktop on screen: this one's charts close, that one's open. Nothing else moves. */
export function switchDesktop(id: string): void {
  const draft = structuredClone(unwrap(doc));
  const from = activeDesktop();
  if (!moveTo(draft, from, id)) return;
  left.unshift(from);
  batch(() => {
    setMaximized(null);
    setFocused(null);
    rememberDesktop(id);
    // Before the old charts unmount: they ask whether they are kept.
    rewarm(draft);
    setDoc(reconcile(draft));
  });
  const chart = targetChart();
  if (chart) focusPanel(chart.id);
}

/**
 * Alt and a digit, 0 for the tenth: that desktop. Read by the key's place, so
 * Shift or a Mac's Option symbol does not matter. A trading key bound to the
 * same keys is heard first (trade/hotkeys) and wins.
 */
export function desktopKey(e: KeyboardEvent): boolean {
  const digit = /^Digit(\d)$/.exec(e.code)?.[1];
  if (!digit || !e.altKey || e.ctrlKey || e.metaKey) return false;
  const d = doc.desktops[digit === '0' ? 9 : Number(digit) - 1];
  if (!d) return false;
  e.preventDefault();
  switchDesktop(d.id);
  return true;
}

export function patchPanel(id: string, patch: Partial<Omit<ChartPanelState, 'id' | 'type'>> | Record<string, unknown>): void {
  if (!doc.panels[id]) {
    if (detached[id]) (setDetached as (...args: unknown[]) => void)(id, patch);
    return;
  }
  (setDoc as (...args: unknown[]) => void)('panels', id, patch);
  touched();
}

/** Every chart on one ticker or one timeframe: a linked chart moves its group, the rest themselves. */
function stepCharts(key: 'market' | 'timeframe', value: string): void {
  batch(() => {
    for (const p of Object.values(doc.panels)) {
      if (p.type !== 'chart') continue;
      if (p.link) setDoc('links', p.link, key, value);
      setDoc('panels', p.id, key, value);
    }
  });
}

export function setPanelMarket(id: string, market: string): void {
  const p = doc.panels[id];
  if (!p && detached[id]) {
    if (detached[id].market !== market) setDetached(id, 'market', market);
    return;
  }
  if (!p || marketOf(p) === market) return;
  if (doc.sync.symbol && p.type === 'chart') {
    stepCharts('market', market);
    touched();
    return;
  }
  batch(() => {
    if (p.link) setDoc('links', p.link, 'market', market);
    setDoc('panels', id, 'market', market);
  });
  touched();
}

export function setPanelTimeframe(id: string, timeframe: string): void {
  const p = doc.panels[id];
  if (!p && detached[id]) {
    if (detached[id].timeframe !== timeframe) setDetached(id, 'timeframe', timeframe);
    return;
  }
  if (!p || timeframeOf(p) === timeframe) return;
  if (doc.sync.interval && p.type === 'chart') {
    stepCharts('timeframe', timeframe);
    touched();
    return;
  }
  batch(() => {
    if (p.link) setDoc('links', p.link, 'timeframe', timeframe);
    setDoc('panels', id, 'timeframe', timeframe);
  });
  touched();
}

/** A timeframe into the charts' bar of buttons, or back to their menu alone. */
export function toggleFavoriteTimeframe(timeframe: string): void {
  update((d) => {
    const on = d.timeframes.includes(timeframe);
    d.timeframes = allTimeframes(d.customTimeframes).filter((tf) => (tf === timeframe ? !on : d.timeframes.includes(tf)));
  });
}

/** Joining a group adopts its market, and leaving keeps it; a chart keeps its timeframe, any other panel goes by the group's. */
export function setPanelLink(id: string, color: LinkColor | null): void {
  const p = doc.panels[id];
  if (!p) return;
  const held = color ?? p.link;
  batch(() => {
    if (held) {
      setDoc('panels', id, 'market', doc.links[held].market);
      if (p.type !== 'chart') setDoc('panels', id, 'timeframe', doc.links[held].timeframe);
    }
    setDoc('panels', id, 'link', color);
  });
  touched();
}

export function setLinkMarket(color: LinkColor, market: string): void {
  if (doc.links[color].market === market) return;
  batch(() => {
    setDoc('links', color, 'market', market);
    if (doc.sync.symbol) stepCharts('market', market);
  });
  touched();
}

/** A sync switch: Symbol or Interval turned on brings every chart to the one in use's ticker or timeframe at once. */
export function setSync(key: keyof SyncState, on: boolean): void {
  batch(() => {
    setDoc('sync', key, on);
    const chart = targetChart();
    if (on && chart && key === 'symbol') stepCharts('market', marketOf(chart));
    if (on && chart && key === 'interval') stepCharts('timeframe', timeframeOf(chart));
  });
  touched();
}

export function setThemeValue(key: string, value: string | null): void {
  (setDoc as (...args: unknown[]) => void)('theme', key, value ?? undefined);
  touched();
}

export function resetWorkspace(): void {
  update((d) => Object.assign(d, firstWorkspace()));
}

// ---------------------------------------------------------------- server

let saving = false;
let saveAgain = false;

/** A stored copy into the page, on this tab's desktop if it still has it; another open tab's keeps this tab's markets. */
function open(next: WorkspaceDoc, keep = false): void {
  const opened = unpack(next, activeDesktop());
  batch(() => {
    if (opened.active !== activeDesktop()) {
      setMaximized(null);
      rememberDesktop(opened.active);
    }
    setDoc(reconcile(keep ? keepMarkets(opened.doc, unwrap(doc)) : opened.doc));
  });
  rewarm(unwrap(doc));
}

/** The server's copy merged with ours; true when ours added to it, and so is still to save. */
function adopt(server: WorkspaceDoc, keep = false): boolean {
  const merged = merge3(packed(), server, base);
  base = server;
  open(merged, keep);
  saveLocal();
  return !sameDoc(merged, server);
}

async function saveServer(): Promise<void> {
  if (saving) {
    saveAgain = true;
    return;
  }
  saving = true;
  setSaveState('saving');
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const sent = packed();
      const res = await api.saveWorkspace(SERVER_ID, { name: doc.name, doc: sent, version: serverVersion });
      serverVersion = res.version;
      if (!res.conflict) {
        base = sent;
        setSaveState('saved');
        break;
      }
      // Another tab saved first. The two merge, desktop by desktop, and what ours adds is retried on top of its version.
      const server = validate(res.doc);
      if (server && !adopt(server, true)) {
        setSaveState('saved');
        break;
      }
      if (attempt === 1) setSaveState('conflict');
    }
  } catch {
    setSaveState('local');
  } finally {
    saving = false;
    if (saveAgain) {
      saveAgain = false;
      void saveServer();
    }
  }
}

export async function syncWithServer(): Promise<void> {
  try {
    const res = await api.workspace(SERVER_ID);
    serverVersion = res.version;
    const server = validate(res.doc);
    if (!server || adopt(server)) void saveServer();
    else setSaveState('saved');
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      serverVersion = 0;
      base = null;
      void saveServer();
    } else {
      setSaveState('local');
    }
  }
}

/**
 * What another PC saved, taken in while this page is open: when it comes back
 * into view and every half minute while it is in view. Not while a change of
 * ours waits to be saved: that save meets theirs and the two merge then.
 */
async function refresh(): Promise<void> {
  if (saving || saveState() !== 'saved' || document.visibilityState !== 'visible') return;
  try {
    const res = await api.workspace(SERVER_ID, serverVersion);
    if (res.version === serverVersion || !res.doc || saving || saveState() !== 'saved') return;
    serverVersion = res.version;
    const server = validate(res.doc);
    // This PC keeps the markets on its charts, as another tab does.
    if (server && adopt(server, true)) void saveServer();
  } catch {
    // Offline for a moment: the next look tries again.
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => void refresh());
  addEventListener('focus', () => void refresh());
  setInterval(() => void refresh(), 30_000);
}

addEventListener('pagehide', saveLocal);

// Another tab of this browser saved: its desktops merge into ours as it goes,
// so the strip stays the same in both and one never saves over the other.
// Each tab keeps its own markets, so two tabs can watch two.
addEventListener('storage', (ev: Event) => {
  // Typed loosely: the tests run where there is no StorageEvent.
  const e = ev as Event & { key?: string | null; newValue?: string | null };
  if (e.key !== `tradoor:${LOCAL_KEY}` || !e.newValue) return;
  let theirs: WorkspaceDoc | null = null;
  try {
    theirs = validate(JSON.parse(e.newValue));
  } catch {
    return;
  }
  if (theirs && aheadOf(theirs, packed())) open(merge(packed(), theirs), true);
});
