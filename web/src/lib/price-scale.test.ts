/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { scaleAs, scaleFlags, scaleOf, SCALES } from './price-scale.ts';

Deno.test('a scale is one of four, whichever was picked last', () => {
  let panel: Parameters<typeof scaleFlags>[0] = { log: false };
  for (const { id } of [...SCALES, ...SCALES.toReversed()]) {
    panel = { ...panel, ...scaleAs(id) };
    assertEquals(scaleOf(panel), id);
  }
});

Deno.test('the engine is told of the scale in its own bits', () => {
  // As `set_scale` reads them, in crates/wasm/src/lib.rs.
  assertEquals(SCALES.map((s) => scaleFlags(scaleAs(s.id))), [0, 1, 8, 16]);
  const none = { log: false };
  assertEquals([{ invert: true }, { axisLeft: true }, { barsOnly: true }, { ratioLock: true }].map((p) => scaleFlags({ ...none, ...p })), [2, 4, 32, 64]);
  assertEquals(scaleFlags({ log: false, scaleAs: 'percent', invert: true, axisLeft: true, barsOnly: true, ratioLock: true }), 2 | 4 | 8 | 32 | 64);
});
