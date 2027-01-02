// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { downTo, minimumCoins, sharesCoin, ticketAmount, ticketSize } from './ticket-size.ts';

Deno.test('margin, order value and quantity describe the same order', () => {
  assertEquals(ticketSize(20, 'margin', 80000, 100), 0.025);
  assertEquals(ticketSize(2000, 'usd', 80000, 100), 0.025);
  assertEquals(ticketSize(0.025, 'coin', 80000, 100), 0.025);
  assertEquals(ticketSize(20, 'usd', 80000, 100), 0.00025);
  assertEquals(ticketSize(20, 'margin', 80000, 5), 0.00125);
});

Deno.test('the slider and switching units do not leverage a value twice', () => {
  assertEquals(ticketAmount(2000, 'margin', 80000, 100, 3), 20);
  assertEquals(ticketAmount(20, 'margin', 80000, 100, 3), 0.2);
  assertEquals(ticketAmount(2000, 'coin', 81000, 100, 3), 0.024);
  assertEquals(ticketAmount(0.00123 * 81234.5, 'usd', 81234.5, 7, 5), 99.92, 'dollars to the cent');
  for (const unit of ['margin', 'coin', 'usd'] as const) {
    const amount = ticketAmount(123.45, unit, 12345, 7, 3);
    assertEquals(Math.floor(ticketSize(amount, unit, 12345, 7) * 1000 + 1e-9), 10, unit);
  }
  // Any whole number of lots is still sent as many after a switch, and there and back is the same money.
  for (let i = 1; i < 3000; i++) {
    const price = 0.37 + i * 13.7311, lots = 1 + (i % 97), leverage = 1 + (i % 125);
    for (const unit of ['margin', 'usd'] as const) {
      const amount = ticketAmount((lots / 1000) * price, unit, price, leverage, 3);
      if (Math.floor(ticketSize(amount, unit, price, leverage) * 1000 + 1e-9) < lots) throw new Error(`${unit} ${price} ${lots} ${leverage}: ${amount}`);
    }
  }
  const margin = ticketAmount(100, 'margin', 80000, 7, 3);
  assertEquals([margin, ticketAmount(margin * 7, 'usd', 80000, 7, 3)], [14.2857, 100]);
});

Deno.test('a coin is sold down to its decimals, never more than is owned', () => {
  // 0.004 bought on spot, its fee taken in the coin: written as 0.004 it would be refused.
  assertEquals(downTo(0.003996, 4), 0.0039);
  assertEquals(downTo(0.0039, 4), 0.0039);
  assertEquals(downTo(0.000096, 4), 0);
  assertEquals(downTo(1234567.9, 0), 1234567);
  for (let lots = 0; lots < 5000; lots++) assertEquals(downTo(lots / 10000, 4), lots / 10000);
});

Deno.test("a spot ticket's slider follows the side there is enough for", () => {
  // Nothing picked: the USDT, unless it is spent and there is a coin to sell.
  assertEquals(sharesCoin(null, true, true), false);
  assertEquals(sharesCoin(null, false, true), true);
  assertEquals(sharesCoin(null, false, false), false);
  // Picked: kept, till only the other side has enough.
  assertEquals([sharesCoin(true, true, true), sharesCoin(false, true, true)], [true, false]);
  assertEquals([sharesCoin(true, true, false), sharesCoin(false, false, true)], [false, true]);
});

Deno.test('missing prices or leverage cannot create a margin order', () => {
  for (const bad of [0, -1, NaN, Infinity]) {
    assertEquals(ticketSize(20, 'margin', 80000, bad), 0);
    assertEquals(ticketSize(20, 'margin', bad, 100), 0);
    assertEquals(ticketSize(bad, 'margin', 80000, 100), 0);
    assertEquals(ticketAmount(2000, 'margin', 80000, bad, 3), 0);
  }
  assertEquals(ticketSize(20, 'usd', 80, 0), 0.25);
  assertEquals(ticketSize(2, 'coin', 0, 0), 2);
});

Deno.test('the estimate rounds up to a whole increment and skips the value floor when reducing', () => {
  assertEquals(minimumCoins(80000, 3, 50, false), 0.001);
  assertEquals(minimumCoins(80000, 3, 100, false), 0.002);
  assertEquals(minimumCoins(80000, 3, 100, true), 0.001);
  assertEquals(minimumCoins(50000, 3, 100, false), 0.002);
  assertEquals(minimumCoins(0, 3, 50, false), 0);
});
