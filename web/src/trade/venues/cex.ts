/**
 * What Binance, Bybit, OKX, BingX and Bitunix share in the trade worker: a hub of markets,
 * best prices and the books a DOM draws, and an account's connection — its
 * balance, positions, orders, TP / SL and fills kept as the exchange tells
 * of them, and every order held to the same guards and sent the same way.
 * Each exchange's own module says only how it words these things.
 *
 * Every order is a limit. One at the market is a limit that fills at once or
 * not at all, no further from the best price than the slippage guard and
 * inside the exchange's own band: so the guard holds on all of them, and both
 * sides of a spot order take coins.
 */
import { baseOf, freeFor, isSpot, LEFT, spotPair, SPOT_QUOTE, VENUE_INFO, type AccountRef, type Fill, type FundingPay, type Guards, type Holding, type Link, type MarketInfo, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Position, type Tif, type Venue } from '../protocol';
import { decimalsOf } from '../../lib/format';
import { positionFills } from '../position-fills';
import { midOf, reprice } from '../reprice';
import { childOf, clientId, emptyState, Follows, guard, isPartial, KEPT, marketBound, NO_SUCH, notNow, num, partialSize, Reading, SPOT_REDUCE, SPOT_UNREAD, spotRefusal, throttle, tpslOf, unanswered, USDC_UNREAD, type Candle, type Child, type ChildNow, type Conn, type Env, type Hub, type Look } from './common';
import { Reach, words, type Feed } from './reach';

export interface Market extends MarketInfo {
  symbol: string;
  tick: number;
  /** The smallest change of a size, in coins. */
  step: number;
  /** The smallest size, in coins. */
  minQty: number;
  /** Coins in one of the exchange's units: a contract's on OKX, 1 elsewhere; and the decimals its sizes are written with. */
  lot: number;
  digits: number;
  /** How far from the mark a limit may be, a fraction; 0 where the exchange brings it inside itself. */
  band: number;
  /** OKX's number for the market, which its sockets take in place of its name. */
  code?: number;
}

/** A number as an exchange takes it: a plain decimal string, never an exponent. */
export const fixed = (v: number, decimals: number): string => v.toFixed(Math.max(0, Math.min(20, decimals)));
/** The decimals a step is written with: 3 for 0.001, none for 10, 13 for BABYDOGE's on Bybit spot, whose prices went as "0". */
export const decimals = (step: number): number => (step > 0 && step < 1e-9 ? decimalsOf(Number(step.toPrecision(6))) : (step.toFixed(12).replace(/0+$/, '').split('.')[1] ?? '').length);
/** Coins on the market's grid: rounded down, never more than asked. */
export const onStep = (m: Market, size: number): number => num(fixed(Math.floor(size / m.step + 1e-9) * m.step, m.szDecimals));
/** What goes on again of an order taken off to move it, by what its cancel says had filled: 0, too little for an order of its own. */
export function restOf(m: Market, o: OpenOrder, filled: number, price: number): number {
  const rest = onStep(m, o.origSize - Math.max(filled || 0, o.origSize - o.size));
  return rest >= m.minQty && rest * price >= m.minUsd ? rest : 0;
}
/** A size as the exchange takes it. */
export const qty = (m: Market, size: number): string => fixed((Math.floor(size / m.step + 1e-9) * m.step) / m.lot, m.digits);
export const px = (m: Market, price: number): string => fixed(Math.round(price / m.tick) * m.tick, m.pxDecimals);
/** A market order's worst price on the grid: rounded towards the book, never past the guard. */
export const pxWithin = (m: Market, price: number, buy: boolean): number => num(fixed((buy ? Math.floor(price / m.tick + 1e-9) : Math.ceil(price / m.tick - 1e-9)) * m.tick, m.pxDecimals));

type Levels = [number, number][];

/** For so long after the account's stream is up, an order's answer has the lists read again: longer than any answer takes. */
const JUST_UP_MS = 12_000;

export abstract class CexHub implements Hub {
  markets = new Map<string, MarketInfo>();
  byCoin = new Map<string, Market>();
  bySymbol = new Map<string, Market>();
  /** The spot markets, by symbol: on some exchanges the perpetuals' share their names. */
  spotBySymbol = new Map<string, Market>();
  books: Record<string, { bid: number; ask: number }> = {};
  /** Each perpetual's mark price: what a position's PnL is worked out at. */
  marks: Record<string, number> = {};
  link: Link = 'closed';
  readonly name: string;
  readonly reach: Reach;
  protected conns = new Map<string, CexConn>();
  /** The public sockets, the perpetuals' first: its line is the hub's. */
  protected abstract readonly feeds: Feed[];
  private followed = new Set<string>();
  private ladders = new Set<string>();
  private sides = new Map<string, { bids: Map<number, number>; asks: Map<number, number> }>();
  private depthOut = new Map<string, () => void>();
  private closed = false;
  private leave = () => {};
  private sayBooks = throttle(80, () => this.env.say({ t: 'books', venue: this.venue, network: this.network, books: this.books }));

  constructor(
    readonly venue: Venue,
    readonly network: Network,
    readonly env: Env,
  ) {
    this.name = VENUE_INFO[venue].name;
    this.reach = new Reach(this.name, venue, network === 'testnet', !VENUE_INFO[venue].direct);
  }

  /** The exchange's perpetuals, priced in USDT and in USDC, over public REST. */
  protected abstract perps(): Promise<Market[]>;
  protected abstract spots(): Promise<Market[]>;
  protected abstract setClock(): Promise<void>;
  /** The topics that give a market's prices, by feed; with `ladder`, its book too. */
  protected abstract topics(m: Market, ladder: boolean): [feed: number, topic: string][];
  protected abstract askBest(m: Market): Promise<{ bid: number; ask: number }>;
  protected abstract askCandles(m: Market, tf: string, count: number): Promise<Candle[]>;

  async start(): Promise<void> {
    const [list] = await Promise.all([this.perps(), this.setClock().catch(() => {})]);
    if (!list.length) throw new Error(`${this.name} listed no markets`);
    this.list(list, this.bySymbol);
    // Only one that started is kept: another would ask after its exchange for nobody.
    this.leave = this.reach.route.start();
    this.feeds[0]!.start();
    // After the perpetuals, which wait for nothing of spot's.
    void this.startSpot();
  }

  private afreshAt = -Infinity;
  private astray: string | undefined;
  /**
   * The exchange's clock read again, and with it whether this network still reaches the exchange: a phone that left the
   * wifi goes through tradoor's server from here on. Null once read, or why not: for ten seconds the last answer stands.
   */
  async afresh(): Promise<string | null | undefined> {
    if (Date.now() - this.afreshAt < 10_000) return this.astray;
    this.afreshAt = Date.now();
    this.astray = undefined;
    return this.setClock().then(() => null, (e) => (this.astray = words(e)));
  }

  /** The spot markets, read once; tried again every 30 s until they come. */
  private async startSpot(): Promise<void> {
    if (this.closed) return;
    try {
      this.list(await this.spots(), this.spotBySymbol);
    } catch {
      return void setTimeout(() => void this.startSpot(), 30_000);
    }
    this.follows.refresh();
    for (const c of this.conns.values()) c.spotRead();
  }

  private list(markets: Market[], by: Map<string, Market>) {
    for (const m of markets) {
      this.byCoin.set(m.coin, m);
      this.markets.set(m.coin, m);
      by.set(m.symbol, m);
    }
    this.sayMarkets();
  }

  /** Each coin's highest leverage, where the exchange tells it to an account alone. */
  levered(most: Map<string, number>): void {
    let any = false;
    for (const [symbol, leverage] of most) {
      const m = this.bySymbol.get(symbol);
      if (m && leverage > 0 && m.maxLeverage !== leverage) (m.maxLeverage = leverage), (any = true);
    }
    if (any) this.sayMarkets();
  }

  private sayMarkets() {
    this.env.say({ t: 'markets', venue: this.venue, network: this.network, markets: [...this.byCoin.values()].map(({ coin, szDecimals, pxDecimals, maxLeverage, minUsd }) => ({ coin, szDecimals, pxDecimals, maxLeverage, minUsd })) });
  }

  /** Public REST, parsed; the exchange's refusal thrown in its words. */
  protected async read(url: string): Promise<any> {
    const res = await this.reach.get(url);
    const body = await res.json().catch(() => null);
    // By tradoor's server it is the server that was refused, not the user's connection.
    if (res.status === 451 || res.status === 403) throw new Error(this.reach.blocked || this.reach.relayed ? `${this.name} refused tradoor's server (${res.status})` : `${this.name} does not serve this network (${res.status})`);
    if (body === null || !res.ok) throw new Error(body?.msg ?? body?.error ?? `${this.name} answered ${res.status}`);
    return body;
  }

