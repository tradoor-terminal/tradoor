/// <reference lib="deno.ns" />
/**
 * A chart taken far back by its minimap, scrolled on from there and brought
 * home: a pretend chart and a pretend exchange, no worker and no drawing.
 */
import { assert, assertEquals } from 'jsr:@std/assert@1';
import type { CandleSeries, Cols } from './history.ts';
import type { MiniSlot } from './mini.ts';
import type { MiniView } from './protocol.ts';

(globalThis as unknown as { self: unknown }).self = globalThis;
const { mini } = await import('./mini.ts');

const MINUTE = 60_000;
const DAY = 86_400_000;
const NOW = Math.floor(Date.now() / MINUTE) * MINUTE;
const floor = (t: number) => Math.floor(t / MINUTE) * MINUTE;
const minutes = (from: number, to: number): Cols => {
  const n = Math.max(0, Math.ceil((to - from) / MINUTE));
  const time = Float64Array.from({ length: n }, (_, i) => Math.ceil(from / MINUTE) * MINUTE + i * MINUTE);
  const c = new Float64Array(n);
  return { time, open: c, high: c, low: c, close: c, volume: c, buy: c };
};

/** Minutes from `listed` on; `wait` is how long an answer takes, `fails` that none comes. */
function market(listed: number, opts: { archive?: boolean; pages?: number } = {}) {
  const asked: [number, number][] = [];
  const state = { wait: 0, fails: false, asked };
  const series: { -readonly [K in keyof CandleSeries]: CandleSeries[K] } = {
    interval: '1m',
    source: opts.archive === false ? 'exchange' : 'archive',
    cols: minutes(NOW - 3_000 * MINUTE, NOW),
    exhausted: false,
    first: opts.archive === false ? 0 : listed,
    most: opts.archive === false ? (opts.pages ?? 12) * 1_000 : Number.POSITIVE_INFINITY,
    subscribe: () => () => {},
    ensure: () => Promise.resolve(),
    older: (want = 1_000) => {
      const from = Math.max(listed, series.cols.time[0]! - want * MINUTE);
      const more = from < series.cols.time[0]!;
      series.cols = minutes(from, NOW);
      series.exhausted = from === listed;
      return Promise.resolve(more);
    },
    refreshTail: () => Promise.resolve(),
    between: async (from, to) => {
      asked.push([from, to]);
      await new Promise((r) => setTimeout(r, state.wait));
      if (state.fails) throw new Error('offline');
      return minutes(Math.max(from, listed), Math.min(to, NOW));
    },
  };
  return { series, state };
}

/** A chart `width` pixels wide at one pixel a bar, whose place is counted from its newest bar as the engine's is. */
function chart(series: CandleSeries, width = 1_000) {
  let time = series.cols.time;
  let room = 0;
  let refolds = 0;
  const last = () => time.at(-1)!;
  const edge = () => last() + room * MINUTE;
  const errors: string[] = [];
  const port = { told: [] as MiniView[], postMessage: (v: MiniView) => port.told.push(v) };
  const engine = {
    bar_time_at: () => Math.min(last(), Math.max(time[0]!, edge() - width * MINUTE)),
    edge_time: edge,
    bar_spacing: () => 1,
    right_room: () => room,
    pin_view: () => {},
    set_edge_time: (t: number) => (room = Math.max(-time.length + 3, (t - last()) / MINUTE)),
    show_span: (_: number, to: number) => (room = (to + 3 * MINUTE - last()) / MINUTE),
    set_view: () => {},
    set_auto_scale: () => {},
  };
  const slot = {
    id: 'c', engine, series, market: 'm', timeframe: '1m', gen: 1, candlesIn: true, replayAt: null, window: 3_000, far: null as CandleSeries | null, watching: false, studies: '', closed: series.cols, edge: undefined,
    size: () => ({ width }),
    stand: (far: CandleSeries | null) => {
      slot.far = far;
      slot.refold();
    },
    refold: () => {
      refolds++;
      slot.closed = (slot.far ?? slot.series).cols;
      time = slot.far ? slot.far.cols.time : slot.series.cols.time.slice(-slot.window);
    },
    readOlder: async (_: CandleSeries, ask: () => Promise<unknown>) => void (await ask().catch((e) => errors.push(String(e)))),
    afterInput: () => {},
  };
  const as = slot as unknown as MiniSlot;
  const slots = new Map([['c', as]]);
  const hear = (msg: Parameters<typeof mini.hear>[0]) => mini.hear(msg, slots, () => ({ barMs: MINUTE }), () => MINUTE, (_, t) => floor(t));
  hear({ t: 'mini', strip: 1, id: 'c', url: '', port: port as unknown as MessagePort });
  const settle = async () => {
    for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 15));
  };
  return {
    slot, port, errors, settle,
    refolds: () => refolds,
    go: (to: number) => hear({ t: 'go', id: 'c', to }),
    /** Scrolled by hand, a frame drawn after each step; answers come between them. */
    scroll: async (bars: number, steps: number) => {
      const seen = [edge()];
      for (let i = 0; i < steps; i++) {
        room += bars;
        mini.tell(as);
        await new Promise((r) => setTimeout(r, 0));
        seen.push(edge());
      }
      return seen;
    },
    edge,
    holds: () => [time[0]!, last(), time.length] as const,
    whole: () => time.every((t, i) => i === 0 || t - time[i - 1]! === MINUTE),
  };
}

