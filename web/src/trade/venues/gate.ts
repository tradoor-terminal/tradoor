/**
 * Gate in the trade worker: USDT perpetuals (futures API v4), on the real
 * exchange or its testnet. One hub a network: the contracts, one public
 * socket for best bids and asks and the books a DOM draws. Each account has
 * a private socket of its own, logged in with an HMAC-SHA512 of its secret:
 * orders, cancels and changes go over it (Gate's WebSocket API), and its
 * orders, fills, positions and balance changes come back on it.
 *
 * WebSocket first: an order goes over the socket when it is logged in, or is
 * within 100 ms; otherwise over REST through tradoor's server (Gate gives its
 * signed routes, and its testnet everything, no CORS). REST also does what
 * the socket does not — leverage, TP / SL and stops (Gate's price-triggered
 * orders), the account's figures — and reads the account afresh when the
 * socket says something changed.
 *
 * Sizes are whole contracts on Gate (BTC's is 0.0001 BTC); tradoor speaks in
 * coins and turns them into contracts here. Every order carries tradoor's
 * partner id, `X-Gate-Channel-Id`: in the socket's `req_header`, and added by
 * the server on REST.
 *
 * Its spot markets are `gate-spot.ts`'s: whatever is asked of a pair
 * (`BTC/USDT`) goes there, and its orders, fills and coins join the account's.
 */
import { PARTNER } from '../partner';
import { baseOf, isSpot, LEFT, type AccountRef, type Fill, type FundingPay, type Guards, type Link, type MarketInfo, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Position } from '../protocol';
import { midOf, reprice } from '../reprice';
import { alive } from './alive';
import { clientId, emptyState, ENDED, Follows, guard, isMarketId, isPartial, KEPT, NO_SUCH, notNow, num, partialSize, Reading, SPOT_UNREAD, throttle, TF_MS, tpslOf, unanswered, type Candle, type Child, type ChildNow, type Conn, type Env, type Hub, type Look } from './common';
import { became, GateSpot, GateSpotHub, spotWords } from './gate-spot';
import { Kids, OrderLists, Turns, type Asked } from './lists';
import { carry, exactly, hmac512hex, queryOf, sha512hex } from './rest';

export const GATE: Record<Network, { ws: string; rest: string }> = {
  mainnet: { ws: 'wss://fx-ws.gateio.ws/v4/ws/usdt', rest: 'https://api.gateio.ws' },
  testnet: { ws: 'wss://ws-testnet.gate.com/v4/ws/futures/usdt', rest: 'https://api-testnet.gateapi.io' },
};
const BASE = '/api/v4/futures/usdt';
/** A route's whole path: the futures', but for spot's own (`/spot/…`). */
const pathOf = (path: string) => (path.startsWith('/spot/') ? `/api/v4${path}` : `${BASE}${path}`);
/** The slippage limit of a market that names none: the lowest there is (2026-12-27). */
const SLIP = 0.01;
/** Gate's refusal of a slippage past a market's limit, and the limit it names. */
const SLIP_NO = /\(0, ?([\d.]+)\].*INVALID_SLIP_RATIO/;
/** How often a close that the book had too little for is sent again for the rest. */
const CLOSE_ROUNDS = 3;
/** How long an order waits for the account's socket before it goes over REST. */
const SOCKET_WAIT_MS = 100;

interface Market extends MarketInfo {
  contract: string;
  /** Coins in one contract. */
  q: number;
  tick: number;
  minContracts: number;
  /** The most slippage Gate takes on a market order here: 0.01 on BTC, up to 0.05 on others. */
  slip: number;
}

/** An account's key as kept: the API key and its secret, one JSON. */
interface Creds {
  k: string;
  s: string;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const parse = (d: unknown): any => {
  if (typeof d !== 'string') return null;
  try {
    return JSON.parse(d);
  } catch {
    return null;
  }
};

const now = () => Math.floor(Date.now() / 1000);
const isPong = (raw: string) => raw.includes('"futures.pong"');

/** Gate's refusals in words, where its own labels are terse. */
const WORDS: Record<string, string> = {
  INVALID_KEY: 'Gate does not know this API key (a testnet key works on the testnet only, a real one on the real exchange)',
  INVALID_SIGNATURE: 'Wrong secret for this API key',
  FORBIDDEN: 'This API key may not trade futures: turn Perpetual Futures on for it on Gate',
  INSUFFICIENT_AVAILABLE: 'Not enough balance for it',
  BALANCE_NOT_ENOUGH: 'Not enough balance for it',
  ORDER_NOT_FOUND: 'Gate has no such order',
  ORDER_FINISHED: 'Gate has no such order open: it filled, or was cancelled',
  AUTO_ORDER_NOT_FOUND: 'Gate has no such order open: it fired, or was cancelled',
  AUTO_USER_EXIST_POSITION_ORDER: 'Gate has one for the whole position already',
  ORDER_FOK: 'Fill or kill, and it could not fill at once',
  ORDER_POC_IMMEDIATE: 'Post only, and it would have crossed the book',
  REDUCE_ONLY_FAIL: 'Reduce only, and there is no position for it to reduce',
  INVALID_PRICE: 'Not a price Gate takes for this market',
  PRICE_TOO_DEVIATED: "Too far from the market for Gate's price band",
  ORDER_SIZE_TOO_SMALL: "Under Gate's smallest order for this market",
  TOO_MANY_ORDERS: 'Too many open orders on this market',
  POSITION_EMPTY: 'There is no position',
  USER_NOT_FOUND: 'This account has no futures account on Gate yet: open one there first',
};
export const refusal = (label: unknown, message: unknown) => WORDS[String(label)] ?? (message ? `${message}${label ? ` (${label})` : ''}` : `Refused (${label})`);

/** Refused as the whole position has its TP or SL there: Gate keeps one of each a side. */
const THERE = /has one for the whole position already/;

/** A Gate WebSocket API request's signature: event, channel, the request as JSON and the time, a line each. */
export const apiSignText = (channel: string, param: unknown, time: number) => `api\n${channel}\n${JSON.stringify(param)}\n${time}`;
/** A REST request's: method, path, query, the body's SHA-512 and the time, a line each. */
export const restSignText = async (method: Method, path: string, query: string, body: string, time: number) => `${method}\n${path}\n${query}\n${await sha512hex(body)}\n${time}`;

/** A private socket, logged in: resolves with it and the account's user id once Gate says so, rejects with its words. */
function login(url: string, c: Creds): Promise<{ ws: WebSocket; uid: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => (ws.close(), reject(new Error('Gate did not answer the login'))), 10_000);
    ws.onopen = async () => {
      const time = now();
      const channel = 'futures.login';
      ws.send(JSON.stringify({ time, channel, event: 'api', payload: { req_id: 'login', timestamp: String(time), api_key: c.k, signature: await hmac512hex(c.s, apiSignText(channel, {}, time)), req_param: {} } }));
    };
    ws.onmessage = (e) => {
      const m = parse(e.data);
      if (m?.header?.channel !== 'futures.login') return;
      clearTimeout(timer);
      ws.onmessage = null;
      if (String(m.header.status) === '200') resolve({ ws, uid: String(m.data?.result?.uid ?? '') });
      else (ws.close(), reject(new Error(refusal(m.data?.errs?.label, m.data?.errs?.message))));
    };
    ws.onerror = () => (clearTimeout(timer), reject(new Error('Gate could not be reached')));
  });
}

/** One signed REST request through tradoor's server: Gate's answer, or its refusal in words. Its numbers are read digit for digit: an order's has nineteen. */
async function rest(env: Env, network: Network, c: Creds | null, method: Method, path: string, params: Record<string, string | number | undefined> = {}, json?: unknown): Promise<{ error: string | null; data: any }> {
  const full = pathOf(path);
  const query = queryOf(params);
  const body = json === undefined ? '' : typeof json === 'string' ? json : JSON.stringify(json);
  let headers: Record<string, string> = {};
  if (c) {
    const time = now();
    headers = { KEY: c.k, Timestamp: String(time), SIGN: await hmac512hex(c.s, await restSignText(method, full, query, body, time)) };
  }
  const r = await carry(env, 'gate', network === 'testnet', { method, path: full, query, body, headers }, exactly);
  if (r.refused) return { error: r.refused, data: null };
  if (r.status >= 400 || (r.json && !Array.isArray(r.json) && r.json.label)) return { error: (path.startsWith('/spot/') ? spotWords : refusal)(r.json?.label, r.json?.message ?? r.json?.detail), data: null };
  return { error: null, data: r.json };
}

