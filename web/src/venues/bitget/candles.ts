/**
 * Bitget: spot and USDT perpetuals.
 *
 * Here: its chart sockets (`CANDLES`) and candle pages (`rows`).
 */
import { INTERVALS } from '../../engine/intervals';
import { type Venue } from '../../lib/markets';
import { num, relay, chunks, type Json, type Protocol, type Rows } from '../kit';
import { inRange } from '../kit-bars';

/** Bitget's v2 public socket carries spot and futures, told apart by `instType`. */
function candleSocket(urls: string[]): Protocol {
  const kind = (venue: Venue) => (venue === 'bitget-perp' ? 'USDT-FUTURES' : 'SPOT');
  return {
    urls,
    topic: (spec, venue) => (spec.kind === 'kline' ? `${kind(venue)}|candle${INTERVALS['bitget-perp']![spec.interval] ?? spec.interval}|${spec.symbol}` : ''),
    frames: (op, topics) =>
      chunks(topics, 20).map((batch) => ({
        op,
        args: batch.map((t) => {
          const [instType, channel, instId] = t.split('|');
          return { instType, channel, instId };
        }),
      })),
    read(m, emit) {
      const arg = m.arg as Json | undefined;
      if (!arg || !Array.isArray(m.data)) return;
      const topic = `${arg.instType}|${arg.channel}|${arg.instId}`;
      for (const r of m.data as string[][]) emit(topic, { kind: 'kline', openTime: num(r[0]), open: num(r[1]), high: num(r[2]), low: num(r[3]), close: num(r[4]), volume: num(r[5]), lastTradeId: 0, closed: false });
    },
    heartbeat: 'ping',
  };
}

/** Chart sockets, by name. */
export const CANDLES: Record<string, () => Protocol> = {
  bitget: () => candleSocket(['wss://ws.bitget.com/v2/ws/public', ...relay('bitget')]),
};

/**
 * Bitget's recent bars come 1,000 a request (`candles`), but only for its last
 * weeks: a month of minutes, ninety days of a perpetual's days. Older ones come
 * 200 at a time (`history-candles`), which at the seven requests a second it
 * takes made a chart's first screen eight round trips (2026-12-11).
 */
const RECENT_MS = 25 * 86_400_000;
const HISTORY_PAGE = 200;

/** Candle rows, oldest first, in coins (see kit's `Rows`). */
export const rows: Rows = async (venue, native, interval, range, limit, getJson, ms) => {
  const name = INTERVALS[venue as Venue]?.[interval] ?? interval;
  const end = range.end ?? Date.now();
  if (venue !== 'bitget-spot' && venue !== 'bitget-perp') throw new Error(`no candle loader for ${venue}`);
  const base = venue === 'bitget-perp' ? 'mix/market/%s?productType=usdt-futures&' : 'spot/market/%s?';
  const page = async (kind: string, to: number, count: number) => {
    const url = `https://api.bitget.com/api/v2/${base.replace('%s', kind)}symbol=${native}&granularity=${name}&limit=${count}&endTime=${to}`;
    const body = (await getJson(url)) as { code?: string; msg?: string; data?: string[][] };
    if (body.code !== '00000') throw new Error(body.msg || 'Bitget refused the candle request');
    return (body.data ?? []).map((r) => [num(r[0]), num(r[1]), num(r[2]), num(r[3]), num(r[4]), num(r[5])]).sort((a, b) => a[0]! - b[0]!);
  };
  const wanted = Math.min(limit, range.start === undefined ? limit : Math.ceil((end - range.start) / ms) + 1);
  const from = range.start ?? end - wanted * ms;
  // The recent pages hold `endTime` against a bar's open, the older ones against its close: asked
  // up to a range's last millisecond, each of those came without its last bar.
  let got: number[][] = Date.now() - end < RECENT_MS ? await page('candles', end, Math.min(wanted, 1000)) : [];
  // What the recent pages do not reach, from the older ones: the next ends where the oldest opens.
  for (let to = got.length > 0 ? got[0]![0]! : end + 1; got.length < wanted && to > from; ) {
    const ask = Math.min(HISTORY_PAGE, wanted - got.length + 1);
    const older = (await page('history-candles', to, ask)).filter((r) => r[0]! < to);
    if (older.length === 0) break;
    got = [...older, ...got];
    to = older[0]![0]!;
    // A short page is not the start of the market: a request spans 90 days at
    // most, 90 bars of days. Only an empty one is (above).
  }
  return inRange(got, range);
};
