import { assert, assertAlmostEquals } from 'jsr:@std/assert@1';
import { FRAME_MS, glideShare } from './glide.ts';

/** How long a notch of 100 glides on a screen of `hz`, ms, as the chart takes it: the last pixel at once. */
function lasts(hz: number): number {
  let [left, ms] = [100, 0];
  while (left !== 0) {
    ms += 1000 / hz;
    left -= left < 1 ? left : left * glideShare(1000 / hz);
  }
  return ms;
}

Deno.test('a notch glides as long on a fast screen as on a 60 Hz one', () => {
  assertAlmostEquals(glideShare(FRAME_MS), 0.35);
  const half = glideShare(FRAME_MS / 2);
  assertAlmostEquals(half + (1 - half) * half, 0.35, 1e-12, 'two frames at 120 Hz take what one at 60 does');
  // It ends on a frame, so within one of the slower screen's.
  for (const hz of [30, 75, 90, 120, 144, 165, 240]) assert(Math.abs(lasts(hz) - lasts(60)) < Math.max(1000 / hz, FRAME_MS) + 0.001, `${hz} Hz: ${lasts(hz)} ms against ${lasts(60)}`);
});

Deno.test('a late frame catches up and never goes past the notch', () => {
  for (const ms of [0, 50, 400, 60_000]) assert(glideShare(ms) >= 0 && glideShare(ms) <= 1);
  assert(glideShare(50) > glideShare(FRAME_MS));
});
