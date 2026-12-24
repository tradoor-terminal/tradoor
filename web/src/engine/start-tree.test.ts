/// <reference lib="deno.ns" />
/// <reference lib="dom" />
/**
 * Where the tree before a chart's first bar stands, and the ink it is drawn in.
 *
 * Run with `deno task test`; tsc skips this file (see tsconfig exclude).
 */
import { assertAlmostEquals, assertEquals } from 'jsr:@std/assert@1';
import { ACROSS, floorOf, inkOf, placeOf } from './start-tree.ts';

Deno.test('the start tree stands before the first bar with its foot on the pane', () => {
  const at = placeOf(400, 500)!;
  assertAlmostEquals(at.x + ACROSS, 380);
  assertEquals([at.y, at.alpha], [436, 1]);
});

Deno.test('the start tree gives way to the owl in the corner', () => {
  assertEquals(placeOf(140, 500), null);
  assertEquals(placeOf(-3000, 500), null);
  const near = placeOf(46 + 12 + ACROSS + 20, 500)!;
  assertAlmostEquals(near.alpha, 0.5);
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
