/**
 * Asking the exchanges for candles: each one's page size, its own loader, and
 * the way a request reaches it — straight from this browser, or through the
 * tradoor server where the browser cannot. Apart from history.ts, so a worker
 * that only fetches (the history fill) carries none of the chart's engine.
 */
import type { MarketRef, Venue } from '../lib/markets';
import { nativeOf } from '../lib/native';
import { block, isBlocked, reached } from './reach';
import { isBinance, quietUntil, throttled, throttledError } from '../lib/binance-quiet';
import type { Rows } from '../venues/kit';
import * as binance from '../venues/binance/candles';
import * as bybit from '../venues/bybit/candles';

export const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const FIXED: Record<string, number> = {
  '1s': 1_000, '1m': MINUTE, '5m': 5 * MINUTE, '15m': 15 * MINUTE, '30m': 30 * MINUTE,
  '1h': HOUR, '2h': 2 * HOUR, '4h': 4 * HOUR, '6h': 6 * HOUR, '12h': 12 * HOUR,
  '1d': DAY, '1w': 7 * DAY,
};

/** When the bar that opened at `open` stops trading. Months read the calendar. */
export function intervalEnd(interval: string, open: number): number {
  const ms = FIXED[interval];
  if (ms !== undefined) return open + ms;
  const d = new Date(open);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

export const intervalMs = (interval: string): number => FIXED[interval] ?? 30 * DAY;

// ---------------------------------------------------------------- exchange REST

/** Binance's and Bybit's candle pages, from their modules (venues/); the others' load with their first market. */
const ROWS: Record<string, Rows> = { binance: binance.rows, bybit: bybit.rows };

/** Bars one request returns at most, per venue. */
const PAGE_LIMIT: Partial<Record<Venue, number>> = {
  'binance-spot': 1000,
  'binance-perp': 1500,
  'bybit-spot': 1000,
  'bybit-perp': 1000,
  'okx-spot': 100,
  'okx-perp': 100,
  'hyperliquid-perp': 5000,
  'kraken-spot': 720,
  'kraken-perp': 2000,
  'lighter-perp': 500,
  'blofin-perp': 1440,
  // Fewer than the 999 the rest take: a window wider than a page came back
  // with only its newest page, the bars before it missing.
  'poloniex-spot': 500,
  'poloniex-perp': 500,
  'kucoin-perp': 200,
  'nado-perp': 500,
  'cryptocom-spot': 300,
  'cryptocom-perp': 300,
  'upbit-spot': 200,
  'bithumb-spot': 200,
  index: 2000,
};

/**
 * The newer exchanges': a bar under the thousand Gate takes, as a range may touch
 * one more than it spans, and every one of them can do that. Bitfinex comes
 * through the relay, where few pages count, and Coinbase serves three hundred;
 * Bitunix two hundred. Bitget's loader gathers its own 200-bar pages behind one.
 */
export const pageLimit = ({ venue }: MarketRef): number => PAGE_LIMIT[venue] ?? (venue === 'coinbase-spot' ? 299 : venue.startsWith('bitfinex') ? 10000 : venue.startsWith('bitunix') ? 200 : 999);


export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Exchange hosts this browser could not reach go through the tradoor server
 * instead, which can still reach them. Some networks block the exchanges'
 * names — a phone on an Indonesian carrier — and what one call learns, the
 * rest of the page and its next load are told (see reach).
 */
// Kraken Futures answers with an empty Access-Control-Allow-Origin, which no browser
// accepts; Bitfinex's candles and Deribit's chart data with none at all; BingX and Bitunix refuse any page.
// Upbit answers a site's page once in ten seconds, so older bars came with hours missing; localhost it does not hold to that.
export const RELAYED = new Set(['futures.kraken.com', 'api-pub.bitfinex.com', 'www.deribit.com', 'open-api.bingx.com', 'fapi.bitunix.com', 'api.kucoin.com', 'api-futures.kucoin.com', 'contract.mexc.com', 'api.poloniex.com', 'api.upbit.com']);

/**
 * A request that has not begun to answer by now is taken as refused: a
 * network that swallows an exchange's requests rather than turn them away
 * would otherwise keep a chart empty for a minute or two.
 */
const ANSWER_MS = 7_000;
/**
 * And a whole answer, body and all, not in by now is given up, to be asked
 * for again: a series fetches one thing at a time, so one request left
 * hanging — begun before a phone slept, say — held up every refresh behind it.
 */
const WHOLE_MS = 30_000;

/**
 * The least time between two requests to a host that counts them tightly: a
 * chart's history asks a dozen pages at once, and a refusal holds the chart
 * back seconds. Bitget says twenty candle requests a second but refuses above
 * about seven (2026-12-10); OKX twenty in two seconds; BingX says "try again
 * later" to eight asked together (2026-12-11). Under each, with the history
 * fill's share beside.
 */
const SPACING_MS: Record<string, number> = { 'api.bitget.com': 200, 'www.okx.com': 150, 'open-api.bingx.com': 150 };
const nextAt = new Map<string, number>();

export async function fetchExchange(url: string): Promise<Response> {
  const host = new URL(url).host;
  const spacing = SPACING_MS[host];
  if (spacing) {
    const now = Date.now();
    const at = Math.max(now, nextAt.get(host) ?? 0);
    nextAt.set(host, at + spacing);
    if (at > now) await sleep(at - now);
  }
  if (!RELAYED.has(host) && !isBlocked(host)) {
    const abort = new AbortController();
    const started = Date.now();
    const timer = setTimeout(() => abort.abort(), ANSWER_MS);
    try {
      const res = await fetch(url, { signal: abort.signal });
      clearTimeout(timer);
      // 418 is this address banned, and a 429 from Binance one about to be:
      // the server asks instead, as for a network that refuses. Elsewhere a
      // 429 is only "slower", from a network that reaches the exchange: the
      // caller waits and asks again here (getJson). Sent to the server, every
      // call to that exchange went the slower way for five minutes, through
      // the server's own smaller share (Bitget and OKX, 2026-12-11).
      if (res.status !== 418 && !(res.status === 429 && isBinance(host))) {
        // Begun: the body has what is left of the whole answer's time.
        setTimeout(() => abort.abort(), WHOLE_MS - (Date.now() - started));
        reached(host);
        return res;
      }
      void res.body?.cancel();
    } catch (e) {
      clearTimeout(timer);
      // A TypeError is the network refusing, an abort the network saying
      // nothing; neither is the exchange answering.
      if (!(e instanceof TypeError) && !(e instanceof DOMException && e.name === 'AbortError')) throw e;
    }
    block(host);
  }
  const abort = new AbortController();
  setTimeout(() => abort.abort(), WHOLE_MS);
  return fetch(`/api/relay/rest?url=${encodeURIComponent(url)}`, { signal: abort.signal });
}

export async function getJson(url: string): Promise<unknown> {
  const host = new URL(url).host;
  for (let attempt = 0; ; attempt += 1) {
    // Binance asked to be left alone: not asked again until its minute turns, or it bans the address.
    const quiet = quietUntil(host);
    if (quiet) throw throttledError(quiet);
    const res = await fetchExchange(url);
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status === 418) && isBinance(host)) throw throttledError(throttled(host, res.status));
    const retryable = res.status === 429 || res.status === 418 || res.status >= 500;
    if (!retryable || attempt >= 3) throw new Error(`${new URL(url).host} answered ${res.status}`);
    await sleep(1000 * 2 ** attempt);
  }
}

export type Row = number[];
export type Range = { start?: number; end?: number };

/** The exchange's klines opening inside the range, oldest first, the forming one included. */
export async function rowsIn(ref: MarketRef, interval: string, range: Range, limit: number, ask: (url: string) => Promise<unknown> = getJson): Promise<Row[]> {
  let rows: Row[];
  const own = ROWS[ref.venue.split('-')[0]!];
  if (own) {
    rows = await own(ref.venue, ref.symbol, interval, range, limit, ask, intervalMs(interval));
  } else {
    // The other exchanges' loaders come with the first market on one of them.
    const { venueRows } = await import('./history-venues');
    rows = await venueRows(ref, await nativeOf(`${ref.venue}:${ref.symbol}`), interval, range, limit, ask);
  }
  return rows;
}
