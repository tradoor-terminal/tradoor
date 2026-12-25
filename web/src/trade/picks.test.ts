/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert';
import { createPicks } from './picks.ts';

// A page of its own each time: what the browser kept, and nothing the last one held.
const kept = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) },
});
let phone = false;
const page = () => createPicks(() => phone);
const fresh = (is: boolean) => (kept.clear(), (phone = is));

Deno.test('the account picked is there after the tab was closed', () => {
  for (const is of [true, false]) {
    fresh(is);
    page().pickAccount('trade-a', 'bybit', ['trade-a']);
    assertEquals(page().pickedAccount('trade-a'), 'bybit');
  }
});

Deno.test('and when the layout came from another device, its panels under other ids', () => {
  for (const is of [true, false]) {
    fresh(is);
    page().pickAccount('trade-a', 'bybit', ['trade-a']);
    assertEquals(page().pickedAccount('trade-from-laptop'), 'bybit');
  }
});

Deno.test('a phone goes by the last pick, not by one an older layout left under the same id', () => {
  fresh(true);
  page().pickAccount('trade-old', 'bitget', ['trade-old']);
  page().pickAccount('trade-new', 'bybit', ['trade-new']);
  assertEquals(page().pickedAccount('trade-old'), 'bybit');
});

Deno.test('a pick made before any of this was kept still counts', () => {
  for (const is of [true, false]) {
    fresh(is);
    kept.set('tradoor:tradePanel:trade-a', '{"account":"bybit"}');
    assertEquals(page().pickedAccount('trade-a'), 'bybit');
  }
});

Deno.test('Trade and Positions go together, either way', () => {
  const both = ['trade-a', 'positions-a'];
  for (const is of [true, false]) {
    fresh(is);
    const p = page();
    p.pickAccount('positions-a', 'bybit', both);
    assertEquals([p.pickedAccount('trade-a'), p.pickedAccount('positions-a')], ['bybit', 'bybit']);
    p.pickAccount('trade-a', 'bitget', both);
    assertEquals([p.pickedAccount('trade-a'), p.pickedAccount('positions-a')], ['bitget', 'bitget']);
    const next = page();
    assertEquals([next.pickedAccount('trade-a'), next.pickedAccount('positions-a')], ['bitget', 'bitget']);
  }
});

Deno.test('Positions on every account stays so, and moves no ticket', () => {
  const both = ['trade-a', 'positions-a'];
  fresh(true);
  const p = page();
  p.pickAccount('trade-a', 'bybit', both);
  assertEquals(p.pickedAccount('positions-a'), '');
  p.pickAccount('positions-a', 'bitget', both);
  p.pickAccount('positions-a', '', both);
  assertEquals([p.pickedAccount('trade-a'), p.pickedAccount('positions-a')], ['bitget', '']);
});

Deno.test('an account only watched, or a fill looked up, leaves the ticket where it is', () => {
  const both = ['trade-a', 'positions-a'];
  fresh(false);
  const p = page();
  p.pickAccount('trade-a', 'bybit', both);
  p.pickAccount('positions-a', 'watched', both, false);
  assertEquals([p.pickedAccount('trade-a'), p.pickedAccount('positions-a')], ['bybit', 'watched']);
  assertEquals(page().pickedAccount('trade-b'), 'bybit');
});

Deno.test('two tickets on a desk keep an account each', () => {
  const desk = ['trade-a', 'trade-b', 'positions-a'];
  fresh(false);
  const p = page();
  p.pickAccount('trade-a', 'bybit', desk);
  p.pickAccount('trade-b', 'bitget', desk);
  p.pickAccount('positions-a', 'gate', desk);
  assertEquals([p.pickedAccount('trade-a'), p.pickedAccount('trade-b'), p.pickedAccount('positions-a')], ['bybit', 'bitget', 'gate']);
});

Deno.test("another tab's pick does not move the ticket of this one", () => {
  fresh(false);
  const [here, there] = [page(), page()];
  here.pickAccount('trade-a', 'bybit', ['trade-a']);
  there.pickAccount('trade-a', 'bitget', ['trade-a']);
  here.pickAccount('positions-a', '', ['trade-a', 'positions-a']);
  assertEquals(here.pickedAccount('trade-a'), 'bybit');
});
