/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { press } from './press.ts';

const at = (type: string, x: number, y: number) => ({ pointerType: type, clientX: x, clientY: y, stopPropagation() {}, currentTarget: { getBoundingClientRect: () => ({ left: 100, top: 100, right: 124, bottom: 124 }) } }) as unknown as PointerEvent & { currentTarget: HTMLElement };

Deno.test('a finger presses as it lifts, and its click is not a second press', () => {
  let n = 0;
  const b = press(() => n++);
  b.up(at('touch', 112, 112));
  assertEquals(n, 1);
  b.click();
  assertEquals(n, 1);
});

Deno.test('a finger a little off the button still presses it, one slid away does not', () => {
  let n = 0;
  const b = press(() => n++);
  b.up(at('touch', 134, 112));
  assertEquals(n, 1);
  b.up(at('touch', 180, 112));
  assertEquals(n, 1);
});

Deno.test('a mouse presses by its click alone', () => {
  let n = 0;
  const b = press(() => n++);
  b.up(at('mouse', 112, 112));
  assertEquals(n, 0);
  b.click();
  assertEquals(n, 1);
});
