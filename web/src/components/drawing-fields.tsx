// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/** The size and the face of a drawing's words: in its settings and in its bar. */
import { For } from 'solid-js';
import { FACES } from '../lib/drawing-text';
import { tl } from '../lib/i18n';

export function SizeSelect(props: { value: number; onChange(v: number): void }) {
  return (
    <select class="dinput narrow" value={String(props.value)} onChange={(e) => props.onChange(Number(e.currentTarget.value))}>
      <For each={[8, 10, 11, 12, 14, 16, 20, 24, 28, 32, 40]}>{(s) => <option value={s}>{s}</option>}</For>
    </select>
  );
}

/** Bold, italic, underlined: each on or off. */
export function FaceButtons(props: { value: number; onChange(v: number): void }) {
  return (
    <span class="dfaces">
      <For each={FACES}>
        {([bit, letter, name]) => (
          <button class={`dbtn f${letter}`} classList={{ on: (props.value & bit) > 0 }} aria-pressed={(props.value & bit) > 0} aria-label={tl(name)} data-tip={name} onClick={() => props.onChange(props.value ^ bit)}>
            {letter}
          </button>
        )}
      </For>
    </span>
  );
}
