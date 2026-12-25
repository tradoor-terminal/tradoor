/** The page's small controls, one look each, in one file so they share a chunk:
 * NumField, Tabs, Segmented, Switch. */
import { createEffect, For, mergeProps, type JSX } from 'solid-js';
import { tl } from '../lib/i18n';

/**
 * A number typed in, landing as it is typed so what hangs on it follows at once.
 * What is typed stands while the field has the focus: 80. is on its way to 80.5,
 * and writing the value back would take the dot away. On leaving it the field
 * shows the value as it now is. With `onEmpty` it may be left empty, and be below zero.
 */
export function NumField(props: { value: number; onValue(v: number): void; onEmpty?(): void; class?: string; step?: number | string; label?: string }) {
  let el!: HTMLInputElement;
  const show = () => (el.value = Number.isFinite(props.value) ? String(props.value) : '');
  createEffect(() => {
    void props.value;
    if (document.activeElement !== el) show();
  });
  return (
    <input
      ref={el}
      class={props.class ?? 'dinput num'}
      type="number"
      // An iPhone's decimal pad has no minus: one that may be below zero gets the keyboard that does.
      inputmode={props.onEmpty ? undefined : 'decimal'}
      step={props.step ?? 'any'}
      aria-label={tl(props.label)}
      placeholder={props.onEmpty ? tl('None') : undefined}
      // Focusing a number selects it, so what is typed replaces it.
      onFocus={(e) => e.currentTarget.select()}
      onInput={(e) => {
        const v = Number(e.currentTarget.value);
        if (e.currentTarget.value !== '' && Number.isFinite(v)) props.onValue(v);
        // Empty, and not a minus on its way to a number.
        else if (!e.currentTarget.validity.badInput) props.onEmpty?.();
      }}
      onBlur={show}
    />
  );
}

/** One choice in a Tabs strip or a Segmented group. */
export type Choice<T> = { id: T; label: JSX.Element; tip?: string };
type Props<T> = { items: readonly Choice<T>[]; value: T; onChange: (id: T) => void; class?: string; label?: string };

/** Both controls are one row of buttons, one of them on; only the look and the roles differ. */
const Row = <T,>(props: Props<T> & { seg?: boolean }) => (
  <div class={(props.seg ? 'seg' : 'tab-strip') + (props.class ? ` ${props.class}` : '')} role={props.seg ? 'radiogroup' : 'tablist'} aria-label={props.label}>
    <For each={props.items}>
      {(t) => (
        <button
          class={props.seg ? 'tb' : undefined}
          role={props.seg ? 'radio' : 'tab'}
          aria-selected={props.seg ? undefined : props.value === t.id}
          aria-checked={props.seg ? props.value === t.id : undefined}
          classList={{ on: props.value === t.id }}
          data-tip={t.tip}
          onClick={() => props.onChange(t.id)}
        >
          {t.label}
        </button>
      )}
    </For>
  </div>
);

/** The one tab strip: which view of a dialog or panel is showing. Its look is
 * `.tab-strip` in styles.css; `class` only places it. */
export const Tabs = <T extends string>(props: Props<T>) => Row(props);

/** The one segmented control: picks a value, the chosen one filled with the
 * theme's accent (`.seg` and `.tb` in styles.css). */
// mergeProps, not a spread: a spread reads `value` once, and the chosen button never moves.
export const Segmented = <T extends string | number | boolean>(props: Props<T>) => Row(mergeProps(props, { seg: true }));

/** The one on/off switch. Its look is `.switch` in styles.css; a row that is
 * itself the button shows a bare `<span class="switch">` instead. */
export function Switch(props: { on: boolean; label: string; onChange: (on: boolean) => void }) {
  return (
    <button
      class="switch"
      classList={{ on: props.on }}
      role="switch"
      aria-checked={props.on}
      aria-label={props.label}
      data-tip={props.label}
      onClick={() => props.onChange(!props.on)}
    />
  );
}

/** A settings row: its label, in the reader's language, and the controls; `tip` says more on hover. */
export function SettingRow(props: { label: string; tip?: string; children: JSX.Element }) {
  return (
    <div class="drow" data-tip={props.tip ? tl(props.tip) : undefined}>
      <span class="dlabel">{tl(props.label)}</span>
      <div class="dctl">{props.children}</div>
    </div>
  );
}

export function Check(props: { label: string; checked: boolean; onChange(v: boolean): void }) {
  return (
    <label class="dcheck">
      <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.currentTarget.checked)} />
      {tl(props.label)}
    </label>
  );
}
