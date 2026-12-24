/**
 * A perpetual's funding as it stands, for the Trade panel: the rate the next
 * settlement pays (positive where longs pay shorts), as the exchange has it,
 * and when that is. Hyperliquid and Lighter both settle every hour, on the
 * hour; the others every one to eight, coin by coin.
 * Read from the exchange's own public endpoint, a minute apart at most.
 */
import { baseOf, isUsdc, type Network, type Venue } from './protocol';

const HL: Record<Network, string> = { mainnet: 'https://api.hyperliquid.xyz', testnet: 'https://api.hyperliquid-testnet.xyz' };
const LIGHTER: Record<Network, string> = { mainnet: 'https://mainnet.zklighter.elliot.ai', testnet: 'https://testnet.zklighter.elliot.ai' };
const HOUR = 3_600_000;

/** The rate the next settlement pays, and when that is. */
export interface FundingNow {
  rate: number;
  next: number;
}

/** The next settlement of a coin funded every so many hours, counted from midnight UTC. */
export const nextFunding = (now: number, hours = 1): number => (Math.floor(now / (hours * HOUR)) + 1) * hours * HOUR;

/** `hh:mm:ss` until then. */
export const countdown = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, '0')).join(':');
};

const json = async (url: string, init?: RequestInit): Promise<any> => (await fetch(url, init)).json();
/** BingX and Bitunix answer no page: read through tradoor's market relay. */
const relayed = (url: string): Promise<any> => json(`/api/relay/rest?url=${encodeURIComponent(url)}`);
/** A rate as the exchange writes it; null where it gives none. */
const rateOf = (v: unknown): number => (v === undefined || v === null || v === '' ? NaN : Number(v));

/** A coin's symbol there: with one ending where it is priced in USDT, another in USDC. */
const named = (coin: string, usdt: string, usdc: string): string => baseOf(coin) + (isUsdc(coin) ? usdc : usdt);

const READ: Record<Venue, ((coin: string, network: Network) => Promise<FundingNow>) | null> = {
  hyperliquid: async (coin, network) => {
    const [meta, ctxs] = (await json(`${HL[network]}/info`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }) })) as [{ universe: { name: string }[] }, { funding?: string }[]];
    return { rate: rateOf(ctxs[meta.universe.findIndex((u) => u.name === coin)]?.funding), next: nextFunding(Date.now()) };
  },
  lighter: async (coin, network) => {
    // It lists its rate beside other exchanges', each as eight hours' worth: an hour is an eighth.
    const d = (await json(`${LIGHTER[network]}/api/v1/funding-rates`)) as { funding_rates?: { exchange: string; symbol: string; rate: number }[] };
    return { rate: rateOf(d.funding_rates?.find((x) => x.exchange === 'lighter' && x.symbol === coin)?.rate) / 8, next: nextFunding(Date.now()) };
  },
  // The demos and testnets keep rates of their own, or made up: the real exchange's.
  bitget: async (coin) => {
    const f = (await json(`https://api.bitget.com/api/v3/market/current-fund-rate?category=${isUsdc(coin) ? 'USDC' : 'USDT'}-FUTURES&symbol=${named(coin, 'USDT', 'PERP')}`)).data?.[0];
    return { rate: rateOf(f?.fundingRate), next: nextFunding(Date.now(), Number(f?.fundingRateInterval) || 8) };
  },
  gate: async (coin) => {
    const f = await json(`https://api.gateio.ws/api/v4/futures/usdt/contracts/${coin}_USDT`);
    return { rate: rateOf(f.funding_rate), next: Number(f.funding_next_apply) * 1000 };
  },
  binance: async (coin) => {
    const f = await json(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${named(coin, 'USDT', 'USDC')}`);
    return { rate: rateOf(f.lastFundingRate), next: Number(f.nextFundingTime) };
  },
  bybit: async (coin) => {
    const f = (await json(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${named(coin, 'USDT', 'PERP')}`)).result?.list?.[0];
    return { rate: rateOf(f?.fundingRate), next: Number(f?.nextFundingTime) };
  },
  okx: async (coin) => {
    const f = (await json(`https://openapi.okx.com/api/v5/public/funding-rate?instId=${coin}-USDT-SWAP`)).data?.[0];
    return { rate: rateOf(f?.fundingRate), next: Number(f?.fundingTime) };
  },
  bingx: async (coin) => {
    const f = (await relayed(`https://open-api.bingx.com/openApi/swap/v2/quote/premiumIndex?symbol=${named(coin, '-USDT', '-USDC')}`)).data;
    return { rate: rateOf(f?.lastFundingRate), next: Number(f?.nextFundingTime) };
  },
  bitunix: async (coin) => {
    // Told in percent.
    const f = (await relayed(`https://fapi.bitunix.com/api/v1/futures/market/funding_rate?symbol=${named(coin, 'USDT', 'USDC')}`)).data;
    return { rate: rateOf(f?.fundingRate) / 100, next: Number(f?.nextFundingTime) };
  },
  paper: null,
};

const seen = new Map<string, { at: number; funding: FundingNow | null }>();

/** A coin's funding now, or null where the exchange gives none. Kept a minute. */
export async function fundingNow(venue: Venue, network: Network, coin: string): Promise<FundingNow | null> {
  const key = `${venue}|${network}|${coin}`;
  const kept = seen.get(key);
  if (kept && Date.now() - kept.at < 60_000 && (!kept.funding || kept.funding.next > Date.now())) return kept.funding;
  let funding: FundingNow | null;
  try {
    funding = (await READ[venue]?.(coin, network)) ?? null;
  } catch {
    funding = kept?.funding ?? null;
  }
  if (funding && !(Number.isFinite(funding.rate) && funding.next > 0)) funding = null;
  seen.set(key, { at: Date.now(), funding });
  return funding;
}
