/**
 * What the page and the trade worker say to each other. The worker holds the
 * trading keys, one socket per exchange and network, and every account as the
 * exchange reports it; the page asks for orders and draws what it reports.
 *
 * Accounts are as many as one likes, on any venue below, each with its own
 * key, or none when it is only watched. They are named by an id of tradoor's
 * own, never by their key.
 */
export type Venue = 'hyperliquid' | 'lighter' | 'bitget' | 'gate' | 'binance' | 'bybit' | 'okx' | 'bingx' | 'bitunix' | 'paper';
export type Network = 'mainnet' | 'testnet';
export type Mode = 'trade' | 'watch';
export type Tif = 'Gtc' | 'Alo' | 'Ioc';

/**
 * What the page knows of each venue: its name, the chart market it trades,
 * the networks open to it, what its test network is called, and how an
 * account is added (a wallet that signs, or an API key pasted). A venue added
 * to tradoor is a line here and a module in `venues/`.
 */
export interface VenueInfo {
  name: string;
  /** The charts' venue whose markets it trades: `bitget-perp`. */
  chart: string;
  /** The charts' venue of its spot markets, where tradoor trades those too: `bitget-spot`. */
  spot?: string;
  /** Its test network has no spot, perpetuals alone. */
  spotLive?: boolean;
  /** Its spot coins are a wallet of their own, beside the account's value and not in it. */
  spotApart?: boolean;
  networks: readonly Network[];
  /** Its test network in words: Testnet, Demo. */
  test: string;
  /** `none`: no account to add, tradoor's own (training). */
  connect: 'wallet' | 'apiKey' | 'none';
  /** An API key that comes with a passphrase of the account's choosing (Bitget's, OKX's). */
  passphrase?: boolean;
  /** It takes signed requests straight from a page: tradoor's server carries them only where a network blocks the exchange. */
  direct?: boolean;
  /** A key may be a pair made here, its private half never shown: what Binance lets trade from any address. */
  keyPair?: boolean;
  /** The base tier's fees, as fractions of an order's worth: what a P&L to come is shown after. */
  fee: { maker: number; taker: number };
  /** Pretend money (training): no cap on what one order is worth; the price band and slippage still hold. */
  uncapped?: boolean;
}

export const VENUE_INFO: Record<Venue, VenueInfo> = {
  hyperliquid: { name: 'Hyperliquid', chart: 'hyperliquid-perp', networks: ['mainnet', 'testnet'], test: 'Testnet', connect: 'wallet', fee: { maker: 0.00015, taker: 0.00045 } },
  // Lighter's standard accounts pay none.
  lighter: { name: 'Lighter', chart: 'lighter-perp', networks: ['mainnet', 'testnet'], test: 'Testnet', connect: 'wallet', fee: { maker: 0, taker: 0 } },
  bitget: { name: 'Bitget', chart: 'bitget-perp', spot: 'bitget-spot', networks: ['mainnet'], test: 'Demo', connect: 'apiKey', passphrase: true, fee: { maker: 0.0002, taker: 0.0006 } },
  gate: { name: 'Gate', chart: 'gate-perp', spot: 'gate-spot', spotApart: true, networks: ['mainnet'], test: 'Testnet', connect: 'apiKey', fee: { maker: 0.0002, taker: 0.0005 } },
  binance: { name: 'Binance', chart: 'binance-perp', spot: 'binance-spot', spotApart: true, networks: ['mainnet'], test: 'Demo', connect: 'apiKey', direct: true, keyPair: true, fee: { maker: 0.0002, taker: 0.0005 } },
  bybit: { name: 'Bybit', chart: 'bybit-perp', spot: 'bybit-spot', networks: ['mainnet'], test: 'Testnet', connect: 'apiKey', direct: true, fee: { maker: 0.0002, taker: 0.00055 } },
  okx: { name: 'OKX', chart: 'okx-perp', spot: 'okx-spot', networks: ['mainnet'], test: 'Demo', connect: 'apiKey', passphrase: true, direct: true, fee: { maker: 0.0002, taker: 0.0005 } },
  bingx: { name: 'BingX', chart: 'bingx-perp', spot: 'bingx-spot', spotLive: true, spotApart: true, networks: ['mainnet'], test: 'Demo', connect: 'apiKey', fee: { maker: 0.0002, taker: 0.0005 } },
  // Its spot API takes no order that fills at once or not at all, and tells no page of its fills: perpetuals alone.
  bitunix: { name: 'Bitunix', chart: 'bitunix-perp', networks: ['mainnet'], test: 'Testnet', connect: 'apiKey', fee: { maker: 0.0002, taker: 0.0006 } },
  // Training: paper trading on Binance's prices, the account kept by tradoor's server (venues/paper.ts).
  paper: { name: 'Training', chart: 'binance-perp', networks: ['testnet'], test: 'Training', connect: 'none', fee: { maker: 0.0002, taker: 0.0005 }, uncapped: true },
};

