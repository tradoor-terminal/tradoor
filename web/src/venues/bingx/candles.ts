/**
 * BingX: spot and perpetuals. Its REST answers no page, so candles come through
 * the server's relay; every socket frame is gzipped.
 *
 * Here: its chart sockets (`CANDLES`) and candle pages (`rows`).
 */
import { num, relay, type Json, type Protocol, type Row, type Rows } from '../kit';
import { bar, inRange, byTime, wait } from '../kit-bars';
import { inOrder } from '../kit-frames';

/** BingX spot's socket names for a bar length; its perpetuals use the chart's own. Spot's days start at 16:00 UTC, so it is not asked for those. */
const BINGX_SPOT_NAMES: Record<string, string> = { '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '60min', '2h': '2hour', '4h': '4hour' };

/**
 * BingX: gzip frames on both sockets. Its perpetuals say `Ping` as text and close a
 * socket that sends no `Pong` for half a minute, and one sent unasked every fifteen
 * seconds is taken; its spot pings with JSON and wants the same ping back as a pong.
 */
function candleSocket(urls: string[], spot: boolean): Protocol {
  return {
    urls,
    quiet: true,
    topic: (spec) => (spec.kind === 'kline' ? `${spec.symbol}@kline_${spot ? (BINGX_SPOT_NAMES[spec.interval] ?? spec.interval) : spec.interval}` : ''),
    frames: (op, topics) => topics.map((t) => ({ id: t, reqType: op === 'subscribe' ? 'sub' : 'unsub', dataType: t })),
    reply: (m) => (m.ping ? { pong: m.ping, time: m.time } : null),
    inflate: inOrder(),
    read(m, emit) {
      const topic = m.dataType;
      if (typeof topic !== 'string' || !topic.includes('@kline_')) return;
      // Spot sends a bar as `K` with its start as `t`; a perpetual a list, the start as `T`.
      const data = m.data as Json | Json[] | undefined;
      for (const k of spot ? [(data as Json | undefined)?.K as Json | undefined] : Array.isArray(data) ? data : []) {
        if (k) emit(topic, bar(num(spot ? k.t : k.T), k.o, k.h, k.l, k.c, num(k.v)));
      }
    },
    ...(spot ? {} : { heartbeat: 'Pong' }),
  };
}

/** Chart sockets, by name. */
export const CANDLES: Record<string, () => Protocol> = {
  'bingx-spot': () => candleSocket(['wss://open-api-ws.bingx.com/market', ...relay('bingx-spot')], true),
  'bingx-perp': () => candleSocket(['wss://open-api-swap.bingx.com/swap-market', ...relay('bingx-perp')], false),
};

/**
 * An answer from BingX, asked again while it says "try again later" (100410,
 * inside a 200 with no rows): a dozen pages asked together draw it, and read
 * as no bars, the chart took it for the start of the market and stopped.
 */
async function ask(getJson: (url: string) => Promise<unknown>, url: string): Promise<Json> {
  for (let attempt = 0; ; attempt += 1) {
    const body = (await getJson(url)) as Json;
    if (body.code !== 100410 || attempt >= 4) return body;
    await wait(500 * 2 ** attempt);
  }
}

/** Up to `limit` perpetual bars to `end`, oldest first. */
async function perpPage(native: string, interval: string, ms: number, end: number, limit: number, getJson: (url: string) => Promise<unknown>): Promise<Row[]> {
  // `limit` bars up to the end, newest first. Through the relay: BingX answers no page. An end
  // within a bar is taken as the next one's open, and the page came without its first.
  const step = Math.min(ms, 864e5);
  const body = await ask(getJson, `https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=${native}&interval=${interval}&limit=${limit}&endTime=${end - (end % step)}`);
  if (!Array.isArray(body.data)) throw new Error(String(body.msg || 'BingX refused the candle request'));
  return (body.data as Json[]).map((k): Row => [num(k.time), num(k.open), num(k.high), num(k.low), num(k.close), num(k.volume)]).sort((a, b) => a[0]! - b[0]!);
}

/**
 * Each perpetual length is kept for a while of its own: 3m and 5m 45 days,
 * 15m a hundred, 1m a year, 30m since March 2025, 1h since April 2024, 2h and
 * longer since the listing (2026-12-11). Past their own, these are built from
 * minutes, which reach further.
 */
const FROM_MINUTES = new Set(['3m', '5m', '15m']);

/** Minutes in `[from, to]` folded into bars of `ms`. */
async function fromMinutes(native: string, from: number, to: number, ms: number, getJson: (url: string) => Promise<unknown>): Promise<Row[]> {
  const minutes: Row[] = [];
  for (let end = to; end >= from; ) {
    const page = await perpPage(native, '1m', 60_000, end, 1440, getJson);
    if (page.length === 0) break;
    minutes.unshift(...page.filter((r) => r[0]! >= from && r[0]! <= to));
    end = page[0]![0]! - 1;
  }
  const bars: Row[] = [];
  for (const [t, o, h, l, c, v] of minutes) {
    const open = Math.floor(t! / ms) * ms;
    const last = bars[bars.length - 1];
    if (last && last[0] === open) {
      last[2] = Math.max(last[2]!, h!);
      last[3] = Math.min(last[3]!, l!);
      last[4] = c!;
      last[5] = last[5]! + v!;
    } else {
      bars.push([open, o!, h!, l!, c!, v!]);
    }
  }
  return bars;
}

/** Candle rows, oldest first, in coins (see kit's `Rows`). */
export const rows: Rows = async (venue, native, interval, range, limit, getJson, ms) => {
  const end = range.end ?? Date.now();
  switch (venue) {
    case 'bingx-perp': {
      // Asked to now, it answers two fewer than asked, and a short page reads as the
      // start of the market: the chart stopped at its first screen (2026-12-11).
      const own = (await perpPage(native, interval, ms, end, Math.min(limit + 2, 1440), getJson)).slice(-limit);
      // Short of the range: the length's own bars stop here, or the market starts.
      const from = Math.max(range.start ?? 0, end - limit * ms);
      const before = own.length > 0 ? own[0]![0]! - 1 : end;
      if (!FROM_MINUTES.has(interval) || own.length >= limit - 1 || before < from + ms) return inRange(own, range);
      const built = await fromMinutes(native, Math.floor(from / ms) * ms, before, ms, getJson);
      return inRange([...built.filter((r) => r[0]! < (own[0]?.[0] ?? Infinity)), ...own], range);
    }
    case 'bingx-spot':
      return byTime(range, limit, ms, async (from, to) => {
        // `[time, open, high, low, close, coins, close time, quote volume]`, newest first. Its
        // minute bars are kept a week: an older page answers with a message and no rows.
        const body = await ask(getJson, `https://open-api.bingx.com/openApi/spot/v2/market/kline?symbol=${native}&interval=${interval}&startTime=${from}&endTime=${to}&limit=${limit}`);
        if (!Array.isArray(body.data)) return [];
        return inRange((body.data as unknown[][]).map((r): Row => [num(r[0]), num(r[1]), num(r[2]), num(r[3]), num(r[4]), num(r[5])]).sort((a, b) => a[0]! - b[0]!), { start: from, end: to });
      });
    default:
      throw new Error(`no candle loader for ${venue}`);
  }
};
