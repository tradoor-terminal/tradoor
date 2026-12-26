/// <reference lib="deno.ns" />
import { assertAlmostEquals, assertEquals } from 'jsr:@std/assert@1';
import { maintOf } from './bingx.ts';

const row = (o: Record<string, unknown>) => ({ symbol: 'BTC-USDT', isolated: false, positionAmt: '1', positionValue: '1000', margin: '100', riskRate: '0.1', ...o });

Deno.test('BingX: the maintenance from its risk rate, of a position’s own margin or of the wallet', () => {
  // A real isolated one of theirs.
  const real = row({ isolated: true, positionAmt: '0.0001', initialMargin: '0.4095', margin: '0.4118', riskRate: '0.0895', positionValue: '8.19' });
  assertAlmostEquals(maintOf([real], { usdt: 50, usdc: 0 }).get(real)!, 0.0045, 1e-5);
  // Two cross ones with the wallet's one rate: 1,000 less the isolated one's 100, a hundredth of it maintenance, over 3,000.
  const [alone, a, b] = [row({ isolated: true }), row({ riskRate: '0.0100' }), row({ symbol: 'ETH-USDT', positionValue: '2000', riskRate: '0.0101' })];
  const m = maintOf([alone, a, b], { usdt: 1000, usdc: 0 });
  assertAlmostEquals(m.get(a)!, 9 / 3000, 1e-9);
  assertAlmostEquals(m.get(alone)!, 0.01, 1e-12);
  // Told for each apart: each its own share.
  const [c, d] = [row({ riskRate: '0.004' }), row({ positionValue: '2000', riskRate: '0.02' })];
  const n = maintOf([c, d], { usdt: 1000, usdc: 0 });
  assertAlmostEquals(n.get(c)!, 0.004, 1e-9);
  assertAlmostEquals(n.get(d)!, 0.01, 1e-9);
  // USDC's is a wallet of its own; no rate, or a wallet not read, says nothing.
  const u = row({ symbol: 'BTC-USDC', riskRate: '0.01' });
  assertAlmostEquals(maintOf([a, u], { usdt: 1000, usdc: 500 }).get(u)!, 0.005, 1e-9);
  assertEquals(maintOf([u, row({ riskRate: '' })], { usdt: 0, usdc: 0 }).size, 0);
});