/** The exchanges an account can be added for: training's is there for every signed-in browser on its own. */
export const ADDABLE = (Object.keys(VENUE_INFO) as Venue[]).filter((v) => VENUE_INFO[v].connect !== 'none');
/** The exchanges open to every account; the others are the admin's alone for now (the server's `OPEN_EXCHANGES`). */
export const OPEN_VENUES: readonly Venue[] = ['bitget'];
/** Those still being tried out: the admin's on tradoor's own site, and nobody else's, a self-run server's owner included (the server's `TRIED_EXCHANGES`). */
export const TRIED_VENUES: readonly Venue[] = ['binance', 'bybit', 'okx', 'bingx', 'bitunix'];
/** The exchanges an account may be added on here: the open ones, with `every` the others too, and with `trying` those being tried out. */
export const addable = (every: boolean, trying: boolean): Venue[] => ADDABLE.filter((v) => (TRIED_VENUES.includes(v) ? trying : every || OPEN_VENUES.includes(v)));

export const VENUE_LIST = Object.keys(VENUE_INFO) as Venue[];

/** Training's one account, kept by tradoor's server for a signed-in browser: its id in the order system. */
export const PAPER_ID = 'paper';
export const VENUE_NAME = Object.fromEntries(VENUE_LIST.map((v) => [v, VENUE_INFO[v].name])) as Record<Venue, string>;
/** A network in words for a venue: Testnet, Demo, or nothing for the real one. */
export const netName = (venue: Venue, network: Network): string => (network === 'testnet' ? VENUE_INFO[venue].test : '');

/** The charts' venue of the spot markets an account trades beside its perpetuals; undefined where it has perpetuals alone. */
export const spotOn = (a: Pick<AccountRef, 'venue' | 'network'>): string | undefined => (a.network === 'testnet' && VENUE_INFO[a.venue].spotLive ? undefined : VENUE_INFO[a.venue].spot);

/** An account as tradoor keeps it: everything but its key. */
export interface AccountRef {
  id: string;
  venue: Venue;
  network: Network;
  /** The owner's own address. */
  owner: string;
  /** What the person calls it. */
  label: string;
  mode: Mode;
  /** Hyperliquid: the trading key's address. Lighter: the API key's public key. Bitget: the API key (not its secret). */
  agent: string | null;
  /** Lighter: the account's index, and the index the API key sits at. */
  accountIndex?: number;
  apiKeyIndex?: number;
  /** When the exchange stops taking the key, ms; 0 for never. */
  validUntil: number;
  /** Bybit, Bitget: a key the exchange made for tradoor by Connect with Bybit or Bitget, bound to tradoor's server, so every request of it goes through there. */
  bound?: boolean;
  created: number;
  /** The tradoor account it is kept for (the server's one-way name of it): shown and opened only while that account is signed in. */
  holder?: string;
}

/**
 * A spot market goes by its pair, `BTC/USDT`, where a perpetual goes by its coin alone, `BTC`; and one priced in
 * USDC, on an exchange whose others are in USDT, by `BTC-USDC`: in orders, books, fills and markets alike, so the
 * three never mix.
 */
