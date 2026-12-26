/// <reference lib="deno.ns" />
/// <reference lib="dom" />
// A held line called off: the right button or Escape, nothing after it the drag's; a finger's menu is no cancel.
import { assertEquals } from 'jsr:@std/assert@1';
import { calledOff } from './called-off.ts';

/** An event sent, as the browser would: whether its own action (a menu, a key's) was kept from it. */
const say = (type: string, more: Record<string, unknown> = {}): boolean => {
  const e = Object.assign(new Event(type, { cancelable: true }), more);
  dispatchEvent(e);
  return e.defaultPrevented;
};
const watch = (touch = false) => {
  const seen: { off: number; at?: number; end(): void } = { off: 0, end: () => {} };
  seen.end = calledOff(touch, (at) => (seen.off++, (seen.at = at?.clientY)));
  return seen;
};
const RIGHT = { button: 2 };

Deno.test('the right button pressed while the left holds a line calls it off once, and opens no menu', () => {
  const s = watch();
  say('pointermove', { clientY: 30, buttons: 1 });
  assertEquals(s.off, 0);
  say('pointermove', { clientY: 31, buttons: 3 });
  assertEquals([s.off, s.at], [1, 31]);
  say('pointermove', { clientY: 32, buttons: 3 });
  assertEquals([say('contextmenu', RIGHT), say('contextmenu', RIGHT), s.off], [true, true, 1], 'its menu, asked for at the press or as it lifts');
  say('pointerdown');
  assertEquals(say('contextmenu', RIGHT), false, 'the next right-click opens it');
});

Deno.test('Escape calls it off and does nothing else', () => {
  const s = watch();
  say('pointermove', { clientY: 40, buttons: 1 });
  assertEquals([say('keydown', { key: 'a' }), s.off], [false, 0]);
  assertEquals([say('keydown', { key: 'Escape' }), s.off, s.at], [true, 1, 40]);
  assertEquals([say('keydown', { key: 'Escape' }), s.off], [false, 1], 'the next Escape is the page’s');
  say('pointerdown');
});

Deno.test('let go as ever: neither is heard any more', () => {
  const s = watch();
  s.end();
  assertEquals([say('keydown', { key: 'Escape' }), say('contextmenu', RIGHT), s.off], [false, false, 0]);
});

Deno.test("a finger's long press asks for a menu: none opens, and the drag goes on; a Mac's Ctrl-click opens it", () => {
  const s = watch(true);
  assertEquals([say('contextmenu', { button: 0 }), s.off], [true, 0]);
  s.end();
  const mac = watch();
  assertEquals([say('contextmenu', { button: 0, clientY: 5 }), mac.off], [false, 1]);
});
