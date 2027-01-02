// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/** What the drawing dialog and toolbar need beyond a drawing's style: names,
 *  the level tables (the same defaults the engine draws with), templates and
 *  visibility. Loaded with them, not with the chart. */
import { readJson, writePref } from './prefs';
import { factoryStyle, forgetLook, hiddenUnits, lookOf, UNIT_MAX, TEMPLATE_KEY, templates, type Style } from './drawing-style';

export interface Level {
  value: number;
  on: boolean;
  color: string;
  dash: Dash;
}

export type Dash = 'solid' | 'dashed' | 'dotted';

/** What a kind has to be set: a line alone; a border and a background. */
export const LINE_KINDS = new Set(['trendline', 'ray', 'horizontal', 'vertical', 'cross', 'path', 'brush', 'arc', 'curve', 'dcurve', 'fibtime', 'fibcircles', 'fibfan', 'gannfan', 'elliott5', 'elliott3', 'elliotttri', 'elliottwxy', 'elliottwxyxz', 'cyclic', 'sine', 'fibtimeext', 'fibspiral', 'fibarcs', 'fibwedge']);
/** What reads the bars: inputs of their own, as the indicators have. */
export const PROFILE_KINDS = new Set(['vprofile', 'avprofile']);
export const STUDY_KINDS = new Set(['avwap', 'vprofile', 'avprofile']);
/** Marks drawn in one colour. */
export const MARK_KINDS = new Set(['barspattern', 'ghostfeed', 'marker', 'markup', 'markdown', 'pricelabel', 'pricenote', 'pin', 'flag']);
export const SHAPE_KINDS = new Set(['rotrect', 'disk', 'ellipse', 'triangle', 'regression', 'flat', 'disjoint', 'pitchfork', 'schiff', 'mschiff', 'gannbox', 'xabcd', 'cypher', 'headshoulders', 'abcd', 'tripattern', 'threedrives', 'timecycles', 'insidepitchfork', 'pitchfan', 'gannsquare', 'sector', 'polyline']);
/** Kinds whose words are theirs to set beside their look, with no tab for a label. */
export const WORD_KINDS = new Set(['text', 'note', 'table', 'emoji', 'image']);
/** Kinds with a background, or what they enclose, to fill. */
export const FILLED = new Set([...SHAPE_KINDS, 'rect', 'channel', 'measure', 'avwap']);

export const KIND_NAMES: Record<string, string> = {
  path: 'Path',
  brush: 'Brush',
  trendline: 'Trendline',
  horizontal: 'Horizontal line',
  vertical: 'Vertical line',
  cross: 'Crossline',
  ray: 'Horizontal ray',
  rect: 'Rectangle',
  fib: 'Fib retracement',
  fibext: 'Trend-based fib extension',
  fibtime: 'Fib time zone',
  fibcircles: 'Fib circles',
  fibfan: 'Fib speed resistance fan',
  gannbox: 'Gann box',
  gannfan: 'Gann fan',
  barspattern: 'Bars pattern',
  avwap: 'Anchored VWAP',
  vprofile: 'Fixed range volume profile',
  avprofile: 'Anchored volume profile',
  signpost: 'Signpost',
  comment: 'Comment',
  text: 'Text',
  measure: 'Date and price range',
  long: 'Long position',
  short: 'Short position',
  channel: 'Parallel channel',
  rotrect: 'Rotated rectangle',
  disk: 'Circle',
  ellipse: 'Ellipse',
  triangle: 'Triangle',
  arc: 'Arc',
  curve: 'Curve',
  dcurve: 'Double curve',
  marker: 'Arrow marker',
  markup: 'Arrow mark up',
  markdown: 'Arrow mark down',
  pricelabel: 'Price label',
  pricenote: 'Price note',
  callout: 'Callout',
  flag: 'Flag',
  pin: 'Pin',
  regression: 'Regression trend',
  flat: 'Flat top/bottom',
  disjoint: 'Disjoint channel',
  pitchfork: 'Pitchfork',
  schiff: 'Schiff pitchfork',
  mschiff: 'Modified Schiff pitchfork',
  xabcd: 'XABCD pattern',
  cypher: 'Cypher pattern',
  headshoulders: 'Head and shoulders',
  abcd: 'ABCD pattern',
  tripattern: 'Triangle pattern',
  threedrives: 'Three drives pattern',
  elliott5: 'Elliott impulse wave (1·2·3·4·5)',
  elliott3: 'Elliott correction wave (A·B·C)',
  elliotttri: 'Elliott triangle wave (A·B·C·D·E)',
  elliottwxy: 'Elliott double combo wave (W·X·Y)',
  elliottwxyxz: 'Elliott triple combo wave (W·X·Y·X·Z)',
  cyclic: 'Cyclic lines',
  timecycles: 'Time cycles',
  sine: 'Sine line',
  insidepitchfork: 'Inside pitchfork',
  pitchfan: 'Pitchfan',
  fibtimeext: 'Trend-based fib time',
  fibspiral: 'Fib spiral',
  fibarcs: 'Fib speed resistance arcs',
  fibwedge: 'Fib wedge',
  gannsquare: 'Gann square',
  sector: 'Sector',
  ghostfeed: 'Ghost feed',
  polyline: 'Polyline',
  note: 'Note',
  table: 'Table',
  emoji: 'Emoji',
  image: 'Image',
};

