/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { formatPrice, formatTurnover, formatVolume, mostDecimals, priceDecimals, roughDecimals } from './format.ts';

Deno.test('a figure rounding up to a thousand of its unit is written in the next', () => {
  assertEquals(formatTurnover(999_960), '1.0M');
  assertEquals(formatTurnover(999_960_000), '1.0B');
  assertEquals(formatTurnover(-999_960), '-1.0M');
  assertEquals(formatTurnover(999.6), '1K');
  assertEquals(formatVolume(999_999), '1.00M');
  assertEquals(formatVolume(999.996), '1.00K');
});

Deno.test('one rounding up into a band of fewer decimals is written in that band', () => {
  assertEquals(formatVolume(99.996), '100.0');
  assertEquals(formatVolume(99_999.996), '100.00K', 'a unit with one band keeps its decimals');
});

Deno.test('figures inside a band are written as before', () => {
  assertEquals(formatTurnover(27_400_000), '27.4M');
  assertEquals(formatTurnover(999_400), '999K');
  assertEquals(formatTurnover(1_234), '1K');
  assertEquals(formatTurnover(412), '412');
  assertEquals(formatVolume(112_350), '112.35K');
  assertEquals(formatVolume(1_200_000), '1.20M');
  assertEquals(formatVolume(845.3), '845.3');
});

Deno.test('a price of many zeros is written in full, on every list', () => {
  assertEquals([6.15e-9, 6.1e-9, 5.49e-8, 4.0077e-6, 2.263e-10].map((v) => formatPrice(v)), ['0.00000000615', '0.00000000610', '0.0000000549', '0.0000040077', '0.0000000002263']);
  // One worked out keeps seven figures of its float noise at most; roughly, three.
  assertEquals([priceDecimals(6.0123456789012e-9), roughDecimals(6.0123456789012e-9), roughDecimals(4.0077e-6)], [15, 11, 8]);
  assertEquals([0, 0.0001, 0.5, 60_000].map(mostDecimals), [8, 8, 8, 8]);
});

Deno.test('the prices of every day read as they did', () => {
  assertEquals([50199.4, 1612.86, 2.5, 0.8307, 0.02435, 0.00012345].map((v) => formatPrice(v)), ['50,199.40', '1,612.86', '2.5000', '0.83070', '0.02435', '0.00012345']);
  assertEquals(priceDecimals(0.1 + 0.2), 8);
});
