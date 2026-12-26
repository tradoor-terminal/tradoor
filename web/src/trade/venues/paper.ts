/**
 * Training as a venue of the order system: paper trading on Binance's USDT
 * perpetuals, any of them, the account kept by tradoor's server
 * (bins/server/src/training.rs), which fills its orders, stops and
 * liquidations on Binance's own trades with no browser open.
 *
 * The hub reads Binance's best prices and books straight from Binance, as the
 * chart does; the account is read from tradoor's server, and only when it has
 * changed: a number asked for each second says so, from the server's memory.
 * No key and no signer: the browser's sign-in is the account.
 */
import { PAPER_ID, type AccountRef, type Fill, type FundingPay, type Guards, type Link, type MarketInfo, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Position } from '../protocol';
import { clientId, emptyState, Follows, guard, isMarketId, isPartial, partialSize, throttle, TF_MS, tpslOf, type Candle, type Child, type Conn, type Env, type Hub } from './common';


export const PAPER_REF: AccountRef = { id: PAPER_ID, venue: 'paper', network: 'testnet', owner: 'training', label: 'Training', mode: 'trade', agent: null, validUntil: 0, created: 0 };

/** The coins always followed, as Binance names them and as the order system does; every other USDT perpetual
 *  comes with its rules from the server (`/api/training/markets`). */
const COINS: { coin: string; symbol: string; szDecimals: number; pxDecimals: number }[] = [
  { coin: 'BTC', symbol: 'BTCUSDT', szDecimals: 3, pxDecimals: 1 },
  { coin: 'ETH', symbol: 'ETHUSDT', szDecimals: 3, pxDecimals: 2 },
  { coin: 'SOL', symbol: 'SOLUSDT', szDecimals: 2, pxDecimals: 2 },
];
const SYMBOL = new Map(COINS.map((c) => [c.coin, c.symbol]));
const COIN = new Map(COINS.map((c) => [c.symbol, c.coin]));
/** `DOGE` for `DOGEUSDT`, listed or not (a coin since delisted is still held). */
const coinOfSymbol = (symbol: string): string => COIN.get(symbol) ?? symbol.replace(/USDT$/, '');
/** The decimals a step of 0.0005 or 0.1 or 1 is written to. */
export const decimalsOf = (step: number): number => (step >= 1 ? 0 : Math.min(10, Math.ceil(-Math.log10(step) - 1e-9)));
/** A coin on a ticket is followed by the server this long after it is asked (training.rs keeps it ten minutes). */
const WATCH_MS = 4 * 60_000;

const SOCKETS = ['wss://fstream.binance.com/public/ws', 'wss://fstream.binance.com/ws'];
const REST = 'https://fapi.binance.com/fapi/v1';
/** How often the account's change count is asked for. */
const POLL_MS = 1_000;

const parse = (d: unknown): any => {
  if (typeof d !== 'string') return null;
  try {
    return JSON.parse(d);
  } catch {
    return null;
  }
};

export class PaperHub implements Hub {
  markets = new Map<string, MarketInfo>(COINS.map((c) => [c.coin, { coin: c.coin, szDecimals: c.szDecimals, pxDecimals: c.pxDecimals, maxLeverage: 100, minUsd: 5 }]));
  books: Record<string, { bid: number; ask: number }> = {};
  link: Link = 'closed';
  private ws: WebSocket | null = null;
  private at = 0;
  private retry = 0;
  private closed = false;
  private conns = new Map<string, PaperConn>();
  private streams = new Set<string>();
  private sayBooks = throttle(80, () => this.env.say({ t: 'books', venue: 'paper', network: this.network, books: this.books }));

  constructor(
    readonly network: Network,
    readonly env: Env,
  ) {}

  async start() {
    this.env.say({ t: 'markets', venue: 'paper', network: this.network, markets: [...this.markets.values()] });
    this.connect();
    void this.load();
    this.rewatch = setInterval(() => this.tickets.forEach((c) => this.watch(c)), WATCH_MS) as unknown as number;
  }

  /** Every coin training trades, with Binance's steps and least order, asked of the server until it answers. */
  private async load(tries = 0) {
    try {
      const res = await fetch('/api/training/markets');
      if (!res.ok) throw new Error(String(res.status));
      const list = ((await res.json()) as { markets: { symbol: string; tick: number; step: number; minNotional: number; maxLeverage: number }[] }).markets;
      if (!list.length) throw new Error('no coins yet');
      for (const m of list) {
        const coin = m.symbol.replace(/USDT$/, '');
        SYMBOL.set(coin, m.symbol);
        COIN.set(m.symbol, coin);
        this.markets.set(coin, { coin, szDecimals: decimalsOf(m.step), pxDecimals: decimalsOf(m.tick), maxLeverage: m.maxLeverage, minUsd: m.minNotional });
      }
      this.env.say({ t: 'markets', venue: 'paper', network: this.network, markets: [...this.markets.values()] });
      this.follows.refresh();
    } catch {
      if (!this.closed && tries < 6) setTimeout(() => void this.load(tries + 1), 5_000 * (tries + 1));
    }
  }

