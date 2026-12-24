/**
 * Which market is which: the coin a chart stands for on an account's exchange, and the chart a coin of an account is
 * shown on. An exchange may price a coin in USDT and in USDC, two markets apart (`BTC` and `BTC-USDC`): neither is
 * taken for the other because a list has it first.
 */
import { parseMarket } from '../lib/markets';
import { baseOf, isSpot, isUsdc, spotPair, usdcPerp, VENUE_INFO, type MarketInfo, type Venue } from './protocol';

type Known = Map<string, MarketInfo> | undefined;
/** What is asked of a market of the catalogue. */
interface Listed {
  market: string;
  venue: string;
  base: string;
  quote: string;
}

/** The coin in a market's symbol; a testnet chart (`BTCUSD_TESTNET`) trades the same one. */
const coinIn = (symbol: string): string => symbol.replace(/_TESTNET$/, '').replace(/[-_]?(PERP|SWAP)$/, '').replace(/(USDT|USDC|USD|BUSD|FDUSD)$/, '').replace(/[-_]$/, '');

/**
 * Whether a chart is of a market priced in USDC beside the same in USDT. Deribit and WOOFi have no other dollar: there
 * it says nothing of which is meant. Bybit calls its own `BTCPERP`.
 */
export function inUsdc(market: string): boolean {
  const m = parseMarket(market);
  return !!m && !/^(deribit|woofi)-/.test(m.venue) && (m.symbol.endsWith('USDC') || (m.venue === 'bybit-perp' && m.symbol.endsWith('PERP')));
}

/**
 * The coin a market of any exchange trades as on a venue: BTC for
 * `binance-perp:BTCUSDT` as for `hyperliquid-perp:BTCUSD`, BTC-USDC for
 * `binance-perp:BTCUSDC` where the venue has it priced so, kPEPE for 1000PEPE
 * on Hyperliquid. Null when the venue has no such perpetual.
 */
export function coinOfMarket(market: string, known: Known): string | null {
  const m = parseMarket(market);
  if (!m || m.venue === 'index' || !known) return null;
  const base = coinIn(m.symbol);
  const names = base.startsWith('1000') ? [base, `k${base.slice(4)}`] : [base];
  return (inUsdc(market) ? names.map(usdcPerp).find((c) => known.has(c)) : undefined) ?? names.find((c) => known.has(c)) ?? null;
}

/** The spot pair of a market's coin on a venue, `BTC/USDT`; null where it trades none. */
export function spotOfMarket(market: string, known: Known): string | null {
  const m = parseMarket(market);
  if (!m || m.venue === 'index' || !known) return null;
  const pair = spotPair(coinIn(m.symbol));
  return known.has(pair) ? pair : null;
}

/** The coins a perpetual of the catalogue goes by on its own exchange, the first its plain name; none where it is priced in another coin or dollar (`ETHBTC`, `BTCUSD1`): tradoor sends no orders there. */
export const coinsOf = (p: { base: string; quote: string }): string[] => {
  const names = [p.base, `k${p.base.replace(/^1000/, '')}`];
  return p.quote === 'USDC' ? names.map(usdcPerp) : /^USDT?$/.test(p.quote) ? names : [];
};

/** A perpetual's market among those of one exchange: priced in USDC for `BTC-USDC`, and never for `BTC`; none for a spot pair. */
export function productFor<T extends Listed>(list: T[], coin: string): T | undefined {
  if (isSpot(coin)) return undefined;
  const base = baseOf(coin);
  const of = list.filter((p) => (isUsdc(coin) ? p.quote === 'USDC' : /^USDT?$/.test(p.quote)));
  const plain = base.replace(/^k(?=[A-Z])/, '').toUpperCase();
  return of.find((p) => p.base === base) ?? of.find((p) => p.base.toUpperCase() === plain) ?? (plain === base ? undefined : of.find((p) => p.base === `1000${plain}`));
}

/** Whose chart stands in for a market priced in USDC that tradoor has no chart of on its own exchange (Bitget's). */
const STANDS_IN = ['binance-perp', 'bybit-perp'];

/** Their markets in USDC, the first to stand in first. */
export const standIns = <T extends Listed>(products: T[]): T[] => STANDS_IN.flatMap((v) => products.filter((p) => p.venue === v && p.quote === 'USDC'));

/** The market a perpetual of an account is looked at on: its own exchange's; else, priced in USDC, another's in USDC, where the Trade panel trades the same one. */
export function chartFor<T extends Listed>(products: T[], venue: Venue, coin: string): T | undefined {
  for (const v of [VENUE_INFO[venue].chart, ...(isUsdc(coin) ? STANDS_IN : [])]) {
    const p = productFor(products.filter((x) => x.venue === v), coin);
    if (p) return p;
  }
  return undefined;
}

/** What an exchange's perpetuals are priced in, where it is not told apart by the coin. */
const dollarOf = (venue: Venue): string => (venue === 'hyperliquid' || venue === 'lighter' ? 'USD' : 'USDT');
/** A coin's market in full, base and quote: BTCUSDT, BTCUSDC, BTCUSD; a spot pair as it is. */
export const tickerOf = (venue: Venue, coin: string): string => (isSpot(coin) ? coin : isUsdc(coin) ? `${baseOf(coin)}USDC` : coin + dollarOf(venue));

/** The market orders go to from a chart priced in USDC on an exchange that has the coin in USDT alone; null where they go to the chart's own. */
export const elsewhere = (market: string, venue: Venue, coin: string | null): string | null => (coin && inUsdc(market) && !isUsdc(coin) && dollarOf(venue) === 'USDT' ? tickerOf(venue, coin) : null);