  add(conn: Conn) {
    const c = conn as unknown as CexConn;
    this.conns.set(c.ref.id, c);
    c.subscribe();
  }

  remove(id: string) {
    this.conns.get(id)?.unsubscribe();
    this.conns.delete(id);
  }

  close() {
    this.closed = true;
    this.leave();
    for (const f of this.feeds) f.stop();
    for (const c of this.conns.values()) c.unsubscribe();
  }

  protected setLink = (l: Link) => {
    if (this.link === l) return;
    this.link = l;
    this.env.say({ t: 'link', venue: this.venue, network: this.network, link: l });
  };
  protected sayRtt = (ms: number, relayed: boolean) => this.env.say({ t: 'rtt', venue: this.venue, network: this.network, ms, relayed });

  /** A socket gone: its prices are old, and an old price is none. An order asks the exchange for the price now instead. */
  protected forget(spot: boolean) {
    for (const c of Object.keys(this.books)) if (isSpot(c) === spot) delete this.books[c];
    for (const c of this.sides.keys()) if (isSpot(c) === spot) this.sides.delete(c);
  }

  /** A market's best prices; a side not told of keeps its own. */
  protected quote(m: Market, bid: number, ask: number) {
    if (!this.followed.has(m.coin)) return;
    const was = this.books[m.coin];
    this.books[m.coin] = { bid: bid || (was?.bid ?? 0), ask: ask || (was?.ask ?? 0) };
    this.priced();
  }

  protected mark(m: Market, price: number) {
    if (!(price > 0)) return;
    this.marks[m.coin] = price;
    this.priced();
  }

  private priced() {
    for (const c of this.conns.values()) c.priced();
    this.sayBooks();
  }

  /** A market's book: whole, or its changes, where a size of 0 takes a level away. */
  protected book(m: Market, bids: unknown[][], asks: unknown[][], whole: boolean) {
    if (!this.ladders.has(m.coin)) return;
    let s = this.sides.get(m.coin);
    if (!s || whole) this.sides.set(m.coin, (s = { bids: new Map(), asks: new Map() }));
    for (const [list, side] of [[bids, s.bids], [asks, s.asks]] as const)
      for (const [p, q] of list) {
        if (num(q) > 0) side.set(num(p), num(q) * m.lot);
        else side.delete(num(p));
      }
    let say = this.depthOut.get(m.coin);
    if (!say) {
      say = throttle(100, () => {
        const cur = this.sides.get(m.coin);
        if (cur) this.env.say({ t: 'depth', venue: this.venue, network: this.network, coin: m.coin, ...this.top(cur, 30) });
      });
      this.depthOut.set(m.coin, say);
    }
    say();
  }

  private top(s: { bids: Map<number, number>; asks: Map<number, number> }, n: number): { bids: Levels; asks: Levels } {
    return { bids: [...s.bids].sort((x, y) => y[0] - x[0]).slice(0, n), asks: [...s.asks].sort((x, y) => x[0] - y[0]).slice(0, n) };
  }

  /** The best of a book kept here, for a market whose only stream is its book. */
  protected quoteBook(m: Market) {
    const s = this.sides.get(m.coin);
    if (s) this.quote(m, Math.max(0, ...s.bids.keys()), s.asks.size ? Math.min(...s.asks.keys()) : 0);
  }

  private follows = new Follows((c, t, l) => this.apply(c, t, l));
  follow(coins: string[], tickets: { account: string; coin: string }[], ladders: string[] = []) {
    this.follows.panels(coins, tickets, ladders);
  }
  want(owner: string, coins: string[]) {
    this.follows.want(owner, coins);
  }

  private apply(coins: string[], tickets: { account: string; coin: string }[], ladders: string[]) {
    this.ladders = new Set(ladders.filter((c) => this.byCoin.has(c)));
    for (const c of this.sides.keys()) if (!this.ladders.has(c)) this.sides.delete(c);
    const next = new Set([...coins, ...tickets.map((t) => t.coin), ...this.ladders].filter((c) => this.byCoin.has(c)));
    for (const c of this.followed) if (!next.has(c)) delete this.books[c], delete this.marks[c];
    this.followed = next;
    const by = this.feeds.map(() => new Set<string>());
    for (const c of next) for (const [i, topic] of this.topics(this.byCoin.get(c)!, this.ladders.has(c))) by[i]!.add(topic);
    this.feeds.forEach((f, i) => f.follow(by[i]!));
  }

  async candles(coin: string, tf: string, count: number): Promise<Candle[]> {
    const m = this.byCoin.get(coin);
    return m ? (await this.askCandles(m, tf, count)).sort((a, b) => a.t - b.t) : [];
  }

  /** The best bid and ask now: the stream's, or asked for when there are none. */
  async best(coin: string): Promise<{ bid: number; ask: number }> {
    const b = this.books[coin];
    if (b && b.bid > 0 && b.ask > 0) return b;
    const m = this.byCoin.get(coin);
    if (!m) throw new Error(`${coin} is not traded on ${this.name}`);
    const fresh = await this.askBest(m);
    if (!(fresh.bid > 0 && fresh.ask > 0)) throw new Error(`No price for ${coin}`);
    return fresh;
  }
}

/** One order as every exchange is asked for it, before its own words. */
export interface Ask {
  m: Market;
  buy: boolean;
  /** In coins, on the market's grid. */
  size: number;
  price: number;
  tif: Tif;
  reduceOnly: boolean;
  id: string;
  /** At the market: a limit that fills at once or not at all. */
  market: boolean;
  tp?: number;
  sl?: number;
}

/** A stop to open, add or reduce: at the market once its trigger is reached, or (`limit`) at `price`. */
export interface StopAsk {
  m: Market;
  buy: boolean;
  size: number;
  trigger: number;
  /** Waits for the price to rise to its trigger; else to fall. */
  rise: boolean;
  /** On the side a take profit is. */
  tp: boolean;
  limit: boolean;
  price: number;
  reduceOnly: boolean;
  id: string;
}

/** An order there already: by the exchange's id, or by tradoor's own. */
export interface Ref {
  m: Market;
  id: string | null;
  cid: string | null;
  order: OpenOrder | null;
}

/** An order as an exchange tells of it, by the exchange's id. */
export interface Told {
  id: string;
  open: boolean;
  order: Omit<PastOrder, 'oid'>;
  /** Why the exchange ended it, where nobody asked it to. */
  why?: string;
}

/** An order asked for by its name, with what it traded at on average. */
export type Seen = Told & { avg?: number };

/** A fill as an exchange tells of it, by its ids: its own, and its order's. */
export type ToldFill = Omit<Fill, 'oid' | 'tid'> & { xid: string; orderId: string };

/** A position, and which side of the coin it is where both are held. */
export interface Held extends Position {
  side: 'long' | 'short';
}

/** One leg of a position's TP / SL, as it stands. */
export type Leg = { id: string; order: OpenOrder };

const WATCHING = 'Watching only: this account has no API key';
/** An exchange's word for an order that is not there: done already, as far as a cancel goes. */
const GONE = /no such order/i;
/** Refused for its time, or not reached: what reading the clock and the way again may put right. */
const ASTRAY = /clock is off|could not be reached/;
/** Requests at once where an exchange takes them one by one. */
const AT_ONCE = 10;

/** `run` on every item, at most `n` at once, their results in order. */
export async function pooled<T, R>(items: T[], n: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await run(items[i]!);
      }
    }),
  );
  return out;
}

export const chunks = <T>(list: T[], n: number): T[][] => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, i * n + n));

export { clientId };

/** A key as it is kept: the API key, its secret, and OKX's passphrase, one JSON. */
export interface Creds {
  k: string;
  s: string;
  p?: string;
}

