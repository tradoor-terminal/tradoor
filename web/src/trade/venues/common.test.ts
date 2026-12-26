import { assert, assertEquals } from 'jsr:@std/assert';
import { ours } from '../counted.ts';
import { clientId, isMarketId } from './common.ts';

Deno.test('an order id says whether it went at the market, whatever stands before tradoor’s mark', () => {
  // The random end of a limit's id may hold the mark's own letters: only where the mark stands does it count.
  for (let i = 0; i < 20_000; i++) {
    for (const [prefix, venue] of [['', 'bybit'], ['x-Ab12Cd34', 'binance'], ['t-', 'gate']] as const) {
      const [m, l] = [clientId(prefix, true), clientId(prefix)];
      if (!isMarketId(m) || isMarketId(l)) throw new Error(`${m} ${l}`);
      if (!ours(venue, m) || !ours(venue, l)) throw new Error(`not tradoor's: ${m} ${l}`);
    }
  }
  assert(!isMarketId('x-Ab12tdmj5k2a9tdx1') && !isMarketId('web-tdx1') && !isMarketId('') && !isMarketId(null) && !isMarketId(undefined));
  assertEquals(clientId('', true).replace(/^tdx/, '').length <= 15, true);
});
