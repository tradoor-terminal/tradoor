/** Profile API queries are chunked to one day on initial load. Once loaded,
 * only the newest three minutes are re-read so late writes replace overlaps. */
export function profileRefreshSpans(
  windows: readonly (readonly [number, number])[],
  now: number,
  full: boolean,
  through = new Map<number, number>(),
): [number, number][] {
  const spans: [number, number][] = [];
  for (const [start, end] of windows) {
    if (full) {
      for (let from = start; from < end; from = Math.min(end, from + 86_400_000)) {
        spans.push([from, Math.min(end, from + 86_400_000)]);
      }
    } else {
      const to = Math.min(end, now);
      const prior = through.get(start);
      if (prior !== undefined && to <= prior) continue;
      const from = Math.max(start, (prior ?? now) - 180_000);
      if (from < to) spans.push([from, to]);
    }
  }
  return spans;
}
