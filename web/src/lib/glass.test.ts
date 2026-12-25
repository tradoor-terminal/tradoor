/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { keepTouch } from './glass.ts';

type Heard = (e: unknown) => void;

/** A chart that hears touches: which it cancels, what it makes of them, and a field in use to leave. */
function chart(scrolls = false) {
  const on: Record<string, Heard> = {};
  const el = { addEventListener: (name: string, fn: Heard) => void (on[name] = fn) };
  const told: string[] = [];
  const over = (tagName: string, within: string[] = []) => ({ tagName, closest: (s: string) => within.includes(s) || null, dispatchEvent: (e: Event) => told.push(e.type) });
  const g = globalThis as unknown as Record<string, unknown>;
  g.document = { body: {}, activeElement: { blur: () => told.push('left the field') } };
  g.getSelection = () => null;
  g.MouseEvent ??= class extends Event {};
  keepTouch(el as unknown as HTMLElement, scrolls);
  const canvas = over('CANVAS');
  const down = (at: number, x = 5, target: unknown = canvas) => {
    let cancelled = false;
    on.touchstart!({ cancelable: true, target, timeStamp: at, touches: [{ clientX: x, clientY: 5 }], preventDefault: () => (cancelled = true) });
    return cancelled;
  };
  const up = (at: number, x = 5) => on.touchend!({ timeStamp: at, target: canvas, changedTouches: [{ clientX: x, clientY: 5 }] });
  const tap = (at: number, x = 5, held = 60) => (down(at, x), up(at + held, x));
  return { el, over, down, up, tap, told };
}

Deno.test("a chart's touches and its read-out's are cancelled, and a button's over it are not", () => {
  const c = chart();
  assertEquals(c.down(0), true);
  assertEquals(c.down(5000, 5, c.over('SPAN', ['.legend'])), true);
  assertEquals(c.down(7000, 5, c.over('svg', ['.legend', 'button'])), false);
  assertEquals(c.down(9000, 5, c.over('DIV')), false);
});

Deno.test('where a finger scrolls the page, only a touch right after another is cancelled', () => {
  const c = chart(true);
  assertEquals(c.down(1000), false);
  c.up(1080);
  assertEquals(c.down(1300), true);
  c.up(1900);
  assertEquals(c.down(2600), false);
});

Deno.test('a tap leaves the field in use; a drag and a hold do not', () => {
  const c = chart();
  c.tap(0);
  assertEquals(c.told.splice(0), ['left the field']);
  c.down(2000);
  c.up(2100, 80);
  c.down(4000);
  c.up(5000);
  assertEquals(c.told, []);
});

Deno.test('two taps close in time and place are a double click, and a third begins anew', () => {
  const twice = (...taps: [number, number, number?][]) => {
    const c = chart();
    for (const [at, x, held] of taps) c.tap(at, x, held);
    return c.told.filter((t) => t === 'dblclick').length;
  };
  assertEquals(twice([0, 5], [200, 9]), 1);
  assertEquals(twice([0, 5], [200, 9], [400, 9]), 1);
  // A slow finger's: each press long, the gap between them short.
  assertEquals(twice([0, 5, 200], [450, 5, 200]), 1);
  assertEquals(twice([0, 5], [500, 5]), 0);
  assertEquals(twice([0, 5], [200, 60]), 0);
});

Deno.test('a tap and then a hold is the crosshair, never a double click', () => {
  const c = chart();
  c.tap(0);
  c.down(150);
  c.up(900);
  assertEquals(c.told.includes('dblclick'), false);
});