export const isSpot = (coin: string): boolean => coin.includes('/');
export const isUsdc = (coin: string): boolean => coin.endsWith('-USDC');
export const usdcPerp = (base: string): string => `${base}-USDC`;
/** Which of them a market is: exchanges keep their lists apart by it. */
export type MarketKind = 'perp' | 'usdc' | 'spot';
export const kindOf = (coin: string): MarketKind => (isSpot(coin) ? 'spot' : isUsdc(coin) ? 'usdc' : 'perp');
/** The coin a market trades: `BTC` of `BTC/USDT`, of `BTC-USDC`, and of `BTC`. */
export const baseOf = (coin: string): string => (isUsdc(coin) ? coin.slice(0, -5) : coin.split('/')[0]!);
/** What tradoor's spot markets are priced in. */
export const SPOT_QUOTE = 'USDT';
export const spotPair = (base: string): string => `${base}/${SPOT_QUOTE}`;

/** A coin an account owns on spot. */
export interface Holding {
  /** `BTC`. */
  asset: string;
  /** Its market, `BTC/USDT`; null where tradoor trades none for it (USDT itself, a coin with no such pair). */
  coin: string | null;
  amount: number;
  /** Free to sell: the rest is held by open orders. */
  available: number;
  /** In USD, as the exchange last said it; 0 where it does not. */
  value: number;
}

/** A market of a venue, by its coin: what sizes and prices it takes. */
export interface MarketInfo {
  coin: string;
  szDecimals: number;
  /** Decimals a price may have; for Hyperliquid, 6 − szDecimals at most and five significant figures. */
  pxDecimals: number;
  maxLeverage: number;
  /** The smallest order, in USD. */
  minUsd: number;
}

export interface Position {
  coin: string;
  /** Signed: below zero is short. */
  size: number;
  entry: number;
  value: number;
  pnl: number;
  roe: number;
  liquidation: number | null;
  leverage: number;
  cross: boolean;
  margin: number;
  /** Funding since the position opened: taken above zero, paid below. */
  funding: number;
  /** What the exchange must find behind it, its maintenance margin, as a share of its value; absent until told. */
  maint?: number;
  /** What stands behind it over that maintenance, where the exchange says it itself: liquidated at 1 (trade/mmr). */
  mmr?: number;
}

export interface OpenOrder {
  coin: string;
  oid: number;
  cloid: string | null;
  buy: boolean;
  price: number;
  size: number;
  origSize: number;
  /** In words: Limit, Stop Market, Take Profit Limit… */
  kind: string;
  trigger: number | null;
  triggerCondition: string;
  reduceOnly: boolean;
  /** The take profit or stop for the whole position. */
  positionTpsl: boolean;
  tif: string | null;
  time: number;
}

/** One funding payment on a position: taken above zero, paid below. */
export interface FundingPay {
  coin: string;
  time: number;
  amount: number;
  /** The rate it was charged at, a share per period; NaN where the exchange gives none. */
  rate: number;
  /** The position it was charged on, signed where the exchange says which side (0 where it does not). */
  size: number;
}

/** An order no longer open: filled, cancelled, rejected, triggered. */
export interface PastOrder extends OpenOrder {
  status: string;
  statusTime: number;
}

export interface Fill {
  coin: string;
  price: number;
  size: number;
  buy: boolean;
  time: number;
  /** Open Long, Close Short… */
  dir: string;
  pnl: number;
  fee: number;
  oid: number;
  tid: number;
  /** The exchange's own id of the fill, where `tid` is only this page's number for it. */
  xid?: string;
  /** Taken from the book (taker), not rested on it. */
  crossed: boolean;
  /** tradoor's own id of the order, where the exchange gives it back. */
  cloid?: string;
}

export interface AccountState {
  /** The exchange's own number of the account, where it says: the same whichever key opens it, on every device. */
  uid?: string;
  value: number;
  marginUsed: number;
  notional: number;
  /** Free to open positions with. */
  withdrawable: number;
  /** The same for the perpetuals priced in USDC, where an exchange has them. */
  usdcFree?: number;
  positions: Position[];
  orders: OpenOrder[];
  fills: Fill[];
  /** For the tickets' coins: the leverage set, and the most a buy or a sell can be, in coins. */
  assetData: Record<string, { leverage: number; cross: boolean; maxBuy: number; maxSell: number }>;
  /** What it owns on spot, where tradoor trades the exchange's spot; absent until read. */
  holdings?: Holding[];
  /** A long and a short of one coin held apart (Bitget's hedge mode); else one position a coin, each order netted into it. */
  twoSided?: boolean;
  at: number;
}

