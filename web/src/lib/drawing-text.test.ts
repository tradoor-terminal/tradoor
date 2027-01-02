// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

import { assertEquals } from 'jsr:@std/assert@1';
import { KIND_NAMES } from './drawing-options.ts';
import { caretIn, downOf, invited, midStyle, spotOf, typable, typed, WATCHED } from './drawing-text.ts';

Deno.test('where a kind has its words is one of the places it offers', () => {
  for (const kind of Object.keys(KIND_NAMES)) assertEquals(downOf(kind).some(([v]) => v === spotOf(kind)[1]), true, kind);
  assertEquals(downOf('trendline').map(([, l]) => l), ['Top', 'Middle', 'Bottom']);
  assertEquals(downOf('ellipse').map(([, l]) => l), ['Top', 'Inside', 'Bottom']);
});

Deno.test('a shape is typed in where its words will be, and keeps a place it was given', () => {
  const d = { id: 4, kind: 'rect', label: null, style: { color: '#9c27b0' } };
  assertEquals(typable(d), true);
  assertEquals([typable({ ...d, id: -1 }), typable({ ...d, style: { locked: true } }), typable({ ...d, kind: 'trendline' })], [true, false, false]);
  assertEquals(typed(d, { id: 4, text: 'supply', at: 3 }), { label: 'sup|ply', style: { textH: 'center', textV: 'middle', color: '#9c27b0', typing: true } });
  assertEquals(midStyle({ ...d, style: { textV: 'top' } }), { textH: 'center', textV: 'top' });
  // Words it has already stay where its kind put them.
  assertEquals(midStyle({ ...d, label: 'zone' }), d.style);
  assertEquals(invited(d, 'Add text').style.textColor, '#9598a1');
});

Deno.test('the caret stands among the words, and a line has its first ones where its kind does', () => {
  assertEquals([caretIn({ id: 1, text: 'ab', at: 0 }), caretIn({ id: 1, text: 'ab', at: 2 }), caretIn({ id: 1, text: '', at: 0 })], ['|ab', 'ab|', '|']);
  const line = { id: 4, kind: 'trendline', label: null, style: { width: 2 } };
  assertEquals(midStyle(line), line.style);
  assertEquals(typed(line, { id: 4, text: 'a', at: 1 }).style, { width: 2, typing: true });
});

Deno.test('an alert is offered on what has a price to watch alone', () => {
  assertEquals(Object.keys(KIND_NAMES).filter((k) => WATCHED.test(k)).sort(), ['channel', 'cross', 'horizontal', 'ray', 'rect', 'trendline']);
});
