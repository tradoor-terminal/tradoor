/// <reference lib="deno.ns" />
/// <reference lib="dom" />
/**
 * Where the tree before a chart's first bar stands, and the ink it is drawn in.
 *
 * Run with `deno task test`; tsc skips this file (see tsconfig exclude).
 */
import { assertAlmostEquals, assertEquals } from 'jsr:@std/assert@1';
import { ACROSS, floorOf, GAP, inkOf, placeOf } from './start-tree.ts';

Deno.test('the start tree keeps its size and its distance from the first bar, under the owl and out at the edge', () => {
  for (const first of [2000, 400, 140, 90, 17, 5]) {
    const at = placeOf(first, 500);
    assertAlmostEquals(first - (at.x + ACROSS), GAP);
    assertEquals(at.y, 472);
  }
});

Deno.test('the start tree finds the price pane\'s floor among the panes', () => {
  const pane = (group: string, top: number, over = false) => ({ group, top, over });
  assertEquals(floorOf([pane('price', 0)], 600), 578);
  assertEquals(floorOf([pane('rsi', 0), pane('price', 100), pane('cvd', 400)], 600), 400);
  assertEquals(floorOf([pane('price', 0), pane('volume', 300, true)], 600), 578);
});

Deno.test('the start tree takes the text colour, lighter on dark and darker on light', () => {
  assertEquals(inkOf('#7c847d', '#0f0f0f'), '#bec2be');
  assertEquals(inkOf('#2a2e39', '#ffffff'), '#15171d');
  assertEquals(inkOf('#C9CCD3', '#000000ff'), '#e4e6e9');
});
