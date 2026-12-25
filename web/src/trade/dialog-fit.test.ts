/// <reference lib="deno.ns" />
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { fromRight, litShare, shareOf } from './dialog-fit.ts';

Deno.test('a dialog stands under its opener, and all of it on the page however narrow', () => {
  // A desk: its right edge on the button's.
  assertEquals(fromRight(900, 1400), 500);
  // A phone, the button short of the row's end: moved right until its left side is a margin in.
  assertEquals(fromRight(315, 393), 45);
  for (let page = 280; page <= 1600; page += 7) {
    for (let opener = 20; opener <= page; opener += 11) {
      const right = fromRight(opener, page);
      const left = page - right - Math.min(340, page - 16);
      assert(right >= 8 && left >= 8, `${opener} of ${page}: ${left} left, ${right} right`);
    }
  }
});

Deno.test('one share is lit, the one picked, where several come to the same size', () => {
  const parts = [0.1, 0.25, 0.5, 0.75, 1];
  assertEquals(shareOf(0.003, 0.5, 3), shareOf(0.003, 0.75, 3));
  assertEquals(litShare(parts, 0.003, 3, 0.002, 0.5), 0.5);
  assertEquals(litShare(parts, 0.003, 3, 0.002, 0.75), 0.75);
  assertEquals(litShare(parts, 0.003, 3, 0.001, 0.5), 0.25);
  assertEquals(litShare(parts, 0.003, 3, 0.003, null), 1);
});

Deno.test('a size typed that is no share lights none, nor does nothing', () => {
  const parts = [0.1, 0.25, 0.5, 0.75, 1];
  assertEquals(litShare(parts, 1, 3, 0.6, 0.5), null);
  assertEquals(litShare(parts, 0.003, 3, 0, 0.1), null);
  assertEquals(litShare(parts, 1, 3, 0.25, 0.5), 0.25);
});
