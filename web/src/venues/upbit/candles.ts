/**
 * Upbit: spot, in won, bitcoin and USDT, named quote first (`KRW-BTC`).
 *
 * Here: its chart socket (`CANDLES`) and candle pages (`rows`), which Bithumb
 * shares (`upbitRows`).
 */
import { DAY_MS, num, relay, iso, type Ask, type Json, type Protocol, type Row, type Rows } from '../kit';
import { bar, inRange, spaced } from '../kit-bars';
import { upbitAsk, upbitSocket } from './socket';

/**
 * Two hundred bars at most, newest first, ending before `to`. Upbit reads `to`
 * as UTC when it says so; Bithumb refuses the zone and reads Korean time.
 */
export async function upbitRows(host: string, korean: boolean, native: string, name: string, range: { start?: number; end?: number }, limit: number, getJson: Ask): Promise<Row[]> {
  const before = (range.end ?? Date.now()) + 1000;
  const to = korean ? iso(before + 9 * 3_600_000).slice(0, 19) : iso(before).slice(0, 19) + 'Z';
  await spaced(host, 120);
  const body = (await getJson(`https://${host}/v1/candles/${name}?market=${native}&count=${Math.min(limit, 200)}&to=${encodeURIComponent(to)}`)) as Json[];
  if (!Array.isArray(body)) throw new Error('the exchange refused the candle request');
  const list = body.map((k): Row => [Date.parse(`${k.candle_date_time_utc}Z`), num(k.opening_price), num(k.high_price), num(k.low_price), num(k.trade_price), num(k.candle_acc_trade_volume)]);
  return inRange(list.reverse(), range);
}

/** Upbit's and Bithumb's names for a bar length (the lengths they lack are in engine/intervals). */
export const KRW_NAMES: Record<string, string> = { '1m': 'minutes/1', '5m': 'minutes/5', '15m': 'minutes/15', '30m': 'minutes/30', '1h': 'minutes/60', '4h': 'minutes/240', '1d': 'days' };

/** Candle rows, oldest first, in coins (see kit's `Rows`). */
export const rows: Rows = (venue, native, interval, range, limit, getJson) => upbitRows('api.upbit.com', false, native, KRW_NAMES[interval] ?? 'days', range, limit, getJson);

/** What Upbit streams a bar length as: a day has no candles of its own there, but the ticker tells the day so far. */
const STREAMS: Record<string, string> = { '1m': 'candle.1m', '5m': 'candle.5m', '15m': 'candle.15m', '30m': 'candle.30m', '1h': 'candle.60m', '4h': 'candle.240m', '1d': 'ticker' };

/**
 * Upbit's charts, bars and all from the one socket: over REST it answers a
 * page once in ten seconds, however many charts are open. Trades move a bar
 * between its candles; the ticker comes with every trade as it is.
 */
export function upbitCharts(urls: string[]): Protocol {
  const { read, heartbeat, inflate } = upbitSocket(urls);
  const charts = new Set<string>();
  return {
    urls,
    quiet: true,
    // Read each time a socket opens, which follows nothing yet.
    get open() {
      charts.clear();
      return undefined;
    },
    topic: (spec) => (spec.kind === 'kline' && STREAMS[spec.interval] ? `${spec.symbol}|${spec.interval}` : ''),
    frames(op, topics) {
      for (const topic of topics) op === 'subscribe' ? charts.add(topic) : charts.delete(topic);
      const markets: Record<string, string[]> = {};
      for (const topic of charts) {
        const [symbol, interval] = topic.split('|') as [string, string];
        const type = STREAMS[interval]!;
        for (const t of type === 'ticker' ? [type] : ['trade', type]) if (!(markets[t] ??= []).includes(symbol)) markets[t].push(symbol);
      }
      return upbitAsk(markets);
    },
    read(m, emit) {
      for (const f of read(m)?.fills ?? []) for (const topic of charts) if (topic.startsWith(`${m.cd}|`) && !topic.endsWith('|1d')) emit(topic, { kind: 'trade', time: f.time, price: f.price, qty: f.qty, lastTradeId: 1 });
      const interval = Object.keys(STREAMS).find((i) => STREAMS[i] === m.ty);
      if (!interval) return;
      const day = Math.floor(num(m.ttms) / DAY_MS) * DAY_MS;
      // A market nobody traded today tells its last day, without that day's volume.
      if (interval === '1d' && num(m.tms) >= day + DAY_MS) return;
      emit(`${m.cd}|${interval}`, bar(interval === '1d' ? day : Date.parse(`${m.cdttmu}Z`), m.op, m.hp, m.lp, m.tp, num(interval === '1d' ? m.atv : m.catv)));
    },
    heartbeat,
    inflate,
  };
}

/** Chart sockets, by name. */
export const CANDLES: Record<string, () => Protocol> = {
  'upbit-spot': () => upbitCharts(['wss://api.upbit.com/websocket/v1', ...relay('upbit-spot')]),
};