/**
 * The money of an account's futures side, for the list of what it holds: where spot is an account of its own
 * (Gate, Binance, BingX) or tradoor trades none there, `holdings` leaves it out. To be shown, never spent from:
 * a spot order is weighed against `holdings` alone. Null where one account holds both, or it is empty.
 */
export function futuresMoney(a: Pick<AccountRef, 'venue' | 'network'>, s: AccountState | null | undefined): Holding | null {
  if (!s || !(s.value > 0) || (spotOn(a) && !VENUE_INFO[a.venue].spotApart)) return null;
  const asset = a.venue === 'hyperliquid' || a.venue === 'lighter' ? 'USDC' : (s.usdcFree ?? 0) > 0 ? 'USDT + USDC' : 'USDT';
  return { asset, coin: null, amount: s.value, available: Math.min(s.value, Math.max(0, s.withdrawable)), value: s.value };
}

/** What is free to open a position of a coin with. */
export const freeFor = (s: AccountState | null | undefined, coin: string | null | undefined): number => (coin && isUsdc(coin) ? s?.usdcFree : undefined) ?? s?.withdrawable ?? 0;

export type Link = 'connecting' | 'open' | 'closed';

/** One thing done to an account: what was asked, and how it went. */
export interface Activity {
  id: number;
  account: string;
  at: number;
  what: string;
  state: 'sent' | 'ok' | 'refused';
  detail: string;
  /** From signing to the exchange's answer. */
  ms: number;
  /** Taken by the exchange, then cancelled by it: a post-only that would cross, a reduce-only with nothing to reduce. */
  late?: boolean;
}

/** Limits every order is held to before it is signed. */
export interface Guards {
  /** The most one order may be worth, USD; 0 for no limit. */
  maxUsd: number;
  /** How far past the best price a limit may be, as a fraction. */
  band: number;
  /** A market order's worst price, as a fraction past the best. */
  slippage: number;
}

/** How a close that went through begins when something of the position's TP / SL stays: anything else a close answers is why it did not. */
export const LEFT = 'Closed, but its TP / SL could not be taken off';

export const DEFAULT_GUARDS: Guards = { maxUsd: 25_000, band: 0.05, slippage: 0.01 };

/** An order that takes a position off at a price — its TP or SL — kept by the venue as the position's own or as a reduce-only trigger (Hyperliquid's entry-attached ones). */
export const isExit = (o: OpenOrder): boolean => o.positionTpsl || (o.reduceOnly && o.trigger !== null);

export type Kind = 'market' | 'limit' | 'stop' | 'stopLimit';

export interface OrderRequest {
  coin: string;
  buy: boolean;
  /** In coins. */
  size: number;
  kind: Kind;
  /** A limit's price, or a stop-limit's once triggered. */
  price?: number;
  /** A stop's trigger. */
  trigger?: number;
  tif?: Tif;
  reduceOnly?: boolean;
  /** Take profit and stop for the entry: live once it fills. */
  tp?: number;
  sl?: number;
  guards: Guards;
}

/** How the keys are kept: by this device alone, or also behind a passphrase. */
export interface VaultState {
  kind: 'device' | 'passphrase';
  locked: boolean;
  /** Minutes without an order before it locks again; 0 for never. */
  autoLock: number;
}

/** What TWAP does when the price leaves its bounds: waits, stops, does the rest at once, or closes the position. */
export type BoundsAction = 'pause' | 'abort' | 'finish' | 'close';

interface AlgoBase {
  account: string;
  coin: string;
  buy: boolean;
  /** In coins, all of it. */
  size: number;
  reduceOnly: boolean;
}

