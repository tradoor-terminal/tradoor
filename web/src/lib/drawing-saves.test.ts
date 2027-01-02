// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { ApiError, type Drawing } from './api.ts';
import type { DrawingChange } from './drawing-history.ts';
import { arrived, DrawingSaves, trimmed, unreached } from './drawing-saves.ts';

const drawing = (id: number, over: Partial<Drawing> = {}): Drawing => ({ id, market: 'bybit-perp:BTCUSDT', timeframe: '1h', kind: 'rect', points: [{ time: 1, price: 2 }], style: {}, label: null, createdAt: 0, ...over });

/** A server that answers when told to, and everything it was asked and the page was told. */
function bench(answers: (Error | undefined)[] = []) {
  const heard: string[] = [];
  const naps: number[] = [];
  let open: (() => void)[] = [];
  const ask = async (what: string) => {
    heard.push(what);
    await new Promise<void>((done) => open.push(done));
    const e = answers.shift();
    if (e) throw e;
  };
  const saves = new DrawingSaves<string>({
    update: async (id: number, patch: DrawingChange) => (await ask(`put ${id} ${JSON.stringify(patch)}`), drawing(id, patch as Partial<Drawing>)),
    remove: (id) => ask(`delete ${id}`),
    saved: (d, about) => void heard.push(`saved ${JSON.stringify(d.style)} ${d.label} ${about}`),
    refused: (e, about) => void heard.push(`refused ${(e as Error).message} ${about}`),
    away: (is) => void heard.push(is ? 'away' : 'back'),
    sleep: (ms) => (naps.push(ms), Promise.resolve()),
  });
  /** Everything asked so far is answered, and what comes of it runs. */
  const answer = async () => {
    const now = open;
    open = [];
    for (const done of now) done();
    await new Promise((done) => setTimeout(done));
  };
  return { saves, heard, naps, answer };
}

Deno.test('a slider pulled along is one request at a time, and its last value the one kept', async () => {
  const { saves, heard, naps, answer } = bench();
  for (let width = 1; width <= 5; width++) saves.change(7, { style: { width } }, 'candles');
  assertEquals(heard, ['put 7 {"style":{"width":1}}']);
  await answer();
  assertEquals(heard.slice(1), ['put 7 {"style":{"width":5}}'], 'nothing is said of the first: a newer one waits');
  await answer();
  assertEquals(heard.slice(2), ['saved {"width":5} null candles']);
  assertEquals(naps, [400, 400]);
  await saves.settled(7);
  saves.change(7, { label: 'a' }, 'tpo');
  assertEquals(heard.at(-1), 'put 7 {"label":"a"}', 'and the line is free again');
});

Deno.test('a server away is asked again until it is back, with all that changed meanwhile', async () => {
  const gone = new ApiError(502, 'x');
  const { saves, heard, naps, answer } = bench([gone, new ApiError(0, 'x')]);
  saves.change(7, { style: { width: 1 } }, 'candles');
  await answer();
  saves.change(7, { label: 'kept' }, 'candles');
  assertEquals(saves.current(drawing(7, { label: 'old' })), [drawing(7, { label: 'kept', style: { width: 1 } })], 'a list read meanwhile does not undo it');
  await answer();
  await answer();
  assertEquals(heard, ['put 7 {"style":{"width":1}}', 'away', 'put 7 {"style":{"width":1}}', 'put 7 {"style":{"width":1},"label":"kept"}', 'back', 'saved {"width":1} kept candles']);
  assertEquals(naps.slice(0, 2), [1000, 2000], 'further apart each time');
});

Deno.test('one deleted while its change is on the way is deleted after it, and is not brought back by a list', async () => {
  const { saves, heard, answer } = bench();
  saves.change(7, { label: 'a' }, 'candles');
  saves.remove(7, 'candles');
  assertEquals(saves.current(drawing(7)), []);
  await answer();
  await answer();
  await saves.settled(7);
  assertEquals(heard, ['put 7 {"label":"a"}', 'delete 7']);
  assertEquals(saves.current(drawing(8)), [drawing(8)]);
});

Deno.test('a refusal is told once, and one gone already is no refusal to delete', async () => {
  const { saves, heard, answer } = bench([new ApiError(400, 'too large'), new ApiError(404, 'gone')]);
  saves.change(7, { label: 'a' }, 'candles');
  saves.change(7, { label: 'b' }, 'candles');
  await answer();
  assertEquals(heard, ['put 7 {"label":"a"}', 'refused too large candles']);
  saves.remove(8, 'candles');
  await answer();
  await saves.settled(8);
  assertEquals(heard.at(-1), 'delete 8');
});

Deno.test('what is no answer of the server’s own is tried again, what is one is not', () => {
  assertEquals([0, 429, 502, 503, 504, 522].map((s) => unreached(new ApiError(s, ''))), [true, true, true, true, true, true]);
  assertEquals([400, 401, 404, 409, 413, 500].some((s) => unreached(new ApiError(s, ''))), false);
  assertEquals(unreached(new TypeError('a bug')), false, 'a fault of the page is not asked over and over');
});

Deno.test('points are kept to the millisecond and nine figures', () => {
  assertEquals(trimmed([{ time: 1735689600000.43, price: 97123.45678901 }, { time: 5, price: 0.0000123456789012 }]), [{ time: 1735689600000, price: 97123.4568 }, { time: 5, price: 0.0000123456789 }]);
});

Deno.test('a create without an answer is found on the server by what it is, one alike that was there before is not it', () => {
  const made = { kind: 'rect', points: [{ time: 1, price: 2 }], label: undefined };
  const list = [drawing(3), drawing(4), drawing(5, { kind: 'ray' })];
  assertEquals(arrived(list, made, new Set([3]))?.id, 4);
  assertEquals(arrived(list, made, new Set([3, 4])), undefined);
  assertEquals(arrived(list, { ...made, label: 'words' }, new Set()), undefined);
});
