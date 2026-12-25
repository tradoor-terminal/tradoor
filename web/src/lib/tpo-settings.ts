/**
 * TPO settings as a chart keeps them: only what differs from the defaults —
 * colours left to the theme — which are listed here and are the
 * engine's defaults too. The dialog's layout
 * — tabs, names, hints — is in tpo-schema, loaded with it.
 */

export type TpoSettings = Record<string, string>;

const flag = (on: boolean) => (on ? '1' : '0');

/** Four sessions to start from, in UTC: start–end and a colour each. */
export const DEFAULT_SESSIONS = '0000-0600#e3cd2a,0600-1200#c8202e,1200-2000#2f5bd8,2000-0000#2aa12a';

/** A colour left to the theme: worked out from its three TPO colours and its candles'. */
const THEMED = '';

export const TPO_DEFAULTS: Readonly<Record<string, string>> = {
  // General
  rowTicks: '0',
  profileColor: THEMED,
  blockMode: 'brightness',
  heatLow: '#d32f2f',
  heatHigh: '#ffd54f',
  highlight: flag(true),
  startColor: THEMED,
  endColor: THEMED,
  hideText: flag(false),
  letters: flag(false),
  spacing: '5',
  // Session
  sessions: DEFAULT_SESSIONS,
  sessionHeader: flag(false),
  // Point of control
  poc: flag(true),
  pocWidth: '2',
  pocColor: THEMED,
  pocRayColor: THEMED,
  nakedPoc: flag(false),
  pocScale: flag(true),
  // Value area
  vaPct: '70',
  vaColor: THEMED,
  vaRays: flag(true),
  vaRayColor: THEMED,
  nakedVa: flag(false),
  fillVa: flag(false),
  fillVaColor: THEMED,
  // Single prints
  singlePrints: flag(false),
  singlePrintColor: THEMED,
  singlePrintRayColor: THEMED,
  nakedSinglePrints: flag(true),
  // Poor high, poor low
  poor: flag(false),
  poorColor: THEMED,
  nakedPoor: flag(false),
  // Initial balance
  ib: flag(false),
  ibColor: THEMED,
  ibCandles: '2',
  ibTargets: flag(true),
  // Labels
  tailLabels: flag(false),
  spLabels: flag(true),
  pocTag: flag(false),
  // Header stats
  stats: flag(false),
  statShape: flag(true),
  statRange: flag(true),
  statOpen: flag(true),
  // Day type
  dayType: flag(false),
  dayExt: '0.1',
  dayTrend: '2.5',
  dayNarrow: '0.6',
  // Volume profile
  vp: flag(false),
  vpBuy: THEMED,
  vpSell: THEMED,
  vpColor: THEMED,
  vpMode: 'standard',
  vpOrigin: 'right',
  vpWidth: '1',
  vpVaRays: flag(false),
  vpVaColor: THEMED,
  vpNakedVa: flag(false),
  vpVaPct: '70',
  vpLabels: flag(true),
  vpLabelColor: THEMED,
  vpPoc: flag(false),
  vpPocColor: THEMED,
  vpNakedPoc: flag(false),
  vpHideText: flag(false),
  vpBinFilter: '0',
};

const mix = (a: string, b: string, t: number): string => {
  const ch = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) || 0;
  return `#${[0, 1, 2].map((i) => Math.round(ch(a, i) + (ch(b, i) - ch(a, i)) * t).toString(16).padStart(2, '0')).join('')}`;
};

/** The colour a TPO setting left to the theme is drawn in, as the engine works it out. */
export function themedTpoColor(key: string, theme: (name: string) => string): string {
  const tpo = theme('tpo').slice(0, 7);
  switch (key) {
    case 'profileColor':
    case 'vpVaColor':
    case 'vpPocColor':
      return theme('tpoOutside');
    case 'startColor':
    case 'vpBuy':
      return theme('bull');
    case 'endColor':
    case 'vpSell':
      return theme('bear');
    case 'vaColor':
    case 'vaRayColor':
      return tpo;
    case 'vpColor':
      return `${tpo}8c`;
    case 'fillVaColor':
      return `${tpo}22`;
    case 'singlePrintColor':
      return mix(theme('background').slice(0, 7), tpo, 0.22);
    case 'singlePrintRayColor':
      return `${tpo}5c`;
    default:
      return theme('tpoPoc');
  }
}