/**
 * Algorithms that run in the trade worker, on any account: a chase that
 * follows the best price with a post-only order, a TWAP of slices over time,
 * a scale of orders across a range, a swarm of market slices at once.
 */
export type AlgoSpec =
  | (AlgoBase & {
      kind: 'chase';
      /** On the other side of the spread, one tick inside it: still a maker, as near as can be. */
      aggressive: boolean;
      /** Ticks back from the best price; with `stalk`, a distance instead. */
      offset: number;
      stalk: { mode: 'maintain' | 'trail'; distance: number } | null;
      /** How far it may follow the price away from where it began, a fraction; 0 until filled. */
      chaseTo: number;
      /** Minutes it may take; 0 for as long as it takes. */
      minutes: number;
      /** At its limit or its time: cancelled, left resting, or the rest taken at the market. */
      onEnd: 'cancel' | 'keep' | 'market';
    })
  | (AlgoBase & {
      kind: 'twap';
      minutes: number;
      lots: number;
      /** How far each slice's time may stray from even spacing, a fraction of the interval. */
      jitter: number;
      /** How far each slice's size may stray from even, a fraction. */
      irregular: number;
      bounds: { low: number; high: number; action: BoundsAction } | null;
      /** Each slice at the market, or chased for part of its interval first. */
      slice: 'market' | 'chase';
      /** The part of its interval a chased slice may take. */
      timeout: number;
      /** A chased slice not filled by then: the rest at the market, or added to the next slice. */
      onTimeout: 'market' | 'next';
    })
  | (AlgoBase & {
      kind: 'scale';
      from: number;
      to: number;
      count: number;
      /** −1 bunches the orders towards `from`, +1 towards `to`; the same for their sizes. */
      priceSkew: number;
      sizeSkew: number;
      postOnly: boolean;
    })
  | (AlgoBase & { kind: 'swarm'; lots: number; irregular: number })
  | (AlgoBase & {
      kind: 'when';
      conditions: Condition[];
      /** All at once, or the first. */
      join: 'and' | 'or';
      /** What happens once they are met: an order, or an algorithm. */
      then: { kind: 'order'; req: Omit<OrderRequest, 'guards'> } | { kind: 'algo'; spec: Exclude<AlgoSpec, { kind: 'when' }> };
    });

export type Timeframe = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '1d';
export const TIMEFRAMES: Timeframe[] = ['1m', '5m', '15m', '30m', '1h', '4h', '1d'];

/**
 * What a conditional order waits for: a coin's price over or under a level,
 * one coin's price in another's, a candle closing over or under a level, a
 * candle's volume in dollars, or a time.
 */
export type Condition =
  | { kind: 'price'; coin: string; above: boolean; value: number }
  | { kind: 'ratio'; coin: string; of: string; above: boolean; value: number }
  | { kind: 'close'; coin: string; tf: Timeframe; above: boolean; value: number }
  | { kind: 'volume'; coin: string; tf: Timeframe; above: boolean; value: number }
  | { kind: 'time'; at: number };

export interface AlgoState {
  id: string;
  spec: AlgoSpec;
  status: 'running' | 'paused' | 'done' | 'stopped' | 'failed';
  started: number;
  ended: number;
  filled: number;
  avg: number;
  lotsDone: number;
  lotsTotal: number;
  detail: string;
  /** A TWAP's last slice and its next, while one is to come: the page counts down between them. */
  sliceAt?: number;
  nextAt?: number;
}

/** What a venue's book says now, by coin. */
export type Books = Record<string, { bid: number; ask: number }>;