export abstract class CexConn<H extends CexHub = CexHub> implements Conn {
  state = emptyState();
  protected stopped = true;
  /** The exchange's ids are past what a number holds: each gets a small one of tradoor's. */
  private ids = new Map<string, number>();
  private orderIds = new Map<number, string>();
  /** Each order's client id, for a fill that does not say it. */
  protected cids = new Map<string, string>();
  protected positions = new Map<string, Held>();
  /** Every open order, TP / SL and stop, by its id. */
  protected open = new Map<string, OpenOrder>();
  /** Orders seen leaving the open list this session, newest first (at most 100). */
  private closed: PastOrder[] = [];
  /** A coin's long and short are held apart. */
  protected hedge = false;
  /** Each market's leverage and margin as set on the exchange, by symbol: a coin with no position keeps what was set. */
  protected setUp = new Map<string, { leverage: number; cross: boolean }>();
  private setUpAsked = new Set<string>();
  /** The equity less the positions' PnL when last read: as each position is priced again, equity moves with it. */
  private equityBase: number | null = null;
  /** What the account owns on spot, by coin. */
  protected owned = new Map<string, Holding>();
  /** Its open spot orders were read, or the key may not trade spot. */
  protected spotKnown = false;
  /** Something is held in the perpetuals priced in USDC that could not be read. */
  protected usdcUnread = false;
  /** The client ids of algos' orders. */
  private kids = new Set<string>();
  /** What the exchange pushed of each order and position, numbered: a list asked for before a push is older than it. */
  protected pushes = 0;
  private pushed = new Map<string, { n: number; at: number }>();
  /** How long the exchange's lists may be behind its own stream, in ms: a push that fresh outweighs a list asked for after it. */
  protected lag = 0;
  /** The positions and the open orders were read once: nothing is said of the account before, so none is taken for none. */
  protected loaded = false;
  /** Read over REST for as long as the account's stream is down; and every so often beside it. */
  private poller = 0;
  /** How many fives of seconds between two whole reads while the stream is down: more where they cost much, or the key is refused. */
  protected downEvery = 1;
  private said = new Map<string, number>();
  private page = new Reading((why) => this.hub.env.say({ t: 'unread', account: this.ref.id, why }));
  /** What was last complained of: why the read under way did not come, where it does not. */
  private why = '';
  protected changed = throttle(50, () => {
    if (!this.loaded) return;
    this.state.at = Date.now();
    this.hub.env.say({ t: 'state', account: this.ref.id, state: this.state });
  });
  /** The figures and positions read again soon: what an order or a fill moved. */
  protected refresh = throttle(500, () => void this.readAccount(true).then((ok) => this.refreshed(ok), () => this.refreshed(false)));
  private figuresMissed = 0;
  /** Asked for as something changed: not read, it is asked again in 2 s, 4 s, 8 s, and then as often as it is anyway. */
  private refreshed(ok: boolean) {
    if (ok) this.figuresMissed = 0;
    else if (this.figuresMissed < 3) setTimeout(() => !this.stopped && this.refresh(), 2_000 * 2 ** this.figuresMissed++);
  }

  constructor(
    public ref: AccountRef,
    protected hub: H,
  ) {}

  // ---- each exchange's own words ----

  /** Its sockets opened. */
  protected abstract begin(): void;
  protected abstract end(): void;
  /** Whether the account's stream is up. */
  protected abstract streaming(): boolean;
  /** Everything read over REST: figures, positions, open orders, TP / SL, the latest fills. True once positions and orders are known. */
  protected abstract readAll(): Promise<boolean>;
  /** The figures and the positions alone. */
  protected abstract readAccount(quiet?: boolean): Promise<boolean>;
  /** A coin's leverage and margin mode, where the exchange lists them one coin at a time. */
  protected readSetUp(_m: Market): void {}
  /** Orders placed: each one's refusal, or null. */
  protected abstract send(asks: Ask[]): Promise<(string | null)[]>;
  protected abstract sendStop(ask: StopAsk): Promise<string | null>;
  /** An order's price changed; `size` its whole size in coins, what has filled with it. */
  protected abstract amend(ref: Ref, price: number, size: number, buy: boolean): Promise<string | null>;
  /** Orders, TP / SL and stops cancelled, all of one kind of market: each one's refusal, or null. */
  protected abstract drop(refs: Ref[]): Promise<(string | null)[]>;
  /** A stop's trigger moved; a stop-limit's limit with it, the gap kept. */
  protected abstract moveTrigger(ref: Ref & { id: string; order: OpenOrder }, trigger: number): Promise<string | null>;
  /** The whole position's TP or SL (or both), taking the place of `there`. */
  protected abstract setExits(m: Market, p: Held, tp: number | null, sl: number | null, there: { tp?: Leg; sl?: Leg }): Promise<string | null>;
  /** A part of the position's, beside the others. */
  protected abstract addExit(m: Market, p: Held, tp: boolean, at: number, size: number): Promise<string | null>;
  protected abstract setLeverage(m: Market, leverage: number, cross: boolean): Promise<string | null>;
  protected abstract addMargin(m: Market, p: Held, usd: number): Promise<string | null>;
  protected abstract past(): Promise<PastOrder[]>;
  abstract fundingHistory(since: number): Promise<FundingPay[]>;
  /** Its refusal of an order in the wrong position mode, where the two do not agree on it. */
  protected wrongMode(_no: string): boolean {
    return false;
  }
  /** What TP / SL an entry of its kind can carry, in words where it cannot. */
  protected entryExits(_req: OrderRequest): string | null {
    return null;
  }

  // ---- the account's line ----

  subscribe() {
    if (!this.stopped) return;
    this.stopped = false;
    if (this.ref.mode !== 'trade') return;
    this.begin();
    let n = 0;
    // The stream carries changes; what it does not say (a liquidation price, margin) is read every 30 s, or every minute
    // with nothing held or open: BingX and Bitunix are reached through tradoor's server, which everybody's reads share.
    // While the stream is down, everything is read.
    this.poller = setInterval(() => {
      n++;
      if (this.unreadUntil && Date.now() >= this.unreadUntil) void this.snapshot();
      else if (this.streaming()) n % (this.positions.size || this.open.size ? 6 : 12) === 0 && this.refresh();
      else if (n % this.downEvery === 0) void this.snapshot();
    }, 5_000) as unknown as number;
  }

  unsubscribe() {
    this.stopped = true;
    clearInterval(this.poller);
    this.end();
  }

  /** When all of it is read again, a part of the last read not come; and how many reads in a row missed one. */
  private unreadUntil = 0;
  private misses = 0;
  /**
   * A part of the account could not be read. The stream tells of changes alone: what it missed while it was down, or
   * an account never read, would stay so for as long as it is up. Asked for again in 5 s, then ever later, half a minute at most.
   */
  protected unread(): void {
    this.unreadUntil ||= Date.now() + Math.min(30_000, 5_000 * 2 ** this.misses++);
  }

  private reading = false;
  private readAgain = false;
  /** The account read whole, one read at a time: asked for during one, it is read once more after. */
  protected async snapshot(): Promise<void> {
    if (this.ref.mode !== 'trade') return;
    if (this.reading) return void (this.readAgain = true);
    this.reading = true;
    do {
      this.readAgain = false;
      if (!this.unreadUntil) this.misses = 0;
      this.unreadUntil = 0;
      this.why = '';
      const came = await this.readAll().catch((e) => ((this.why = words(e)), false));
      if (!came && !this.stopped && ASTRAY.test(this.why)) {
        const no = await this.hub.afresh();
        if (no === null) {
          this.readAgain = true;
          continue;
        }
        if (no && /does not serve/.test(no)) this.why = no;
      }
      if (came) this.loaded = true;
      else this.unread();
      if (!this.stopped) came ? this.page.came() : this.page.failed(this.why);
      this.changed();
    } while (this.readAgain && !this.stopped);
    this.reading = false;
  }

  /** Something the person should know, said once; again only after `every` ms, for what may come back. */
  protected complain(why: string, every = Infinity) {
    this.why = why;
    if (/locked/.test(why) || Date.now() - (this.said.get(why) ?? -Infinity) < every) return;
    this.said.set(why, Date.now());
    this.hub.env.say({ t: 'error', message: `${this.ref.label}: ${why}` });
  }

  /** The spot markets came after the account: what it owns and its spot orders, read against them. */
  spotRead() {
    this.listHoldings();
    if (!this.stopped) void this.snapshot();
  }

  /** The key for one use: read, parsed, and its bytes wiped. */
  protected async creds(quiet = false): Promise<Creds> {
    let raw: Uint8Array | null;
    try {
      raw = await this.hub.env.secret(this.ref.id, quiet);
    } catch {
      throw new Error('The keys are locked: unlock them to trade');
    }
    if (!raw) throw new Error('This account has no API key');
    try {
      return JSON.parse(new TextDecoder().decode(raw)) as Creds;
    } finally {
      raw.fill(0);
    }
  }