Deno.test('taken years back, a chart holds the bars about the place alone, and is there at once the next time near it', async () => {
  const { series, state } = market(NOW - 2_000 * DAY);
  const c = chart(series);
  const goal = NOW - 1_500 * DAY;
  c.go(goal);
  await c.settle();
  assert(c.slot.far, 'it stands apart from today');
  assertEquals(c.edge(), goal);
  assert(c.holds()[2] < 16_000, `${c.holds()[2]} bars held, of two million`);
  assert(c.holds()[0] <= goal - 1_000 * MINUTE - 7 * DAY, 'with the week before it, for its levels');
  assertEquals(state.asked.length, 1);
  c.go(goal + 500 * MINUTE);
  assertEquals(c.edge(), goal + 500 * MINUTE, 'nothing to wait for within what it holds');
  assertEquals(state.asked.length, 1);
  const last = c.port.told.at(-1)!;
  assertEquals([last[2], last[4]], [NOW - 2_000 * DAY, true], 'and its strip knows how far back it goes');
});

Deno.test('scrolled on by hand far back, either way, it never jumps, and holds no more than it did', async () => {
  const { series } = market(NOW - 2_000 * DAY);
  const c = chart(series);
  c.go(NOW - 1_000 * DAY);
  await c.settle();
  for (const by of [300, -300]) {
    const seen = await c.scroll(by, 200);
    assert(seen.every((t, i) => i === 0 || Math.abs(t - seen[i - 1]! - by * MINUTE) < 1), 'each step as far as it was pushed');
    assert(c.whole(), 'no bar missing');
    assert(c.holds()[2] < 34_000, `${c.holds()[2]} held`);
  }
});

Deno.test('scrolled back by hand past what is worth holding up to now it stands apart, and forward again it joins today', async () => {
  const { series } = market(NOW - 2_000 * DAY);
  series.cols = minutes(NOW - 60_000 * MINUTE, NOW);
  const c = chart(series);
  c.slot.window = 60_000;
  c.slot.refold();
  const back = await c.scroll(-500, 90);
  assert(c.slot.far, '45,000 bars back');
  assert(back.every((t, i) => i === 0 || Math.abs(back[i - 1]! - t - 500 * MINUTE) < 1), 'with no jump as it does');
  const on = await c.scroll(500, 60);
  await c.settle();
  assertEquals(c.slot.far, null);
  assert(on.every((t, i) => i === 0 || Math.abs(t - on[i - 1]! - 500 * MINUTE) < 1), 'nor as it comes back');
  assertEquals(c.holds()[1], NOW - MINUTE, 'and has the newest bar');
});

Deno.test('dragged through years, it reads where the hand rests, and lands where it was let go', async () => {
  const { series, state } = market(NOW - 2_000 * DAY);
  state.wait = 40;
  const c = chart(series);
  for (let day = 1_900; day > 1_000; day -= 30) {
    c.go(NOW - day * DAY);
    await new Promise((r) => setTimeout(r, 4));
  }
  c.go(NOW - 1_000 * DAY);
  await c.settle();
  await c.settle();
  assertEquals(c.edge(), NOW - 1_000 * DAY);
  assert(state.asked.length <= 4, `${state.asked.length} reads for thirty places passed`);
});

Deno.test('dragged back to today while old bars are still coming, it is today that is shown', async () => {
  const { series, state } = market(NOW - 2_000 * DAY);
  state.wait = 60;
  const c = chart(series);
  c.go(NOW - 1_500 * DAY);
  await new Promise((r) => setTimeout(r, 10));
  c.go(NOW);
  await c.settle();
  assertEquals([c.slot.far, c.edge(), c.holds()[1]], [null, NOW, NOW - MINUTE]);

  // The same by a button of the chart's own.
  c.go(NOW - 1_500 * DAY);
  await new Promise((r) => setTimeout(r, 10));
  mini.home(c.slot as unknown as MiniSlot);
  await c.settle();
  assertEquals([c.slot.far, c.holds()[1]], [null, NOW - MINUTE]);
});