export type ToWorker =
  /** `auth`: the headers tradoor's server knows this browser by, for the order system's relay. */
  /** `core`: on the order core in Rust, where it runs the exchange. */
  | { t: 'start'; signers: { hyperliquid: string; lighter: string }; core: boolean; auth: Record<string, string> }
  /** The training account on or off: on for a browser signed in, where training or the order system is open. */
  | { t: 'paper'; on: boolean; auth: Record<string, string> }
  | { t: 'addWatch'; id: number; venue: Venue; network: Network; owner: string; label: string; accountIndex?: number }
  | { t: 'newAgent'; id: number; network: Network; owner: string; validUntil: number }
  | { t: 'approveAgent'; id: number; network: Network; owner: string; label: string; agent: string; action: unknown; nonce: number; signature: { r: string; s: string; v: number } }
  | { t: 'importKey'; id: number; venue: Venue; network: Network; owner: string; label: string; key: string; accountIndex?: number; apiKeyIndex?: number }
  /** An exchange's own API key, its secret and passphrase: kept once the exchange takes a login signed with it. */
  /** A key pair made and its private half held for the `apiKey` that follows with no secret; the answer is the public half. */
  | { t: 'keyPair'; id: number }
  | { t: 'apiKey'; id: number; venue: Venue; network: Network; label: string; apiKey: string; secret: string; passphrase: string }
  /** Bybit's code from its consent page: tradoor's server trades it for a key, which comes to the worker alone. */
  | { t: 'bybitOauth'; id: number; label: string; code: string }
  | { t: 'bitgetOauth'; id: number; label: string; serial: string }
  | { t: 'lighterKey'; id: number; network: Network; owner: string; accountIndex: number; apiKeyIndex: number }
  | { t: 'lighterRegister'; id: number; network: Network; owner: string; label: string; accountIndex: number; apiKeyIndex: number; l1Sig: string }
  | { t: 'rename'; account: string; label: string }
  | { t: 'remove'; account: string }
  | { t: 'removeAll' }
  | { t: 'vault'; id: number; op: 'unlock' | 'lock' | 'set' | 'clear'; passphrase?: string; autoLock?: number }
  | { t: 'follow'; venue: Venue; network: Network; coins: string[]; tickets: { account: string; coin: string }[]; ladders: string[] }
  | { t: 'order'; id: number; account: string; req: OrderRequest }
  | { t: 'cancel'; id: number; account: string; orders: { coin: string; oid: number }[] }
  | { t: 'move'; id: number; account: string; order: OpenOrder; price: number }
  | { t: 'leverage'; id: number; account: string; coin: string; leverage: number; cross: boolean }
  | { t: 'exits'; id: number; account: string; coin: string; tp: number | null; sl: number | null; share?: number }
  | { t: 'margin'; id: number; account: string; coin: string; usd: number }
  | { t: 'flatten'; id: number; account: string | null; coin: string | null; long?: boolean; guards: Guards }
  | { t: 'history'; id: number; account: string }
  | { t: 'funding'; id: number; account: string; since: number }
  | { t: 'algo'; id: number; spec: AlgoSpec; guards: Guards }
  | { t: 'algoStop'; algo: string };

export type FromWorker =
  /** `held`: this browser's own are not known yet, being opened or tradoor's server not answering. */
  | { t: 'accounts'; accounts: AccountRef[]; held?: 'opening' | 'unanswered' }
  /** `sameFills`: its fills are those sent last (left out, empty here): the page keeps its own. */
  | { t: 'state'; account: string; state: AccountState; sameFills?: boolean }
  /** An account that could not be read, and why; null once it has been. */
  | { t: 'unread'; account: string; why: string | null }
  | { t: 'link'; venue: Venue; network: Network; link: Link }
  /** How long the exchange's socket took to answer a ping, ms; `relayed`: through tradoor's server, until the exchange answers this network itself. */
  | { t: 'rtt'; venue: Venue; network: Network; ms: number; relayed?: boolean }
  | { t: 'books'; venue: Venue; network: Network; books: Books }
  | { t: 'depth'; venue: Venue; network: Network; coin: string; bids: [number, number][]; asks: [number, number][] }
  | { t: 'markets'; venue: Venue; network: Network; markets: MarketInfo[] }
  /** An exchange that would not start (down, unreachable), and why; null once it has. */
  | { t: 'venueDown'; venue: Venue; network: Network; error: string | null }
  | { t: 'activity'; activity: Activity }
  | { t: 'vault'; vault: VaultState }
  | { t: 'algos'; algos: AlgoState[] }
  | { t: 'reply'; id: number; error: string | null; data?: unknown }
  | { t: 'error'; message: string };
