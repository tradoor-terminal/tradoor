import { assert, assertAlmostEquals, assertEquals } from 'jsr:@std/assert';
import { beyond, DAY, dateMarks, detailFor, dragged, firstFrom, followed, gripAt, HEIGHT, heightOf, heights, HOUR, leastFor, MIN_WINDOW, opensAt, readAll, readFor, spanWord, timeAt, timeframeFor, viewAt, windowBox, withDetail, xOf, zoomed } from './minimap.ts';

const whole = { from: 0, to: 2_600 * DAY };
const span = (a: number, b: number) => ({ from: a * DAY, to: b * DAY });

Deno.test('a view stands about a time and never leaves the history', () => {
  assertEquals(viewAt(whole, 365 * DAY, 1_000 * DAY), span(817.5, 1_182.5));
  assertEquals(viewAt(whole, 365 * DAY, 10 * DAY), span(0, 365));
  assertEquals(viewAt(whole, 365 * DAY, 2_599 * DAY), span(2_235, 2_600));
  assertEquals(viewAt(whole, Number.POSITIVE_INFINITY, DAY), whole);
  // A coin listed last week is shown whole, whatever is asked.
  assertEquals(viewAt(span(0, 6), 30 * DAY, DAY), span(0, 6));
});

Deno.test('a zoom holds the time under the pointer', () => {
  const view = zoomed(whole, whole, 1_300 * DAY, 2);
  assertEquals(view, span(650, 1_950));
  assertAlmostEquals(xOf(view, 1_000, 1_300 * DAY), xOf(whole, 1_000, 1_300 * DAY));
  assertEquals(zoomed(whole, view, 1_300 * DAY, 0.1), whole);
  const closest = zoomed(whole, view, 1_300 * DAY, 1e6);
  assertEquals(Math.round(closest.to - closest.from), HOUR);
  // No closer than its chart's window needs, and never wider for being zoomed in.
  const held = zoomed(whole, view, 1_300 * DAY, 1e6, 3 * DAY);
  assertEquals(Math.round((held.to - held.from) / HOUR), 72);
  assertEquals(zoomed(whole, span(10, 11), 10.5 * DAY, 2, 3 * DAY), span(10, 11));
});

Deno.test('the view follows the chart only once its window leaves it', () => {
  const view = span(1_000, 1_100);
  assert(followed(whole, view, span(1_050, 1_051)) === view);
  assertEquals(followed(whole, view, span(1_200, 1_201)), span(1_150.5, 1_250.5));
  // At the newest bars the strip is already at its end.
  const last = span(2_500, 2_600);
  assert(followed(whole, last, span(2_599.8, 2_600)) === last);
  // What a minute chart goes back to moves on with the hours: a view at its start moves with it.
  assertEquals(followed(span(100, 238), span(99, 129), span(110, 111)), span(100, 130));
});

Deno.test('a chart scrolled on past where a press takes it has its window in the middle again, and loses nothing coming forward', () => {
  const usual = span(1_862, 2_000);
  // Before that, and at the very end of it by an hour or so, nothing changes but to show the window.
  assertEquals(beyond(usual, 0, 1_900 * DAY, span(1_950, 1_951)), usual);
  assertEquals(beyond(usual, 0, 1_861.9 * DAY, span(1_861.9, 1_862.9)), span(1_861.9, 2_000));
  // Past it: half the strip more to stand in, so its window comes to the middle of one as long.
  const at = span(1_840, 1_841);
  const room = beyond(usual, 0, at.from, at);
  assertEquals(room, span(1_840 - 69, 2_000));
  const view = followed(room, usual, at);
  assertEquals(view, span(1_840.5 - 69, 1_840.5 + 69));
  // Forward again by ten days, and by thirty: the same strip.
  for (const on of [10, 30]) assert(followed(beyond(usual, 0, at.from, span(1_840 + on, 1_841 + on)), view, span(1_840 + on, 1_841 + on)) === view);
  // No older than the market, but for a window that hangs over its first day.
  assertEquals(beyond(usual, 1_800 * DAY, at.from, at).from, 1_800 * DAY);
  assertEquals(beyond(usual, 1_862 * DAY, 1_855 * DAY, span(1_870, 1_871)), usual);
  assertEquals(beyond(usual, 1_862 * DAY, 1_861.8 * DAY, span(1_861.8, 1_862.8)).from, 1_861.8 * DAY);
  // Scrolled out to its widest it stays as long as ever, and slides instead.
  const widest = zoomed(room, view, 1_840 * DAY, 0.01, DAY, 138 * DAY);
  assertAlmostEquals(widest.to - widest.from, 138 * DAY, 1);
  assertEquals(zoomed(usual, span(1_900, 1_930), 1_910 * DAY, 0.01, DAY, 138 * DAY), usual);
});