  /** Something done to the account, noted in the activity: sent, then how it went. `null`: an algo's own, not noted. */
  protected async noted(what: string | null, run: () => Promise<string | null>): Promise<string | null> {
    if (this.ref.mode !== 'trade') return WATCHING;
    const note = what === null ? () => {} : this.hub.env.activity(this.ref.id, what);
    note('sent', '');
    // The key is read for each, though a socket logged in needs it no more: locked keys trade nothing, and one used stays open.
    const no = await this.creds()
      .then(run)
      .catch((e) => words(e));
    note(no ? 'refused' : 'ok', no ?? 'accepted');
    // The next one finds it put right.
    if (no && ASTRAY.test(no)) void this.hub.afresh();
    return no;
  }

  // ---- what the exchange tells, kept ----

  protected idOf(id: string): number {
    let n = this.ids.get(id);
    if (n === undefined) {
      n = this.ids.size + 1;
      this.ids.set(id, n);
      this.orderIds.set(n, id);
    }
    return n;
  }

  /** A list is asked for now: its place among what is pushed, and among the other lists. */
  protected asking = (): number => {
    const n = ++this.pushes;
    if (this.lag) {
      this.asks.set(n, Date.now());
      if (this.asks.size > 200) this.asks.delete(this.asks.keys().next().value!);
    }
    return n;
  };
  private asks = new Map<number, number>();
  /** What a list tells is of this time at the oldest: the exchange's own lists may be a moment behind. */
  protected asOf = (asked: number): number => (this.asks.get(asked) ?? Date.now()) - this.lag;
  /** Pushed since a list was asked for, or a moment before it, or told by a list asked for later: that is the newer word. */
  protected newer(id: string, asked: number): boolean {
    const p = this.pushed.get(id);
    return !!p && (p.n > asked || (this.lag > 0 && p.at > this.asOf(asked)));
  }
  /** `changed`: a list said it, and it was news. Where lists trail, another asked for just after may still be of before it. */
  private heard(id: string, asked?: number, changed = false) {
    this.pushed.delete(id);
    this.pushed.set(id, asked === undefined ? { n: ++this.pushes, at: Date.now() } : { n: asked, at: changed ? (this.asks.get(asked) ?? 0) : 0 });
    if (this.pushed.size > 2000) this.pushed.delete(this.pushed.keys().next().value!);
  }

  /**
   * Orders told of. Pushed, or (`whole`) every open one of a kind as listed: any other of that kind is then gone,
   * but for one pushed since the list was asked for, whose push is the newer word.
   */
  protected tell(list: Told[], whole?: { of: (o: OpenOrder) => boolean; asked: number }) {
    // One order may be told twice over, as filled and as gone: what is newer is seen before any of it is taken in.
    const known = new Set(whole ? [...list.map((t) => t.id), ...this.open.keys()].filter((id) => this.newer(id, whole.asked)) : []);
    if (whole) {
      const there = new Set(list.map((t) => t.id));
      for (const [id, o] of this.open) if (whole.of(o) && !known.has(id) && !there.has(id)) this.over(id), this.heard(id, whole.asked, true);
    }
    for (const { id, open, order: told, why } of list) {
      const was = this.open.get(id);
      const news = was?.size !== told.size || was.price !== told.price || was.trigger !== told.trigger;
      if (open && known.has(id)) {
        if (was && news) this.behind();
        continue;
      }
      const order: PastOrder = { ...told, oid: this.idOf(id) };
      // One over is over for good: a list still showing it open, asked for since, is behind.
      this.heard(id, open ? whole?.asked : undefined, news);
      if (order.cloid) this.cids.set(id, order.cloid);
      if (order.cloid && this.kids.has(order.cloid)) this.gets(order.cloid, id, order.origSize - order.size);
      if (open) {
        // Back from the dead: one of the two lists was late on its way, and a third says which.
        if (this.ended.delete(id) && whole) this.third ||= setTimeout(() => ((this.third = 0), !this.stopped && void this.snapshot()), 1_000) as unknown as number;
        const { status: _s, statusTime: _t, ...o } = order;
        this.open.set(id, o);
        continue;
      }
      this.over(id);
      this.closed = [order, ...this.closed.filter((c) => c.oid !== order.oid)].slice(0, 100);
      // An order the exchange undid after taking it is said aloud, but not an algo's (a chase places its own again).
      if (!whole && why && (order.size > 0 || order.positionTpsl) && !this.kids.has(order.cloid ?? ''))
        this.hub.env.activity(this.ref.id, order.trigger !== null ? `${order.coin} ${order.kind} at ${order.trigger}` : `${order.buy ? 'Buy' : 'Sell'} ${order.origSize} ${order.coin}${order.price && order.kind !== 'Market' ? ` @ ${order.price}` : ''}`)('refused', `${this.hub.name} cancelled ${order.size < order.origSize ? `the ${num(order.size.toFixed(10))} left` : 'it'}: ${why}`, true);
    }
    this.listOrders();
  }

  /** Orders that are over, the latest of them. */
  private ended = new Set<string>();
  private third = 0;
  private over(id: string) {
    if (!this.open.delete(id)) return;
    this.ended.add(id);
    if (this.ended.size > 500) this.ended.delete(this.ended.keys().next().value!);
  }

  /** Another is there in its place: a list on its way from before does not bring it back. */
  protected forget(id: string) {
    this.over(id);
    this.heard(id);
    this.listOrders();
  }

  /** The open orders, a whole position's TP / SL as large as the position is. */
  protected listOrders() {
    this.state.orders = [...this.open.values()].map((o) => {
      const p = o.positionTpsl ? [...this.positions.values()].find((x) => x.coin === o.coin && x.size < 0 === o.buy) : undefined;
      return p ? { ...o, size: Math.abs(p.size), origSize: Math.abs(p.size) } : o;
    });
    this.changed();
  }