export class GateHub implements Hub {
  markets = new Map<string, MarketInfo>();
  byCoin = new Map<string, Market>();
  byContract = new Map<string, Market>();
  books: Record<string, { bid: number; ask: number }> = {};
  marks: Record<string, number> = {};
  link: Link = 'closed';
  private ws: WebSocket | null = null;
  private retry = 0;
  private pingAt = 0;
  /** Whether a ping was answered since the line opened: the first waits for the relay's own line, and the next is timed. */
  private warm = false;
  private time: () => unknown = () => {};
  private conns = new Map<string, GateConn>();
  private followed = new Set<string>();
  private ladders = new Set<string>();
  private closed = false;
  private sayBooks = throttle(80, () => this.env.say({ t: 'books', venue: 'gate', network: this.network, books: this.books }));

  spot: GateSpotHub;

  constructor(
    readonly network: Network,
    readonly env: Env,
  ) {
    this.spot = new GateSpotHub(network, (path, params) => this.get(path, params), this.books, {
      markets: () => {
        for (const m of this.spot.byCoin.values()) this.markets.set(m.coin, m);
        this.sayMarkets();
        this.follows.refresh();
        for (const c of this.conns.values()) c.spotRead();
      },
      priced: () => {
        for (const c of this.conns.values()) c.priced();
        this.sayBooks();
      },
      depth: (coin, bids, asks) => this.env.say({ t: 'depth', venue: 'gate', network: this.network, coin, bids, asks }),
    });
  }

  get api() {
    return GATE[this.network];
  }

  /** Public REST: straight to Gate for the real exchange (it lets browsers), through tradoor for the testnet (it does not). */
  async get(path: string, params: Record<string, string | number> = {}): Promise<any> {
    if (this.network === 'testnet') {
      const r = await rest(this.env, this.network, null, 'GET', path, params);
      if (r.error) throw new Error(r.error);
      return r.data;
    }
    const q = queryOf(params);
    const res = await fetch(`${this.api.rest}${pathOf(path)}${q ? `?${q}` : ''}`);
    const body = await res.json().catch(() => null);
    if (!res.ok || !body) throw new Error(body?.message ?? `Gate answered ${res.status}`);
    return body;
  }

  async start() {
    for (const c of (await this.get('/contracts')) as any[]) {
      if (c.status !== 'trading' || c.in_delisting || !String(c.name).endsWith('_USDT')) continue;
      const q = num(c.quanto_multiplier);
      if (!(q > 0)) continue;
      const tick = num(c.order_price_round) || 0.01;
      const m: Market = {
        coin: String(c.name).slice(0, -5),
        contract: c.name,
        q,
        tick,
        minContracts: Math.max(1, num(c.order_size_min)),
        slip: num(c.market_order_slip_ratio) || SLIP,
        szDecimals: decimals(q),
        pxDecimals: decimals(tick),
        maxLeverage: num(c.leverage_max) || 1,
        minUsd: Math.max(1, num(c.order_size_min)) * q * num(c.mark_price),
      };
      this.byCoin.set(m.coin, m);
      this.byContract.set(m.contract, m);
      this.markets.set(m.coin, m);
      if (num(c.mark_price) > 0) this.marks[m.coin] = num(c.mark_price);
    }
    this.sayMarkets();
    this.connect();
    // After the perpetuals, which wait for nothing of spot's.
    void this.spot.start();
  }

  private sayMarkets() {
    this.env.say({ t: 'markets', venue: 'gate', network: this.network, markets: [...this.markets.values()].map(({ coin, szDecimals, pxDecimals, maxLeverage, minUsd }) => ({ coin, szDecimals, pxDecimals, maxLeverage, minUsd })) });
  }

  add(conn: Conn) {
    const c = conn as unknown as GateConn;
    this.conns.set(c.ref.id, c);
    c.subscribe();
  }

  remove(id: string) {
    this.conns.get(id)?.unsubscribe();
    this.conns.delete(id);
  }

  close() {
    this.closed = true;
    this.spot.close();
    this.ws?.close();
    this.ws = null;
    for (const c of this.conns.values()) c.unsubscribe();
  }

  private open = () => this.ws?.readyState === WebSocket.OPEN;

  private setLink(l: Link) {
    if (this.link === l) return;
    this.link = l;
    this.env.say({ t: 'link', venue: 'gate', network: this.network, link: l });
  }

  private send(channel: string, event: string, payload: unknown[]) {
    if (this.open()) this.ws!.send(JSON.stringify({ time: now(), channel, event, payload }));
  }

  private tickers(coins: Iterable<string>, event: 'subscribe' | 'unsubscribe') {
    const list = [...coins].flatMap((c) => (this.byCoin.has(c) ? [this.byCoin.get(c)!.contract] : []));
    if (list.length) this.send('futures.book_ticker', event, list);
  }

  private book(coin: string, event: 'subscribe' | 'unsubscribe') {
    const m = this.byCoin.get(coin);
    if (m) this.send('futures.order_book', event, [m.contract, '20', '0']);
  }

  private connect() {
    if (this.closed) return;
    this.setLink('connecting');
    const sock = new WebSocket(this.api.ws);
    this.ws = sock;
    sock.onopen = () => {
      if (this.ws !== sock) return;
      this.retry = 0;
      this.setLink('open');
      this.tickers(this.followed, 'subscribe');
      for (const c of this.ladders) this.book(c, 'subscribe');
      const ping = () => this.open() && ((this.pingAt = performance.now()), sock.send(JSON.stringify({ time: now(), channel: 'futures.ping' })));
      this.warm = false;
      ping();
      alive(sock, 5_000, ping, isPong);
      this.time = ping;
    };
    sock.onmessage = (e) => this.ws === sock && this.onMessage(parse(e.data));
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      // Old prices are none: an order asks Gate for the price now instead. Spot's have a line of their own.
      for (const c of Object.keys(this.books)) if (!isSpot(c)) delete this.books[c];
      this.setLink('closed');
      setTimeout(() => this.connect(), [1000, 2000, 5000, 10_000][Math.min(this.retry++, 3)]);
    };
  }

  private onMessage(m: any) {
    if (!m) return;
    if (m.channel === 'futures.pong') {
      if (!this.warm) return (this.warm = true), void this.time();
      if (this.pingAt) this.env.say({ t: 'rtt', venue: 'gate', network: this.network, ms: Math.round(performance.now() - this.pingAt) });
      this.pingAt = 0;
      return;
    }
    if (m.channel === 'futures.book_ticker' && m.event === 'update' && m.result) {
      const market = this.byContract.get(m.result.s);
      if (!market) return;
      this.books[market.coin] = { bid: num(m.result.b), ask: num(m.result.a) };
      for (const c of this.conns.values()) c.priced();
      this.sayBooks();
    } else if (m.channel === 'futures.order_book' && m.event === 'all' && m.result) {
      const market = this.byContract.get(m.result.contract);
      if (market) this.readBook(market, m.result);
    }
  }

  /** Twenty levels a side, whole each time: sizes from contracts to coins. */
  private readBook(m: Market, r: any) {
    const side = (l: any[] | undefined) => (l ?? []).map((x): [number, number] => [num(x.p), num(x.s) * m.q]);
    this.env.say({ t: 'depth', venue: 'gate', network: this.network, coin: m.coin, bids: side(r.bids), asks: side(r.asks) });
  }

  private follows = new Follows((c, t, l) => this.apply(c, t, l));
  follow(coins: string[], tickets: { account: string; coin: string }[], ladders: string[] = []) {
    this.follows.panels(coins, tickets, ladders);
  }
  want(owner: string, coins: string[]) {
    this.follows.want(owner, coins);
  }

  private apply(coins: string[], tickets: { account: string; coin: string }[], ladders: string[]) {
    this.spot.follow([...coins, ...tickets.map((t) => t.coin)].filter(isSpot), ladders.filter(isSpot));
    const nextLadders = new Set(ladders.filter((c) => this.byCoin.has(c)));
    for (const c of this.ladders) if (!nextLadders.has(c)) this.book(c, 'unsubscribe');
    for (const c of nextLadders) if (!this.ladders.has(c)) this.book(c, 'subscribe');
    this.ladders = nextLadders;
    const next = new Set([...coins, ...tickets.map((t) => t.coin)].filter((c) => this.byCoin.has(c)));
    this.tickers([...this.followed].filter((c) => !next.has(c)), 'unsubscribe');
    this.tickers([...next].filter((c) => !this.followed.has(c)), 'subscribe');
    this.followed = next;
  }

  async candles(coin: string, tf: string, count: number): Promise<Candle[]> {
    if (isSpot(coin)) return this.spot.candles(coin, tf, count);
    const m = this.byCoin.get(coin);
    if (!m || !TF_MS[tf]) return [];
    const rows = (await this.get('/candlesticks', { contract: m.contract, interval: tf, limit: Math.min(count, 1000) })) as any[];
    return rows.map((r) => ({ t: num(r.t) * 1000, o: num(r.o), h: num(r.h), l: num(r.l), c: num(r.c), usd: num(r.sum) })).sort((a, b) => a.t - b.t);
  }

  /** The best bid and ask now: the stream's, or asked for when the coin is not followed. */
  async best(coin: string): Promise<{ bid: number; ask: number }> {
    const b = this.books[coin];
    if (b && b.bid > 0 && b.ask > 0) return b;
    if (isSpot(coin)) return this.spot.best(coin);
    const m = this.byCoin.get(coin);
    if (!m) throw new Error(`${coin} is not traded on Gate`);
    const t = ((await this.get('/tickers', { contract: m.contract })) as any[])[0];
    const fresh = { bid: num(t?.highest_bid), ask: num(t?.lowest_ask) };
    if (!(fresh.bid > 0 && fresh.ask > 0)) throw new Error(`No price for ${coin}`);
    return fresh;
  }
}