  add(conn: Conn) {
    const c = conn as PaperConn;
    this.conns.set(c.ref.id, c);
    c.subscribe();
  }

  remove(id: string) {
    this.conns.get(id)?.unsubscribe();
    this.conns.delete(id);
  }

  close() {
    this.closed = true;
    clearInterval(this.rewatch);
    this.ws?.close();
    this.ws = null;
    for (const c of this.conns.values()) c.unsubscribe();
  }

  private setLink(l: Link) {
    if (this.link === l) return;
    this.link = l;
    this.env.say({ t: 'link', venue: 'paper', network: this.network, link: l });
  }

  private send(method: 'SUBSCRIBE' | 'UNSUBSCRIBE', params: string[]) {
    if (params.length && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ method, params, id: Date.now() }));
  }

  private connect() {
    if (this.closed) return;
    this.setLink('connecting');
    const sock = new WebSocket(SOCKETS[this.at % SOCKETS.length]!);
    this.ws = sock;
    sock.onopen = () => {
      if (this.ws !== sock) return;
      this.retry = 0;
      this.setLink('open');
      this.send('SUBSCRIBE', [...this.streams]);
    };
    sock.onmessage = (e) => this.ws === sock && this.onMessage(parse(e.data));
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.setLink('closed');
      this.at++;
      setTimeout(() => this.connect(), [1000, 2000, 5000, 10_000][Math.min(this.retry++, 3)]);
    };
  }

  private onMessage(m: any) {
    if (!m || typeof m !== 'object') return;
    if (m.e === 'bookTicker') {
      const coin = COIN.get(m.s);
      if (!coin) return;
      this.books[coin] = { bid: Number(m.b), ask: Number(m.a) };
      for (const c of this.conns.values()) c.priced();
      this.sayBooks();
    } else if (m.e === 'depthUpdate') {
      const coin = COIN.get(m.s);
      if (!coin) return;
      const side = (l: [string, string][] | undefined) => (l ?? []).map((x): [number, number] => [Number(x[0]), Number(x[1])]);
      this.env.say({ t: 'depth', venue: 'paper', network: this.network, coin, bids: side(m.b), asks: side(m.a) });
    }
  }

  private follows = new Follows((c, t, l) => this.apply(c, t, l));
  follow(coins: string[], tickets: { account: string; coin: string }[], ladders: string[] = []) {
    this.follows.panels(coins, tickets, ladders);
  }
  want(owner: string, coins: string[]) {
    this.follows.want(owner, coins);
  }

  /** The coins the account has an order or a position on, whose prices it needs wherever the charts are. */
  hold(coins: string[]) {
    const key = [...coins].sort().join();
    if (key === this.heldKey) return;
    this.heldKey = key;
    this.follows.want('paper:held', coins);
  }
  private heldKey = '';
  /** The coins on a ticket now, and when the server was last asked to follow each. */
  private tickets: string[] = [];
  private watched = new Map<string, number>();
  private rewatch = 0;

  /** A coin on a ticket, followed by the server too, so its first order has a price waiting. */
  private watch(coin: string) {
    const symbol = SYMBOL.get(coin);
    if (!symbol || COINS.some((c) => c.coin === coin) || Date.now() - (this.watched.get(coin) ?? 0) < WATCH_MS) return;
    this.watched.set(coin, Date.now());
    void fetch(`/api/training/watch/${symbol}`, { method: 'POST', headers: this.env.auth() }).catch(() => {});
  }

  /** Each coin's best prices — the three always, those on a chart or ticket, and every one held, each position
   *  needing its own — and a book of twenty levels a side for a ladder. */
  private apply(coins: string[], tickets: { account: string; coin: string }[], ladders: string[]) {
    const next = new Set<string>();
    for (const c of [...COINS.map((x) => x.coin), ...coins, ...tickets.map((t) => t.coin)]) {
      const symbol = SYMBOL.get(c);
      if (symbol) next.add(`${symbol.toLowerCase()}@bookTicker`);
    }
    this.tickets = [...new Set(tickets.filter((t) => t.account === PAPER_ID).map((t) => t.coin))];
    this.tickets.forEach((c) => this.watch(c));
    for (const l of ladders) if (SYMBOL.has(l)) next.add(`${SYMBOL.get(l)!.toLowerCase()}@depth20@100ms`);
    this.send('UNSUBSCRIBE', [...this.streams].filter((s) => !next.has(s)));
    this.send('SUBSCRIBE', [...next].filter((s) => !this.streams.has(s)));
    this.streams = next;
  }

  async candles(coin: string, tf: string, count: number): Promise<Candle[]> {
    const symbol = SYMBOL.get(coin);
    if (!symbol || !TF_MS[tf]) return [];
    const res = await fetch(`${REST}/klines?symbol=${symbol}&interval=${tf}&limit=${Math.min(count, 1000)}`);
    if (!res.ok) throw new Error(`Binance answered ${res.status}`);
    return ((await res.json()) as unknown[][]).map((r) => ({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), usd: Number(r[7]) }));
  }

  /** The best bid and ask now: the stream's, or asked of Binance before it has any. */
  async best(coin: string): Promise<{ bid: number; ask: number }> {
    const b = this.books[coin];
    if (b && b.bid > 0 && b.ask > 0) return b;
    const symbol = SYMBOL.get(coin);
    if (!symbol) throw new Error(`${coin} is not traded in training`);
    const t = (await (await fetch(`${REST}/ticker/bookTicker?symbol=${symbol}`)).json()) as { bidPrice: string; askPrice: string };
    const fresh = { bid: Number(t.bidPrice), ask: Number(t.askPrice) };
    if (!(fresh.bid > 0 && fresh.ask > 0)) throw new Error(`No price for ${coin}`);
    this.books[coin] = fresh;
    return fresh;
  }
}

