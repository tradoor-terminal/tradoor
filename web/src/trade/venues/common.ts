/**
 * What every venue in the trade worker shares: a hub per venue and network
 * (one socket, the markets, the best bids and asks, however many accounts
 * there are), an account's connection on it, and the guards every order is
 * held to before it is signed.
 */
import type { AccountRef, AccountState, Books, Fill, FromWorker, FundingPay, Guards, Link, MarketInfo, OpenOrder, OrderRequest, PastOrder } from '../protocol';

/** What the worker gives a venue. */
export interface Env {
  say(m: FromWorker): void;
  /** An account's key for one use, wiped by the caller; throws `locked` while the keys are locked. `quiet`: for a
   *  read tradoor makes by itself, which does not count as using them, so the auto-lock still comes. */
  secret(account: string, quiet?: boolean): Promise<Uint8Array | null>;
  /** Notes an order on its way: called again with how it went. `late`: the exchange undid it after taking it, so the page says so aloud. */
  activity(account: string, what: string): (state: 'sent' | 'ok' | 'refused', detail: string, late?: boolean) => void;
  /** The day the exchange stops taking an account's key, where it moved: a key can be renewed there and stay the same. */
  expires?(account: string, until: number): void;
  /** The headers tradoor's server knows this browser by: for the relay to an exchange's private REST API. */
  auth(): Record<string, string>;
}

export interface Hub {
  markets: Map<string, MarketInfo>;
  books: Books;
  link: Link;
  start(): Promise<void>;
  add(conn: Conn): void;
  remove(id: string): void;
  follow(coins: string[], tickets: { account: string; coin: string }[], ladders: string[]): void;
  /** Coins an algorithm watches, followed beside the panels' own. */
  want(owner: string, coins: string[]): void;
  /** The latest candles, oldest first: their start, prices and volume in dollars. */
  candles(coin: string, tf: string, count: number): Promise<Candle[]>;
  /** The best bid and ask now, asked of the exchange when the stream has none yet (where the venue can). */
  best?(coin: string): Promise<{ bid: number; ask: number }>;
  close(): void;
}

export interface Conn {
  ref: AccountRef;
  state: AccountState;
  /** Called on the hub's socket opening: subscribe what this account needs. */
  subscribe(): void;
  unsubscribe(): void;
  place(req: OrderRequest): Promise<string | null>;
  cancel(orders: { coin: string; oid: number }[]): Promise<string | null>;
  move(order: OpenOrder, price: number): Promise<string | null>;
  leverage(coin: string, leverage: number, cross: boolean): Promise<string | null>;
  /** The position's take profit or stop (or both): for all of it, replacing the one there; or, with a `share`
   *  under 1, a part of it besides the others (one of each at a time). */
  exits(coin: string, tp: number | null, sl: number | null, share?: number): Promise<string | null>;
  /** USD added to an isolated position's margin; absent where tradoor cannot do it on that exchange. */
  margin?(coin: string, usd: number): Promise<string | null>;
  /** `long`: that side alone, where a coin is held both ways (hedge mode). */
  flatten(coin: string | null, guards: Guards, long?: boolean): Promise<string | null>;
  history(): Promise<PastOrder[]>;
  /** Funding paid and taken since a time, newest first; what the exchange keeps (Bitget 90 days, others more). */
  fundingHistory(since: number): Promise<FundingPay[]>;
  /** The smallest step a price may move at that price. */
  tick(coin: string, price: number): number;
  /** An algo's own orders, by tradoor's id for each: placed (several at once), changed, cancelled, and how each stands. */
  childPlace(children: Child[], what: string | null): Promise<string | null>;
  childMove(child: Child, what: string | null): Promise<string | null>;
  /** A move here could add to an order what filled on the way: an algo takes it off and places another instead. */
  readonly childAnew?: boolean;
  childCancel(children: Child[], what: string | null): Promise<string | null>;
  /** `known`: the exchange has shown it at all — open, done, or a fill. An order just placed may not be shown yet. */
  childState(child: Child): ChildNow;
  /**
   * The exchange asked what became of an algo's order, for `childState` to know: `absent`, it has none by that name;
   * `refused`, it would not say; `unanswered`, no word came.
   */
  childLook?(child: Child): Promise<Look>;
  /** A new id for a child order of that coin; `market`, for one to fill at once whatever the price. */
  childId(coin: string, market?: boolean): string;
}

export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  usd: number;
}

export const TF_MS: Record<string, number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000, '1h': 3_600_000, '4h': 14_400_000, '1d': 86_400_000 };

