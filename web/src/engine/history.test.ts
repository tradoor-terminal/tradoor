/// <reference lib="deno.ns" />
/**
 * A series held from before — by a chart once shown, a call, a row looked
 * at — and asked for again. The exchange is faked; nothing here touches a
 * network.
 *
 * Run with `deno task test`; tsc skips this file (see tsconfig exclude).
 */
import { assertEquals } from 'jsr:@std/assert@1';
import { concatCols, emptyCols, getJson, openSeries, sameCols, Series, unfolded, type Cols } from './history.ts';
import { fold_candles, initSync } from '../wasm/pkg/tradoor_wasm.js';
import { parseMarket } from '../lib/markets.ts';
import { isBlocked, reached } from './reach.ts';

const MINUTE = 60_000;

/**
 * Binance's perpetual klines of a minute up to `until`, the forming one included,
 * as its REST answers; and as the server's relay does. `direct` answers a request
 * straight from the page with a status in place of the bars, as a banned address gets.
 */
function fakeBinance(until: () => number, direct?: { status: number; asked: number }, relayed = { asked: 0 }): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    let href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (href.startsWith('/api/relay/rest?')) {
      relayed.asked += 1;
      href = new URLSearchParams(href.slice(href.indexOf('?'))).get('url')!;
    } else if (direct) {
      direct.asked += 1;
      return Promise.resolve(new Response('{"code":-1003}', { status: direct.status }));
    }
    const url = new URL(href);
    const limit = Number(url.searchParams.get('limit'));
    const end = Math.min(Number(url.searchParams.get('endTime') ?? until()), until());
    const start = Number(url.searchParams.get('startTime') ?? (Math.floor(end / MINUTE) - limit + 1) * MINUTE);
    const rows: unknown[][] = [];
    for (let t = Math.ceil(start / MINUTE) * MINUTE; t <= end && rows.length < limit; t += MINUTE) rows.push([t, '1', '2', '0.5', '1.5', '10']);
    // The newest `limit` of them, as Binance answers an end time.
    return Promise.resolve(new Response(JSON.stringify(url.searchParams.has('startTime') ? rows : rows.slice(-limit)), { status: 200 }));
  }) as typeof fetch;
  return () => void (globalThis.fetch = real);
}

Deno.test('a series asked for again takes in the bars that closed since it was loaded', async () => {
  const now = Date.now();
  // Loaded when the exchange had nothing past five minutes ago.
  let until = now - 5 * MINUTE;
  const restore = fakeBinance(() => until);
  try {
    const series = new Series('binance-perp:BTCUSDT|1m', parseMarket('binance-perp:BTCUSDT')!, '1m', 'exchange', []);
    await series.ensure(20);
    const held = series.cols.time[series.cols.time.length - 1]!;
    assertEquals(held < now - 5 * MINUTE, true, 'the first load ends five minutes back');
    // Now, asked for again by the next chart to show it.
    until = now;
    await series.ensure(20);
    const newest = series.cols.time[series.cols.time.length - 1]!;
    // The last closed minute: the one before the minute forming now.
    assertEquals(newest, Math.floor(now / MINUTE) * MINUTE - MINUTE, 'the bars closed since are in');
  } finally {
    restore();
  }
});

/** The bars of `cols` whose next one is not the minute after. */
const breaks = (time: Float64Array): number => time.reduce((n, t, i) => n + (i > 0 && t - time[i - 1]! !== MINUTE ? 1 : 0), 0);

Deno.test('bars held from long ago are not drawn beside today\'s: scrolling back reads what is between, then joins them', async () => {
  const now = Date.now();
  // Held to twenty days ago, as where the server's files stopped: further back than a refresh's pages reach.
  let until = now - 20 * 24 * 60 * MINUTE;
  const restore = fakeBinance(() => until);
  try {
    const series = new Series('binance-perp:BTCUSDT|1m|hole', parseMarket('binance-perp:BTCUSDT')!, '1m', 'exchange', []);
    await series.ensure(20);
    const oldest = series.cols.time[0]!;
    // A market held back to its listing has read all there is, until a hole opens.
    series.exhausted = true;
    until = now;
    await series.ensure(20);
    const newest = Math.floor(now / MINUTE) * MINUTE - MINUTE;
    assertEquals(series.cols.time[series.cols.time.length - 1], newest, 'the chart is current');
    assertEquals(breaks(series.cols.time), 0, 'with no jump over the days not read');
    assertEquals(series.cols.time[0]! > oldest + 24 * 60 * MINUTE, true, 'the bars from before them wait');
    for (let i = 0; i < 5 && series.cols.time[0]! > oldest; i += 1) assertEquals(await series.older(), true);
    // Whole pages are read, so the last of them may reach past the first bar held.
    assertEquals(series.cols.time[0]! <= oldest, true, 'joined once the days between are in');
    assertEquals(breaks(series.cols.time), 0, 'every minute from the first held to now');
  } finally {
    restore();
  }
});

