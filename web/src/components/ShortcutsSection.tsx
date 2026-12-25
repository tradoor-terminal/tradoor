/** Settings, Shortcuts: every action a key can be given, each changed by clicking its key and pressing another. */
import { createSignal, For, onCleanup, Show } from 'solid-js';
import { tl, tlf } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { actionOf, capsOf, DEFAULT_KEYS, DEFAULT_WHEEL, keyChanges, keyFor, pressed, refusal, resetKeys, setKey, setWheelWay, WHEEL_WAYS, wheelWays, type WheelWay } from '../lib/keys';
import { readJson, writePref } from '../lib/prefs';
import { GROUPS, toolName } from '../panels/DrawingRail';
import './shortcuts.css';

const PAGE: Record<string, string> = {
  rail: 'Hide or show the drawing tools',
  magnet: 'Magnet: off, weak, strong',
  reset: 'Reset the chart view',
  invert: 'Price scale upside down, and back',
  alone: 'This chart alone over the layout, and back',
  picture: 'Copy a 4K picture of the chart',
  pictureSave: 'Save a 4K picture of the chart',
  pictureLink: 'Copy a link to a picture of the chart',
};
const LISTS = [{ name: 'Chart', kinds: Object.keys(PAGE) }, ...GROUPS];
const nameOf = (action: string): string => tl(PAGE[action] ?? toolName(action));
const WAY_NAME: Record<WheelWay, string> = { pan: 'Scroll through time', zoom: 'Zoom time', pin: 'Zoom time and prices together' };
const wheelChanged = () => wheelWays().ctrl !== DEFAULT_WHEEL.ctrl || wheelWays().alt !== DEFAULT_WHEEL.alt;

/** Trading lines put on keys in Commands (`bind alt+1 = …`), by key as written there. */
const readBinds = () => (readJson('tradeBinds') ?? {}) as Record<string, string>;
/** A key as those are written: `alt+KeyD` is `alt+d`. */
const asBound = (key: string) => key.replace(/(Key|Digit)(?=.$)/, '').toLowerCase();

export default function ShortcutsSection() {
  const [query, setQuery] = createSignal('');
  /** The action waiting for its key, and why the last one pressed was refused. */
  const [taking, setTaking] = createSignal<string | null>(null);
  const [no, setNo] = createSignal('');
  const [binds, setBinds] = createSignal(readBinds());

  const take = (action: string | null) => {
    setNo('');
    setTaking(action);
  };
  /** Its own key back, unless another action has it by now. */
  const back = (action: string) => {
    const own = DEFAULT_KEYS[action] ?? '';
    const other = actionOf(own);
    take(null);
    if (!other) return setKey(action, null);
    take(action);
    setNo(tlf('{0} is taken: {1}', capsOf(own).join('+'), nameOf(other)));
  };
  const press = (e: KeyboardEvent) => {
    const action = taking();
    if (action === null) return;
    // Ahead of every other listener: the key is being chosen, not used.
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Escape') return take(null);
    if (/^(Backspace|Delete)$/.test(e.key) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      setKey(action, '');
      return take(null);
    }
    const key = pressed(e);
    if (!key) return;
    const caps = capsOf(key).join('+');
    const why = refusal(key);
    if (why === 'plain') return void setNo(tl('Hold Ctrl or Alt with it, or press an F key'));
    if (why) return void setNo(tlf('{0} is kept by the page or the browser', caps));
    const other = actionOf(key);
    if (other && other !== action) return void setNo(tlf('{0} is taken: {1}', caps, nameOf(other)));
    if (binds()[asBound(key)]) return void setNo(tlf('{0} is taken: {1}', caps, binds()[asBound(key)]!));
    setKey(action, key);
    take(null);
  };
  addEventListener('keydown', press, true);
  onCleanup(() => removeEventListener('keydown', press, true));

  const lists = () => {
    const words = query().trim().toLowerCase().split(/\s+/).filter(Boolean);
    return LISTS.map((l) => ({
      ...l,
      kinds: l.kinds.filter((a) => {
        const text = `${PAGE[a] ?? toolName(a)} ${nameOf(a)} ${tl(l.name)} ${capsOf(keyFor(a)).join('+')}`.toLowerCase();
        return words.every((w) => text.includes(w));
      }),
    })).filter((l) => l.kinds.length);
  };
  const unbind = (key: string) => {
    const next = { ...binds() };
    delete next[key];
    writePref('tradeBinds', JSON.stringify(next));
    setBinds(next);
  };

  return (
    <>
      <h2>{tl('Shortcuts')}</h2>
      <p class="lead">{tl('Click a key and press the one you want instead. Backspace takes it off, Esc leaves it as it is. Kept in this browser.')}</p>
      <div class="sk-top">
        <input class="box wide" placeholder={tl('Search')} value={query()} onInput={(e) => setQuery(e.currentTarget.value)} />
        <button class="btn" disabled={Object.keys(keyChanges()).length === 0 && !wheelChanged()} onClick={() => (take(null), resetKeys())}>
          <span>{tl('Reset all')}</span>
        </button>
      </div>
      <div class="set-card">
        <h3>{tl('Mouse wheel')}</h3>
        <For each={['ctrl', 'alt'] as const}>
          {(mod) => (
            <div class="sk-row">
              <span class="sk-what">{tl(mod === 'ctrl' ? 'Ctrl + scroll' : 'Alt + scroll')}</span>
              <label class="field">
                <span>
                  <select aria-label={tl(mod === 'ctrl' ? 'Ctrl + scroll' : 'Alt + scroll')} value={wheelWays()[mod]} onChange={(e) => setWheelWay(mod, e.currentTarget.value as WheelWay)}>
                    <For each={WHEEL_WAYS}>{(w) => <option value={w}>{tl(WAY_NAME[w])}</option>}</For>
                  </select>
                </span>
              </label>
            </div>
          )}
        </For>
      </div>
      <For each={lists()} fallback={<p class="empty">{tl('Nothing matches “')}{query()}”</p>}>
        {(l) => (
          <div class="set-card">
            <h3>{tl(l.name)}</h3>
            <For each={l.kinds}>
              {(a) => (
                <div class="sk-row">
                  <span class="sk-what">
                    {nameOf(a)}
                    <Show when={taking() === a && no()}>
                      <em>{no()}</em>
                    </Show>
                  </span>
                  <Show when={keyChanges()[a] !== undefined}>
                    <button class="sk-back" aria-label={tl('Back to its own key')} data-tip="Back to its own key" onClick={() => back(a)}>
                      <Icon name="reset" size={12} />
                    </button>
                  </Show>
                  <button class="sk-key" classList={{ on: taking() === a, none: !keyFor(a) }} aria-label={tlf('Change the key: {0}', nameOf(a))} onClick={() => take(taking() === a ? null : a)}>
                    <span>{taking() === a ? tl('Press a key…') : capsOf(keyFor(a)).join(' + ') || tl('None')}</span>
                  </button>
                </div>
              )}
            </For>
          </div>
        )}
      </For>
      <Show when={Object.keys(binds()).length > 0}>
        <div class="set-card">
          <h3>{tl('Trading commands')}</h3>
          <For each={Object.entries(binds())}>
            {([key, line]) => (
              <div class="sk-row">
                <span class="sk-what">{line}</span>
                <button class="sk-back" aria-label={tl('Remove')} data-tip="Remove" onClick={() => unbind(key)}>
                  <Icon name="close" size={12} />
                </button>
                <span class="sk-key">
                  <span>{key.split('+').map((p) => p[0]!.toUpperCase() + p.slice(1)).join(' + ')}</span>
                </span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </>
  );
}
