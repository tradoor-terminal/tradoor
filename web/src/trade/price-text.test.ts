/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { inFull, pointed, priceText, six, spelt, unread } from './price-text.ts';

Deno.test('the comma a phone types is a decimal point', () => {
  assertEquals(pointed('44500,', 6), '44500.');
  assertEquals(pointed('44500,5', 6), '44500.5');
  assertEquals(pointed('44500,', null), '44500.');
});

Deno.test('a comma is left out where there is a point already, and only the one typed changes', () => {
  assertEquals(pointed('445.0,', 6), '445.0');
  assertEquals(pointed('44,500', 6), null);
  assertEquals(pointed('44500', 5), null);
  assertEquals(pointed('', 0), null);
});

Deno.test('a price that cannot be read is told from an empty field', () => {
  assertEquals(unread(''), false);
  assertEquals(unread('  '), false);
  assertEquals(unread('44500.5'), false);
  for (const s of ['44,500', '44500,5', 'abc', '0', '-5']) assertEquals(unread(s), true, s);
});

Deno.test('a very small price is written in full, never as an exponent', () => {
  assertEquals(inFull(6.15e-9), '0.00000000615');
  assertEquals(inFull(2.2783e-10), '0.00000000022783');
  assertEquals(inFull(0.024355), '0.024355');
  assertEquals(inFull(50199.4), '50199.4');
  assertEquals(inFull(-1e-7), '-0.0000001');
  assertEquals(six(6.151234e-9), '0.00000000615123');
  assertEquals(six(50199.4), '50199.4');
  assertEquals(six(1234567), '1234570');
  assertEquals(Number(inFull(4.0201e-6)), 4.0201e-6);
});

Deno.test('an entry, a mark and a liquidation of a tiny price read apart', () => {
  assertEquals([6.027e-9, 6.15e-9, 5.781e-9].map(priceText), ['0.000000006027', '0.00000000615', '0.000000005781']);
  // And the prices of every day read as they did.
  assertEquals([50199.4, 1612.86, 0.8307, 0.0243597, 0.00123457].map(priceText), ['50,199.40', '1,612.86', '0.83070', '0.0243597', '0.00123457']);
});

Deno.test('a message spells its small numbers out and leaves the rest of it alone', () => {
  assertEquals(spelt('Move SATS buy to 6.15e-9'), 'Move SATS buy to 0.00000000615');
  assertEquals(spelt('Buy 1000 SATS @ 6e-9, TP 7.1e-9, SL 5e-9'), 'Buy 1000 SATS @ 0.000000006, TP 0.0000000071, SL 0.000000005');
  assertEquals(spelt('Order 1234567e-1234-4abc and td1e-9x: refused (45110)'), 'Order 1234567e-1234-4abc and td1e-9x: refused (45110)');
});