export const isPosition = (kind: string): boolean => kind === 'long' || kind === 'short';

const CHANNEL_LEVELS: Level[] = [
  { value: -0.25, on: false, color: '#2962ff', dash: 'solid' },
  { value: 0, on: true, color: '', dash: 'solid' },
  { value: 0.25, on: false, color: '#2962ff', dash: 'solid' },
  { value: 0.5, on: true, color: '#ff6d00', dash: 'dashed' },
  { value: 0.75, on: false, color: '#2962ff', dash: 'solid' },
  { value: 1, on: true, color: '', dash: 'solid' },
  { value: 1.25, on: false, color: '#2962ff', dash: 'solid' },
];

/** A fib's 24 levels, as the engine has them (`FIB_DEFAULTS`): the usual seven on. */
const FIB_LEVELS: Level[] = ([
  [0, true, '#787b86'], [0.236, true, '#f23645'], [0.382, true, '#ff9800'], [0.5, true, '#4caf50'],
  [0.618, true, '#089981'], [0.65, false, '#ff9800'], [0.786, true, '#00bcd4'], [1, true, '#787b86'],
  [1.272, false, '#9c27b0'], [1.414, false, '#f23645'], [1.618, false, '#2962ff'], [2, false, '#089981'],
  [2.272, false, '#ff9800'], [2.414, false, '#4caf50'], [2.618, false, '#f23645'], [3, false, '#00bcd4'],
  [3.272, false, '#787b86'], [3.414, false, '#2962ff'], [3.618, false, '#9c27b0'], [4, false, '#f23645'],
  [4.236, false, '#e91e63'], [4.414, false, '#9c27b0'], [4.618, false, '#ff9800'], [4.764, false, '#089981'],
] as const).map(([value, on, color]) => ({ value, on, color, dash: 'solid' as Dash }));

/** A fib saved with fewer levels, filled up to 24 with the defaults it lacks (off), so each has a slot to set. */
export function fibSlots(levels: Level[]): Level[] {
  const more = FIB_LEVELS.filter((d) => !levels.some((l) => l.value === d.value)).map((d) => ({ ...d, on: false }));
  return [...levels, ...more].slice(0, Math.max(levels.length, FIB_LEVELS.length));
}

/** An anchored VWAP's bands: a multiple each, the first on. */
const VWAP_BANDS: Level[] = [
  { value: 1, on: true, color: '#4caf50', dash: 'solid' },
  { value: 2, on: false, color: '#808000', dash: 'solid' },
  { value: 3, on: false, color: '#00897b', dash: 'solid' },
];

export const serializeLevels = (levels: Level[]): string => levels.map((l) => `${l.value},${l.on ? 1 : 0},${l.color},${l.dash}`).join('|');

