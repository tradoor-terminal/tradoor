/// <reference lib="deno.ns" />
import { assert, assertEquals, assertStrictEquals } from 'jsr:@std/assert@1';
import type { AccountState, Fill, OpenOrder } from './protocol.ts';
import { alike, keepItems, settle } from './settle.ts';

const fill = (tid: number, price = 100): Fill => ({ coin: 'BTC', price, size: 1, buy: true, time: tid, dir: 'Open Long', pnl: 0, fee: 0.1, oid: tid, tid, crossed: true });
const order = (oid: number, price: number) => ({ coin: 'BTC', oid, price, size: 1 }) as unknown as OpenOrder;
const state = (over: Partial<AccountState> = {}): AccountState => ({ value: 10, marginUsed: 0, notional: 0, withdrawable: 10, positions: [], orders: [order(1, 50), order(2, 60)], fills: [fill(2), fill(1)], assetData: { BTC: { leverage: 5, cross: true, maxBuy: 1, maxSell: 1 } }, at: 1, ...over });

Deno.test('alike compares plain data deeply', () => {
  assert(alike({ a: [1, { b: 'x' }] }, { a: [1, { b: 'x' }] }));
  assert(!alike({ a: [1, 2] }, { a: [1, 3] }));
  assert(!alike({ a: 1 }, { a: 1, b: undefined }));
  assert(alike(NaN, NaN));
});

Deno.test('keepItems keeps unchanged items and the list itself', () => {
  const prev = [order(1, 50), order(2, 60)];
  assertStrictEquals(keepItems(prev, [order(1, 50), order(2, 60)], (o) => String(o.oid)), prev);
  const moved = keepItems(prev, [order(1, 50), order(2, 61)], (o) => String(o.oid));
  assertStrictEquals(moved[0], prev[0]);
  assert(moved[1] !== prev[1]);
  const gone = keepItems(prev, [order(2, 60)], (o) => String(o.oid));
  assertStrictEquals(gone[0], prev[1]);
  assertEquals(gone.length, 1);
});

Deno.test('settle returns the earlier state when only the time moved', () => {
  const prev = state();
  assertStrictEquals(settle(prev, state({ at: 2 })), prev);
});

Deno.test('an account read for the first time is taken, empty as it may be', () => {
  const prev = state({ at: 0 });
  const next = state({ at: 2 });
  assertStrictEquals(settle(prev, next), next);
});

Deno.test('settle keeps unchanged lists and takes changed numbers', () => {
  const prev = state();
  const next = settle(prev, state({ value: 11, at: 2 }));
  assert(next !== prev);
  assertEquals(next.value, 11);
  assertStrictEquals(next.orders, prev.orders);
  assertStrictEquals(next.fills, prev.fills);
  assertStrictEquals(next.assetData, prev.assetData);
});

Deno.test('settle keeps the fills the worker left out', () => {
  const prev = state();
  const next = settle(prev, state({ fills: [], orders: [order(1, 50)] }), true);
  assertStrictEquals(next.fills, prev.fills);
  assertStrictEquals(next.orders[0], prev.orders[0]);
  assertEquals(next.orders.length, 1);
});