Deno.test('the strip opens on what the chart\'s timeframe is read by, not on seven years of minutes', () => {
  assertEquals([60_000, 300_000, 900_000, 3_600_000, 14_400_000].map((ms) => opensAt(ms) / DAY), [1, 5, 15, 60, 240]);
  assertEquals([opensAt(1_000), opensAt(30_000)], [HOUR, 12 * HOUR]);
  // Where a timeframe goes back less far than that, all it has.
  assertEquals(viewAt(span(2_590, 2_600), opensAt(900_000), 2_600 * DAY), span(2_590, 2_600));
});

Deno.test('a window of an hour in seven years can still be seen and held', () => {
  const box = windowBox(whole, 1_500, { from: 1_300 * DAY, to: 1_300 * DAY + 3_600_000 });
  assertAlmostEquals(box.right - box.left, MIN_WINDOW);
  assertEquals(box.handles, false);
  assertEquals(gripAt(box, (box.left + box.right) / 2), 'move');
  assertEquals(gripAt(box, box.left - 40), null);
  // And widened again, by handles that stand beside it.
  assertEquals([-11, -9, -2, 0].map((x) => gripAt(box, box.left + x)), [null, 'from', 'from', 'move']);
  assertEquals([0, 2, 9, 11].map((x) => gripAt(box, box.right + x)), ['move', 'to', 'to', null]);
  // At the newest bars it stays whole on the strip.
  assertEquals(windowBox(whole, 1_500, { from: 2_600 * DAY - 1, to: 2_600 * DAY }).right, 1_500);
});

Deno.test('a wide window is held by its edges', () => {
  const box = windowBox(whole, 1_300, span(400, 800));
  assertEquals(box, { left: 200, right: 400, handles: true });
  assertEquals([194, 206, 300, 396, 405, 420].map((x) => gripAt(box, x)), ['from', 'from', 'move', 'to', 'to', null]);
});

Deno.test('dragged whole it keeps its length, by an edge it keeps the other', () => {
  const w = span(100, 110);
  const bounds = span(50, 2_600);
  assertEquals(dragged('move', w, 5 * DAY, bounds, DAY), span(105, 115));
  assertEquals(dragged('move', w, -500 * DAY, bounds, DAY), span(50, 60));
  assertEquals(dragged('move', w, 9_000 * DAY, bounds, DAY), span(2_590, 2_600));
  assertEquals(dragged('from', w, 50 * DAY, bounds, DAY), span(109, 110));
  assertEquals(dragged('from', w, -90 * DAY, bounds, DAY), span(50, 110));
  assertEquals(dragged('to', w, -50 * DAY, bounds, DAY), span(100, 101));
});

Deno.test('a window stretched past its timeframe takes a longer one', () => {
  const list = ['1m', '5m', '15m', '1h', '4h', '1d', '1w'];
  assertEquals(timeframeFor(DAY, '1m', list), '1m');
  assertEquals(timeframeFor(180 * DAY, '1m', list), '1d');
  assertEquals(timeframeFor(30 * DAY, '1m', list), '1h');
  assertEquals(timeframeFor(2_600 * DAY, '1h', list), '1w');
  // Never a shorter one, and its own where the reader keeps no longer.
  assertEquals(timeframeFor(DAY, '1d', list), '1d');
  assertEquals(timeframeFor(180 * DAY, '1m', ['1m']), '1m');
  assertEquals(timeframeFor(10 * DAY, '1m', list, 1_400 / 0.05), '1m', 'zoomed out further by the reader, it can show it');
});

Deno.test('dates are marked as years, months or days', () => {
  const at = (from: string, to: string, most: number) => dateMarks({ from: Date.parse(from), to: Date.parse(to) }, most).map((m) => m.label);
  assertEquals(at('2019-09-08', '2026-12-24', 10), ['2020', '2021', '2022', '2023', '2024', '2025', '2026']);
  assertEquals(at('2025-11-10', '2026-12-24', 8), ['2026', 'Mar', 'May', 'Jul', 'Sep', 'Nov']);
  assertEquals(at('2026-11-24', '2026-12-24', 7), ['26', 'Dec', '6', '11', '16', '21']);
  assertEquals(at('2026-11-24', '2026-11-24', 7), []);
});