Deno.test('given another timeframe while the bars for a press are still coming, it goes there still; given another market, not', async () => {
  const goal = NOW - 1_500 * DAY;
  for (const [other, later] of [['m', 10], ['m', 40], ['n', 10]] as const) {
    const { series, state } = market(NOW - 2_000 * DAY);
    state.wait = 60;
    const c = chart(series);
    c.go(goal);
    await new Promise((r) => setTimeout(r, later));
    // Another timeframe is of the same series: a reading for the one before is not taken for its own.
    Object.assign(c.slot, { gen: 2, market: other });
    mini.loaded(c.slot as unknown as MiniSlot);
    await c.settle();
    assertEquals([!!c.slot.far, c.edge()], other === 'm' ? [true, goal] : [false, NOW - MINUTE], `${other}, ${later} ms on`);
  }
});

Deno.test('pressed far back while the bars for a nearer press are still coming, it goes far back', async () => {
  const { series } = market(NOW - 365 * DAY, { archive: false });
  const c = chart(series);
  const { older } = series;
  let pages = 0;
  series.older = async (want) => (pages++, await new Promise((r) => setTimeout(r, 20)), older(want));
  c.go(NOW - 5 * DAY);
  await new Promise((r) => setTimeout(r, 10));
  c.go(NOW - 180 * DAY);
  await c.settle();
  assertEquals([!!c.slot.far, c.edge()], [true, NOW - 180 * DAY]);
  assertEquals(pages, 1, 'and no more is read for the nearer one');
});

Deno.test('offline, the strip is told where the chart still is, and the next press asks again', async () => {
  const { series, state } = market(NOW - 2_000 * DAY);
  state.fails = true;
  const c = chart(series);
  c.go(NOW - 1_500 * DAY);
  await c.settle();
  assertEquals([c.slot.far, c.errors.length, state.asked.length], [null, 1, 1]);
  const last = c.port.told.at(-1)!;
  assertEquals([last[1], last[4]], [c.edge(), true]);
  state.fails = false;
  c.go(NOW - 1_500 * DAY);
  await c.settle();
  assertEquals(c.edge(), NOW - 1_500 * DAY);
});

Deno.test('an exchange that keeps a year of minutes: asked for two it shows the oldest at hand, and still goes back a half', async () => {
  const { series } = market(NOW - 365 * DAY, { archive: false });
  const c = chart(series);
  c.go(NOW - 730 * DAY);
  await c.settle();
  assertEquals(c.slot.far, null);
  assert(c.edge() <= NOW - 20 * DAY, 'as far as it goes a page at a time');
  assert(c.port.told.at(-1)![2] > NOW - 731 * DAY, 'and its strip begins later');
  c.go(NOW - 180 * DAY);
  await c.settle();
  assertEquals(c.edge(), NOW - 180 * DAY);
  assert(c.slot.far && c.holds()[2] <= 12_000);
  // Its first bars: a full screen of them, not three at the edge of an empty one.
  c.go(NOW - 365 * DAY + 10 * MINUTE);
  await c.settle();
  assertEquals([c.holds()[0], c.edge()], [NOW - 365 * DAY, NOW - 365 * DAY + 900 * MINUTE]);
  // As the engine asks, near its first bar.
  void mini.more(c.slot as unknown as MiniSlot, true);
  await c.settle();
  await c.scroll(-50, 1);
  assertEquals(c.port.told.at(-1)![2], NOW - 365 * DAY, 'where the strip begins from then on');
});

Deno.test('an exchange with five thousand bars and no more: the oldest of them, a full screen', async () => {
  const { series } = market(NOW - 5_000 * MINUTE, { archive: false });
  const c = chart(series);
  c.go(NOW - 300 * DAY);
  await c.settle();
  assertEquals([c.slot.far, c.holds()[0], c.edge()], [null, NOW - 5_000 * MINUTE, NOW - 4_000 * MINUTE]);
});

Deno.test('linked in time, it goes where the other is: scrolled among its bars, read for past them, and held apart far back', async () => {
  const { series, state } = market(NOW - 2_000 * DAY);
  const c = chart(series);
  const linked = (t: number) => mini.follow(c.slot as unknown as MiniSlot, t);
  assertEquals(linked(NOW - 1_000 * MINUTE), false, 'the engine scrolls it');
  assertEquals(linked(NOW - 10 * DAY), true);
  await c.settle();
  assertEquals([c.edge(), c.slot.far], [NOW - 10 * DAY, null]);
  assertEquals(linked(NOW - 900 * DAY), true);
  await c.settle();
  assertEquals([c.edge(), !!c.slot.far, state.asked.length], [NOW - 900 * DAY, true, 1]);
  assertEquals(linked(NOW), true);
  await c.settle();
  assertEquals([c.edge(), c.slot.far, c.holds()[1]], [NOW, null, NOW - MINUTE]);
});

Deno.test('while its strategy tester is open a chart has every bar up to now', async () => {
  const { series, state } = market(NOW - 2_000 * DAY);
  const c = chart(series);
  c.slot.watching = true;
  c.go(NOW - 100 * DAY);
  await c.settle();
  assertEquals([c.slot.far, state.asked.length, c.edge(), c.holds()[1]], [null, 0, NOW - 100 * DAY, NOW - MINUTE]);
});