  private heldAt = 0;
  /** The latest number given out when the last whole list landed. */
  private heldSeen = 0;
  /**
   * Positions told of: those that changed (gone at a size of 0), or (`whole`) every one there is, as listed. One
   * pushed since the list was asked for stays as it was pushed: one just closed would come back for a moment.
   */
  protected hold(list: [key: string, p: Held][], whole?: { asked: number }) {
    // Two lists on their way at once may come in the other order.
    if (whole && whole.asked < this.heldAt) return;
    // Both on their way at once, the one asked for later may have been made first: where they differ, one more says.
    const overtook = !!whole && whole.asked <= this.heldSeen;
    const sizes = () => [...this.positions].map(([key, p]) => `${key} ${p.size}`).sort().join();
    const was = overtook ? sizes() : '';
    if (whole) (this.heldAt = whole.asked), (this.heldSeen = this.pushes);
    const newer = (key: string) => !!whole && this.newer(key, whole.asked);
    if (whole) {
      const there = new Set(list.map(([key]) => key));
      for (const key of this.positions.keys()) if (!there.has(key)) newer(key) ? this.behind() : (this.positions.delete(key), this.heard(key, whole.asked, true));
    }
    if (this.fundingApart) for (const [, p] of list) p.funding = this.fundingOf(p);
    for (const [key, p] of list) {
      // Of the same size as pushed, the list says more of it: its margin, its liquidation price.
      if (newer(key) && this.positions.get(key)?.size !== p.size) {
        this.behind();
        continue;
      }
      if (this.positions.get(key)?.size !== p.size || !whole) this.heard(key, whole?.asked, true);
      if (!p.size) {
        this.positions.delete(key);
        continue;
      }
      // A push does not say its maintenance: as last listed, until the next list.
      p.maint ??= this.positions.get(key)?.maint;
      this.positions.set(key, p);
      const prev = this.state.assetData[p.coin];
      this.state.assetData[p.coin] = { leverage: p.leverage || (prev?.leverage ?? 0), cross: p.cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
    }
    if (overtook && sizes() !== was) this.refresh();
    this.listPositions();
    this.sizes();
    this.listOrders();
  }

  /** A list says other than what was heard after it, or just before: read again, where an exchange's lists are known to trail. */
  protected behind() {}

  /** An exchange that does not say a position's funding with it: added up here from the payments since it opened. */
  protected readonly fundingApart: boolean = false;
  private paid: FundingPay[] = [];
  private paidHour = 0;
  /** The payments of the last week, read again once an hour while a position is held: funding is settled on the hour. */
  protected readPaid() {
    const hour = Math.floor((Date.now() - 60_000) / 3_600_000);
    if (!this.fundingApart || !this.positions.size || hour === this.paidHour) return;
    this.paidHour = hour;
    void this.fundingHistory(Date.now() - 7 * 86_400_000).then(
      (paid) => {
        this.paid = paid;
        for (const p of this.positions.values()) p.funding = this.fundingOf(p);
        this.listPositions();
        this.changed();
      },
      () => (this.paidHour = 0),
    );
  }
  private fundingOf(p: Position): number {
    if (!this.paid.length) return p.funding;
    const since = positionFills(this.state.fills, p.coin, p.size);
    const opened = this.state.fills.reduce((t, f) => (since.has(f.tid) ? Math.min(t, f.time) : t), Infinity);
    return this.paid.reduce((s, f) => (f.coin === p.coin && f.time >= (Number.isFinite(opened) ? opened : 0) ? s + f.amount : s), 0);
  }

  private listPositions() {
    this.state.positions = [...this.positions.values()].map(({ side: _, ...p }) => p);
    this.state.notional = this.state.positions.reduce((s, p) => s + p.value, 0);
  }

  protected setHedge(on: boolean) {
    this.state.twoSided = this.hedge = on;
  }

  /**
   * The account's figures: its equity with the positions' PnL in it, the margin in use, what is free; and what is
   * free for the perpetuals priced in USDC, where the exchange keeps its two dollars apart.
   */
  protected balance(value: number, marginUsed: number, available: number, usdc?: number) {
    this.state.value = value;
    this.state.marginUsed = marginUsed;
    this.state.withdrawable = Math.max(0, available);
    this.state.usdcFree = usdc === undefined ? undefined : Math.max(0, usdc);
    this.equityBase = value - this.state.positions.reduce((s, p) => s + p.pnl, 0);
    this.sizes(true);
    this.changed();
  }

  /** What is owned on spot: all of it (`whole`, as listed), or the coins that changed. A list asked for before the last change is of before it. */
  protected own(list: { asset: string; amount: number; available: number; value: number }[], whole?: { asked: number }) {
    if (whole && this.newer('wallet', whole.asked)) return;
    this.heard('wallet', whole?.asked);
    if (whole) this.owned.clear(), (this.state.holdings ??= []);
    for (const h of list) {
      if (h.amount > 0) this.owned.set(h.asset, { ...h, available: Math.min(h.amount, Math.max(0, h.available)), coin: null });
      else this.owned.delete(h.asset);
    }
    this.listHoldings();
    this.sizes(true);
    this.changed();
  }

  /** What is owned, the most worth first, each with its market where tradoor trades one. */
  protected listHoldings() {
    if (!this.owned.size && !this.state.holdings) return;
    this.state.holdings = [...this.owned.values()].map((h) => ({ ...h, coin: this.hub.byCoin.has(spotPair(h.asset)) ? spotPair(h.asset) : null })).sort((x, y) => y.value - x.value);
  }

  /** Fills told of, the oldest first, once each however often they are. */
  protected filled(list: ToldFill[]) {
    if (!list.length) return;
    const known = new Set(this.state.fills.map((f) => f.tid));
    const fresh: Fill[] = [];
    for (const { orderId, ...f } of list) {
      const tid = this.idOf(`x${f.xid}`);
      if (known.has(tid)) continue;
      known.add(tid);
      const cloid = f.cloid || this.cids.get(orderId);
      fresh.push({ ...f, oid: this.idOf(orderId), tid, ...(cloid ? { cloid } : {}) });
    }
    if (!fresh.length) return;
    this.state.fills = [...fresh.reverse(), ...this.state.fills].sort((a, b) => b.time - a.time).slice(0, 2000);
    this.changed();
  }

  /** What one of a coin is worth in USD, for a fee paid in it: the coin traded at its fill's price, another at its holding's, or its market's. */
  protected usdOf(asset: string, coin: string, at: number): number {
    if (!asset || /^(USDT|USDC|FDUSD|USD1)$/.test(asset)) return 1;
    if (asset === baseOf(coin)) return at;
    const h = this.owned.get(asset);
    return h && h.value > 0 ? h.value / h.amount : midOf(this.hub.books[spotPair(asset)]) || midOf(this.hub.books[asset]);
  }

  /** What a fill did, in words; `closing` null: the exchange does not say, and it is the buy or the sell it was (`fillNames`). */
  protected dirOf = (coin: string, buy: boolean, closing: boolean | null): string => (isSpot(coin) || closing === null ? (buy ? 'Buy' : 'Sell') : `${closing ? 'Close' : 'Open'} ${closing === buy ? 'Short' : 'Long'}`);

  /** A new price: each position at it, and the most a buy or a sell can be. */
  priced() {
    const sized = this.sizes();
    if (this.repriced() || sized) this.changed();
  }

  /** Each position at the mark now: the exchange sends one when it changes, not as the price moves. */
  private repriced(): boolean {
    let any = false;
    for (const [key, p] of this.positions) {
      const next = reprice(p, this.hub.marks[p.coin] || midOf(this.hub.books[p.coin]));
      if (next) this.positions.set(key, next), (any = true);
    }
    if (!any) return false;
    this.listPositions();
    if (this.equityBase !== null) this.state.value = this.equityBase + this.state.positions.reduce((s, p) => s + p.pnl, 0);
    return true;
  }

  /** The most a buy or a sell can be, in coins, for each priced market: what is free times the leverage; on spot, what USDT buys and what is owned. */
  protected sizes(force = false): boolean {
    let any = false;
    for (const [coin, b] of Object.entries(this.hub.books)) {
      const mid = midOf(b);
      const m = this.hub.byCoin.get(coin);
      if (!(mid > 0) || !m) continue;
      const prev = this.state.assetData[coin];
      const set = this.setUp.get(m.symbol);
      if (!isSpot(coin) && !set && !this.setUpAsked.has(coin) && !this.stopped && this.ref.mode === 'trade') {
        this.setUpAsked.add(coin);
        this.readSetUp(m);
      }
      const lev = isSpot(coin) ? 1 : prev?.leverage || set?.leverage || Math.min(10, m.maxLeverage);
      const maxBuy = ((isSpot(coin) ? (this.owned.get(SPOT_QUOTE)?.available ?? 0) : freeFor(this.state, coin)) * lev) / mid;
      const maxSell = isSpot(coin) ? (this.owned.get(baseOf(coin))?.available ?? 0) : maxBuy;
      if (!force && prev && Math.abs(prev.maxBuy - maxBuy) <= maxBuy * 1e-4 && (!isSpot(coin) || prev.maxSell === maxSell)) continue;
      this.state.assetData[coin] = { leverage: lev, cross: isSpot(coin) ? false : (prev?.cross ?? set?.cross ?? true), maxBuy, maxSell };
      any = true;
    }
    return any;
  }

  /** A coin's leverage and margin mode, as the exchange has them: shown and used with no position open. */
  protected setTo(m: Market, leverage: number, cross: boolean) {
    this.setUp.set(m.symbol, { leverage, cross });
    // A position's own, where one is open, is the one it is at.
    if ([...this.positions.values()].some((p) => p.coin === m.coin)) return;
    const prev = this.state.assetData[m.coin];
    this.state.assetData[m.coin] = { leverage, cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
  }

  // ---- orders ----

  /** A market order's price: the slippage guard past the best, inside what the exchange lets a limit be from the mark. */
  private within(m: Market, buy: boolean, bound: number): number {
    const mark = this.hub.marks[m.coin] || midOf(this.hub.books[m.coin]);
    // A little inside the band: the mark moves while the order is on its way.
    const edge = m.band > 0 && mark > 0 ? mark * (1 + (buy ? 1 : -1) * m.band * 0.9) : bound;
    return pxWithin(m, buy ? Math.min(bound, edge) : Math.max(bound, edge), buy);
  }

  /** Refused for the position mode: the other is the account's. */
  protected otherMode(_: Ask[]) {
    this.setHedge(!this.hedge);
  }

  /** Orders sent, the first refusal said. Any refused for the position mode was not taken, and goes once more in the other. */
  private sendAll(asks: Ask[]): Promise<string | null> {
    return this.away(asks, this.sendEach(asks));
  }
  /** When the account's stream was last up, where it is asked for once its line is open. */
  protected upAt = -Infinity;
  /** Orders on their way until `sent` ends. */
  private away<T>(asks: { m: Market; id: string }[], sent: Promise<T>): Promise<T> {
    const over = sent.catch(() => {}).finally(() => {
      asks.forEach((a) => this.sending.delete(a.id));
      // Taken as the stream was only just asked for: it may not tell of them, and the lists were read before them.
      if (Date.now() - this.upAt < JUST_UP_MS && !this.stopped) void this.snapshot();
    });
    for (const a of asks) this.sending.set(a.id, { m: a.m, over });
    return sent;
  }
  private async sendEach(asks: Ask[]): Promise<string | null> {
    const no = await this.send(asks);
    const refused = (list: Ask[], why: (string | null)[]) => list.forEach((a, i) => why[i] && !unanswered(why[i]!) && this.kids.has(a.id) && this.untaken.add(a.id));
    const again = asks.filter((_, i) => no[i] && this.wrongMode(no[i]!));
    if (!again.length) return refused(asks, no), no.find((x) => x !== null) ?? null;
    this.otherMode(again);
    const then = await this.send(again);
    refused(asks, no.map((x) => (x && this.wrongMode(x) ? null : x))), refused(again, then);
    return no.find((x) => x !== null && !this.wrongMode(x)) ?? then.find((x) => x !== null) ?? null;
  }

  async place(req: OrderRequest): Promise<string | null> {
    const { name } = this.hub;
    const m = this.hub.byCoin.get(req.coin);
    if (!m) return `${req.coin} is not traded on ${name}`;
    if (this.ref.mode !== 'trade') return WATCHING;
    const cannot = isSpot(req.coin) ? spotRefusal(req) : req.tp || req.sl ? this.entryExits(req) : null;
    if (cannot) return cannot;
    const g = req.guards;
    const book = await this.hub.best(req.coin).catch(() => this.hub.books[req.coin]);
    const reduceOnly = !!req.reduceOnly;
    // No more than there is to reduce: an exchange may refuse the whole order for it.
    const held = reduceOnly ? [...this.positions.values()].filter((p) => p.coin === req.coin && p.size < 0 === req.buy).reduce((s, p) => s + Math.abs(p.size), 0) : 0;
    const size = onStep(m, held > 0 ? Math.min(req.size, held) : req.size);
    if (!(size > 0) || size < m.minQty) return `Below ${m.coin}'s smallest size on ${name}, ${Math.max(m.minQty, m.step)}`;
    const side = req.buy ? 'Buy' : 'Sell';
    const market = req.kind === 'market';
    const id = this.childId(req.coin, market);
    if (req.kind === 'stop' || req.kind === 'stopLimit') {
      const trigger = req.trigger ?? 0;
      if (!(trigger > 0)) return 'A stop needs its trigger price';
      const limit = req.kind === 'stopLimit';
      // Held to the most an order may be worth; not to the price guard, as it waits away from the price by design.
      const no = guard(m, undefined, req.buy, size, limit ? (req.price ?? 0) : trigger, g, reduceOnly);
      if (no) return no;
      // A buy stop waits for the price to rise to it, a sell stop for it to fall; on the other side it is a take profit.
      const tp = tpslOf(req.buy, trigger, book) === 'tp';
      return this.noted(`${side} ${size} ${m.coin} stop @ ${trigger}${limit ? `, limit ${req.price}` : ''}`, () => this.stopAway({ m, buy: req.buy, size, trigger, rise: tp !== req.buy, tp, limit, price: req.price ?? 0, reduceOnly, id }));
    }
    const best = req.buy ? (book?.ask ?? 0) : (book?.bid ?? 0);
    const no = guard(m, book, req.buy, size, market ? best : (req.price ?? 0), g, reduceOnly);
    if (no) return no;
    const ask: Ask = { m, buy: req.buy, size, price: market ? this.within(m, req.buy, marketBound(req, best)) : (req.price ?? 0), tif: market ? 'Ioc' : (req.tif ?? 'Gtc'), reduceOnly, id, market, ...(req.tp ? { tp: req.tp } : {}), ...(req.sl ? { sl: req.sl } : {}) };
    return this.noted(`${side} ${size} ${m.coin} ${market ? 'at market' : `@ ${req.price}`}${req.tp ? `, TP ${req.tp}` : ''}${req.sl ? `, SL ${req.sl}` : ''}`, () => this.sendAll([ask]));
  }

  /** Orders on their way to the exchange, by client id; and those on their way to another price, by the name they have here. */
  private sending = new Map<string, { m: Market; over: Promise<unknown> }>();
  private shifting = new Map<string, Promise<unknown>>();
  private named1 = (r: Ref): string => r.cid ?? r.order?.cloid ?? r.id ?? '';
  /** What is under way with an order that could give it another id, or bring it there after it was cancelled. */
  private underWay = (r: Ref): Promise<unknown> | undefined => this.shifting.get(this.named1(r)) ?? (r.order ? undefined : this.sending.get(this.named1(r))?.over);

  /** An order as it is by now: moved, some exchanges have it under another id. */
  private nowOf(r: Ref): Ref {
    if (r.id && this.open.has(r.id)) return { ...r, order: this.open.get(r.id)! };
    const cid = r.cid ?? r.order?.cloid ?? null;
    if (!cid) return r;
    const [id, order] = [...this.open].find(([, o]) => o.cloid === cid) ?? [null, r.order];
    return { m: r.m, id, cid, order };
  }

  /** One order's moves go one after another: each may be known by an id the last one gave it, or be a new order in its place. */
  protected shift(r: Ref, run: (r: Ref) => Promise<string | null>): Promise<string | null> {
    const name = this.named1(r);
    const before = this.underWay(r);
    const moved = before ? before.then(() => run(this.nowOf(r))) : run(r);
    const over = moved.catch(() => {}).finally(() => this.shifting.get(name) === over && this.shifting.delete(name));
    this.shifting.set(name, over);
    return moved;
  }

  private stopAway = (a: StopAsk): Promise<string | null> => this.away([a], this.sendStop(a));
  /** A position's TP / SL on their way: nothing waits for them but the kill switch. */
  private guarding = new Set<Promise<unknown>>();
  private guarded(run: Promise<string | null>): Promise<string | null> {
    const over = run.catch(() => {}).finally(() => this.guarding.delete(over));
    this.guarding.add(over);
    return run;
  }

  private refOf(oid: number, coin: string): Ref | null {
    const id = this.orderIds.get(oid);
    const m = this.hub.byCoin.get(coin);
    if (!id || !m) return null;
    const order = this.open.get(id) ?? null;
    // Gone from the list as it was clicked: moved, it is there under another id.
    const cid = order ? null : (this.cids.get(id) ?? null);
    const now = cid ? this.nowOf({ m, id, cid, order }) : null;
    return now?.id ? now : { m, id, cid: null, order };
  }

  /** Orders cancelled, each kind of market and a trigger apart: one refused stops none of the others. */
  private async dropAll(refs: Ref[]): Promise<(string | null)[]> {
    const busy = refs.filter((r) => this.underWay(r));
    if (!busy.length) return this.dropNow(refs);
    // One on its way lands after its cancel, or under another id: it goes once it is there.
    return (await Promise.all([this.dropNow(refs.filter((r) => !busy.includes(r))), ...busy.map((r) => this.underWay(r)!.then(() => this.dropNow([this.nowOf(r)])))])).flat();
  }
  /** The kill switch's: every one there is of a kind, for which an exchange may have one request. */
  protected sweep(refs: Ref[]): Promise<(string | null)[]> {
    return this.dropAll(refs);
  }
  private async dropNow(refs: Ref[]): Promise<(string | null)[]> {
    const kind = (r: Ref) => (isSpot(r.m.coin) ? 2 : r.order && r.order.trigger !== null ? 1 : 0);
    const out: (string | null)[] = [];
    for (const k of [0, 1, 2]) {
      const some = refs.filter((r) => kind(r) === k);
      if (!some.length) continue;
      const no = await this.drop(some);
      out.push(...no);
      // Not there, says the exchange: what is listed all the same in a moment is read again.
      const gone = some.filter((r, i) => r.id && no[i] && GONE.test(no[i]!));
      if (gone.length) setTimeout(() => !this.stopped && gone.some((r) => this.open.has(r.id!)) && void this.snapshot(), 2_000);
    }
    return out;
  }

  async cancel(orders: { coin: string; oid: number }[]): Promise<string | null> {
    const refs = orders.flatMap((o) => this.refOf(o.oid, o.coin) ?? []);
    if (!refs.length) return null;
    const one = refs[0]!;
    const what = refs.length > 1 ? `Cancel ${refs.length} orders` : `Cancel ${one.m.coin} ${one.order && one.order.trigger !== null ? one.order.kind : 'order'}`;
    return this.noted(what, async () => (await this.dropAll(refs)).find((x) => x !== null) ?? null);
  }

  async move(o: OpenOrder, price: number): Promise<string | null> {
    const ref = this.refOf(o.oid, o.coin);
    if (!ref?.order) return `No such ${o.coin} order`;
    const order = ref.order;
    if (isSpot(o.coin) && order.trigger !== null) return `tradoor does not move a spot stop: move it on ${this.hub.name}`;
    if (order.trigger !== null) return this.noted(`Move ${o.coin} ${order.kind} to ${price}`, () => this.shift(ref, async (r) => (r.id && r.order ? this.moveTrigger({ ...r, id: r.id, order: r.order }, price) : `It was moved a moment ago: move it from where it is now`)));
    return this.noted(`Move ${o.coin} ${o.buy ? 'buy' : 'sell'} to ${price}`, () => this.shift(ref, (r) => this.amend(r, price, r.order?.origSize ?? order.origSize, order.buy)));
  }

  async leverage(coin: string, lev: number, cross: boolean): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    if (!m) return `${coin} is not traded on ${this.hub.name}`;
    const l = Math.min(Math.max(1, Math.round(lev)), m.maxLeverage);
    const no = await this.noted(`${coin} ${cross ? 'cross' : 'isolated'} ${l}×`, () => this.setLeverage(m, l, cross));
    if (no) return no;
    this.setUp.set(m.symbol, { leverage: l, cross });
    const prev = this.state.assetData[coin];
    this.state.assetData[coin] = { leverage: l, cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
    this.sizes(true);
    this.changed();
    this.refresh();
    return null;
  }

  async margin(coin: string, usd: number): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    const p = [...this.positions.values()].find((x) => x.coin === coin && !x.cross);
    if (!m || !p) return `No isolated ${coin} position`;
    if (!(usd > 0)) return 'Margin can only be added here';
    const no = await this.noted(`Margin +$${usd.toFixed(2)} ${coin}`, () => this.addMargin(m, p, usd));
    this.refresh();
    return no;
  }

  /** The TP / SL that covers all of a position: set as the whole one's, or else a part that has come to be all of it. */
  protected wholeLegs(p: Held): { tp?: Leg; sl?: Leg } {
    const there: { tp?: Leg; sl?: Leg } = {};
    for (const [id, order] of this.open) {
      if (order.coin !== p.coin || order.trigger === null || !order.reduceOnly || order.buy !== p.size < 0 || isPartial(order, p.size)) continue;
      const leg = /take profit/i.test(order.kind) ? 'tp' : 'sl';
      if (!there[leg] || (order.positionTpsl && !there[leg].order.positionTpsl)) there[leg] = { id, order };
    }
    return there;
  }

  /**
   * The position's TP or SL (or both): for all of it, taking the place of the one there; or, with a `share`, a
   * part of it beside the others.
   */
  async exits(coin: string, tp: number | null, sl: number | null, share = 1): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    const held = [...this.positions.values()].filter((x) => x.coin === coin && x.size !== 0);
    // Held both ways (hedge mode): the side the price is a take profit or a stop for, by the price now.
    const now = held[0] ? held[0].value / Math.abs(held[0].size) : 0;
    const long = tp !== null ? tp > now : (sl ?? 0) < now;
    const p = held.length > 1 ? held.find((x) => x.size > 0 === long) : held[0];
    if (!m || !p) return `No ${coin} position`;
    if (held.length > 1 && (!(now > 0) || (tp !== null && sl !== null && sl < now !== long))) return `${coin} is held long and short: set the take profit and the stop on either side of the price`;
    let no: string | null;
    if (share < 1) {
      const at = tp ?? sl;
      if (at === null) return null;
      const isTp = tp !== null;
      const taken = [...this.open.values()].filter((o) => o.coin === coin && o.trigger !== null && o.reduceOnly && o.buy === p.size < 0 && isPartial(o, p.size) && isTp === /take profit/i.test(o.kind)).reduce((n, o) => n + o.size, 0);
      const size = partialSize(p.size, share, taken, (x) => onStep(m, x));
      if (!(size > 0)) return isTp ? 'Partial take profits already cover the whole position' : 'Partial stops already cover the whole position';
      no = await this.noted(`${coin} ${isTp ? 'TP' : 'SL'} ${Math.round(share * 100)}% at ${at}`, () => this.guarded(this.addExit(m, p, isTp, at, size)));
    } else {
      const what = `${coin} ${[...(tp !== null ? [`TP ${tp}`] : []), ...(sl !== null ? [`SL ${sl}`] : [])].join(', ')}`;
      no = await this.noted(what, () => this.guarded(this.setExits(m, p, tp, sl, this.wholeLegs(p))));
    }
    void this.snapshot();
    return no;
  }