// ---- the account, as the server keeps it

interface ServerPosition {
  symbol: string;
  side: 'long' | 'short';
  qty: number;
  entry: number;
  leverage: number;
  margin: number;
  /** Cross margin: the account's whole cash stands behind it. */
  cross: boolean;
  tp: number | null;
  sl: number | null;
  liquidation: number;
  openedAt: number;
  funding: number;
  tpId: number;
  slId: number;
}

interface ServerOrder {
  id: number;
  symbol: string;
  side: 'buy' | 'sell';
  kind: 'limit' | 'stop' | 'stop_limit' | 'market';
  price: number;
  trigger: number | null;
  qty: number;
  origQty: number;
  reduceOnly: boolean;
  tif: 'gtc' | 'alo' | 'ioc';
  cloid: string | null;
  createdAt: number;
}

interface ServerState {
  wallet: number;
  leverage: Record<string, number>;
  /** Each coin's margin, cross (the default) or isolated, for the next position. */
  cross: Record<string, boolean>;
  mmr: Record<string, number>;
  maker: number;
  taker: number;
  positions: ServerPosition[];
  orders: ServerOrder[];
  quotes: Record<string, { last: number; mark: number }>;
  v: number;
}

interface ServerFill {
  id: number;
  symbol: string;
  buy: boolean;
  price: number;
  qty: number;
  fee: number;
  pnl: number;
  dir: string;
  oid: number;
  cloid: string | null;
  crossed: boolean;
  at: number;
}

const TIF_OUT: Record<string, string> = { gtc: 'Gtc', alo: 'Alo', ioc: 'Ioc' };
const TIF_IN: Record<string, string> = { Gtc: 'gtc', Alo: 'alo', Ioc: 'ioc' };

/** An order's kind in words, as the panels read them: a stop set off by the price moving the order's way is a take
 *  profit. Read against the price now, not the entry: a long's stop moved up past its entry is still its stop. */
export function kindOf(o: Pick<ServerOrder, 'kind' | 'side' | 'trigger' | 'price'>, book: { bid: number; ask: number } | undefined, last = 0): string {
  if (o.kind === 'limit' || o.kind === 'market') return o.kind === 'limit' ? 'Limit' : 'Market';
  const limit = o.kind === 'stop_limit';
  const now = book && book.bid > 0 && book.ask > 0 ? book : last > 0 ? { bid: last, ask: last } : undefined;
  const tp = tpslOf(o.side === 'buy', o.trigger ?? o.price, now) === 'tp';
  return `${tp ? 'Take Profit' : 'Stop'} ${limit ? 'Limit' : 'Market'}`;
}

