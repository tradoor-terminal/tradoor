// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * A drawing's words: where they may sit and where its kind has them (`words` in the render crate's drawings.rs),
 * and the shapes whose words are typed straight on the chart.
 */
import type { Style } from './drawing-style';

export const ACROSS = ['left', 'center', 'right'] as const;

/** Bold, italic, underlined: the bits of `textFace`. */
export const FACES = [
  [1, 'B', 'Bold'],
  [2, 'I', 'Italic'],
  [4, 'U', 'Underline'],
] as const;

const LINES = /^(trendline|horizontal|vertical|cross|ray|path|brush|arc|curve|dcurve|cyclic|sine|channel|regression|flat|disjoint|(m?schiff|inside)?pitch\w+|m?schiff|elliott\w+|fib(time|timeext|fan|wedge|spiral)|gannfan)$/;

/** Where a kind's words may sit, down: a line has them over, on or under it, a shape over, in or under it. */
export const downOf = (kind: string): readonly (readonly [string, string])[] =>
  LINES.test(kind)
    ? [['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']]
    : [['top', 'Top'], ...(kind === 'rect' ? [['inner', 'Inside top'] as const] : []), ['middle', 'Inside'], ['bottom', 'Bottom']];

/** Where a kind's words sit until they are put elsewhere, across and down: as the engine has it. */
export function spotOf(kind: string): readonly [string, string] {
  if (/^(horizontal|ray|cross)$/.test(kind)) return ['left', 'top'];
  if (kind === 'vertical') return ['right', 'top'];
  if (kind === 'rect') return ['left', 'inner'];
  if (/^(pricelabel|pricenote|pin|flag|markup|markdown)$/.test(kind)) return ['right', 'middle'];
  if (/^(fib|fibext|circle|rotrect|disk|ellipse|triangle|arc|curve|dcurve)$/.test(kind)) return ['center', 'middle'];
  return ['center', 'top'];
}

type Worded = { id: number; kind: string; label: string | null; style: Style };

const SHAPES = /^(rect|rotrect|disk|ellipse|triangle|polyline)$/;

/** A shape whose words are typed in it at a click: one not locked, on its way to the server too. */
export const typable = (d: Worded): boolean => d.style.locked !== true && SHAPES.test(d.kind);

/** The kinds with a price an alert can watch: a level, a line, or the band between two edges. */
export const WATCHED = /^(horizontal|ray|cross|trendline|rect|channel)$/;

/** A shape's style as its first words have it: in its middle, unless it says where. A line has them where its kind does. */
export const midStyle = (d: Worded): Style => (d.label || !SHAPES.test(d.kind) ? d.style : { textH: 'center', textV: 'middle', ...d.style });

/** Words being typed: what there is so far, and where the caret stands in it. */
export interface Typing {
  id: number;
  text: string;
  at: number;
}

/** The words with their caret among them. */
export const caretIn = (t: Typing): string => `${t.text.slice(0, t.at)}|${t.text.slice(t.at)}`;

/** A drawing as it is typed in: its words shown whether or not they fit it. */
export const typed = (d: Worded, t: Typing): Pick<Worded, 'label' | 'style'> => ({ label: caretIn(t), style: { ...midStyle(d), typing: true } });

/** One picked with no words yet: it says, faintly, that it takes some. */
export const invited = (d: Worded, words: string): Pick<Worded, 'label' | 'style'> => ({
  label: words,
  style: { ...midStyle(d), textColor: '#9598a1' },
});
