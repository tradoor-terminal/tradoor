/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { profileRefreshSpans } from './profile-refresh.ts';

Deno.test('initial profile refresh fetches the complete windows in API-sized pieces', () => {
  assertEquals(profileRefreshSpans([[0, 172_800_000]], 172_800_000, true), [[0, 86_400_000], [86_400_000, 172_800_000]]);
});

Deno.test('reconciliation re-reads the recent overlap inside each active window', () => {
  assertEquals(
    profileRefreshSpans([[4_500_000, 5_000_000], [6_000_000, 9_000_000]], 8_000_000, false, new Map([[4_500_000, 4_950_000], [6_000_000, 7_950_000]])),
    [[4_770_000, 5_000_000], [7_770_000, 8_000_000]],
  );
});

Deno.test('a closed historical window is not fetched again during live reconciliation', () => {
  assertEquals(profileRefreshSpans([[0, 1_000_000]], 8_000_000, false, new Map([[0, 1_000_000]])), []);
});