/** The panels' coins and the algorithms', followed as one: what `follow` and `want` share. */
export class Follows {
  private last: [string[], { account: string; coin: string }[], string[]] = [[], [], []];
  private wanted = new Map<string, string[]>();
  constructor(private apply: (coins: string[], tickets: { account: string; coin: string }[], ladders: string[]) => void) {}
  panels(coins: string[], tickets: { account: string; coin: string }[], ladders: string[]) {
    this.last = [coins, tickets, ladders];
    this.run();
  }
  want(owner: string, coins: string[]) {
    if (coins.length) this.wanted.set(owner, coins);
    else this.wanted.delete(owner);
    this.run();
  }
  /** The same panels again: for a venue whose list of markets has grown. */
  refresh() {
    this.run();
  }
  private run() {
    const [coins, tickets, ladders] = this.last;
    this.apply([...new Set([...coins, ...[...this.wanted.values()].flat()])], tickets, ladders);
  }
}

export type Look = 'open' | 'over' | 'absent' | 'refused' | 'unanswered';

/** An order an algo places and looks after. */
export interface Child {
  id: string;
  coin: string;
  buy: boolean;
  size: number;
  price: number;
  /** Post-only, resting, or immediate-or-cancel (a market slice when its price is past the book). */
  tif: 'Alo' | 'Gtc' | 'Ioc';
  reduceOnly: boolean;
}

/** What is known of an algo's order. `sure`: not only what has been heard of it so far, but how it ended, or that it is open. */
export interface ChildNow {
  open: boolean;
  remaining: number;
  filled: number;
  avg: number;
  known: boolean;
  sure?: boolean;
}

export const emptyState = (): AccountState => ({ value: 0, marginUsed: 0, notional: 0, withdrawable: 0, positions: [], orders: [], fills: [], assetData: {}, at: 0 });

/**
 * Whether an account's reads come through, told to the page each time that changes: figures never read are zeros
 * there, which is not what the account holds. One read before may miss two reads in a row unsaid, a moment's trouble
 * on the line; locked keys have the ticket's own word.
 */
export class Reading {
  private ever = false;
  private misses = 0;
  private told: string | null = null;
  constructor(private say: (why: string | null) => void) {}

  came(): void {
    this.ever = true;
    this.misses = 0;
    this.tell(null);
  }
  failed(why: string): void {
    if (/locked/.test(why) || (++this.misses < 3 && this.ever)) return;
    this.tell(why || 'no answer came');
  }
  private tell(why: string | null) {
    if (why === this.told) return;
    this.told = why;
    this.say(why);
  }
}

/**
 * An error that leaves it open whether the exchange took the order: no answer came, or the exchange does not know
 * itself. Such an order is kept and looked for, as one placed, until the account shows it or the wait runs out:
 * sent again unseen, a TWAP slice or a chase's order whose answer was lost could fill twice.
 */
export const unanswered = (no: string): boolean =>
  // Each venue's words for it: the API-key exchanges' "check the order before sending it again", Hyperliquid's socket
  // "No answer … in 10 s" and "The connection closed", a gateway's 5xx ("Hyperliquid answered 502"), the browser's own
  // failed fetch (Chrome "Failed to fetch", Safari "Load failed" and "The network connection was lost", Firefox "NetworkError").
  /check the order before|could not be reached|did not answer|no answer|connection closed|answered 5\d\d|timed? ?out|failed to fetch|load failed|networkerror|network connection/i.test(no);

/** Not an answer either way: worth asking again a little later. */
export const notNow = (no: string): boolean => unanswered(no) || /locked|fewer requests|was not sent|nothing was sent|wait a (moment|minute|few seconds)|try again|too[ _]many[ _]requests|too frequent|rate limit/i.test(no);
/** An exchange has no order by the name it was asked for, in tradoor's words or its own (BingX's spot says so in words alone, under a code for much else). */
export const NO_SUCH = /no such order|order[^.]*(not exist|not found|cannot be found)/i;

/** A move or a cancel refused as there is nothing to do it to: the order is over, or was never there. */
export const ENDED = /no such order|too late|order.*(not exist|not found|cannot be found|finished|closed|cancell?ed|filled)/i;

/** An exchange's fault of its own, after which it does not say whether the order was taken. */
export const ownFault = (exchange: string): string => `${exchange} had a fault of its own and may have taken it all the same: check the order before sending it again`;

export const num = (v: unknown): number => (v === null || v === undefined || v === '' ? 0 : Number(v));

/** Why an order may not go, or null: its size, the venue's smallest order, the person's limits. */
export function guard(m: MarketInfo, book: Books[string] | undefined, buy: boolean, size: number, price: number, g: Guards, reduceOnly: boolean): string | null {
  if (!(size > 0)) return `Below ${m.coin}'s smallest size, ${10 ** -m.szDecimals}`;
  if (!(price > 0)) return 'No price to order at';
  const worth = size * price;
  if (!reduceOnly && worth < m.minUsd) return `Worth $${worth.toFixed(2)}: the smallest order here is $${m.minUsd}`;
  if (g.maxUsd > 0 && worth > g.maxUsd) return `Worth $${Math.round(worth).toLocaleString('en-US')}, over your limit of $${g.maxUsd.toLocaleString('en-US')} an order`;
  if (book && book.bid > 0 && book.ask > 0 && g.band > 0) {
    if (buy && price > book.ask * (1 + g.band)) return `A buy ${(g.band * 100).toFixed(1)}% or more over the best ask: refused by your price guard`;
    if (!buy && price < book.bid * (1 - g.band)) return `A sell ${(g.band * 100).toFixed(1)}% or more under the best bid: refused by your price guard`;
  }
  return null;
}

