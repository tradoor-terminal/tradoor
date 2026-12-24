/** Which market a chart stands for, and which chart a coin is shown on: USDT and USDC never mixed. */
import { assertEquals } from 'jsr:@std/assert';
import { chartFor, coinOfMarket, coinsOf, elsewhere, inUsdc, productFor, spotOfMarket, standIns, tickerOf } from './names.ts';

const known = (...coins: string[]) => new Map(coins.map((c) => [c, {} as never]));
const both = known('BTC', 'BTC-USDC', 'ETH', 'BTC/USDT', '1000PEPE', '1000PEPE-USDC');
const p = (venue: string, symbol: string, base: string, quote: string) => ({ venue, market: `${venue}:${symbol}`, base, quote });
// As the catalogue has them: Bybit's in USDC comes first.
const LIST = [p('bybit-perp', 'BTCPERP', 'BTC', 'USDC'), p('bybit-perp', 'BTCUSDT', 'BTC', 'USDT'), p('binance-perp', 'BTCUSDC', 'BTC', 'USDC'), p('binance-perp', 'BTCUSDT', 'BTC', 'USDT'), p('bitget-perp', 'BTCUSDT', 'BTC', 'USDT'), p('hyperliquid-perp', '1000PEPEUSD', '1000PEPE', 'USD'), p('hyperliquid-perp', 'BTCUSD', 'BTC', 'USD')];

Deno.test('a chart in USDC trades the market in USDC, whoever’s chart it is; one in USDT the other', () => {
  for (const m of ['binance-perp:BTCUSDC', 'bybit-perp:BTCPERP', 'mexc-perp:BTCUSDC', 'binance-spot:BTCUSDC']) assertEquals([m, inUsdc(m), coinOfMarket(m, both)], [m, true, 'BTC-USDC']);
  for (const m of ['binance-perp:BTCUSDT', 'hyperliquid-perp:BTCUSD', 'hyperliquid-perp:BTCUSD_TESTNET', 'gate-perp:BTCUSDT']) assertEquals([m, inUsdc(m), coinOfMarket(m, both)], [m, false, 'BTC']);
  assertEquals(coinOfMarket('bybit-perp:1000PEPEPERP', both), '1000PEPE-USDC');
});

Deno.test('where USDC is the only dollar, a chart says nothing of which is meant: the coin’s own', () => {
  for (const m of ['deribit-perp:BTCUSDC', 'woofi-perp:BTCUSDC']) assertEquals([inUsdc(m), coinOfMarket(m, both), elsewhere(m, 'bitget', 'BTC')], [false, 'BTC', null]);
});

Deno.test('an exchange without it in USDC trades it in USDT, and that is said; Hyperliquid’s is its own dollar', () => {
  assertEquals(coinOfMarket('binance-perp:ETHUSDC', both), 'ETH');
  assertEquals(elsewhere('binance-perp:ETHUSDC', 'binance', 'ETH'), 'ETHUSDT');
  assertEquals(elsewhere('binance-spot:BTCUSDC', 'okx', 'BTC/USDT'), 'BTC/USDT');
  assertEquals(elsewhere('binance-perp:BTCUSDC', 'binance', 'BTC-USDC'), null);
  assertEquals(elsewhere('binance-perp:BTCUSDT', 'binance', 'BTC'), null);
  assertEquals(elsewhere('binance-perp:BTCUSDC', 'hyperliquid', 'BTC'), null);
  assertEquals(elsewhere('binance-perp:BTCUSDC', 'binance', null), null);
});

Deno.test('a thousand of a coin is Hyperliquid’s k, there and back', () => {
  assertEquals(coinOfMarket('binance-perp:1000PEPEUSDT', known('kPEPE')), 'kPEPE');
  assertEquals(productFor(LIST.filter((x) => x.venue === 'hyperliquid-perp'), 'kPEPE')?.market, 'hyperliquid-perp:1000PEPEUSD');
  assertEquals(coinsOf(LIST[5]!), ['1000PEPE', 'kPEPE']);
});

Deno.test('a coin’s chart is its own exchange’s, never the other dollar’s for coming first', () => {
  assertEquals(chartFor(LIST, 'bybit', 'BTC')?.market, 'bybit-perp:BTCUSDT');
  assertEquals(chartFor(LIST, 'bybit', 'BTC-USDC')?.market, 'bybit-perp:BTCPERP');
  assertEquals(coinsOf(LIST[0]!)[0], 'BTC-USDC');
  assertEquals(chartFor(LIST, 'okx', 'BTC'), undefined);
  // Nor is one priced in a coin, or in another dollar.
  const odd = [p('binance-perp', 'ETHBTC', 'ETH', 'BTC'), p('binance-perp', 'BTCUSD1', 'BTC', 'USD1')];
  assertEquals([chartFor([...odd, ...LIST], 'binance', 'BTC')?.market, chartFor(odd, 'binance', 'ETH'), odd.flatMap(coinsOf)], ['binance-perp:BTCUSDT', undefined, []]);
  // A spot trade is no trade of the perpetual.
  assertEquals(chartFor(LIST, 'bybit', 'BTC/USDT'), undefined);
});

Deno.test('Bitget’s in USDC, with no chart of its own, is shown on another’s in USDC, and never its market in USDT', () => {
  assertEquals(chartFor(LIST, 'bitget', 'BTC-USDC')?.market, 'binance-perp:BTCUSDC');
  assertEquals(productFor(LIST.filter((x) => x.venue === 'bitget-perp'), 'BTC-USDC'), undefined);
  assertEquals(standIns(LIST).map((x) => x.market), ['binance-perp:BTCUSDC', 'bybit-perp:BTCPERP']);
  // Shown there, the Trade panel trades the same one.
  assertEquals(coinOfMarket('binance-perp:BTCUSDC', both), 'BTC-USDC');
});

Deno.test('names in full, and a spot pair', () => {
  assertEquals([tickerOf('bitget', 'BTC'), tickerOf('bybit', 'BTC-USDC'), tickerOf('hyperliquid', 'BTC'), tickerOf('gate', 'BTC/USDT')], ['BTCUSDT', 'BTCUSDC', 'BTCUSD', 'BTC/USDT']);
  assertEquals([spotOfMarket('binance-spot:BTCUSDC', both), spotOfMarket('binance-spot:ETHUSDT', both), spotOfMarket('index:TOTAL', both)], ['BTC/USDT', null, null]);
});