Deno.test('finer bars stand in for the days they cover', () => {
  const days = { time: Float64Array.of(0, 10, 20, 30), close: Float64Array.of(1, 2, 3, 4) };
  const fine = { time: Float64Array.of(10, 15, 20, 25), close: Float64Array.of(5, 6, 7, 8) };
  assertEquals([...withDetail(days, fine).time], [0, 10, 15, 20, 25, 30]);
  assertEquals([...withDetail(days, fine).close], [1, 5, 6, 7, 8, 4]);
  assert(withDetail(days, null) === days);
  assertEquals(firstFrom(days.time, 11), 2);
  assertEquals([4 / 24, 0.5, 1, 2, 30, 150, 365].map((n) => detailFor(span(0, n))), ['1m', '5m', '5m', '15m', '1h', '4h', null]);
});

Deno.test('prices stand by their logarithm, and by themselves at or under zero', () => {
  assertAlmostEquals(heights(100, 10_000)(1_000), 0.5);
  assertAlmostEquals(heights(-1, 1)(0), 0.5);
  assertEquals(heights(5, 5)(5), 0.5);
  assertAlmostEquals(timeAt(whole, 1_000, xOf(whole, 1_000, 5 * DAY)), 5 * DAY);
});

Deno.test('a strip dragged stays between its least and its most, and one kept as no number is the usual height', () => {
  assertEquals([heightOf(60.4), heightOf(-300), heightOf(9999)], [60, 28, 200]);
  assertEquals(heightOf(Number('x')), HEIGHT);
});

Deno.test('a length is said as its step, else in the unit that suits it', () => {
  assertEquals([4 * HOUR, 12 * HOUR, DAY, 3 * DAY, 7 * DAY, 30 * DAY, 365 * DAY].map(spanWord), ['4H', '12H', '1D', '3D', '1W', '1M', '1Y']);
  assertEquals([6 * HOUR, 36 * HOUR, 10 * DAY, 138 * DAY, 730 * DAY].map(spanWord), ['6H', '36H', '10D', '5M', '2Y']);
});

Deno.test('the strip shows more than its chart does', () => {
  assertEquals(leastFor({ from: 0, to: 10 * HOUR }), 11 * HOUR);
  assertEquals(leastFor({ from: 0, to: 60_000 }), HOUR);
});

Deno.test('a short day is marked by the hour, in the reader’s own zone', () => {
  const at = (from: string, to: string, most: number, offset = 0) => dateMarks({ from: Date.parse(from), to: Date.parse(to) }, most, offset).map((m) => `${m.label}@${new Date(m.time).toISOString().slice(11, 16)}`);
  assertEquals(at('2026-12-24T01:30Z', '2026-12-24T05:30Z', 6), ['02:00@02:00', '03:00@03:00', '04:00@04:00', '05:00@05:00']);
  assertEquals(at('2026-12-23T06:00Z', '2026-12-24T06:00Z', 4, 8 * HOUR), ['18:00@10:00', '24@16:00', '06:00@22:00', '12:00@04:00']);
});

Deno.test('a short view is read with room either side, and no further than now', () => {
  assertEquals(readFor(span(10, 11), 100 * DAY), span(9.5, 11.5));
  assertEquals(readFor(span(10, 11), 11.2 * DAY), span(9.5, 11.2));
  assertEquals(readFor(span(10, 40), 100 * DAY), span(10, 40));
});

Deno.test('bars an exchange sends a few at a time are asked for until the stretch is whole', async () => {
  const MIN = 60_000;
  const held = Array.from({ length: 700 }, (_, i) => i * MIN);
  for (const newest of [true, false]) {
    let asked = 0;
    const line = await readAll(
      ({ from, to }) => {
        asked++;
        const time = held.filter((t) => t >= from && t < to);
        const page = Float64Array.from(newest ? time.slice(-300) : time.slice(0, 300));
        return Promise.resolve({ time: page, close: page.map((t) => t / MIN) });
      },
      { from: 0, to: 700 * MIN },
      MIN,
    );
    assertEquals([asked, line!.time.length], [3, 700]);
    assertEquals([...line!.close], held.map((t) => t / MIN));
  }
  // Nothing before it was listed, and none at all.
  let asked = 0;
  assertEquals(await readAll(() => (asked++, Promise.resolve(null)), { from: 0, to: DAY }, MIN), null);
  assertEquals(asked, 1);
});