  /** The whole position's TP or SL is on, and what it takes the place of goes: one that would not is said. */
  protected async standIn(m: Market, old: Leg[]): Promise<string | null> {
    const no = (await this.drop(old.map((l) => ({ m, id: l.id, cid: null, order: l.order })))).find((x) => x !== null && !GONE.test(x));
    return no ? `It is set, but the one there before could not be cancelled: ${no}` : null;
  }

  /**
   * One order put in another's place, for an exchange that keeps one of its kind: the old off, the new on. Refused,
   * the old goes back, and it is said; not answered, it may stand, and nothing is put beside it.
   */
  protected async swap(off: () => Promise<string | null>, on: () => Promise<string | null>, back: () => Promise<string | null>): Promise<string | null> {
    const no = await off();
    if (no) return no;
    const not = await on();
    if (!not || unanswered(not)) return not;
    const lost = await back();
    return lost ? `${not}. The one there before went with it and could not be placed again: set it again. ${lost}` : `${not}. The one there before stays`;
  }

  async flatten(coin: string | null, g: Guards, long?: boolean): Promise<string | null> {
    if (coin !== null) return this.flat(coin, g, long);
    const late = [...this.sending];
    const moving = [...this.shifting.values(), ...this.guarding];
    const said = new Set([await this.flat(null, g)]);
    // What was on its way as the kill switch was pressed lands after it: waited for, and taken off by its name.
    await Promise.all([...late.map(([, s]) => s.over), ...moving]);
    if (late.length) await this.dropAll(late.map(([cid, { m }]): Ref => this.nowOf({ m, id: null, cid, order: null })));
    // Then the account itself is asked: an order may have filled as it was being cancelled, or never been heard of here.
    let read = await this.readBack();
    if (read && (this.stillHeld().length || this.open.size)) said.add(await this.flat(null, g)), (read = await this.readBack());
    const open = this.stillHeld().map((p) => `${Math.abs(p.size)} ${p.coin} ${p.size > 0 ? 'long' : 'short'}`);
    if (!read) said.add(`The account could not be read after: check it on ${this.hub.name}`);
    else if (open.length) said.add(`Still open: ${open.join(', ')}`);
    return [...said].filter(Boolean).join('; ') || null;
  }
  private stillHeld = () => [...this.positions.values()].filter((p) => p.size !== 0);
  /** The account read once what was just done to it has reached its lists. */
  private async readBack(): Promise<boolean> {
    await new Promise((r) => setTimeout(r, 300 + this.lag));
    return (await this.readAll().catch(() => false)) && (await this.spotWhole());
  }
  /** Spot read whole, on an exchange that keeps it apart. */
  protected spotWhole = (): Promise<boolean> => Promise.resolve(true);
  private async flat(coin: string | null, g: Guards, long?: boolean): Promise<string | null> {
    const errors: string[] = [];
    const off = async (of: (o: OpenOrder) => boolean, what: string) => {
      // One at the market ends by itself: a close of this very moment, cancelled, would leave its rest without a word.
      const refs = [...this.open.entries()].flatMap(([id, order]): Ref[] => (order.kind !== 'Market' && of(order) && this.hub.byCoin.has(order.coin) ? [{ m: this.hub.byCoin.get(order.coin)!, id, cid: null, order }] : []));
      if (!refs.length) return;
      await this.noted(what, async () => {
        const no = (await (coin === null ? this.sweep(refs) : this.dropAll(refs))).filter((x): x is string => x !== null && !GONE.test(x));
        errors.push(...new Set(no));
        return no[0] ?? null;
      });
    };
    if (coin === null && this.hub.spotBySymbol.size && !this.spotKnown) errors.push(SPOT_UNREAD);
    if (coin === null && this.usdcUnread) errors.push(USDC_UNREAD);
    // The kill switch takes the entries off first, spot's with them: one resting while the positions closed could fill
    // and open one again. One coin closed keeps its entries.
    if (coin === null) await off((o) => !o.reduceOnly, 'Cancel every order');
    // Those whose close was refused or never answered keep their exits.
    const kept = new Set<string>();
    const exit = (o: OpenOrder) => o.reduceOnly && (coin === null || (o.coin === coin && (long === undefined || o.buy !== long)));
    await pooled([...this.positions.values()].filter((x) => x.size !== 0 && (coin === null || x.coin === coin) && (long === undefined || x.size > 0 === long)), AT_ONCE, async (p) => {
      const buy = p.size < 0;
      const no = await this.place({ coin: p.coin, buy, size: Math.abs(p.size), kind: 'market', reduceOnly: true, guards: { ...g, maxUsd: 0, slippage: Math.max(g.slippage, 0.02) } });
      if (!no) return;
      kept.add(`${p.coin} ${buy}`);
      errors.push(`${p.coin}: ${no}${[...this.open.values()].some((o) => exit(o) && o.coin === p.coin && o.buy === buy) ? KEPT : ''}`);
    });
    const closed = coin !== null && !errors.length;
    // Then the exits, once the closes are through: a long's sells, a short's buys.
    await off((o) => exit(o) && !kept.has(`${o.coin} ${o.buy}`), coin === null ? 'Cancel every TP / SL' : `Cancel ${coin}'s TP / SL`);
    return errors.length ? `${closed ? `${LEFT}: ` : ''}${errors.join('; ')}` : null;
  }