/** One custom session: minutes past midnight UTC, and its colour. */
export interface TpoSession {
  start: number;
  end: number;
  color: string;
}

const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, '0')}${String(m % 60).padStart(2, '0')}`;

/** `0000-0600#e3cd2a,…` as sessions; a part that does not read is skipped. */
export function parseSessions(raw: string): TpoSession[] {
  return raw.split(',').flatMap((part) => {
    const m = /^(\d{2})(\d{2})-(\d{2})(\d{2})#([0-9a-fA-F]{6})$/.exec(part.trim());
    if (!m) return [];
    const [start, end] = [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])];
    return start <= 1440 && end <= 1440 && Number(m[2]) < 60 && Number(m[4]) < 60 ? [{ start, end, color: `#${m[5]!.toLowerCase()}` }] : [];
  });
}

export const serializeSessions = (list: readonly TpoSession[]): string => list.map((s) => `${hhmm(s.start)}-${hhmm(s.end)}${s.color.slice(0, 7)}`).join(',');

/** The value in force: the chart's own, or the default. */
export const tpoValue = (settings: TpoSettings | undefined, key: string): string => settings?.[key] ?? TPO_DEFAULTS[key] ?? '';

/** `settings` with `key` set, and dropped again once it equals the default. */
export function withTpoValue(settings: TpoSettings | undefined, key: string, value: string): TpoSettings {
  const next = { ...settings };
  if (value === TPO_DEFAULTS[key]) delete next[key];
  else next[key] = value;
  return next;
}

/** What the engine is sent: known keys only, `key=value;key=value`. */
export function serializeTpo(settings: TpoSettings | undefined): string {
  return Object.entries(settings ?? {})
    .filter(([key, value]) => key in TPO_DEFAULTS && !/[;=]/.test(value))
    .map(([key, value]) => `${key}=${value}`)
    .join(';');
}

/**
 * One click to a look: Clean, the defaults, the blocks with their POC and
 * value area; Standard, the levels traders mark named on them; Full, every
 * level drawn and carried on.
 */
const STANDARD = { singlePrints: '1', spLabels: '1', poor: '1', ib: '1', ibTargets: '1', tailLabels: '1', pocTag: '1', letters: '1' };
export const TPO_PRESETS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  Clean: {},
  Standard: STANDARD,
  Full: { ...STANDARD, vp: '1', nakedPoc: '1', nakedVa: '1', nakedPoor: '1', sessionHeader: '1', stats: '1', dayType: '1' },
};
/** What each preset turns on, for its hover tip. */
export const TPO_PRESET_TIPS: Readonly<Record<string, string>> = {
  Clean: 'The blocks with their POC and value area',
  Standard: 'Clean, plus single prints, tails, poor high low, the initial balance and letters',
  Full: 'Standard, plus the volume profile, naked levels, the session header, header stats and day type',
};
/** A level carried on until traded back to: the dialog's hint and the menu's tip. */
export const NAKED_TIP = 'Runs right until price trades back to it, not just to the next profile';
const PRESET_KEYS = [...new Set(Object.values(TPO_PRESETS).flatMap((p) => Object.keys(p)))];

/** The settings with a preset's look laid over them: its keys, the rest of its set at their defaults. */
export function withTpoPreset(settings: TpoSettings | undefined, name: string): TpoSettings {
  const preset = TPO_PRESETS[name] ?? {};
  return PRESET_KEYS.reduce((next, key) => withTpoValue(next, key, preset[key] ?? TPO_DEFAULTS[key] ?? ''), settings ?? {});
}

/** The preset the settings match, or '' once changed by hand. */
export const tpoPreset = (settings: TpoSettings | undefined): string =>
  Object.keys(TPO_PRESETS).find((name) => PRESET_KEYS.every((key) => tpoValue(settings, key) === (TPO_PRESETS[name]![key] ?? TPO_DEFAULTS[key]))) ?? '';
