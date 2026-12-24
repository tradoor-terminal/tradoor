/// <reference lib="deno.ns" />
/// <reference lib="dom" />
/**
 * Pages asked one beside the other, as a chart scrolled back asks them, hold
 * every bar between them. Each exchange here is one that did not (2026-12-25):
 * it answers as it was seen to.
 *
 * Run with `deno task test`; tsc skips this file (see tsconfig exclude).
 */
import { assertEquals } from 'jsr:@std/assert@1';
import { pageLimit } from '../engine/exchange-rest.ts';
import { parseMarket } from '../lib/markets.ts';
import type { Rows } from './kit.ts';
import { rows as bingx } from './bingx/candles.ts';
import { rows as bitget } from './bitget/candles.ts';
import { rows as kucoin } from './kucoin/candles.ts';

/** Bars opening in `[from, to]`, both on a bar's open. */
const bars = (from: number, to: number, ms: number): number[] => Array.from({ length: Math.max(0, Math.round((to - from) / ms) + 1) }, (_, i) => from + i * ms);

const EXCHANGES: Record<string, { rows: Rows; answer: (path: string, q: URLSearchParams, ms: number) => unknown }> = {
  // `limit` bars, to the one opening by `endTime` of its recent ones and the one closed by it of the older.
  'bitget-perp:JTOUSDT': {
    rows: bitget,
    answer(path, q, ms) {
      const last = Math.floor(Number(q.get('endTime')) / ms) * ms - (path.endsWith('/history-candles') ? ms : 0);
      return { code: '00000', data: bars(last - (Number(q.get('limit')) - 1) * ms, last, ms).map((t) => [t, 1, 1, 1, 1, 1].map(String)) };
    },
  },
  // `limit` bars to `endTime`, that taken as the next bar's open; newest first.
  'bingx-perp:JTOUSDT': {
    rows: bingx,
    answer(_, q, ms) {
      const last = Math.ceil(Number(q.get('endTime')) / ms) * ms;
      return { code: 0, data: bars(last - (Number(q.get('limit')) - 1) * ms, last, ms).reverse().map((time) => ({ time, open: '1', high: '1', low: '1', close: '1', volume: '1' })) };
    },
  },
  // The oldest two hundred of the range, however long.
  'kucoin-perp:JTOUSDT': {
    rows: kucoin,
    answer(_, q, ms) {
      const [from, to] = [Math.ceil(Number(q.get('from')) / ms) * ms, Math.floor(Number(q.get('to')) / ms) * ms];
      return { code: '200000', data: bars(from, to, ms).slice(0, 200).map((t) => [t, 1, 1, 1, 1, 1, 1]) };
    },
  },
};

for (const [market, { rows, answer }] of Object.entries(EXCHANGES)) {
  Deno.test(`${market}: pages side by side leave out no bar`, async () => {
    const ref = parseMarket(market)!;
    const limit = pageLimit(ref);
    for (const [interval, ms] of [['1m', 60_000], ['1h', 3_600_000]] as const) {
      const ask = (href: string) => {
        const url = new URL(href);
        return Promise.resolve(answer(url.pathname, url.searchParams, ms));
      };
      // Lately, and where Bitget has its older bars asked for elsewhere.
      for (const days of [2, 60]) {
        const end = (Math.floor(Date.now() / 864e5) - days) * 864e5 - 1;
        const found: number[] = [];
        for (const k of [2, 1, 0]) {
          const page = await rows(ref.venue, 'JTOUSDT', interval, { start: end - (k + 1) * limit * ms, end: end - k * limit * ms }, limit, ask, ms);
          found.push(...page.map((r) => r[0]!));
        }
        assertEquals([found.length, found[0], found.at(-1)], [3 * limit, end + 1 - 3 * limit * ms, end + 1 - ms], `${interval}, ${days} days ago`);
        assertEquals(new Set(found).size, found.length);
      }
    }
  });
}