Deno.test('bars brought again unchanged are known as the same, and one changed figure is not', () => {
  const cols = (close: number[]) => ({ time: Float64Array.from(close.map((_, i) => i * 60_000)), open: Float64Array.from(close), high: Float64Array.from(close), low: Float64Array.from(close), close: Float64Array.from(close), volume: Float64Array.from(close.map(() => 1)), buy: Float64Array.from(close.map(() => -1)) });
  assertEquals(sameCols(cols([1, 2, 3]), cols([1, 2, 3])), true);
  assertEquals(sameCols(cols([1, 2, 3]), cols([1, 2, 4])), false, 'the last close');
  assertEquals(sameCols(cols([1, 2, 3]), cols([1, 2])), false, 'a bar more');
  assertEquals(sameCols(cols([9, 2, 3]), cols([1, 2, 3])), false, 'an older bar put right');
  assertEquals(sameCols(emptyCols(), concatCols([emptyCols()])), true);
});

Deno.test('a 429 from an exchange but Binance is waited out and asked again straight, not sent through the server', async () => {
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    asked.push(href.startsWith('/api/relay') ? 'relay' : 'direct');
    return Promise.resolve(asked.length === 1 ? new Response('{"code":"50011"}', { status: 429 }) : new Response('{"data":[]}', { status: 200 }));
  }) as typeof fetch;
  try {
    assertEquals(await getJson('https://www.okx.com/api/v5/market/history-candles?instId=ETH-USDT-SWAP'), { data: [] });
    assertEquals(asked, ['direct', 'direct']);
    assertEquals(isBlocked('www.okx.com'), false, 'the network reaches OKX: later calls go straight too');
  } finally {
    globalThis.fetch = real;
  }
});

Deno.test('an address banned or counted out by the exchange gets its bars through the server', async () => {
  for (const status of [418, 429]) {
    const now = Date.now();
    const direct = { status, asked: 0 };
    const relayed = { asked: 0 };
    const restore = fakeBinance(() => now, direct, relayed);
    try {
      const series = new Series(`binance-perp:BTCUSDT|1m|${status}`, parseMarket('binance-perp:BTCUSDT')!, '1m', 'exchange', []);
      await series.ensure(20);
      assertEquals(series.cols.time[series.cols.time.length - 1], Math.floor(now / MINUTE) * MINUTE - MINUTE, `the bars came in past a ${status}`);
      assertEquals(direct.asked, 1, 'asked straight once');
      assertEquals(relayed.asked > 0, true, 'then through the relay');
      assertEquals(isBlocked('fapi.binance.com'), true, 'and the host goes through the relay for a while');
    } finally {
      reached('fapi.binance.com');
      restore();
    }
  }
});

Deno.test('a series the exchange first answered with no bars is asked again, not kept empty', async () => {
  const real = globalThis.fetch;
  let empty = true;
  globalThis.fetch = ((input: string | URL | Request) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // No stored files, no server: the exchange alone.
    if (href.startsWith('/')) return Promise.resolve(new Response('', { status: 404 }));
    const now = Math.floor(Date.now() / MINUTE) * MINUTE;
    const rows = empty ? [] : Array.from({ length: 30 }, (_, i) => [now - (29 - i) * MINUTE, '1', '2', '0.5', '1.5', '10']);
    return Promise.resolve(new Response(JSON.stringify(rows), { status: 200 }));
  }) as typeof fetch;
  try {
    const first = await openSeries('binance-perp:ETHUSDT', '1m', '1m');
    await first.ensure(20);
    assertEquals([first.cols.time.length, first.exhausted], [0, true], 'nothing came');
    empty = false;
    const again = await openSeries('binance-perp:ETHUSDT', '1m', '1m');
    await again.ensure(20);
    assertEquals(again.cols.time.length >= 20, true, 'the chart refreshed has its bars');
  } finally {
    globalThis.fetch = real;
  }
});