/** Decimals a step has: 0.0001 → 4, 10 → 0. */
export const decimals = (step: number): number => {
  if (!(step > 0) || step >= 1) return 0;
  const s = step.toFixed(12).replace(/0+$/, '');
  return s.length - s.indexOf('.') - 1;
};

/** An order's text, tradoor's id for it: `t-` and at most 28 of letters, digits, `_`, `-`, `.`. */
const textId = (market = false) => clientId('t-', market);

const TIF_IN: Record<string, string> = { Gtc: 'gtc', Alo: 'poc', Ioc: 'ioc' };
const TIF_OUT: Record<string, string> = { gtc: 'Gtc', poc: 'Alo', ioc: 'Ioc', fok: 'Ioc' };

/** Why Gate finished an order that did not fill, by `finish_as`, said aloud when it was not tradoor's doing. */
const WHY: Record<string, string> = {
  ioc: 'what did not fill at once was cancelled',
  reduce_only: 'reduce only, and the position was smaller',
  position_closed: 'the position it reduced closed',
  reduce_out: 'reduce only, and it would have flipped the position',
  stp: 'it would have traded with your own order',
  liquidated: 'the account was liquidated',
  auto_deleveraged: 'the position was auto-deleveraged',
};

/** How many of the kill switch's requests are out at once: quick, and well inside Gate's rate limit. */
export const FLATTEN_AT_ONCE = 10;