export function parseLevels(raw: unknown, kind: string): Level[] {
  if (typeof raw !== 'string' || raw === '') return (kind === 'channel' ? CHANNEL_LEVELS : kind === 'avwap' ? VWAP_BANDS : FIB_LEVELS).map((l) => ({ ...l }));
  return raw.split('|').flatMap((item) => {
    const [v, on, color, dash] = item.split(',');
    const value = Number(v);
    if (!Number.isFinite(value)) return [];
    return [{ value, on: on !== '0', color: color ?? '', dash: dash === 'dashed' || dash === 'dotted' ? dash : 'solid' }];
  });
}

/** One colour for a whole drawing. A fib's levels each have a colour of their
 *  own, and their values are written in it, so they are all set with it. */
export function recolored(kind: string, style: Style, color: string): Style {
  const fib = kind === 'fib' || kind === 'fibext';
  if (!fib && style.tool !== 'fibchannel') return { color };
  const levels = parseLevels(style.levels, kind);
  return { color, levels: serializeLevels((fib ? fibSlots(levels) : levels).map((l) => ({ ...l, color }))), ...(fib && style.textColor !== undefined ? { textColor: color } : {}) };
}

/** One of a volume profile's lines, as the engine reads it: `on,color,width,dash`. */
export interface ProfileLine {
  on: boolean;
  color: string;
  width: number;
  dash: Dash;
}

export function parseProfileLine(raw: unknown, fallback: ProfileLine): ProfileLine {
  if (typeof raw !== 'string' || raw === '') return { ...fallback };
  const [on, color, width, dash] = raw.split(',');
  const w = Number(width);
  return { on: on !== '0', color: color || fallback.color, width: Number.isFinite(w) && w > 0 ? w : fallback.width, dash: dash === 'dashed' || dash === 'dotted' ? dash : 'solid' };
}

export const serializeProfileLine = (l: ProfileLine): string => `${l.on ? 1 : 0},${l.color},${l.width},${l.dash}`;

export function saveDefaultStyle(kind: string, style: Style): void {
  const all = templates();
  // A position's legs are prices of its own, no other position's.
  const { legs: _legs, ...kept } = style;
  all[kind] = kept;
  writePref(TEMPLATE_KEY, JSON.stringify(all));
}

/** The next position starts at the size this one was set to, long or short. */
export function rememberSize(style: Style): void {
  const all = templates();
  const size = Object.fromEntries(['sizeBy', 'margin', 'leverage', 'account', 'risk', 'riskUnit'].filter((k) => style[k] !== undefined).map((k) => [k, style[k]!]));
  for (const kind of ['long', 'short']) all[kind] = { ...all[kind], ...size };
  writePref(TEMPLATE_KEY, JSON.stringify(all));
}

export function resetDefaultStyle(kind: string): void {
  const all = templates();
  delete all[kind];
  writePref(TEMPLATE_KEY, JSON.stringify(all));
  forgetLook(kind);
}

// ---------------------------------------------------------------- presets

/**
 * What is one drawing's alone and no preset's: where it stands, its trade, its
 * targets' prices, its lock and group, and what makes it the tool it is.
 */
const OWN_KEYS = ['pane', 'journal', 'ofTrade', 'legs', 'locked', 'hidden', 'group', 'order', 'behind', 'tool', 'axis', 'image', 'ratio', 'alt'];

/** A drawing's settings saved under a name. `look` marks one from when only colours and widths were kept: it goes over the rest. */
export interface DrawingPreset {
  style: Style;
  look?: true;
}

/** Whose presets a kind takes: a long's and a short's are the same. */
export const presetsFor = (kind: string): string => `drawing:${isPosition(kind) ? 'position' : kind}`;

/** Every setting of a drawing, what it leaves out included: a position saved with no `sizeBy` keeps to its risk. */
export const settingsOf = (kind: string, style: Style): Style => ({ ...factoryStyle(kind), ...(isPosition(kind) ? { sizeBy: 'risk' } : {}), ...style });