Deno.test('bars of the chart\'s own length pass as the engine would fold them, to the last figure; others are left to it', async () => {
  initSync({ module: await Deno.readFile(new URL('../wasm/pkg/tradoor_wasm_bg.wasm', import.meta.url)) });
  const lengths = { '1m': 1, '3m': 3, '5m': 5, '15m': 15, '30m': 30, '45m': 45, '1h': 60, '4h': 240, '8h': 480, '1d': 1_440 };
  const start = Date.UTC(2026, 1, 27);
  let seed = 7;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  // Two days' worth and a gap in them, some whose buyers the exchange does not say.
  const bars = (step: number, n: number): Cols => {
    const c = emptyCols();
    const time = Array.from({ length: n }, (_, i) => start + (i + (i > n / 2 ? 7 : 0)) * step * MINUTE);
    const of = (f: () => number) => Float64Array.from(time, f);
    return { ...c, time: Float64Array.from(time), open: of(random), high: of(() => 2 + random()), low: of(() => -random()), close: of(random), volume: of(() => random() * 1e6), buy: of(() => (random() < 0.2 ? -1 : random())) };
  };
  const folded = (tf: string, c: Cols, now: number) => fold_candles(tf, c.time, c.open, c.high, c.low, c.close, c.volume, c.buy, now) as unknown as Cols;
  for (const [tf, minutes] of Object.entries(lengths)) {
    const c = bars(minutes, 300);
    const last = c.time.at(-1)!;
    // The last one closed long ago, closing now, a moment from closing; and the last two forming.
    for (const now of [last + 1e9, last + minutes * MINUTE, last + minutes * MINUTE - 1, last - 1]) {
      const got = unfolded(c, minutes * MINUTE, now);
      assertEquals(got && sameCols(got, folded(tf, c, now)), true, `${tf} at ${now - last}`);
    }
    // Of shorter bars, or ones that do not open on its multiples, it makes others.
    if (minutes > 1) assertEquals(unfolded(bars(1, 300), minutes * MINUTE, last + 1e9), null, `${tf} of minutes`);
    assertEquals(unfolded({ ...c, time: c.time.map((t) => t + 1_000) }, minutes * MINUTE, last + 1e9), null, `${tf} a second late`);
  }
  const twice = bars(1, 3);
  twice.time[1] = twice.time[0]!;
  assertEquals(unfolded(twice, MINUTE, start + 1e9), null, 'one minute told of twice');
  assertEquals(unfolded(bars(7, 300), 7 * MINUTE, start + 1e12), null, 'seven minutes, which start anew each day');
  assertEquals(unfolded(bars(1 / 60, 300), 1_000, start + 1e12), null, 'seconds');
  assertEquals(unfolded(emptyCols(), MINUTE, start)?.time.length, 0);
});

Deno.test('a stretch far back is read apart from the bars held, page beside page, with none missing and none twice', async () => {
  const now = Math.floor(Date.now() / MINUTE) * MINUTE;
  const relayed = { asked: 0 };
  const restore = fakeBinance(() => now, undefined, relayed);
  try {
    const series = new Series('binance-perp:BTCUSDT|1m|between', parseMarket('binance-perp:BTCUSDT')!, '1m', 'exchange', []);
    await series.ensure(20);
    const held = series.cols;
    const from = now - 400 * 24 * 60 * MINUTE;
    const got = await series.between(from, from + 4_000 * MINUTE);
    assertEquals([got.time[0], got.time.length, breaks(got.time)], [from, 4_000, 0]);
    assertEquals(series.cols, held, 'what the chart holds up to now is as it was');
    assertEquals([series.first, series.most >= 4_000], [0, true]);
  } finally {
    restore();
  }
});

Deno.test('nor at an exchange that sends the newest bars closed by the end asked for, whatever the start', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const q = new URL(String(input)).searchParams;
    const newest = Math.floor(Number(q.get('endTime')) / MINUTE) * MINUTE - MINUTE;
    const rows = Array.from({ length: Number(q.get('limit')) }, (_, i) => [newest - i * MINUTE, '1', '2', '0.5', '1.5', '10']).reverse();
    return Promise.resolve(new Response(JSON.stringify(rows), { status: 200 }));
  }) as typeof fetch;
  try {
    const series = new Series('binance-perp:BTCUSDT|1m|closed', parseMarket('binance-perp:BTCUSDT')!, '1m', 'exchange', []);
    const from = Math.floor(Date.now() / MINUTE) * MINUTE - 300 * 24 * 60 * MINUTE;
    const parts = [await series.between(from, from + 4_000 * MINUTE), await series.between(from + 4_000 * MINUTE, from + 5_000 * MINUTE)];
    const { time } = concatCols(parts);
    assertEquals([time[0], time.length, breaks(time)], [from, 5_000, 0]);
  } finally {
    globalThis.fetch = real;
  }
});