/** `run` over every item, at most `n` at a time; done when all are. */
async function pooled<T>(items: T[], n: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await run(items[next++] as T);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

export class GateConn implements Conn {
  state = emptyState();
  private ws: WebSocket | null = null;
  private uid = '';
  private stopped = true;
  private retry = 0;
  private timer = 0;
  private poller = 0;
  private waiting = new Map<string, (m: any) => void>();
  private seq = 0;
  private ready: Promise<void> = new Promise(() => {});
  private readyNow: () => void = () => {};
  /** Gate's ids are 64-bit numbers: each gets a small one of tradoor's. */
  private ids = new Map<string, number>();
  private orderIds = new Map<number, string>();
  /** What a list read over REST must not undo: one Gate made before a push came may land after it. */
  private lists = new OrderLists();
  private open = this.lists.open;
  /** Price-triggered orders (TP / SL, stops) as Gate lists them, by id: kept whole to place again when moved. */
  private triggers = new Map<string, any>();
  /** The same of what is read whole: an older answer landing later is dropped. */
  private turns = { triggers: new Turns(), account: new Turns(), positions: new Turns() };
  /** Algos' orders, by their text. */
  private kids = new Kids();
  /** The account to be read again, as a part of it was not answered; how often that was so in a row. */
  private again = 0;
  private unread = 0;
  /** Hedge mode (Gate's dual): a coin's long and short held apart, each closed by its side. */
  private dual = false;
  private available = 0;
  private page = new Reading((why) => this.hub.env.say({ t: 'unread', account: this.ref.id, why }));
  private changed = throttle(50, () => {
    this.state.at = Date.now();
    this.hub.env.say({ t: 'state', account: this.ref.id, state: this.state });
  });
  /** Its spot side: orders, fills and coins of its own, joined to these. */
  private spot: GateSpot;
  /** The account read afresh, once, a moment after the socket says something changed. */
  private refresh = throttle(300, () => void this.readAccount());

  constructor(
    public ref: AccountRef,
    private hub: GateHub,
  ) {
    this.renew();
    this.spot = new GateSpot({
      hub: () => this.hub.spot,
      creds: () => this.creds(),
      rest: (method, path, params, json) => this.rest(method, path, params, json),
      note: (what) => this.hub.env.activity(this.ref.id, what),
      idOf: (id) => this.idOf(id),
      textId,
      network: this.hub.network,
      changed: () => {
        if (this.spot.known) this.listHoldings();
        this.sizes();
        this.listOrders();
      },
      fills: (fresh) => this.addFills(fresh),
    });
  }

  /** Gate's spot pairs are read: the account's spot side can be. */
  spotRead() {
    if (!this.stopped && this.ref.mode === 'trade') this.spot.start();
  }

  /** What it owns on spot, the most worth first. */
  private listHoldings() {
    this.state.holdings = this.spot.holdings(this.hub.books).sort((x, y) => y.value - x.value || (x.asset < y.asset ? -1 : 1));
  }

  private renew() {
    this.ready = new Promise((r) => (this.readyNow = r));
  }

  /** By an order's own text: who is told what of it did not fill. */
  private ends = new Map<string, (contracts: number) => void>();

  private idOf(id: string): number {
    let n = this.ids.get(id);
    if (n === undefined) {
      n = this.ids.size + 1;
      this.ids.set(id, n);
      this.orderIds.set(n, id);
    }
    return n;
  }

  private async creds(): Promise<Creds> {
    let raw: Uint8Array | null;
    try {
      raw = await this.hub.env.secret(this.ref.id);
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

  private async rest(method: Method, path: string, params: Record<string, string | number | undefined> = {}, json?: unknown) {
    let c: Creds;
    try {
      c = await this.creds();
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e), data: null };
    }
    return rest(this.hub.env, this.hub.network, c, method, path, params, json);
  }

  /** A REST request noted in the activity. */
  private async rested(what: string, method: Method, path: string, params: Record<string, string | number | undefined> = {}, json?: unknown, quiet = false) {
    if (this.ref.mode !== 'trade') return { error: 'Watching only: this account has no API key', data: null };
    const note = quiet ? () => {} : this.hub.env.activity(this.ref.id, what);
    note('sent', '');
    const r = await this.rest(method, path, params, json);
    note(r.error ? 'refused' : 'ok', r.error ?? 'accepted');
    return r;
  }

  subscribe() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
    if (this.hub.spot?.byCoin.size) this.spotRead();
  }

  unsubscribe() {
    this.stopped = true;
    this.spot.stop();
    clearTimeout(this.timer);
    clearTimeout(this.again);
    this.again = 0;
    clearInterval(this.poller);
    this.poller = 0;
    this.ws?.close();
    this.ws = null;
  }

  private async connect() {
    if (this.stopped) return;
    let got: { ws: WebSocket; uid: string };
    try {
      got = await login(this.hub.api.ws, await this.creds());
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/locked/.test(msg) && this.retry === 0) this.hub.env.say({ t: 'error', message: `${this.ref.label}: ${msg}` });
      if (!/locked/.test(msg)) this.pollSoon();
      this.timer = setTimeout(() => void this.connect(), [5000, 15_000, 30_000, 60_000][Math.min(this.retry++, 3)]) as unknown as number;
      return;
    }
    const sock = got.ws;
    if (this.stopped) return sock.close();
    this.ws = sock;
    this.retry = 0;
    clearInterval(this.poller);
    this.poller = 0;
    sock.onmessage = (e) => this.ws === sock && this.onMessage(parse(e.data));
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.renew();
      for (const w of this.waiting.values()) w({ header: { status: 'closed' }, data: { errs: { message: 'The line to Gate closed: check the order before sending it again' } } });
      this.waiting.clear();
      this.timer = setTimeout(() => void this.connect(), 1000) as unknown as number;
    };
    // The user id names the account's channels: the login's, else the account's own.
    await this.readAccount();
    this.uid ||= got.uid;
    if (this.uid) this.state.uid = this.uid;
    await this.listen(sock);
    let n = 0;
    const ping = () => {
      sock.send(JSON.stringify({ time: now(), channel: 'futures.ping' }));
      // The figures Gate pushes no change for (a price moving the P&L): read every 15 s, or every minute with nothing
      // held or open, as everybody's reads go through tradoor's server.
      if (this.state.positions.length || this.state.orders.length || ++n % 4 === 0) this.refresh();
    };
    alive(sock, 15_000, ping, isPong);
    this.readyNow();
    void this.snapshot();
  }

  /** The account's channels, each subscription signed. */
  private async listen(sock: WebSocket) {
    const c = await this.creds().catch(() => null);
    if (!c) return;
    for (const [channel, payload] of [
      ['futures.orders', [this.uid, '!all']],
      ['futures.usertrades', [this.uid, '!all']],
      ['futures.positions', [this.uid, '!all']],
      ['futures.balances', [this.uid]],
      ['futures.autoorders', [this.uid, '!all']],
    ] as [string, string[]][]) {
      const time = now();
      const SIGN = await hmac512hex(c.s, `channel=${channel}&event=subscribe&time=${time}`);
      if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ time, channel, event: 'subscribe', payload, auth: { method: 'api_key', KEY: c.k, SIGN } }));
    }
  }

  /** The socket will not log in: the account read over REST every 3 s until it does. */
  private pollSoon() {
    if (this.poller || this.stopped) return;
    void this.snapshot();
    this.poller = setInterval(() => (this.ws ? (clearInterval(this.poller), (this.poller = 0)) : void this.snapshot()), 3000) as unknown as number;
  }

  /** Everything read over REST: the figures and positions, open orders, TP / SL and stops, the latest fills. */
  private async snapshot() {
    if (this.ref.mode !== 'trade') return;
    const asked = this.lists.asking();
    const [orders, fills, triggers] = await Promise.all([this.rest('GET', '/orders', { status: 'open', limit: 100 }), this.rest('GET', '/my_trades', { limit: 100 }), this.readTriggerOrders(), this.readAccount()]);
    if (!orders.error) this.readOrders(orders.data ?? [], asked, true);
    if (!fills.error) this.readFills(fills.data ?? []);
    const no = orders.error ?? fills.error;
    if (!this.stopped) no ? this.page.failed(no) : this.page.came();
    // A part left unread stays so until something is said of it: read again, unless it is being read every 3 s.
    if (![orders.error, fills.error, triggers].some((no) => no && notNow(no))) this.unread = 0;
    else if (!this.again && !this.poller && !this.stopped)
      this.again = setTimeout(() => {
        this.again = 0;
        void this.snapshot();
      }, [1000, 3000, 10_000][Math.min(this.unread++, 2)]) as unknown as number;
  }

  /** The account's figures and positions, over REST: Gate's pushes carry changes, not the figures. */
  private async readAccount() {
    if (this.ref.mode !== 'trade') return;
    const n = { account: this.turns.account.ask(), positions: this.turns.positions.ask() };
    const [a, p] = await Promise.all([this.rest('GET', '/accounts'), this.rest('GET', '/positions', { holding: 'true' })]);
    if (!a.error && a.data && this.turns.account.takes(n.account)) {
      this.uid ||= String(a.data.user ?? '');
      if (this.uid) this.state.uid = this.uid;
      this.state.twoSided = this.dual = a.data.position_mode ? a.data.position_mode === 'dual' : !!a.data.in_dual_mode;
      this.state.value = num(a.data.total) + num(a.data.unrealised_pnl);
      // Gate's newer cross margin tells what is held in fields of its own, and leaves the older two at 0.
      this.state.marginUsed = Math.max(num(a.data.position_margin) + num(a.data.order_margin), num(a.data.cross_initial_margin) + num(a.data.cross_order_margin) + num(a.data.isolated_position_margin));
      this.available = num(a.data.available);
      this.state.withdrawable = this.available;
    }
    if (!p.error && Array.isArray(p.data) && this.turns.positions.takes(n.positions)) {
      this.readPositions(p.data);
      if (!this.stopped && this.behind(p.data)) setTimeout(() => !this.stopped && this.refresh(), 700);
    }
    // Nothing else says how the positions stand: not answered, they are asked for again.
    if (!this.stopped && [a.error, p.error].some((no) => no && notNow(no) && !/locked/.test(no))) setTimeout(() => !this.stopped && this.refresh(), 2000);
    this.sizes();
    this.changed();
  }

  /** Each side's size as last pushed, by contract and mode, and when. */
  private sizesTold = new Map<string, { size: number; at: number }>();
  /** The list may be a moment behind what was pushed: read again while the two differ, for some seconds. */
  private behind(list: any[]): boolean {
    for (const [key, told] of this.sizesTold) {
      if (Date.now() - told.at > 5000) this.sizesTold.delete(key);
      else if (num(list.find((p) => `${p.contract}:${p.mode}` === key)?.size) !== told.size) return true;
    }
    return false;
  }

  private readPositions(list: any[]) {
    const out: Position[] = [];
    for (const p of list) {
      const m = this.hub.byContract.get(p.contract);
      if (!m || !num(p.size)) continue;
      const size = num(p.size) * m.q;
      const cross = num(p.leverage) === 0;
      const leverage = cross ? num(p.cross_leverage_limit) : num(p.leverage);
      const value = Math.abs(num(p.value)) || Math.abs(size) * num(p.mark_price);
      // A cross position may come with no margin of its own: what its value takes at its leverage, then.
      const margin = num(p.margin) || num(p.initial_margin) || (cross && leverage > 0 ? value / leverage : 0);
      out.push({
        coin: m.coin,
        size,
        entry: num(p.entry_price),
        value,
        pnl: num(p.unrealised_pnl),
        roe: margin > 0 ? num(p.unrealised_pnl) / margin : 0,
        liquidation: num(p.liq_price) > 0 ? num(p.liq_price) : null,
        leverage,
        cross,
        margin,
        funding: num(p.pnl_fund),
        maint: num(p.maintenance_margin) / value || num(p.average_maintenance_rate) || num(p.maintenance_rate) || undefined,
      });
      const prev = this.state.assetData[m.coin];
      this.state.assetData[m.coin] = { leverage: leverage || (prev?.leverage ?? 0), cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
    }
    this.state.positions = out;
    this.state.notional = out.reduce((s, p) => s + p.value, 0);
  }

  private onMessage(m: any) {
    if (!m) return;
    const rid = m.request_id ?? m.data?.result?.req_id;
    if (rid !== undefined && this.waiting.has(String(rid))) {
      // Gate answers an order twice: that it took the request (`ack`), then how it went.
      if (m.ack === true) return;
      const w = this.waiting.get(String(rid))!;
      this.waiting.delete(String(rid));
      return w(m);
    }
    if (m.event !== 'update' || !m.result) return;
    const list = Array.isArray(m.result) ? m.result : [m.result];
    if (m.channel === 'futures.orders') this.readOrders(list);
    else if (m.channel === 'futures.usertrades') this.readFills(list);
    else if (m.channel === 'futures.autoorders') void this.readTriggerOrders();
    if (m.channel === 'futures.positions') for (const p of list) if (p.size !== undefined && p.mode) this.sizesTold.set(`${p.contract}:${p.mode}`, { size: num(p.size), at: Date.now() });
    // Positions and balance pushes carry what changed, not all of it: the account is read afresh.
    if (m.channel === 'futures.positions' || m.channel === 'futures.balances' || m.channel === 'futures.usertrades') this.refresh();
  }

  private readOrder(o: any): PastOrder | null {
    const m = this.hub.byContract.get(o.contract);
    if (!m) return null;
    const size = num(o.size);
    const price = num(o.price);
    return {
      coin: m.coin,
      oid: this.idOf(String(o.id_string ?? o.id)),
      cloid: o.text ? String(o.text) : null,
      buy: size > 0,
      price: price || num(o.fill_price),
      size: Math.abs(num(o.left)) * m.q,
      origSize: Math.abs(size) * m.q,
      kind: price === 0 || isMarketId(o.text) ? 'Market' : 'Limit',
      trigger: null,
      triggerCondition: '',
      reduceOnly: !!(o.is_reduce_only ?? o.reduce_only) || !!(o.is_close ?? o.close),
      positionTpsl: false,
      tif: TIF_OUT[o.tif] ?? null,
      // Whole ms: `| 0` would cut them to 32 bits, a time in 1969.
      time: Math.trunc(num(o.create_time_ms) || num(o.create_time) * 1000),
      status: o.status === 'finished' ? String(o.finish_as ?? 'finished') : String(o.status ?? ''),
      statusTime: Math.trunc(num(o.finish_time_ms) || num(o.update_time) * 1000 || num(o.finish_time) * 1000 || num(o.create_time) * 1000),
    };
  }

  /** Orders pushed, or (`asked`) answered with; `whole`: every open one, so any other is gone. */
  private readOrders(list: any[], asked?: Asked, whole = false) {
    const idOf = (o: any) => String(o.id_string ?? o.id);
    if (asked && whole && !this.lists.listed(list.map(idOf), asked)) return;
    for (const o of list) {
      const r = this.readOrder(o);
      if (!r) continue;
      const id = idOf(o);
      const open = o.status === 'open';
      this.kids.told(r.cloid, id, open ? undefined : { filled: r.origSize - r.size, avg: num(o.fill_price) });
      if (!this.lists.take(id, r, open, asked) || open || asked) continue;
      const why = WHY[String(o.finish_as)];
      if (why && num(o.left) !== 0 && !(o.finish_as === 'ioc' && num(o.price) === 0) && !this.kids.has(r.cloid)) this.hub.env.activity(this.ref.id, `${r.buy ? 'Buy' : 'Sell'} ${r.origSize} ${r.coin}${r.price ? ` @ ${r.price}` : ''}`)('refused', `Gate cancelled it: ${why}`, true);
    }
    this.listOrders();
  }

  /** Price-triggered orders: a position's TP / SL, a part of it, or a stop to open or add. Only the latest read asked for is kept. */
  private async readTriggerOrders(): Promise<string | null> {
    const n = this.turns.triggers.ask();
    const r = await this.rest('GET', '/price_orders', { status: 'open', limit: 100 });
    if (!r.error && this.turns.triggers.takes(n)) this.readTriggers(r.data ?? []);
    return r.error;
  }

  private readTriggers(list: any[]) {
    this.triggers.clear();
    for (const t of list) if (t.status === 'open') this.triggers.set(String(t.id_string || t.id), t);
    this.listOrders();
  }

  private triggerOrder(id: string, t: any): OpenOrder | null {
    const m = this.hub.byContract.get(t.initial?.contract);
    if (!m) return null;
    const held = this.state.positions.filter((p) => p.coin === m.coin);
    const whole = !!t.initial.close || !!t.initial.auto_size || /^close-/.test(String(t.order_type ?? ''));
    const size = num(t.initial.size);
    // A whole position's close carries no size: it sells a long, buys a short. Which one it names, where it does.
    const side = /long|short/.exec(`${t.initial.auto_size ?? ''} ${t.order_type ?? ''}`)?.[0];
    const buy = size !== 0 ? size > 0 : side ? side === 'short' : (held[0]?.size ?? 0) < 0;
    const pos = held.find((p) => p.size < 0 === buy) ?? held[0];
    const reduce = whole || !!t.initial.reduce_only || !!t.initial.is_reduce_only || /^plan-close-/.test(String(t.order_type ?? ''));
    const trigger = num(t.trigger?.price);
    // Up through the price (rule 1) closes a long at a profit; down through it (rule 2) at a loss.
    const tp = reduce && (buy ? Number(t.trigger?.rule) === 2 : Number(t.trigger?.rule) === 1);
    const limit = num(t.initial.price) > 0;
    const coins = size !== 0 ? Math.abs(size) * m.q : Math.abs(pos?.size ?? 0);
    const oid = this.idOf(`p${id}`);
    this.orderIds.set(oid, `p${id}`);
    return {
      coin: m.coin,
      oid,
      cloid: t.initial.text ? String(t.initial.text) : null,
      buy,
      price: num(t.initial.price),
      size: coins,
      origSize: coins,
      kind: tp ? (limit ? 'Take Profit Limit' : 'Take Profit Market') : limit ? 'Stop Limit' : 'Stop Market',
      trigger: trigger || null,
      triggerCondition: trigger ? `${Number(t.trigger?.rule) === 1 ? '≥' : '≤'} ${trigger}` : '',
      reduceOnly: reduce,
      positionTpsl: whole,
      tif: null,
      time: num(t.create_time) * 1000,
    };
  }

  private listOrders() {
    const triggers = [...this.triggers.entries()].flatMap(([id, t]) => this.triggerOrder(id, t) ?? []);
    this.state.orders = [...this.open.values(), ...triggers, ...this.spot.open.values()];
    this.changed();
  }

  private readFills(list: any[]) {
    const fresh: Fill[] = [];
    for (const f of list) {
      const m = this.hub.byContract.get(f.contract);
      const tid = this.idOf(`x${f.id}`);
      if (!m) continue;
      const size = num(f.size);
      const buy = size > 0;
      const closing = num(f.close_size) !== 0;
      fresh.push({
        coin: m.coin,
        price: num(f.price),
        size: Math.abs(size) * m.q,
        buy,
        time: Math.trunc(num(f.create_time_ms) || num(f.create_time) * 1000),
        dir: `${closing ? 'Close' : 'Open'} ${closing === buy ? 'Short' : 'Long'}`,
        pnl: 0,
        fee: Math.abs(num(f.fee)),
        oid: this.idOf(String(f.order_id)),
        tid,
        xid: String(f.id),
        crossed: f.role === 'taker',
        ...(f.text ? { cloid: String(f.text) } : {}),
      });
    }
    this.addFills(fresh);
  }

  /** The fills not listed yet, listed. */
  private addFills(list: Fill[]) {
    const known = new Set(this.state.fills.map((f) => f.tid));
    const fresh = list.filter((f) => !known.has(f.tid) && known.add(f.tid));
    if (!fresh.length) return;
    this.state.fills = [...fresh, ...this.state.fills].sort((a, b) => b.time - a.time).slice(0, 2000);
    this.changed();
  }

  priced() {
    if (this.spot.known && this.state.holdings?.some((h) => h.coin && !h.value)) this.listHoldings();
    const sized = this.sizes();
    if (this.repriced() || sized) this.changed();
  }

  /** Each position at the price now: Gate sends a position only when it changes, not as the price moves. */
  private repriced(): boolean {
    let any = false;
    const list = this.state.positions.map((p) => {
      const next = reprice(p, midOf(this.hub.books[p.coin]));
      return next ? ((any = true), next) : p;
    });
    if (any) {
      this.state.positions = list;
      this.state.notional = list.reduce((s, p) => s + p.value, 0);
    }
    return any;
  }

  private sizes(): boolean {
    let any = false;
    for (const [coin, b] of Object.entries(this.hub.books)) {
      const mid = b.bid > 0 && b.ask > 0 ? (b.bid + b.ask) / 2 : b.bid || b.ask;
      const prev = this.state.assetData[coin];
      if (isSpot(coin)) {
        // No leverage: a buy is what USDT is free there, a sell what is owned and free.
        const [maxBuy, maxSell] = [mid > 0 ? (this.spot.owned.get('USDT')?.available ?? 0) / mid : 0, this.spot.owned.get(baseOf(coin))?.available ?? 0];
        if (prev && prev.maxSell === maxSell && Math.abs(prev.maxBuy - maxBuy) <= maxBuy * 1e-4) continue;
        this.state.assetData[coin] = { leverage: 1, cross: false, maxBuy, maxSell };
        any = true;
        continue;
      }
      const m = this.hub.byCoin.get(coin);
      if (!(mid > 0) || !m) continue;
      const lev = prev?.leverage || Math.min(10, m.maxLeverage);
      const max = (this.available * lev) / mid;
      if (prev && Math.abs(prev.maxBuy - max) < max * 1e-4) continue;
      this.state.assetData[coin] = { leverage: lev, cross: prev?.cross ?? true, maxBuy: max, maxSell: max };
      any = true;
    }
    return any;
  }

  // ---- orders: the socket first, REST if it is not there within 100 ms ----

  /** Coins to signed whole contracts: rounded down, never more than asked. */
  private contracts = (m: Market, coins: number, buy: boolean) => Math.floor(coins / m.q + 1e-9) * (buy ? 1 : -1);
  private px = (m: Market, price: number) => (Math.round(price / m.tick) * m.tick).toFixed(m.pxDecimals);

  /**
   * One request of Gate's WebSocket API, or the same over REST when the
   * socket is not logged in within 100 ms. Never both: a request sent on the
   * socket is not sent again.
   */
  private async request(channel: string, param: Record<string, unknown>, what: string, quiet = false): Promise<string | null> {
    if (this.ref.mode !== 'trade') return 'Watching only: this account has no API key';
    if (this.stopped) this.subscribe();
    const note = quiet ? () => {} : this.hub.env.activity(this.ref.id, what);
    note('sent', '');
    const up = await Promise.race([this.ready.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), SOCKET_WAIT_MS))]);
    const error = up && this.ws?.readyState === WebSocket.OPEN ? await this.overSocket(channel, param) : await this.overRest(channel, param);
    note(error ? 'refused' : 'ok', error ?? 'accepted');
    return error;
  }

  private async overSocket(channel: string, param: Record<string, unknown>): Promise<string | null> {
    let c: Creds;
    try {
      c = await this.creds();
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    const id = `r${++this.seq}`;
    const time = now();
    const signature = await hmac512hex(c.s, apiSignText(channel, param, time));
    // It may have closed while the request was signed.
    if (this.ws?.readyState !== WebSocket.OPEN) return 'The line to Gate closed: nothing was sent, try again';
    const reply = new Promise<any>((resolve) => {
      this.waiting.set(id, resolve);
      setTimeout(() => this.waiting.delete(id) && resolve({ header: { status: 'timeout' }, data: { errs: { message: 'Gate did not answer in 10 s: check the order before sending it again' } } }), 10_000);
    });
    const payload = { req_id: id, timestamp: String(time), api_key: c.k, signature, req_param: param, ...(channel === 'futures.order_place' ? { req_header: { 'X-Gate-Channel-Id': PARTNER.gate } } : {}) };
    this.ws.send(JSON.stringify({ time, channel, event: 'api', payload }));
    const m = await reply;
    if (String(m.header?.status) === '200') return this.learn(m.data?.result), null;
    return refusal(m.data?.errs?.label, m.data?.errs?.message);
  }

  /** An algo's order as the answer to placing it has it: Gate's id of it, known before its push comes. */
  private learn(o: any) {
    if (o?.status === 'finished') this.ends.get(String(o.text))?.(Math.abs(num(o.left)));
    const id = o?.id_string ?? o?.id;
    if (o?.text && id) this.kids.told(String(o.text), String(id));
  }

  private async overRest(channel: string, param: Record<string, unknown>): Promise<string | null> {
    const { order_id, ...rest } = param as { order_id?: string } & Record<string, unknown>;
    if (channel === 'futures.order_place') {
      const r = await this.rest('POST', '/orders', {}, param);
      if (!r.error) this.learn(r.data);
      return r.error;
    }
    if (channel === 'futures.order_cancel') return (await this.rest('DELETE', `/orders/${order_id}`)).error;
    if (channel === 'futures.order_amend') return (await this.rest('PUT', `/orders/${order_id}`, {}, rest)).error;
    return `No REST route for ${channel}`;
  }

  /** `left`: told what a market order did not fill, in contracts, where Gate's answer says. */
  async place(req: OrderRequest, left?: (contracts: number) => void): Promise<string | null> {
    if (isSpot(req.coin)) {
      if (this.ref.mode !== 'trade') return 'Watching only: this account has no API key';
      return this.spot.place(req, () => this.hub.best(req.coin).catch(() => this.hub.books[req.coin]));
    }
    const m = this.hub.byCoin.get(req.coin);
    if (!m) return `${req.coin} is not traded on Gate`;
    const g = req.guards;
    const book = await this.hub.best(req.coin).catch(() => this.hub.books[req.coin]);
    const size = this.contracts(m, req.size, req.buy);
    if (Math.abs(size) < m.minContracts) return `Below ${m.coin}'s smallest size on Gate, ${m.minContracts * m.q}`;
    const coins = Math.abs(size) * m.q;
    if (req.kind === 'stop' || req.kind === 'stopLimit') return this.stop(m, req, size, book);
    const ref = req.kind === 'market' ? (req.buy ? (book?.ask ?? 0) : (book?.bid ?? 0)) : (req.price ?? 0);
    const no = guard(m, book, req.buy, coins, ref, g, !!req.reduceOnly);
    if (no) return no;
    if ((req.tp || req.sl) && req.kind !== 'market') return 'Gate keeps a TP / SL on the position: place it from the position once the entry fills';
    const order = {
      contract: m.contract,
      size,
      price: req.kind === 'market' ? '0' : this.px(m, req.price ?? 0),
      tif: req.kind === 'market' ? 'ioc' : (TIF_IN[req.tif ?? 'Gtc'] ?? 'gtc'),
      text: textId(),
      ...(req.reduceOnly ? { reduce_only: true } : {}),
      ...(req.kind === 'market' ? { market_order_slip_ratio: String(Math.min(m.slip, 0.05, Math.max(0.001, g.slippage))) } : {}),
    };
    const what = `${req.buy ? 'Buy' : 'Sell'} ${coins} ${req.coin} ${req.kind === 'market' ? 'at market' : `@ ${req.price}`}`;
    if (left) this.ends.set(order.text, left);
    let no2 = await this.request('futures.order_place', order, what);
    // The market's limit is lower than was read: refused, nothing was placed, and it goes once more with what Gate takes.
    const slip = num(SLIP_NO.exec(no2 ?? '')?.[1]);
    if (slip > 0 && order.market_order_slip_ratio && slip < num(order.market_order_slip_ratio)) {
      m.slip = slip;
      no2 = await this.request('futures.order_place', { ...order, market_order_slip_ratio: String(slip) }, what);
    }
    this.ends.delete(order.text);
    if (no2 || !(req.tp || req.sl)) return no2;
    // A market entry's TP / SL: on the position it made, once Gate shows it.
    await this.readAccount();
    return this.exits(req.coin, req.tp ?? null, req.sl ?? null);
  }

  /** A stop to open or add (or a reduce-only one): Gate's price-triggered order, through REST. */
  private async stop(m: Market, req: OrderRequest, size: number, book: { bid: number; ask: number } | undefined): Promise<string | null> {
    const trigger = req.trigger ?? 0;
    if (!(trigger > 0)) return 'A stop needs its trigger price';
    const limit = req.kind === 'stopLimit';
    // A buy stop waits for the price to rise to it, a sell stop for it to fall; a stop on the other side is a take profit.
    const rule = (tpslOf(req.buy, trigger, book) === 'tp') === req.buy ? 2 : 1;
    const body = {
      initial: { contract: m.contract, size, price: limit ? this.px(m, req.price ?? 0) : '0', tif: limit ? 'gtc' : 'ioc', text: textId(), ...(req.reduceOnly ? { reduce_only: true } : {}) },
      trigger: { strategy_type: 0, price_type: 0, price: this.px(m, trigger), rule },
    };
    const r = await this.rested(`${req.buy ? 'Buy' : 'Sell'} ${Math.abs(size) * m.q} ${m.coin} stop @ ${trigger}`, 'POST', '/price_orders', {}, body);
    void this.snapshot();
    return r.error;
  }

  async cancel(orders: { coin: string; oid: number }[]): Promise<string | null> {
    let first: string | null = null;
    for (const o of orders) {
      const id = this.orderIds.get(o.oid);
      if (!id) continue;
      if (id.startsWith('s')) {
        const no = await this.spot.cancel(o.coin, id);
        first ??= no;
        continue;
      }
      const no = id.startsWith('p') ? (await this.rested(`Cancel ${o.coin} trigger order`, 'DELETE', `/price_orders/${id.slice(1)}`)).error : await this.request('futures.order_cancel', { order_id: id }, `Cancel ${o.coin} order`);
      // One refused stops none of the others.
      first ??= no;
    }
    // One that is over and still shown: its end was told while the line was down.
    if ((first && ENDED.test(first)) || orders.some((o) => this.orderIds.get(o.oid)?.startsWith('p'))) void this.snapshot();
    return first;
  }

  async move(o: OpenOrder, price: number): Promise<string | null> {
    const m = this.hub.byCoin.get(o.coin);
    const id = this.orderIds.get(o.oid);
    if (id?.startsWith('s')) return this.spot.move(o, id, price);
    if (!m || !id) return `No such ${o.coin} order`;
    if (!id.startsWith('p')) return this.request('futures.order_amend', { order_id: id, price: this.px(m, price) }, `Move ${o.coin} ${o.buy ? 'buy' : 'sell'} to ${price}`);
    const t = this.triggers.get(id.slice(1));
    if (!t) return `No such ${o.coin} order`;
    if (o.positionTpsl) {
      const no = await this.shift(m, o, t, price);
      void this.snapshot();
      return no;
    }
    // Any other trigger order is moved by placing it again at the new price, then cancelling the old: never a moment without one.
    const placed = await this.rested(`Move ${o.coin} ${o.kind} to ${price}`, 'POST', '/price_orders', {}, this.anew(m, t, price));
    if (placed.error) return placed.error;
    const gone = await this.rest('DELETE', `/price_orders/${id.slice(1)}`);
    void this.snapshot();
    return gone.error && !NO_SUCH.test(gone.error) ? `Placed at ${price}, but the old one stays: ${gone.error}` : null;
  }

  /** A trigger order's limit as its trigger moves: the gap kept, as in Training. The trigger alone left a buy's limit
   *  under where it now sets off, resting off the book once it fired. A market one (limit 0) stays at 0. */
  private limitOf(m: Market, t: any, trigger: number): string {
    const limit = num(t.initial.price);
    return limit > 0 ? this.px(m, limit + (trigger - num(t.trigger.price))) : '0';
  }

  /** What closes a whole position: its side by name in hedge mode. */
  private whole = (long: boolean) => (this.dual ? { auto_size: long ? 'close_long' : 'close_short' } : { close: true });

  /** A trigger order as Gate lists it, asked for again at another price: what may be written of it, nothing it adds itself. */
  private anew(m: Market, t: any, price: number) {
    const i = t.initial;
    const type = String(t.order_type ?? '');
    const whole = !!i.close || !!i.auto_size || /^close-/.test(type);
    const reduce = whole || !!i.reduce_only || !!i.is_reduce_only || /^plan-close-/.test(type);
    const { strategy_type, price_type, rule, expiration } = t.trigger;
    return {
      initial: {
        contract: m.contract,
        size: whole ? 0 : num(i.size),
        price: this.limitOf(m, t, price),
        tif: i.tif || (num(i.price) > 0 ? 'gtc' : 'ioc'),
        ...(whole ? (i.auto_size ? { auto_size: i.auto_size } : /long|short/.test(type) ? this.whole(/long/.test(type)) : { close: true }) : {}),
        ...(reduce ? { reduce_only: true } : {}),
        text: textId(),
      },
      trigger: { strategy_type: strategy_type ?? 0, price_type: price_type ?? 0, price: this.px(m, price), rule: Number(rule), ...(expiration ? { expiration } : {}) },
      ...(type ? { order_type: type } : {}),
    };
  }

  /**
   * The whole position's TP or SL moved to another price where it stands: Gate keeps one of each a side and refuses a
   * second (2026-12-27), so the new cannot go in before the old is off. Should Gate not move it, the old is taken off,
   * the new placed, and the old put back if the new is refused.
   */
  private async shift(m: Market, o: OpenOrder, t: any, price: number): Promise<string | null> {
    const id = String(t.id_string || t.id);
    const body = this.anew(m, t, price);
    const { size, close, auto_size, price: limit } = body.initial as { size: number; close?: boolean; auto_size?: string; price: string };
    const what = `Move ${o.coin} ${/take profit/i.test(o.kind) ? 'TP' : 'SL'} from ${o.trigger} to ${price}`;
    const fields = { size, price: limit, trigger_price: body.trigger.price, price_type: body.trigger.price_type, ...(close ? { close } : {}), ...(auto_size ? { auto_size } : {}) };
    // Gate wants the number as a number, and it is past what one holds here: written into the text digit for digit.
    const moved = await this.rested(what, 'PUT', `/price_orders/amend/${id}`, {}, `{"order_id":${id},${JSON.stringify(fields).slice(1)}`);
    if (!moved.error) return null;
    if (unanswered(moved.error)) return moved.error;
    // A price refused here is refused again, for nothing; an order's own TP / SL can only be moved.
    if (notNow(moved.error) || /price(?!_order)/i.test(moved.error) || /-order$/.test(String(t.order_type ?? ''))) return `${moved.error} (the one at ${o.trigger} stays)`;
    const gone = await this.rested(`Cancel ${o.coin} trigger order`, 'DELETE', `/price_orders/${id}`);
    const was = gone.error && NO_SUCH.test(gone.error);
    if (gone.error && !was) return `${moved.error} (the one at ${o.trigger} stays)`;
    const placed = await this.rested(what, 'POST', '/price_orders', {}, body);
    if (!placed.error || unanswered(placed.error)) return placed.error;
    if (was) return placed.error;
    const back = await this.rested(`Put ${o.coin} ${o.trigger} back`, 'POST', '/price_orders', {}, this.anew(m, t, o.trigger!));
    return back.error ? `${placed.error}. The one at ${o.trigger} went with it and could not be placed again: set it again. ${back.error}` : `${placed.error} (the one at ${o.trigger} stays)`;
  }

  async leverage(coin: string, lev: number, cross: boolean): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    if (!m) return `${coin} is not traded on Gate`;
    const l = Math.min(Math.max(1, Math.round(lev)), m.maxLeverage);
    // Cross is leverage 0 with a limit; isolated, the leverage itself.
    const r = await this.rested(`${coin} ${cross ? 'cross' : 'isolated'} ${l}×`, 'POST', `${this.dual ? '/dual_comp' : ''}/positions/${m.contract}/leverage`, cross ? { leverage: '0', cross_leverage_limit: String(l) } : { leverage: String(l) });
    if (!r.error) {
      const prev = this.state.assetData[coin];
      this.state.assetData[coin] = { leverage: l, cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
      this.sizes();
      this.changed();
      this.refresh();
    }
    return r.error;
  }

  /**
   * The position's TP or SL (or both): for all of it, replacing the one there;
   * or, with a `share`, a part of it beside the others.
   */
  async exits(coin: string, tp: number | null, sl: number | null, share = 1): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    const held = this.state.positions.filter((x) => x.coin === coin && x.size !== 0);
    // Held both ways (hedge mode): the side the price is a take profit or a stop for, by the price now, as on Bitget.
    const now = held[0] ? held[0].value / Math.abs(held[0].size) : 0;
    const long = held.length > 1 ? (tp !== null ? tp > now : (sl ?? 0) < now) : (held[0]?.size ?? 0) > 0;
    const p = held.find((x) => x.size > 0 === long);
    if (!m || !p) return `No ${coin} position`;
    if (held.length > 1 && (!(now > 0) || (tp !== null && sl !== null && sl < now !== long))) return `${coin} is held long and short: set the take profit and the stop on either side of the price`;
    const mine = (o: OpenOrder) => o.coin === coin && o.trigger !== null && o.buy !== long;
    // Take profit: through the price the way the position gains; stop: the way it loses.
    const rule = (isTp: boolean) => (isTp === long ? 1 : 2);
    const place = (isTp: boolean, at: number, contracts: number | null) =>
      this.rested(`${coin} ${isTp ? 'TP' : 'SL'}${contracts ? ` ${Math.round(share * 100)}%` : ''} at ${at}`, 'POST', '/price_orders', {}, {
        initial: contracts ? { contract: m.contract, size: long ? -contracts : contracts, price: '0', tif: 'ioc', reduce_only: true, text: textId() } : { contract: m.contract, size: 0, price: '0', tif: 'ioc', ...this.whole(long), reduce_only: true, text: textId() },
        trigger: { strategy_type: 0, price_type: 1, price: this.px(m, at), rule: rule(isTp) },
        order_type: `${contracts ? 'plan-close' : 'close'}-${long ? 'long' : 'short'}-position`,
      });
    let first: string | null = null;
    if (share < 1) {
      const at = tp ?? sl;
      if (at === null) return null;
      const isTp = tp !== null;
      const taken = this.state.orders.filter((o) => mine(o) && isPartial(o, p.size) && isTp === /take profit/i.test(o.kind)).reduce((n, o) => n + o.size, 0);
      const size = partialSize(p.size, share, taken, (x) => Math.floor(x / m.q + 1e-9) * m.q);
      if (!(size > 0)) return isTp ? 'Partial take profits already cover the whole position' : 'Partial stops already cover the whole position';
      first = (await place(isTp, at, Math.round(size / m.q))).error;
    } else {
      // The whole position's: the one there moved, or a new one where there is none.
      for (const [isTp, at] of [[true, tp], [false, sl]] as [boolean, number | null][]) {
        if (at === null) continue;
        const there = () => this.state.orders.find((o) => mine(o) && o.positionTpsl && isTp === /take profit/i.test(o.kind));
        const to = async (o: OpenOrder) => (this.px(m, o.trigger!) === this.px(m, at) ? null : this.shift(m, o, this.triggers.get(this.orderIds.get(o.oid)!.slice(1)), at));
        const old = there();
        let no = old ? await to(old) : (await place(isTp, at, null)).error;
        // Gate has one tradoor was not told of yet: read, and moved.
        if (!old && no && THERE.test(no) && !(await this.readTriggerOrders())) {
          const found = there();
          if (found) no = await to(found);
        }
        first ??= no && `${isTp ? 'TP' : 'SL'}: ${no}`;
      }
    }
    void this.snapshot();
    return first;
  }

  async flatten(coin: string | null, g: Guards, long?: boolean): Promise<string | null> {
    const errors: string[] = coin === null && this.hub.spot && !this.spot.known && !this.spot.refused ? [SPOT_UNREAD] : [];
    const off = (list: OpenOrder[]) =>
      pooled(list, FLATTEN_AT_ONCE, async (o) => {
        const no = await this.cancel([o]);
        if (no && !NO_SUCH.test(no)) errors.push(no);
      });
    if (coin === null) this.spot.halt();
    // The kill switch takes the entries off first, as Training and Hyperliquid do: one resting while the positions
    // closed could fill and open one again. Each step a few at a time: one after another, many orders took seconds;
    // all at once, Gate takes a request per order, and hundreds would run into its rate limit.
    if (coin === null) await off(this.state.orders.filter((x) => !x.reduceOnly));
    // Positions still there after: their TP / SL stay on them.
    const open = new Set<string>();
    await pooled(this.state.positions.filter((x) => x.size !== 0 && (coin === null || x.coin === coin) && (long === undefined || x.size > 0 === long)), FLATTEN_AT_ONCE, async (p) => {
      const q = this.hub.byCoin.get(p.coin)?.q ?? 0;
      let rest = Math.abs(p.size);
      let no: string | null = null;
      // Gate takes 1% of slippage at most on some markets: what the book had too little for within it goes again.
      for (let i = 0; i < CLOSE_ROUNDS && !no && rest > 0; i++) {
        const size = rest;
        rest = 0;
        no = await this.place({ coin: p.coin, buy: p.size < 0, size, kind: 'market', reduceOnly: true, guards: { ...g, maxUsd: 0, slippage: Math.max(g.slippage, 0.02) } }, (left) => (rest = left * q));
      }
      if (!no && rest > 0) no = `${+rest.toFixed(8)} still open, the book had too little near the price`;
      if (!no) return;
      // Refused, or not answered: its TP / SL come off only where Gate shows the position gone all the same.
      await this.readAccount();
      if (!this.state.positions.some((x) => x.coin === p.coin && x.size !== 0 && x.size > 0 === p.size > 0)) return;
      open.add(`${p.coin} ${p.size > 0}`);
      const kept = this.state.orders.some((x) => x.coin === p.coin && x.reduceOnly && x.buy === p.size < 0);
      errors.push(`${p.coin}: ${no}${kept ? KEPT : ''}`);
    });
    const closed = coin !== null && !errors.length;
    // Then the exits, once the closes are through: the rest of the orders, or one coin's reduce-only ones and TP / SL.
    await off(this.state.orders.filter((x) => x.reduceOnly && (coin === null || (x.coin === coin && (long === undefined || x.buy !== long))) && !open.has(`${x.coin} ${!x.buy}`)));
    return errors.length ? `${closed ? `${LEFT}: ` : ''}${errors.join('; ')}` : null;
  }

  async history(): Promise<PastOrder[]> {
    const past = new Map<number, PastOrder>(this.lists.closed.map((o) => [o.oid, o]));
    const r = await this.rest('GET', '/orders', { status: 'finished', limit: 100 });
    for (const o of (r.data ?? []) as any[]) {
      const x = this.readOrder(o);
      if (x) past.set(x.oid, x);
    }
    if (this.spot.known) for (const x of await this.spot.history()) past.set(x.oid, x);
    return [...past.values()].sort((a, b) => b.statusTime - a.statusTime);
  }

  async fundingHistory(since: number): Promise<FundingPay[]> {
    if (this.ref.mode !== 'trade') return [];
    // The account book's funding entries, newest first, a thousand at most.
    const r = await this.rest('GET', '/account_book', { type: 'fund', limit: 1000, from: Math.floor(since / 1000) });
    return ((r.data ?? []) as any[]).map((f) => readFunding(f, (c) => this.hub.byContract.get(c)?.coin)).filter((f): f is FundingPay => !!f).sort((a, b) => b.time - a.time);
  }

  // ---- an algo's own orders, by their text ----

  tick(coin: string): number {
    return (isSpot(coin) ? this.hub.spot?.byCoin.get(coin)?.tick : this.hub.byCoin.get(coin)?.tick) ?? 0;
  }

  childId(_coin: string, market = false): string {
    return textId(market);
  }

  async childPlace(children: Child[], what: string | null): Promise<string | null> {
    if (children.some((c) => isSpot(c.coin))) return this.spot.childPlace(children, what);
    if (children.some((c) => !this.hub.byCoin.has(c.coin))) return 'Not traded on Gate';
    for (const c of children) this.kids.add(c.id);
    // Gate takes a hundred a second: the lot at once.
    const results = await Promise.all(
      children.map((c) => {
        const m = this.hub.byCoin.get(c.coin)!;
        return this.request('futures.order_place', { contract: m.contract, size: this.contracts(m, c.size, c.buy), price: this.px(m, c.price), tif: TIF_IN[c.tif] ?? 'gtc', text: c.id, ...(c.reduceOnly ? { reduce_only: true } : {}) }, what ?? '', what === null);
      }),
    );
    children.forEach((c, i) => this.kids.answered(c.id, results[i]));
    return results.find((r) => r !== null) ?? null;
  }

  async childMove(c: Child, what: string | null): Promise<string | null> {
    if (isSpot(c.coin)) return this.spot.childMove(c, what);
    const m = this.hub.byCoin.get(c.coin);
    if (!m) return 'Not traded on Gate';
    // Moved the moment it was placed, Gate's id of it may not have come yet: asked for.
    if (!this.kids.idOf(c.id)) await this.childLook(c);
    const id = this.kids.idOf(c.id);
    if (!id) return 'That order is no longer open';
    // The price alone: the order keeps its size. `c.size` is what is left, and Gate counts a size with what has filled:
    // sent, it cut an order that had filled in part, or ended it.
    const no = await this.request('futures.order_amend', { order_id: id, price: this.px(m, c.price) }, what ?? '', what === null);
    if (no && ENDED.test(no)) void this.childLook(c);
    return no;
  }

  async childCancel(children: Child[], what: string | null): Promise<string | null> {
    let first: string | null = null;
    await pooled(children, FLATTEN_AT_ONCE, async (c) => {
      const no = isSpot(c.coin) ? await this.spot.childCancel(c, what) : await this.cancelKid(c, what);
      first ??= no;
    });
    return first;
  }

  private async cancelKid(c: Child, what: string | null): Promise<string | null> {
    // Gate's id not told yet (its answer was lost, or the line is down): asked for first.
    if (!this.kids.idOf(c.id)) await this.childLook(c);
    const id = this.kids.idOf(c.id);
    const st = this.childState(c);
    // Not shown is not over: its push may be on its way yet.
    if (!id || (!st.open && st.sure)) return null;
    const no = await this.request('futures.order_cancel', { order_id: id }, what ?? '', what === null);
    // Over, and still shown open: its end was told while the line was down.
    if (no && ENDED.test(no) && this.childState(c).open) void this.childLook(c);
    return no;
  }

  childState(c: Child): ChildNow {
    return isSpot(c.coin) ? this.spot.childState(c, this.state.fills) : this.kids.now(c.id, this.state.orders, this.state.fills, this.lists.closed);
  }

  async childLook(c: Child): Promise<Look> {
    if (isSpot(c.coin)) return this.spot.childLook(c);
    const m = this.hub.byCoin.get(c.coin);
    if (!m) return 'absent';
    const asked = this.lists.asking();
    const said = await became(this.kids, c.id, (id) => this.rest('GET', `/orders/${id}`), () => this.rest('GET', '/orders', { status: 'finished', contract: m.contract, limit: 100 }), (o) => this.readOrders([o], asked));
    if (said === 'absent') this.lists.none(c.id, asked), this.listOrders();
    return said;
  }
}

/**
 * A key made on Gate's API page, pasted: kept once Gate takes a login signed
 * with it and shows its futures account. `keep` is the worker's.
 */
export async function gateImport(network: Network, label: string, apiKey: string, secret: string, keep: (ref: Omit<AccountRef, 'id' | 'created'>, secret?: Uint8Array) => Promise<string | null>): Promise<string | null> {
  const c: Creds = { k: apiKey.trim(), s: secret.trim() };
  if (!c.k || !c.s) return 'The API key and its secret are both needed';
  try {
    (await login(GATE[network].ws, c)).ws.close();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(c));
  try {
    return await keep({ venue: 'gate', network, owner: c.k, label, mode: 'trade', agent: c.k, validUntil: 0 }, bytes);
  } finally {
    bytes.fill(0);
  }
}

/** One funding entry of the account book: seconds, and the change to the balance (paid below zero). Gate gives no rate there. */
export function readFunding(f: any, coinOf: (contract: string) => string | undefined): FundingPay | null {
  const coin = coinOf(f.contract);
  if (!coin) return null;
  return { coin, time: Math.trunc(num(f.time) * 1000), amount: num(f.change), rate: NaN, size: 0 };
}