/** What a preset keeps of a drawing. */
export const presetStyle = (kind: string, style: Style): Style => Object.fromEntries(Object.entries(settingsOf(kind, style)).filter(([k]) => !OWN_KEYS.includes(k)));

/** A drawing set as a preset has it, what is its own kept. */
export function withPreset(kind: string, style: Style, preset: DrawingPreset): Style {
  if (preset.look) return { ...style, ...preset.style };
  const own = Object.fromEntries(Object.entries(style).filter(([k]) => OWN_KEYS.includes(k)));
  return { ...factoryStyle(kind), ...preset.style, ...own };
}

export function readDrawingPreset(raw: Record<string, unknown>): DrawingPreset | null {
  if (typeof raw.style !== 'object' || raw.style === null || Array.isArray(raw.style)) return null;
  const style = Object.fromEntries(Object.entries(raw.style).filter(([k, v]) => !OWN_KEYS.includes(k) && ['string', 'number', 'boolean'].includes(typeof v))) as Style;
  return raw.look === true ? { style, look: true } : { style };
}

const STYLES_KEY = 'drawingStyles';
const kindsOf = (kind: string): string[] => (isPosition(kind) ? ['long', 'short'] : [kind]);
const oldStyles = (): Record<string, unknown> => {
  const raw = readJson(STYLES_KEY);
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
};

/** Styles saved by name in this browser alone, from before presets were synced. */
export function oldPresets(kind: string): (DrawingPreset & { name: string })[] {
  const all = oldStyles();
  return kindsOf(kind).flatMap((k) => {
    const list = all[k];
    return Array.isArray(list) ? list.flatMap((s) => (s && typeof s.name === 'string' && s.name && s.style && typeof s.style === 'object' ? [{ name: s.name as string, style: lookOf(s.style as Style), look: true as const }] : [])) : [];
  });
}

/** Once they stand in the workspace. */
export function forgetOldPresets(kind: string): void {
  const all = oldStyles();
  if (!kindsOf(kind).some((k) => k in all)) return;
  for (const k of kindsOf(kind)) delete all[k];
  writePref(STYLES_KEY, JSON.stringify(all));
}

/** Timeframe families a drawing can be hidden on, by the timeframe's unit letter. */
export const VISIBILITY_UNITS: { unit: string; label: string }[] = [
  { unit: 's', label: 'Seconds' },
  { unit: 'm', label: 'Minutes' },
  { unit: 'h', label: 'Hours' },
  { unit: 'd', label: 'Days' },
  { unit: 'w', label: 'Weeks' },
  { unit: 'M', label: 'Months' },
];

/** A unit's range of counts kept: the whole of it drops the entry. */
export function withRange(style: Style, unit: string, from: number, to: number): Style {
  const max = UNIT_MAX[unit] ?? 1;
  const [a, b] = [Math.max(1, Math.min(from, to)), Math.min(max, Math.max(from, to))];
  const kept = (typeof style.tfRange === 'string' && style.tfRange ? style.tfRange.split(',') : []).filter((r) => !r.startsWith(`${unit}:`));
  if (a > 1 || b < max) kept.push(`${unit}:${a}-${b}`);
  return { ...style, tfRange: kept.join(',') };
}

/** Shown on this one timeframe alone: its unit at its count, every other unit off. */
export function onlyOn(style: Style, timeframe: string): Style {
  const unit = timeframe.slice(-1);
  const n = parseInt(timeframe, 10) || 1;
  const hidden = VISIBILITY_UNITS.map((u) => u.unit).filter((u) => u !== unit);
  return { ...withRange({ ...style, tfRange: '' }, unit, n, n), hideOn: hidden.join(',') };
}

/** Shown on every timeframe again. */
export const everywhere = (style: Style): Style => ({ ...style, hideOn: '', tfRange: '' });

export function withHidden(style: Style, unit: string, hidden: boolean): Style {
  const set = new Set(hiddenUnits(style));
  if (hidden) set.add(unit);
  else set.delete(unit);
  return { ...style, hideOn: [...set].join(',') };
}
