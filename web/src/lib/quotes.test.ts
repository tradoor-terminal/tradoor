/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { Book, Flow } from './orderflow.ts';
import { followQuotes, quoteOf } from './quotes.ts';

const none = [Number.NaN, Number.NaN];

Deno.test('the best bid and ask are told while the book is whole and live, and not after', () => {
  const book = new Book();
  const state = { prints: 'live', book: 'live' } as Flow['state'];
  assertEquals(quoteOf({ state, book }), none, 'no book yet');
  book.reset({ bids: [[99, 1], [98, 1]], asks: [[101, 1], [102, 1]], last: undefined });
  assertEquals(quoteOf({ state, book }), [99, 101]);
  book.asks.delete(101);
  assertEquals(quoteOf({ state, book }), [99, 102]);
  assertEquals(quoteOf({ state: { ...state, book: 'connecting' }, book }), none, 'its line is down');
  book.synced = false;
  assertEquals(quoteOf({ state, book }), none, 'a change was missed');
});

Deno.test('one side empty is none, not an endless price', () => {
  const book = new Book();
  book.reset({ bids: [], asks: [[101, 1]], last: undefined });
  assertEquals(quoteOf({ state: { prints: 'none', book: 'live' }, book }), [Number.NaN, 101]);
});

Deno.test('let go, a chart is told there is none', () => {
  // An index has no book: nothing is opened for it.
  const told: number[][] = [];
  followQuotes('index:TOTAL', (bid, ask) => told.push([bid, ask]))();
  assertEquals(told, [none]);
});