export class PaperConn implements Conn {
  state = emptyState();
  private stopped = true;
  private poller = 0;
  private version = -1;
  private reading = false;
  private again = false;
  private server: ServerState | null = null;
  /** Its algorithms' orders, by tradoor's id, and those of them no longer open. */
  private kids = new Set<string>();
  private done = new Set<string>();
  /** What an algorithm's order filled at once, as the server answered it: counted before its fill is read back. */
  private instant = new Map<string, { qty: number; price: number }>();
  private changed = throttle(50, () => {
    this.state.at = Date.now();
    this.hub.env.say({ t: 'state', account: this.ref.id, state: this.state });
  });

  constructor(
    public ref: AccountRef,
    private hub: PaperHub,
  ) {}

  subscribe() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.poll();
    this.poller = setInterval(() => void this.poll(), POLL_MS) as unknown as number;
  }

  unsubscribe() {
    this.stopped = true;
    clearInterval(this.poller);
  }

  private async api(method: string, path: string, body?: unknown): Promise<{ error: string | null; data: any }> {
    try {
      const res = await fetch(`/api/training${path}`, {
        method,
        headers: { ...this.hub.env.auth(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data = await res.json().catch(() => null);
      // A gateway's 502/504 (or Cloudflare's 52x) carries no word of the server's: the server is out of reach.
      if (!res.ok) return { error: data?.error ?? (res.status >= 500 ? "tradoor's server could not be reached" : `tradoor answered ${res.status}`), data: null };
      return { error: null, data };
    } catch {
      return { error: "tradoor's server could not be reached", data: null };
    }
  }

  /** An ask noted in the activity, and the account read again after it. */
  private async asked(what: string, method: string, path: string, body?: unknown): Promise<{ error: string | null; data: any }> {
    const note = this.hub.env.activity(this.ref.id, what);
    note('sent', '');
    const r = await this.api(method, path, body);
    note(r.error ? 'refused' : 'ok', r.error ?? (r.data?.status === 'cancelled' ? 'nothing filled at once: cancelled' : 'accepted'));
    void this.read();
    return r;
  }

  private async poll() {
    if (this.stopped) return;
    const r = await this.api('GET', '/version');
    if (!r.error && r.data?.v !== this.version) void this.read();
  }

  /** The account, its fills and, while an algorithm waits on its orders, the orders no longer open. */
  /** Resolves once a read begun after this call is through: one asked for mid-read waits for the next. */
  private read(): Promise<void> {
    if (this.reading) {
      this.again = true;
      return (this.next ??= new Promise((done) => (this.wake = done)));
    }
    return this.readNow();
  }
  private next: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  private async readNow() {
    this.reading = true;
    try {
      const [s, p] = await Promise.all([this.api('GET', ''), this.kids.size ? this.api('GET', '/orders/past') : Promise.resolve(null)]);
      if (s.error || !s.data) return;
      // The fills after the orders: an order seen gone has its fill written by then. Read side by side,
      // an order could be gone with its fill not yet read, counted as filling nothing, and an algorithm
      // bought it again (2026-12-20: a TWAP of 0.05 BTC filled 0.06).
      const f = await this.api('GET', '/fills');
      this.server = s.data as ServerState;
      this.version = this.server.v;
      if (!f.error && f.data) this.state.fills = (f.data.fills as ServerFill[]).map((x) => this.fillOf(x));
      if (p && !p.error) for (const o of p.data.orders as ServerOrder[]) if (o.cloid && this.kids.has(o.cloid)) this.done.add(o.cloid);
      this.figure();
    } finally {
      this.reading = false;
      if (this.again) {
        this.again = false;
        const wake = this.wake;
        this.next = this.wake = null;
        void this.readNow().finally(() => wake?.());
      }
    }
  }

  private fillOf(x: ServerFill): Fill {
    return { coin: coinOfSymbol(x.symbol), price: x.price, size: x.qty, buy: x.buy, time: x.at, dir: x.dir, pnl: x.pnl, fee: x.fee, oid: x.oid, tid: x.id, crossed: x.crossed, ...(x.cloid ? { cloid: x.cloid } : {}) };
  }

  /** The price a position is worth at: the book's middle, or the last trade the server saw. */
  private mid(coin: string): number {
    const b = this.hub.books[coin];
    if (b && b.bid > 0 && b.ask > 0) return (b.bid + b.ask) / 2;
    return this.server?.quotes[SYMBOL.get(coin) ?? '']?.last ?? 0;
  }

  priced() {
    if (this.server) this.figure();
  }

  /** The account as the panels read it, at the prices now. */
  private figure() {
    const s = this.server!;
    const positions: Position[] = s.positions.map((p) => {
      const coin = coinOfSymbol(p.symbol);
      const size = p.side === 'long' ? p.qty : -p.qty;
      const at = this.mid(coin) || p.entry;
      const pnl = (at - p.entry) * size;
      const liq = p.cross ? this.crossLiquidation(p) : p.liquidation;
      return { coin, size, entry: p.entry, value: Math.abs(size) * at, pnl, roe: p.margin > 0 ? pnl / p.margin : 0, liquidation: liq > 0 ? liq : null, leverage: p.leverage, cross: p.cross, margin: p.margin, funding: p.funding, maint: s.mmr?.[p.symbol] ?? 0.005 };
    });
    const orders: OpenOrder[] = s.orders.map((o) => {
      const coin = coinOfSymbol(o.symbol);
      const trigger = o.kind === 'stop' || o.kind === 'stop_limit' ? (o.trigger ?? o.price) : null;
      return {
        coin,
        oid: o.id,
        cloid: o.cloid,
        buy: o.side === 'buy',
        price: o.price,
        size: o.qty,
        origSize: o.origQty,
        kind: kindOf(o, this.hub.books[coin], s.quotes[o.symbol]?.last),
        trigger,
        triggerCondition: trigger === null ? 'N/A' : `Price ${trigger > (this.mid(coin) || trigger) ? 'above' : 'below'} ${trigger}`,
        reduceOnly: o.reduceOnly,
        positionTpsl: false,
        tif: trigger === null ? (TIF_OUT[o.tif] ?? 'Gtc') : null,
        time: o.createdAt,
      };
    });
    // A position's own take profit and stop loss, as the exchanges list theirs: for all of it.
    for (const p of s.positions) {
      const coin = coinOfSymbol(p.symbol);
      for (const [tp, at, oid] of [[true, p.tp, p.tpId], [false, p.sl, p.slId]] as [boolean, number | null, number][]) {
        if (at === null) continue;
        orders.push({ coin, oid, cloid: null, buy: p.side === 'short', price: at, size: p.qty, origSize: p.qty, kind: tp ? 'Take Profit Market' : 'Stop Market', trigger: at, triggerCondition: `Price ${(p.side === 'long') === tp ? 'above' : 'below'} ${at}`, reduceOnly: true, positionTpsl: true, tif: null, time: p.openedAt });
      }
    }
    this.hub.hold([...new Set(orders.map((o) => o.coin).concat(positions.map((p) => p.coin)))]);
    // What is free: the cash less the margin held and what resting limits would take, as the server reckons it.
    const left = new Map(s.positions.map((p) => [p.symbol, { long: p.side === 'long', qty: p.qty }]));
    let used = s.positions.reduce((n, p) => n + p.margin, 0);
    for (const o of s.orders) {
      if (o.kind !== 'limit' || o.reduceOnly) continue;
      const h = left.get(o.symbol);
      let covered = 0;
      if (h && h.long !== (o.side === 'buy')) {
        covered = Math.min(o.qty, h.qty);
        h.qty -= covered;
      }
      used += ((o.qty - covered) * o.price) / (s.leverage[o.symbol] ?? 20);
    }
    const unrealized = positions.reduce((n, p) => n + p.pnl, 0);
    const free = Math.max(0, s.wallet - used);
    this.state.value = s.wallet + unrealized;
    this.state.marginUsed = used;
    this.state.withdrawable = free;
    this.state.notional = positions.reduce((n, p) => n + p.value, 0);
    this.state.positions = positions;
    this.state.orders = orders;
    for (const c of COINS) {
      const held = s.positions.find((p) => p.symbol === c.symbol);
      const lev = held?.leverage ?? s.leverage[c.symbol] ?? 20;
      const at = this.mid(c.coin);
      const max = at > 0 ? (free * lev) / at : 0;
      // The other way, the position closes first: as much again as it holds.
      const back = held ? held.qty : 0;
      this.state.assetData[c.coin] = { leverage: lev, cross: held ? held.cross : (s.cross?.[c.symbol] ?? true), maxBuy: max + (held?.side === 'short' ? back : 0), maxSell: max + (held?.side === 'long' ? back : 0) };
    }
    this.changed();
  }

  /** Where a cross position goes at the prices now, as the server reckons it: the cash, less what isolated
   *  positions hold, and the other cross coins' profit or loss less their maintenance, stand behind it. */
  private crossLiquidation(p: ServerPosition): number {
    const s = this.server!;
    const mmr = (sym: string) => s.mmr?.[sym] ?? 0.005;
    let backing = s.wallet;
    for (const q of s.positions) {
      if (!q.cross) backing -= q.margin;
      else if (q.symbol !== p.symbol) {
        const at = this.mid(coinOfSymbol(q.symbol)) || q.entry;
        backing += (at - q.entry) * (q.side === 'long' ? 1 : -1) * q.qty - at * q.qty * mmr(q.symbol);
      }
    }
    const m = mmr(p.symbol);
    const at = p.side === 'long' ? (p.entry * p.qty - backing) / (p.qty * (1 - m)) : (p.entry * p.qty + backing) / (p.qty * (1 + m));
    return Math.max(0, at);
  }

  // ---- orders

  /** A price on the coin's step, as the exchanges take them: a line dragged gave 46121.52309879175. */
  px(coin: string, price: number): number {
    const d = this.hub.markets.get(coin)?.pxDecimals ?? 2;
    return Number((Math.round(price * 10 ** d) / 10 ** d).toFixed(d));
  }

  private round(coin: string, size: number): number {
    const d = this.hub.markets.get(coin)?.szDecimals ?? 3;
    return Math.floor(size * 10 ** d + 1e-9) / 10 ** d;
  }

  async place(req: OrderRequest): Promise<string | null> {
    const m = this.hub.markets.get(req.coin);
    const symbol = SYMBOL.get(req.coin);
    if (!m || !symbol) return `${req.coin} is not traded in training: Binance's USDT perpetuals are`;
    const book = await this.hub.best(req.coin).catch(() => this.hub.books[req.coin]);
    const size = this.round(req.coin, req.size);
    const stop = req.kind === 'stop' || req.kind === 'stopLimit';
    if (stop && !(req.trigger && req.trigger > 0)) return 'A stop needs its trigger price';
    const ref = req.kind === 'market' ? (req.buy ? (book?.ask ?? 0) : (book?.bid ?? 0)) : stop ? (req.trigger ?? 0) : (req.price ?? 0);
    // Training's money is pretend (VENUE_INFO.paper.uncapped): no cap on one order; the band and slippage hold.
    const g = { ...req.guards, maxUsd: 0 };
    const no = guard(m, book, req.buy, size, ref, stop ? { ...g, band: 0 } : g, !!req.reduceOnly);
    if (no) return no;
    const type = { market: 'market', limit: 'limit', stop: 'stop', stopLimit: 'stop_limit' }[req.kind];
    const at = (p: number | undefined) => (p ? this.px(req.coin, p) : p);
    const body = {
      symbol,
      side: req.buy ? 'buy' : 'sell',
      type,
      qty: size,
      ...(req.kind === 'limit' || req.kind === 'stopLimit' ? { price: at(req.price) } : {}),
      ...(stop ? { trigger: at(req.trigger) } : {}),
      ...(req.kind === 'limit' ? { tif: TIF_IN[req.tif ?? 'Gtc'] ?? 'gtc' } : {}),
      ...(req.reduceOnly ? { reduceOnly: true } : {}),
      ...(req.tp ? { tp: at(req.tp) } : {}),
      ...(req.sl ? { sl: at(req.sl) } : {}),
    };
    const what = `${req.buy ? 'Buy' : 'Sell'} ${size} ${req.coin} ${req.kind === 'market' ? 'at market' : stop ? `stop @ ${req.trigger}` : `@ ${req.price}`}`;
    return (await this.asked(what, 'POST', '/orders', body)).error;
  }

  async cancel(orders: { coin: string; oid: number }[]): Promise<string | null> {
    let first: string | null = null;
    for (const o of orders) {
      const { error } = await this.asked(`Cancel ${o.coin} order`, 'DELETE', `/orders/${o.oid}`);
      // One refused (it filled a moment before) stops none of the others.
      first ??= error;
    }
    return first;
  }

  async move(o: OpenOrder, to: number): Promise<string | null> {
    const price = this.px(o.coin, to);
    if (o.positionTpsl) return this.exits(o.coin, /take profit/i.test(o.kind) ? price : null, /take profit/i.test(o.kind) ? null : price);
    const what = `Move ${o.coin} ${o.kind.toLowerCase()} to ${price}`;
    // A stop-limit's limit moves with its trigger, the gap between them kept: its trigger alone left a buy's limit
    // under where it now sets off, resting off the book once it fired.
    const body = o.trigger === null ? { price } : /limit/i.test(o.kind) ? { trigger: price, price: this.px(o.coin, o.price + (price - o.trigger)) } : { trigger: price };
    return (await this.asked(what, 'PATCH', `/orders/${o.oid}`, body)).error;
  }

  async leverage(coin: string, lev: number, cross = true): Promise<string | null> {
    const symbol = SYMBOL.get(coin);
    if (!symbol) return `${coin} is not traded in training`;
    const l = Math.min(Math.max(1, Math.round(lev)), 100);
    return (await this.asked(`${coin} ${cross ? 'cross' : 'isolated'} ${l}×`, 'PUT', `/leverage/${symbol}`, { leverage: l, cross })).error;
  }

  async exits(coin: string, tpAt: number | null, slAt: number | null, share = 1): Promise<string | null> {
    const symbol = SYMBOL.get(coin);
    const tp = tpAt === null ? null : this.px(coin, tpAt);
    const sl = slAt === null ? null : this.px(coin, slAt);
    const p = this.state.positions.find((x) => x.coin === coin && x.size !== 0);
    if (!symbol || !p) return `No ${coin} position`;
    if (share < 1) {
      // A part: a reduce-only stop beside the others, set off at its price.
      const at = tp ?? sl;
      if (at === null) return null;
      const isTp = tp !== null;
      const taken = this.state.orders.filter((o) => o.coin === coin && o.trigger !== null && isPartial(o, p.size) && isTp === /take profit/i.test(o.kind)).reduce((n, o) => n + o.size, 0);
      const size = partialSize(p.size, share, taken, (x) => this.round(coin, x));
      if (!(size > 0)) return isTp ? 'Partial take profits already cover the whole position' : 'Partial stops already cover the whole position';
      return (await this.asked(`${coin} ${isTp ? 'TP' : 'SL'} ${Math.round(share * 100)}% at ${at}`, 'POST', '/orders', { symbol, side: p.size > 0 ? 'sell' : 'buy', type: 'stop', qty: size, trigger: at, reduceOnly: true })).error;
    }
    const body = { ...(tp !== null ? { tp } : {}), ...(sl !== null ? { sl } : {}) };
    if (!Object.keys(body).length) return null;
    return (await this.asked(`${coin}${tp !== null ? ` TP ${tp}` : ''}${sl !== null ? ` SL ${sl}` : ''}`, 'PATCH', `/positions/${symbol}`, body)).error;
  }

  async margin(coin: string, usd: number): Promise<string | null> {
    const symbol = SYMBOL.get(coin);
    if (!symbol) return `${coin} is not traded in training`;
    return (await this.asked(`${coin} margin +$${usd.toFixed(2)}`, 'POST', `/positions/${symbol}/margin`, { usd })).error;
  }

  async flatten(coin: string | null, _g: Guards): Promise<string | null> {
    // The account as the server has it now, not the page's copy: just after a load that is empty, and a kill
    // switch pressed then closed nothing and said it had (2026-12-20). One read, of the state alone.
    const now = await this.api('GET', '');
    if (now.error || !now.data) return "tradoor's server could not be reached: nothing was closed";
    const srv = now.data as ServerState;
    const mine = (symbol: string) => coin === null || coinOfSymbol(symbol) === coin;
    const errors: string[] = [];
    // The orders off first, all at once, so none rests to open a position again once its coin is closed;
    // then the positions, all at once (one after another, two positions took 2 s).
    await Promise.all(
      (coin === null ? srv.orders : []).map(async (o) => {
        const r = await this.api('DELETE', `/orders/${o.id}`);
        if (r.error && !/not found/i.test(r.error)) errors.push(r.error);
      }),
    );
    await Promise.all(
      srv.positions.filter((x) => x.qty !== 0 && mine(x.symbol)).map(async (x) => {
        const c = coinOfSymbol(x.symbol);
        const r = await this.asked(`Close ${c} at market`, 'POST', `/positions/${x.symbol}/close`, {});
        if (r.error) errors.push(`${c}: ${r.error}`);
      }),
    );
    void this.read();
    return errors.length ? errors.join('; ') : null;
  }

  async history(): Promise<PastOrder[]> {
    const r = await this.api('GET', '/orders/past');
    if (r.error) throw new Error(r.error);
    return (r.data.orders as (ServerOrder & { status: string; statusAt: number })[]).map((o) => {
      const trigger = o.trigger ?? null;
      return {
        coin: coinOfSymbol(o.symbol),
        oid: o.id,
        cloid: o.cloid,
        buy: o.side === 'buy',
        price: o.price,
        // What was left unfilled, as an exchange's history has it (Filled is orig less this): the server keeps a
        // filled order's filled size (a reduce-only one, no more than its position), a cancelled one's remainder.
        size: o.status === 'filled' ? Math.max(0, o.origQty - o.qty) : o.qty,
        origSize: o.origQty,
        kind: o.kind === 'market' || (o.kind === 'limit' && isMarketId(o.cloid)) ? 'Market' : o.kind === 'limit' ? 'Limit' : o.kind === 'stop' ? (o.reduceOnly ? 'Stop / Take Profit Market' : 'Stop Market') : 'Stop Limit',
        trigger,
        triggerCondition: trigger === null ? 'N/A' : `Price ${trigger}`,
        reduceOnly: o.reduceOnly,
        positionTpsl: false,
        tif: TIF_OUT[o.tif] ?? null,
        time: o.createdAt,
        status: o.status,
        statusTime: o.statusAt,
      };
    });
  }

  async fundingHistory(since: number): Promise<FundingPay[]> {
    const r = await this.api('GET', `/funding?since=${Math.floor(since)}`);
    if (r.error) throw new Error(r.error);
    return (r.data.funding as { symbol: string; at: number; amount: number; rate: number; qty: number }[]).map((f) => ({ coin: coinOfSymbol(f.symbol), time: f.at, amount: f.amount, rate: f.rate, size: f.qty }));
  }

  // ---- an algorithm's own orders, by their cloid

  tick(coin: string): number {
    return 10 ** -(this.hub.markets.get(coin)?.pxDecimals ?? 2);
  }

  childId(_coin: string, market = false): string {
    return clientId('', market);
  }

  async childPlace(children: Child[], what: string | null): Promise<string | null> {
    if (children.some((c) => !SYMBOL.has(c.coin))) return 'Not traded in training';
    for (const c of children) this.kids.add(c.id);
    const results = await Promise.all(
      children.map(async (c) => {
        const body = { symbol: SYMBOL.get(c.coin), side: c.buy ? 'buy' : 'sell', type: 'limit', qty: this.round(c.coin, c.size), price: c.price, tif: TIF_IN[c.tif] ?? 'gtc', cloid: c.id, ...(c.reduceOnly ? { reduceOnly: true } : {}) };
        const r = what === null ? await this.api('POST', '/orders', body) : await this.asked(what, 'POST', '/orders', body);
        this.answered(c, r.data);
        return r.error;
      }),
    );
    await this.read();
    return results.find((r) => r !== null) ?? null;
  }

  /** The server's answer to an algorithm's order: no longer open, and what it filled at once counted now. */
  private answered(c: Child, data: any) {
    if (data?.status === 'open') return;
    this.done.add(c.id);
    const qty = Number(data?.filled?.qty);
    const price = Number(data?.filled?.price);
    if (data?.status === 'filled' && qty > 0 && price > 0) this.instant.set(c.id, { qty, price });
  }

  private open(c: Child): OpenOrder | undefined {
    return this.state.orders.find((o) => o.cloid === c.id);
  }

  async childMove(c: Child, what: string | null): Promise<string | null> {
    const o = this.open(c);
    if (!o) return 'That order is no longer open';
    const body = { price: c.price, qty: this.round(c.coin, c.size) };
    const r = what === null ? await this.api('PATCH', `/orders/${o.oid}`, body) : await this.asked(what, 'PATCH', `/orders/${o.oid}`, body);
    if (r.data?.status === 'filled') this.answered(c, r.data);
    await this.read();
    return r.error;
  }

  async childCancel(children: Child[], what: string | null): Promise<string | null> {
    let first: string | null = null;
    for (const c of children) {
      const o = this.open(c);
      if (!o) continue;
      const r = what === null ? await this.api('DELETE', `/orders/${o.oid}`) : await this.asked(what, 'DELETE', `/orders/${o.oid}`);
      if (!r.error) this.done.add(c.id);
      first ??= r.error;
    }
    await this.read();
    return first;
  }

  childState(c: Child): { open: boolean; remaining: number; filled: number; avg: number; known: boolean } {
    const open = this.open(c);
    const fills = this.state.fills.filter((f) => f.cloid === c.id);
    const read = fills.reduce((s, f) => s + f.size, 0);
    // A fill the server answered with, until the fills read back show it.
    const now = this.instant.get(c.id);
    const filled = now && now.qty > read ? now.qty : read;
    const avg = now && now.qty > read ? now.price : read > 0 ? fills.reduce((s, f) => s + f.size * f.price, 0) / read : 0;
    if (open) return { open: true, remaining: open.size, filled: Math.max(filled, open.origSize - open.size), avg, known: true };
    return { open: false, remaining: 0, filled, avg, known: fills.length > 0 || this.done.has(c.id) };
  }
}
