// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/** A drawing's place in the stack, the candles one of it: the rows of its menu,
 *  and of its toolbar, where a finger finds them. One it is already at is faint. */
import { For } from 'solid-js';
import type { OrderMove } from '../lib/drawing-order';
import { tl } from '../lib/i18n';

const MOVES: [OrderMove, string][] = [
  ['front', 'Bring to front'],
  ['forward', 'Bring forward'],
  ['backward', 'Send backward'],
  ['back', 'Send to back'],
];

export function OrderMenu(props: { can(move: OrderMove): boolean; onMove(move: OrderMove): void }) {
  return (
    <For each={MOVES}>
      {([move, label]) => (
        <button class="sub" disabled={!props.can(move)} onClick={() => props.onMove(move)}>
          <span>{tl(label)}</span>
        </button>
      )}
    </For>
  );
}
