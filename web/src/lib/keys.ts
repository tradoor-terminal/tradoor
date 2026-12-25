/**
 * The page's own shortcuts, and the keys the reader gave them instead
 * (Settings, Shortcuts). A key is written `alt+KeyD`: ctrl, alt, shift, meta,
 * then its place on the keyboard (`KeyboardEvent.code`), as Alt changes the
 * letter a Mac reports. Remembered by this browser.
 */
import { createSignal } from 'solid-js';
import { readJson, writePref } from './prefs';

/** By action: a drawing tool's kind, or one of the page's own. */
export const DEFAULT_KEYS: Record<string, string> = {
  rail: 'alt+KeyD',
  magnet: 'alt+KeyG',
  reset: 'alt+KeyR',
  invert: 'alt+KeyI',
  alone: 'alt+Enter',
  picture: 'alt+KeyK',
  pictureSave: 'alt+shift+KeyK',
  pictureLink: 'ctrl+alt+KeyK',
  trendline: 'alt+KeyT',
  horizontal: 'alt+KeyH',
  vertical: 'alt+KeyV',
  cross: 'alt+KeyX',
  ray: 'alt+KeyJ',
  channel: 'alt+KeyC',
  fib: 'alt+KeyF',
  text: 'alt+KeyN',
  measure: 'alt+KeyM',
  long: 'alt+KeyL',
  short: 'alt+KeyS',
  brush: 'alt+KeyB',
  path: 'alt+KeyP',
};

/** The changes alone; an empty key is an action with none. */
type Changes = Record<string, string>;
const saved = readJson('keys');
const [changes, setChanges] = createSignal<Changes>(
  saved && typeof saved === 'object' ? (Object.fromEntries(Object.entries(saved).filter(([, v]) => typeof v === 'string' && v.length < 40)) as Changes) : {},
);
export { changes as keyChanges };

export const keyFor = (action: string, own: Changes = changes()): string => own[action] ?? DEFAULT_KEYS[action] ?? '';

/** Gives an action a key, takes it off (''), or puts its own back (null). */
export function setKey(action: string, key: string | null): void {
  const next = { ...changes() };
  if (key === null || key === (DEFAULT_KEYS[action] ?? '')) delete next[action];
  else next[action] = key;
  setChanges(next);
  writePref('keys', JSON.stringify(next));
}
export function resetKeys(): void {
  setChanges({});
  writePref('keys', '{}');
  setWheel({ ...DEFAULT_WHEEL });
  writePref('wheel', '{}');
}

/** What the wheel does with Ctrl or Alt held: scroll through time, zoom, or zoom time and prices together. */
export type WheelWay = 'pan' | 'zoom' | 'pin';
export const WHEEL_WAYS: WheelWay[] = ['pan', 'zoom', 'pin'];
export const DEFAULT_WHEEL: Record<'ctrl' | 'alt', WheelWay> = { ctrl: 'pan', alt: 'pin' };
const savedWheel = readJson('wheel') as Record<string, unknown> | null;
const wayOf = (mod: 'ctrl' | 'alt'): WheelWay => (WHEEL_WAYS as unknown[]).includes(savedWheel?.[mod]) ? (savedWheel![mod] as WheelWay) : DEFAULT_WHEEL[mod];
const [wheel, setWheel] = createSignal({ ctrl: wayOf('ctrl'), alt: wayOf('alt') });
export { wheel as wheelWays };
export function setWheelWay(mod: 'ctrl' | 'alt', way: WheelWay): void {
  const next = { ...wheel(), [mod]: way };
  setWheel(next);
  writePref('wheel', JSON.stringify(next));
}

type Press = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>;

/** The key pressed, or '' for a modifier alone. Some input sources report only the letter. */
export function pressed(e: Press): string {
  const code = (e.code || (/^[a-z]$/i.test(e.key) ? `Key${e.key.toUpperCase()}` : '')).replace('NumpadEnter', 'Enter');
  if (!code || /^(Control|Alt|Shift|Meta|OS|CapsLock|Fn)/.test(code)) return '';
  return [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift', e.metaKey && 'meta', code].filter(Boolean).join('+');
}

/** What a key does. One the reader gave an action goes before the same key an action came with. */
export function actionOf(key: string, own: Changes = changes()): string | undefined {
  return key ? [...new Set([...Object.keys(own), ...Object.keys(DEFAULT_KEYS)])].find((a) => keyFor(a, own) === key) : undefined;
}
/** What a press does. Shift held with a key that has none of its own is that key. */
export const actionAt = (e: Press, own: Changes = changes()): string | undefined => actionOf(pressed(e), own) ?? (e.shiftKey ? actionOf(pressed({ ...pick(e), shiftKey: false }), own) : undefined);
const pick = (e: Press): Press => ({ key: e.key, code: e.code, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey, metaKey: e.metaKey });

/** Keys the page or the browser keeps: Ctrl or Cmd with these, Alt with a digit (desktops). */
const FIXED = /^(ctrl|meta)\+(shift\+)?(Key[ACKNRSTVWXYZ]|Digit\d)$|^alt\+(shift\+)?(Digit\d|F4|Tab|Space|Arrow(Left|Right))$|^(ctrl\+)?(shift\+)?(F5|F11|F12)$/;
/** Whether an action may have the key: `plain` where it is only typing, `fixed` where something else holds it. */
export function refusal(key: string): 'plain' | 'fixed' | null {
  if (!/(ctrl|alt|meta)\+|(^|\+)F\d+$/.test(key)) return 'plain';
  return FIXED.test(key) ? 'fixed' : null;
}

const NAMES: Record<string, string> = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Cmd', Enter: '↵', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Backquote: '`', Comma: ',', Period: '.', Slash: '/' };
/** The caps of a key, as printed: Alt, D. */
export const capsOf = (key: string): string[] => (key ? key.split('+').map((p) => NAMES[p] ?? p.replace(/^(Key|Digit)/, '')) : []);
/** An action's key as read: `Alt+D`, or '' with none. */
export const keyLabel = (action: string): string => capsOf(keyFor(action)).join('+');

/** A tip that names an action's first key, with the one it has now. */
export function withKey(text: string, action: string): string {
  const was = capsOf(DEFAULT_KEYS[action] ?? '').join('+');
  const now = keyLabel(action);
  return was === now ? text : now ? text.replace(was, now) : text.replace(` (${was})`, '').replace(`（${was}）`, '');
}