export const SPOT_REDUCE = 'Reduce only is for perpetuals: a spot sell only ever sells what you own';

/** Why a spot market takes no such order, or null: it trades at the market and at a limit, with nothing to reduce. */
export function spotRefusal(req: OrderRequest): string | null {
  if (req.kind !== 'market' && req.kind !== 'limit') return 'A spot market takes market and limit orders in tradoor for now, no stops';
  if (req.tp || req.sl) return 'A spot order takes no TP / SL in tradoor yet';
  return req.reduceOnly ? SPOT_REDUCE : null;
}

/** Said with a close that did not go through: an exit taken off all the same would leave the position without a stop. */
export const KEPT = ' (its TP / SL are kept)';

/** The kill switch pressed before an account's spot orders were read: what it could not cancel is said, never taken for done. */
export const SPOT_UNREAD = 'Its spot orders are not read yet, none of them was cancelled. Try again in a moment';
/** The same for its positions in the perpetuals priced in USDC. */
export const USDC_UNREAD = 'Its positions priced in USDC are not read yet, none of them was closed. Try again in a moment';

/**
 * An algo's order as its fills and, once it is over, the order itself say: an exchange may tell of its end before
 * its last fills, and read by those alone it had filled nothing, so a chase would buy the same again.
 */
export function childOf(id: string, orders: OpenOrder[], fills: Fill[], closed: PastOrder[]): ChildNow {
  const open = orders.find((o) => o.cloid === id);
  const mine = fills.filter((f) => f.cloid === id);
  const told = mine.reduce((s, f) => s + f.size, 0);
  const avg = told > 0 ? mine.reduce((s, f) => s + f.size * f.price, 0) / told : 0;
  if (open) return { open: true, remaining: open.size, filled: Math.max(told, open.origSize - open.size), avg, known: true, sure: true };
  const over = closed.find((o) => o.cloid === id);
  return { open: false, remaining: 0, filled: over ? Math.max(told, over.origSize - over.size) : told, avg, known: told > 0 || !!over, sure: !!over };
}

/**
 * A client order id of tradoor's own: letters and digits, 32 at most, `prefix` before it where an exchange counts a
 * partner by it. A market order's has an x after the mark: it goes as a limit that fills at once or not at all, and the
 * exchange calls it a limit; this is how tradoor knows it again, after a refresh too. No time starts with x before 2051.
 */
export const clientId = (prefix = '', market = false): string => `${prefix}td${market ? 'x' : ''}${Date.now().toString(36)}${crypto.getRandomValues(new Uint32Array(1))[0]!.toString(36)}`;

/** Whether this id is a market order tradoor sent (see clientId). */
export const isMarketId = (id: string | null | undefined): boolean => /^(?:t-|x-\w+?)?td(x?)/.exec(id ?? '')?.[1] === 'x';

/** The worst price a market order may fill at: the slippage guard past the best, 5% at most. */
export const marketBound = (req: OrderRequest, best: number): number => best * (1 + (req.buy ? 1 : -1) * Math.min(0.05, Math.max(0.001, req.guards.slippage)));

/** A trigger's kind: a stop moves against the side it buys or sells, a take profit with it. */
export function tpslOf(buy: boolean, trigger: number, book: Books[string] | undefined): 'tp' | 'sl' {
  const mid = book && book.bid > 0 && book.ask > 0 ? (book.bid + book.ask) / 2 : trigger;
  return buy === trigger >= mid ? 'sl' : 'tp';
}

/** A market trigger's worst price once it fires: 10% past its trigger. */
export const triggerLimit = (buy: boolean, trigger: number): number => (buy ? trigger * 1.1 : trigger * 0.9);

/** Calls `run` at most every `ms`, the last call always made. */
export function throttle(ms: number, run: () => void): () => void {
  let timer = 0;
  return () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = 0;
      run();
    }, ms) as unknown as number;
  };
}

/** A partial exit's size: `share` of the position, no more than what the other partial exits of its kind leave,
 *  rounded down by `round`. Zero where they already cover it. */
export function partialSize(position: number, share: number, taken: number, round: (size: number) => number): number {
  const left = Math.max(0, Math.abs(position) - taken);
  return Math.max(0, round(Math.min(Math.abs(position) * share, left)));
}

/** A closing order for less than the position: a partial take profit or stop, one of several. */
export const isPartial = (o: { size: number; positionTpsl: boolean }, position: number): boolean => !o.positionTpsl && o.size < Math.abs(position) * 0.999;