  async history(): Promise<PastOrder[]> {
    const all = new Map<number, PastOrder>(this.closed.map((o) => [o.oid, o]));
    if (this.ref.mode === 'trade') for (const o of await this.past().catch(() => [])) all.set(o.oid, o);
    return [...all.values()].sort((a, b) => b.statusTime - a.statusTime);
  }

  // ---- an algo's own orders, by tradoor's id ----

  tick(coin: string): number {
    return this.hub.byCoin.get(coin)?.tick ?? 0;
  }

  childId(_coin: string, market = false): string {
    return clientId('', market);
  }

  async childPlace(children: Child[], what: string | null): Promise<string | null> {
    const markets = children.map((c) => this.hub.byCoin.get(c.coin));
    if (markets.some((m) => !m)) return `Not traded on ${this.hub.name}`;
    if (children.some((c) => isSpot(c.coin) && c.reduceOnly)) return SPOT_REDUCE;
    if (new Set(children.map((c) => isSpot(c.coin))).size > 1) return 'Spot and perpetual orders go apart';
    const asks = children.map((c, i): Ask => {
      const m = markets[i]!;
      this.kids.add(c.id);
      const market = c.tif === 'Ioc';
      return { m, buy: c.buy, size: onStep(m, c.size), price: market ? this.within(m, c.buy, c.price) : c.price, tif: c.tif, reduceOnly: c.reduceOnly, id: c.id, market };
    });
    return this.noted(what, () => this.sendAll(asks));
  }

  /** An algo's order there already: by the exchange's id once it has been shown, by tradoor's until then. */
  private kid(c: Child): Ref | null {
    const m = this.hub.byCoin.get(c.coin);
    if (!m) return null;
    const [id, order] = [...this.open].find(([, o]) => o.cloid === c.id) ?? [null, null];
    return { m, id, cid: c.id, order };
  }

  async childMove(c: Child, what: string | null): Promise<string | null> {
    const ref = this.kid(c);
    if (!ref) return `Not traded on ${this.hub.name}`;
    // `c.size` is what is left to fill; an exchange takes the order's whole size, or the price alone.
    return this.noted(what, () => this.shift(ref, (r) => this.amend(r, c.price, r.order?.origSize ?? c.size, c.buy)));
  }

  async childCancel(children: Child[], what: string | null): Promise<string | null> {
    const refs = children.flatMap((c) => this.kid(c) ?? []);
    if (!refs.length) return null;
    return this.noted(what, async () => (await this.dropAll(refs)).find((x) => x !== null && !GONE.test(x)) ?? null);
  }

  childState(c: Child): ChildNow {
    if (this.untaken.has(c.id)) return { open: false, remaining: 0, filled: 0, avg: 0, known: true, sure: true };
    const names = this.aka.get(c.id);
    const st = childOf(c.id, this.state.orders, this.state.fills, names ? this.closed.filter((o) => !names.past.has(o.oid)) : this.closed);
    const said = this.looked.get(c.id);
    // Under more names than one, the end of the one heard of is not the end of it all.
    return { ...st, filled: Math.max(st.filled, this.gotOf(c.id)), avg: st.avg || (said ?? 0), known: st.known || said !== undefined, sure: st.open || said !== undefined || (!!st.sure && (names?.names.length ?? 1) === 1) };
  }

  /** Orders of an algo the exchange refused; and what those it was asked about, and are over, traded at. By tradoor's id. */
  private untaken = new Set<string>();
  private looked = new Map<string, number>();
  /** What each has filled, by the exchange's id of every order it has been: a move may make another of it. */
  private got = new Map<string, Map<string, number>>();
  private gotOf = (cid: string): number => num([...(this.got.get(cid)?.values() ?? [])].reduce((sum, x) => sum + x, 0).toFixed(10));
  private gets(cid: string, id: string, filled: number) {
    const all = this.got.get(cid) ?? new Map<string, number>();
    this.got.set(cid, all.set(id, Math.max(all.get(id) ?? 0, filled)));
    if (this.got.size > 500) this.got.delete(this.got.keys().next().value!);
  }
  /**
   * One that a move made another of: the names it may be under now (more than one where a move was not answered),
   * and the orders it was before, whose end is not its end.
   */
  private aka = new Map<string, { names: string[]; past: Set<number> }>();
  /** Moved to another name, the order it was (`id`) forgotten with what that had filled; or `null`: asked to, and not answered. */
  protected renamed(cid: string, to: string, id: string | null, filled: number | null) {
    if (id && filled) this.gets(cid, id, filled);
    const was = this.aka.get(cid) ?? { names: [cid], past: new Set<number>() };
    this.aka.set(cid, filled === null ? { ...was, names: [...was.names, to] } : { names: [to], past: new Set([...this.cids].flatMap(([x, c]) => (c === cid && !this.open.has(x) ? this.idOf(x) : []))) });
    if (this.aka.size > 500) this.aka.delete(this.aka.keys().next().value!);
  }

  /** An order by the client id it has there: `null`, there is none; a string, the refusal. */
  protected abstract lookUp(m: Market, cid: string): Promise<Seen | null | string>;

  async childLook(c: Child): Promise<Look> {
    const m = this.hub.byCoin.get(c.coin);
    if (!m) return 'absent';
    // Between two names, or two sizes: what it says now is not what it will be.
    if (this.shifting.has(c.id) || this.sending.has(c.id)) return 'unanswered';
    const asked = this.asking();
    const was = this.aka.get(c.id);
    const names = was?.names ?? [c.id];
    const said = (await Promise.all(names.map((cid) => this.lookUp(m, cid)))).map((x) => (typeof x === 'string' && NO_SUCH.test(x) ? null : x));
    // Moved on the way: the one asked about is not the one there now.
    if (this.shifting.has(c.id) || this.aka.get(c.id) !== was) return 'unanswered';
    const no = said.find((x) => typeof x === 'string');
    if (typeof no === 'string') return notNow(no) ? 'unanswered' : 'refused';
    const rows = said.filter((x): x is Seen => !!x && typeof x !== 'string');
    if (!rows.length) return 'absent';
    // As a list is taken in, and no more of one than of the other: its own stream may have said more since.
    this.tell(rows, { of: () => false, asked });
    if (rows.some((t) => t.open)) return 'open';
    this.looked.set(c.id, rows.find((t) => t.avg)?.avg ?? 0);
    if (this.looked.size > 500) this.looked.delete(this.looked.keys().next().value!);
    return 'over';
  }
}

/** Keeps an account's key, just checked: `keep` is the worker's, and its bytes are wiped here after. */
export async function keepKey(keep: (ref: Omit<AccountRef, 'id' | 'created'>, secret?: Uint8Array) => Promise<string | null>, venue: Venue, network: Network, label: string, c: Creds, validUntil = 0, bound = false): Promise<string | null> {
  const bytes = new TextEncoder().encode(JSON.stringify(c));
  try {
    return await keep({ venue, network, owner: c.k, label, mode: 'trade', agent: c.k, validUntil, ...(bound ? { bound } : {}) }, bytes);
  } finally {
    bytes.fill(0);
  }
}
