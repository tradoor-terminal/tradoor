/**
 * BingX in the trade worker: its perpetuals here, on the real exchange
 * and on its demo; its spot wallet beside them in `bingx-spot.ts` (one API
 * key, a wallet apart). BingX takes orders over REST alone, and answers no
 * page there: each request is signed here and carried by tradoor's server.
 * Prices, books and what happens to the account come on BingX's own sockets,
 * straight to this browser.
 *
 * BingX changes no order. One moved is cancelled and placed again in one
 * request, under a new id, and here it stays the same order.
 */
import { isSpot, isUsdc, usdcPerp, type AccountRef, type FundingPay, type Network, type OpenOrder, type PastOrder } from '../protocol';
import { Api, cidIn, GONE, HOSTS, idIn, isOpen, json, KEY_REFUSED, MODE, movedOf, offOn, PING, refusal, SPOT_PING, statusOf, TAKEN, TIF_IN, unmoved, Word, WORDS, yes, type Answer, type Op, type Params } from './bingx-api';
import { BingxSpot } from './bingx-spot';
import { CexConn, CexHub, chunks, decimals, fixed, keepKey, pooled, px, qty, type Ask, type Creds, type Held, type Leg, type Market, type Ref, type Seen, type StopAsk, type Told, type ToldFill } from './cex';
import { isMarketId, num, ownFault, TF_MS, throttle, unanswered, type Candle, type Env } from './common';
import { Feed, Line, Reach } from './reach';

/** Requests at once: their pace is kept in `Api`. */
const AT_ONCE = 8;
/** The most orders in one request, and the most cancels. */
const BATCH = 5;
const CANCELS = 10;
/** Until an account is told a coin's own: BingX says it to nobody else. */
const MOST_LEVERAGE = 150;

/**
 * The perpetuals priced in USDT and in USDC that take orders over the API. Its stocks, metals and currencies go by BingX's own
 * long names (`NCSKTSLA2USD`), never by a ticker that a coin may have too.
 */
export function readPerps(list: any[]): Market[] {
  return list.flatMap((c) => {
    if (!/^USD[TC]$/.test(c.currency) || c.status !== 1 || !yes(c.apiStateOpen) || !c.symbol.endsWith(`-${c.currency}`)) return [];
    const szDecimals = num(c.quantityPrecision);
    const pxDecimals = num(c.pricePrecision);
    const base = c.symbol.slice(0, -5);
    return [{ coin: c.currency === 'USDC' ? usdcPerp(base) : base, symbol: c.symbol, tick: num(fixed(10 ** -pxDecimals, pxDecimals)), step: num(fixed(10 ** -szDecimals, szDecimals)), minQty: num(c.tradeMinQuantity), lot: 1, digits: szDecimals, szDecimals, pxDecimals, minUsd: num(c.tradeMinUSDT) || 2, maxLeverage: MOST_LEVERAGE, band: 0 }];
  });
}

export function readSpots(list: any[]): Market[] {
  return list.flatMap((s) => {
    const [tick, step] = [num(s.tickSize), num(s.stepSize)];
    if (s.status !== 1 || !yes(s.apiStateBuy) || !yes(s.apiStateSell) || !s.symbol.endsWith('-USDT') || !(tick > 0) || !(step > 0)) return [];
    const szDecimals = decimals(step);
    return [{ coin: `${s.symbol.slice(0, -5)}/USDT`, symbol: s.symbol, tick, step, minQty: num(s.minQty), lot: 1, digits: szDecimals, szDecimals, pxDecimals: decimals(tick), minUsd: num(s.minNotional) || 1, maxLeverage: 1, band: 0 }];
  });
}

/**
 * Each position's maintenance margin, as a share of its value, from BingX's risk rate: that maintenance over what stands
 * behind it (seen of a real one, 2026-12-27: 0.0895 with 0.4118 behind 8.19 is 0.45%). An isolated position has its own
 * margin, its PnL in it; the cross ones have the wallet of their dollar together, and one rate between them.
 */
export function maintOf(list: any[], equity: { usdt: number; usdc: number }): Map<any, number> {
  const out = new Map<any, number>();
  const worth = (x: any) => num(x.positionValue) || Math.abs(num(x.positionAmt) * num(x.markPrice));
  const margin = (x: any) => num(x.margin) || num(x.initialMargin);
  const say = (x: any, need: number, value: number) => need > 0 && value > 0 && out.set(x, need / value);
  for (const usdc of [false, true]) {
    const mine = list.filter((x) => num(x.positionAmt) && String(x.symbol).endsWith('-USDC') === usdc);
    const [alone, cross] = [mine.filter((x) => yes(x.isolated)), mine.filter((x) => !yes(x.isolated))];
    for (const x of alone) say(x, num(x.riskRate) * margin(x), worth(x));
    const behind = equity[usdc ? 'usdc' : 'usdt'] - alone.reduce((n, x) => n + margin(x), 0);
    const [most, least] = [Math.max(...cross.map((x) => num(x.riskRate))), Math.min(...cross.map((x) => num(x.riskRate)))];
    // The wallet's one rate, on every row; told for each apart, each is its own share of it.
    const one = most - least <= most * 0.02;
    const value = cross.reduce((n, x) => n + worth(x), 0);
    for (const x of cross) say(x, num(x.riskRate) * behind, one ? value : worth(x));
  }
  return out;
}

export class BingxHub extends CexHub {
  readonly hosts;
  protected readonly feeds: Feed[];

  constructor(network: Network, env: Env) {
    super('bingx', network, env);
    const h = (this.hosts = HOSTS[network]);
    // One topic a message, named again in its answer.
    const ask = (on: boolean, [topic]: string[]) => ({ id: topic, reqType: on ? 'sub' : 'unsub', dataType: topic });
    this.feeds = [
      new Feed({ open: () => this.reach.stream(h.streams, 'bingx-perp'), ...PING, ask, most: 1, always: true, hear: (m) => this.hear(m, this.bySymbol), link: (l) => (l === 'closed' && this.forget(false), this.setLink(l)), rtt: this.sayRtt }),
      new Feed({ open: () => this.reach.stream(h.spotStreams, 'bingx-spot'), ...SPOT_PING, ask, most: 1, hear: (m) => this.hear(m, this.spotBySymbol), link: (l) => l === 'closed' && this.forget(true) }),
    ];
  }

  /** Public REST, past BingX's own refusals, which come with a status of 200. */
  async data(path: string): Promise<any> {
    const body = await this.read(`${this.hosts.rest}${path}`);
    if (body.code) throw new Error(refusal(body));
    return body.data;
  }

  // The server's relay keeps an answer for two seconds: the time and a price are asked for by the moment, so never an old one.
  protected setClock = () => this.reach.clock(`${this.hosts.rest}/openApi/swap/v2/server/time?timestamp=${Date.now()}`, (a) => num(a.data?.serverTime));
  protected perps = async () => readPerps((await this.data('/openApi/swap/v2/quote/contracts')) ?? []);
  protected spots = async () => (this.network === 'testnet' ? [] : readSpots((await this.data('/openApi/spot/v1/common/symbols'))?.symbols ?? []));

  /** The book gives the best prices too: five times a second, where BingX's own ticker of them comes twice (2026-12-24), and the demo has none. */
  protected topics(m: Market, ladder: boolean): [number, string][] {
    const depth = `${m.symbol}@depth${ladder ? 50 : 5}`;
    return this.bySymbol.get(m.symbol) === m ? [[0, `${depth}@200ms`], [0, `${m.symbol}@markPrice`]] : [[1, depth]];
  }

  hear(m: any, by: Map<string, Market>) {
    const [symbol, what] = String(m?.dataType ?? '').split('@');
    const at = m?.data ? by.get(symbol!) : undefined;
    if (!at) return;
    if (what === 'markPrice') return this.mark(at, num(m.data.p));
    if (!what?.startsWith('depth')) return;
    const { bids = [], asks = [] } = m.data as { bids?: string[][]; asks?: string[][] };
    // Spot lists its asks from the highest down.
    this.quote(at, Math.max(0, ...bids.map((l) => num(l[0]))), asks.length ? Math.min(...asks.map((l) => num(l[0]))) : 0);
    if (what === 'depth50') this.book(at, bids, asks, true);
  }

  protected async askBest(m: Market) {
    if (this.bySymbol.get(m.symbol) === m) {
      const t = (await this.data(`/openApi/swap/v2/quote/bookTicker?symbol=${m.symbol}&timestamp=${Date.now()}`))?.book_ticker;
      return { bid: num(t?.bid_price), ask: num(t?.ask_price) };
    }
    const t = (await this.data(`/openApi/spot/v1/ticker/bookTicker?symbol=${m.symbol}&timestamp=${Date.now()}`))?.[0];
    return { bid: num(t?.bidPrice), ask: num(t?.askPrice) };
  }

  protected async askCandles(m: Market, tf: string, count: number): Promise<Candle[]> {
    if (!TF_MS[tf]) return [];
    if (this.bySymbol.get(m.symbol) !== m) {
      const rows = ((await this.data(`/openApi/spot/v2/market/kline?symbol=${m.symbol}&interval=${tf}&limit=${Math.min(count, 1000)}`)) ?? []) as unknown[][];
      return rows.map((r) => ({ t: num(r[0]), o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), usd: num(r[7]) }));
    }
    const rows = ((await this.data(`/openApi/swap/v3/quote/klines?symbol=${m.symbol}&interval=${tf}&limit=${Math.min(count, 1000)}`)) ?? []) as any[];
    return rows.map((k) => ({ t: num(k.time), o: num(k.open), h: num(k.high), l: num(k.low), c: num(k.close), usd: num(k.volume) * num(k.close) }));
  }

  private prices = new Map<string, number>();
  private pricesAt = 0;
  /** What one of each coin is worth on spot, asked once a minute at most. */
  async spotPrices(): Promise<Map<string, number>> {
    if (Date.now() - this.pricesAt > 60_000) {
      this.pricesAt = Date.now();
      const list = await this.data('/openApi/spot/v2/ticker/price').catch(() => ((this.pricesAt = 0), []));
      for (const t of (list ?? []) as any[]) this.prices.set(String(t.symbol).replace(/-USDT$/, ''), num(t.price ?? t.trades?.[0]?.price));
    }
    return this.prices;
  }
}

const KINDS: Record<string, string> = { STOP_MARKET: 'Stop Market', STOP: 'Stop Limit', TAKE_PROFIT_MARKET: 'Take Profit Market', TAKE_PROFIT: 'Take Profit Limit', TRIGGER_MARKET: 'Stop Market', TRIGGER_LIMIT: 'Stop Limit', TRAILING_STOP_MARKET: 'Trailing Stop', TRAILING_TP_SL: 'Trailing Stop' };
/** Of an order in a batch that BingX's answer passes over. */
const UNSAID = ownFault('BingX');

/** What tradoor asked of an order, by its client id: BingX tells neither back on its stream. */
interface Sent {
  tif: string | null;
  reduceOnly: boolean;
  at: number;
}

/** An order by what the stream and the list both say of it. */
interface Row {
  symbol: string;
  id: string;
  cid: string;
  buy: boolean;
  side: string;
  type: string;
  size: number;
  filled: number;
  price: number;
  trigger: number;
  reduce: boolean;
  whole: boolean;
  tif: string | null;
  status: string;
  made: number;
  at: number;
}

export class BingxConn extends CexConn<BingxHub> {
  protected override readonly fundingApart = true;
  private api: Api;
  private user: Line;
  private spot: BingxSpot;
  private keepAlive = 0;
  private listening: { at: number; key: Promise<string> } | null = null;
  private sent = new Map<string, Sent>();
  /** Orders tradoor asked to have cancelled: the end of one needs no explaining. */
  private asked = new Set<string>();
  /** A moved order's new client id, by tradoor's own for it, and the other way; and the order it took the place of. */
  private latest = new Map<string, string>();
  private ours = new Map<string, string>();
  private instead = new Map<string, string>();
  /** Orders on their way to another price: the old one's end is kept to itself until the new one is in. */
  private moving = new Map<string, Told | null>();
  /** Orders gone for a new one in their place: a late word of them is no news. */
  private replaced = new Set<string>();
  /** BingX's name for each stop's kind, and which way its price has to go, as it was placed or first seen. */
  private types = new Map<string, string>();
  private rising = new Map<string, boolean>();
  /** The status BingX gives an order that rests: it has two names for it, and moves one only by the right one. */
  private resting = 'ONLY_PENDING';
  private filledTo = 0;
  private word = new Word(() => this.user.live, () => (this.reopen(), void this.snapshot()));
  private openSoon = throttle(120, () => void this.readOpen());
  private fillsSoon = throttle(400, () => void this.readFills().catch(() => {}));

  constructor(ref: AccountRef, hub: BingxHub) {
    super(ref, hub);
    this.downEvery = 2;
    const { reach, hosts, env } = hub;
    this.api = new Api(reach, env, (quiet) => this.creds(quiet));
    this.user = new Line({
      name: 'BingX',
      open: async () => {
        const key = await this.listen();
        return reach.socket(`${hosts.streams}?listenKey=${key}`, { env, key });
      },
      ...PING,
      id: () => undefined,
      hear: (m) => this.hear(m),
      up: () => void this.snapshot(),
      down: (why, first) => {
        // Refused, the key is asked about once a minute; else the account is read until the stream is there.
        this.downEvery = KEY_REFUSED.test(why) ? 12 : 2;
        if (first) this.complain(why);
        void this.snapshot();
      },
    });
    this.spot = new BingxSpot(hub, this.api, {
      listen: () => this.listen(),
      tell: (list, asked) => this.tell(list, asked === undefined ? undefined : { of: (o) => isSpot(o.coin), asked }),
      pushes: () => this.asking(),
      forget: (id) => this.forget(id),
      renamed: (cid, to, id, filled) => this.renamed(cid, to, id, filled),
      own: (list, asked) => this.own(list, { asked }),
      filled: (list) => this.filled(list),
      usdOf: (asset, coin, at) => this.usdOf(asset, coin, at),
      known: () => ((this.spotKnown = true), this.changed()),
      unread: () => this.unread(),
      reopen: () => this.reopen(),
      complain: (why) => this.complain(why),
    });
  }

  protected begin() {
    this.user.start();
    this.spot.start();
    // The streams' key lasts an hour from when it is last asked about.
    this.keepAlive = setInterval(() => void this.keep().catch(() => {}), 25 * 60_000) as unknown as number;
  }

  protected end() {
    clearInterval(this.keepAlive);
    this.word.stop();
    this.user.stop();
    this.spot.stop();
  }

  protected streaming = () => this.user.live;

  /** The key both streams open with: BingX gives an account one, and the same again while it is good. */
  private listen(): Promise<string> {
    if (!this.listening || Date.now() - this.listening.at > 5_000) {
      const key = this.api.ask('listen', {}, true).then((r) => {
        if (r.error || !r.result?.listenKey) throw new Error(r.error ?? 'BingX gave no key for the account stream');
        return r.result.listenKey as string;
      });
      this.listening = { at: Date.now(), key };
      key.catch(() => (this.listening = null));
    }
    return this.listening.key;
  }

  private async keep() {
    if (!this.user.live || !this.listening) return;
    const r = await this.api.ask('keep', { listenKey: await this.listening.key }, true);
    // Gone there: another is asked for, and both streams opened with it.
    if (r.error && !unanswered(r.error)) this.reopen();
  }

  private reopen() {
    this.listening = null;
    this.user.restart();
    this.spot.restart();
  }

  // ---- the account ----

  /** The side an order acts on, where long and short are held apart; one-way has the one. */
  private position = (buy: boolean, closing: boolean): string => (this.hedge ? (buy === closing ? 'SHORT' : 'LONG') : 'BOTH');

  private keyOf = (symbol: string, side: 'long' | 'short'): string => (this.hedge ? `${symbol}:${side}` : symbol);

  protected async readAccount(quiet = true): Promise<boolean> {
    const asked = this.asking();
    const { currency } = this;
    const [b, p] = await Promise.all([this.api.ask('balance', { currency }, quiet), this.api.ask('positions', { currency }, quiet)]);
    const known = this.readFigures(b, p, asked);
    this.readPaid();
    return known;
  }

  /** What its lists are asked for: not named, BingX answers for both of its dollars at once. */
  private currency = this.hub.hosts.asset === 'USDT' ? undefined : this.hub.hosts.asset;
  /** Its USDC wallet, apart from the other. */
  private usdc = 0;

  private readFigures(b: Answer, p: Answer, asked: number): boolean {
    const rows = b.error ? [] : ((Array.isArray(b.result) ? b.result : [b.result?.balance ?? b.result]) as any[]);
    const [x, u] = [this.hub.hosts.asset, 'USDC'].map((asset) => rows.find((r) => r?.asset === asset) ?? {});
    if (!p.error) {
      const list = (p.result ?? []) as any[];
      const maint = maintOf(list, { usdt: num(x.equity), usdc: num(u.equity) });
      this.hold(list.flatMap((r) => this.held(r, maint.get(r))), { asked });
    }
    if (!b.error) {
      const used = (r: any) => num(r.usedMargin) + num(r.frozenMargin ?? r.freezedMargin);
      this.usdc = num(u.equity);
      this.balance(num(x.equity) + this.usdc, used(x) + used(u), num(x.availableMargin), num(u.availableMargin));
    }
    return !p.error && !b.error;
  }

  private held(x: any, maint?: number): [string, Held][] {
    const m = this.hub.bySymbol.get(x.symbol);
    const amount = num(x.positionAmt);
    if (!amount) return [];
    if (!m) return this.complain(`BingX holds a position in ${x.symbol}, which tradoor does not trade: close it on BingX`), [];
    const side = x.positionSide === 'SHORT' || (x.positionSide !== 'LONG' && amount < 0) ? 'short' : 'long';
    const size = side === 'short' ? -Math.abs(amount) : Math.abs(amount);
    const entry = num(x.avgPrice);
    const pnl = num(x.unrealizedProfit);
    const cross = !yes(x.isolated);
    const leverage = num(x.leverage);
    const margin = num(x.margin) || num(x.initialMargin);
    const key = this.keyOf(m.symbol, side);
    this.setUp.set(m.symbol, { leverage, cross });
    return [[key, { coin: m.coin, size, side, entry, value: num(x.positionValue) || Math.abs(size * entry + pnl), pnl, roe: margin > 0 ? pnl / margin : 0, liquidation: num(x.liquidationPrice) || null, leverage, cross, margin, funding: this.positions.get(key)?.funding ?? 0, maint }]];
  }

  protected override spotWhole = () => this.spot.whole();

  protected async readAll(): Promise<boolean> {
    const { currency } = this;
    // Beside it, not after: a request here that is not answered is not to hold spot up as well.
    this.spot.read();
    const asked = this.asking();
    const [mode, b, p, open] = await Promise.all([this.api.ask('mode'), this.api.ask('balance', { currency }), this.api.ask('positions', { currency }), this.api.ask('open', { currency })]);
    const no = [b, p, open].find((x) => x.error)?.error;
    if (no) this.complain(no);
    if (!mode.error) this.setHedge(yes(mode.result?.dualSidePosition));
    const known = this.readFigures(b, p, asked);
    if (!open.error) this.listed(open.result, asked);
    void this.readFills().then(() => this.readPaid(), () => {});
    return known && !open.error;
  }

  /** The open orders alone: a stop's change on the stream says too little of it. */
  private async readOpen() {
    const asked = this.asking();
    const r = await this.api.ask('open', { currency: this.currency }).catch(() => null);
    if (!r || r.error) return this.unread();
    this.listed(r.result, asked);
  }

  private listed(result: any, asked: number) {
    const rows = ((result?.orders ?? []) as any[]).map((o) => this.rowOf(o)).filter((o) => !this.replaced.has(o.id));
    this.tell(rows.flatMap((o) => this.told(o) ?? []), { of: (o) => !isSpot(o.coin), asked });
  }

  protected override readSetUp(m: Market) {
    void Promise.all([this.api.ask('leverage', { symbol: m.symbol }), this.api.ask('marginType', { symbol: m.symbol })]).then(([l, t]) => {
      if (l.error || !l.result) return;
      this.hub.levered(new Map([[m.symbol, Math.max(num(l.result.maxLongLeverage), num(l.result.maxShortLeverage))]]));
      this.setTo(m, num(l.result.longLeverage) || num(l.result.shortLeverage) || num(l.result.leverage), t.error ? true : !/ISOLATED/i.test(t.result?.marginType ?? ''));
      this.sizes(true);
      this.changed();
    }).catch(() => {});
  }

  /** The latest fills: a week's at first, then what came since the last. The oldest come first, a thousand to a page. */
  private async readFills() {
    const now = Date.now();
    const of = async (currency: string): Promise<any[] | null> => {
      const span = { startTs: this.filledTo ? this.filledTo - 60_000 : now - 7 * 86_400_000 + 60_000, endTs: now + 60_000, currency, pageSize: 1000 };
      const first = await this.api.ask('fills', { ...span, pageIndex: 1 });
      if (first.error) return null;
      const pages = Math.ceil(num(first.result?.total) / 1000);
      const rows = (first.result?.fill_history_orders ?? []) as any[];
      if (pages > 1) for (const r of await Promise.all([...new Set([pages - 1, pages])].filter((n) => n > 1).map((pageIndex) => this.api.ask('fills', { ...span, pageIndex })))) if (!r.error) rows.push(...(r.result?.fill_history_orders ?? []));
      return rows;
    };
    // This list has one dollar at a time: USDC's is asked for where there is any.
    const usdc = this.usdc > 0 || [...this.positions.values()].some((p) => isUsdc(p.coin));
    const lists = await Promise.all([this.hub.hosts.asset, ...(usdc ? ['USDC'] : [])].map(of));
    if (lists.includes(null)) return this.unread();
    const rows = lists.flatMap((l) => l!);
    this.filled(rows.flatMap((f) => this.fill({ symbol: f.symbol, id: f.tradeId, order: idIn(f), cid: cidIn(f), buy: f.side === 'BUY', price: num(f.price), size: num(f.qty), pnl: num(f.realisedPNL ?? f.realizedPnl), fee: num(f.commission), asset: f.commissionAsset, time: Date.parse(f.filledTime) || num(f.filledTime), maker: f.role === 'maker', side: f.positionSide }) ?? []).sort((a, b) => a.time - b.time));
    this.filledTo = this.state.fills.reduce((t, f) => (isSpot(f.coin) ? t : Math.max(t, f.time)), this.filledTo);
  }

  /** A client id as tradoor gave it: a moved order's is another on BingX. */
  private mine = (cid: string): string => this.ours.get(cid) ?? cid;

  private fill(f: { symbol: string; id: unknown; order: string; cid: string; buy: boolean; price: number; size: number; pnl: number; fee: number; asset: string; time: number; maker: boolean; side: string; reduce?: boolean }): ToldFill | null {
    const m = this.hub.bySymbol.get(f.symbol);
    if (!m || !(f.size > 0)) return null;
    const closing = this.hedge && f.side !== 'BOTH' ? (f.side === 'LONG') !== f.buy : !!f.reduce || f.pnl !== 0 || (this.hedge ? false : null);
    // A fee paid is below zero there, a rebate above.
    return { coin: m.coin, price: f.price, size: f.size, buy: f.buy, time: f.time, dir: this.dirOf(m.coin, f.buy, closing), pnl: f.pnl, fee: -f.fee * (f.asset === 'VST' ? 1 : this.usdOf(f.asset, m.coin, f.price)), orderId: f.order, xid: `${m.symbol}:${f.order}:${f.id}`, crossed: !f.maker, ...(f.cid ? { cloid: this.mine(f.cid) } : {}) };
  }

  // ---- what the account stream says ----

  hear(m: any) {
    switch (m?.e) {
      case 'ORDER_TRADE_UPDATE':
      case 'TRADE_UPDATE':
        this.word.came();
        return m.o && this.heardOrder(m.o, num(m.o.T) || num(m.T) || num(m.E));
      case 'ACCOUNT_UPDATE':
        return this.heardPositions(m.a?.P ?? []);
      case 'ACCOUNT_CONFIG_UPDATE':
      case 'SNAPSHOT': {
        const at = this.hub.bySymbol.get(m.ac?.s);
        if (at) this.setTo(at, num(m.ac.l) || num(m.ac.S), !/isolated/i.test(m.ac.mt ?? '')), this.sizes(true), this.changed();
        return;
      }
      case 'ForBiddenMsg':
        return this.complain(`BingX says: ${m.msg}`);
      case 'listenKeyExpired':
        return this.reopen();
    }
  }

  private heardOrder(o: any, at: number) {
    const id = String(o.i);
    const was = this.open.get(id);
    const row: Row = { symbol: o.s, id, cid: o.c ?? '', buy: o.S === 'BUY', side: o.ps, type: o.o, size: num(o.q), filled: num(o.z), price: num(o.p), trigger: num(o.sp), reduce: yes(o.ro), whole: false, tif: null, status: o.X, made: 0, at };
    const sent = this.sent.get(row.cid);
    if (o.x === 'TRADE') {
      // What this fill was; where BingX says only what has filled in all, what is new of it.
      const size = num(o.l) || num((row.filled - (was ? was.origSize - was.size : 0)).toFixed(12));
      const price = num(o.L) || (size > 0 ? num(o.tv) / size : 0) || num(o.ap);
      const tif = sent?.tif ?? was?.tif;
      const f = num(o.td) && price > 0 ? this.fill({ symbol: o.s, id: o.td, order: id, cid: row.cid, buy: row.buy, price, size, pnl: num(o.rp), fee: num(o.n), asset: o.N ?? 'USDT', time: at, maker: tif === 'Alo' || (tif === 'Gtc' && Math.abs(num(o.n)) < price * size * 0.00035), side: o.ps, reduce: row.reduce || !!sent?.reduceOnly || !!was?.reduceOnly }) : null;
      // Without an id of its own a fill is read from the list, where it has one: told twice, it would count twice.
      if (f) this.filled([f]);
      else this.fillsSoon();
    }
    if (row.status !== 'NEW' && row.status !== 'PENDING') this.refresh();
    if (this.replaced.has(id)) return;
    // The stream leaves out what makes a stop one: an open one is read from the list.
    if (KINDS[row.type] && !/^(FILLED|CANCELL?ED|EXPIRED|FAILED|REJECTED)$/.test(row.status)) return this.openSoon();
    const t = this.told(row);
    if (!t) return;
    // The new order in a moved one's place is there: the old one is not shown beside it.
    const old = t.open ? this.instead.get(row.cid) : undefined;
    if (old) this.forget(old), this.instead.delete(row.cid);
    if (!t.open && !this.asked.has(id)) {
      const why = row.status === 'EXPIRED' ? 'it expired' : row.status === 'FAILED' || row.status === 'REJECTED' ? 'BingX could not place it' : sent?.tif === 'Ioc' ? 'what did not fill at once was cancelled' : sent?.tif === 'Alo' && !row.filled && Date.now() - sent.at < 5_000 ? 'post only, and it would have crossed the book' : '';
      if (why && row.status !== 'FILLED') t.why = why;
    }
    if (!t.open && this.moving.has(id)) this.moving.set(id, t);
    else this.tell([t]);
    // Not from here, a stop that fired or one of the app's: whether it only closes, in one-way mode the list alone says.
    if (t.open && !was && !sent && !this.hedge && o.ro === undefined) this.openSoon();
  }

  /** A position's new size and entry come at once; its margin and liquidation price are read again. */
  private heardPositions(list: any[]) {
    this.hold(
      list.flatMap((x): [string, Held][] => {
        const m = this.hub.bySymbol.get(x.s);
        const amount = num(x.pa);
        // In one-way mode BingX may tell a size without its sign: which way it is, the list says.
        if (!m || (amount > 0 && x.ps !== 'LONG' && x.ps !== 'SHORT')) return [];
        const side = x.ps === 'SHORT' || (x.ps !== 'LONG' && amount < 0) ? 'short' : 'long';
        const size = side === 'short' ? -Math.abs(amount) : amount;
        const key = this.keyOf(m.symbol, side);
        const was = this.positions.get(key);
        const [entry, pnl] = [num(x.ep), num(x.up)];
        const value = Math.abs(size * entry + pnl);
        const leverage = was?.leverage || this.setUp.get(m.symbol)?.leverage || 0;
        const margin = was && was.size ? (was.margin * Math.abs(size)) / Math.abs(was.size) : leverage > 0 ? value / leverage : 0;
        return [[key, { coin: m.coin, size, side, entry, value, pnl, roe: margin > 0 ? pnl / margin : 0, liquidation: was?.liquidation ?? null, leverage, cross: !/isolated/i.test(x.mt ?? ''), margin, funding: was?.funding ?? 0 }]];
      }),
    );
    this.refresh();
  }

  private rowOf = (o: any): Row => ({ symbol: o.symbol, id: idIn(o), cid: cidIn(o), buy: o.side === 'BUY', side: o.positionSide, type: o.type, size: num(o.origQty), filled: num(o.executedQty), price: num(o.price), trigger: num(o.stopPrice), reduce: yes(o.reduceOnly), whole: yes(o.closePosition), tif: yes(o.postOnly) ? 'Alo' : null, status: o.status, made: num(o.time), at: num(o.updateTime) || num(o.time) });

  private told(o: Row): Told | null {
    const m = this.hub.bySymbol.get(o.symbol);
    if (!m) return null;
    const open = isOpen(o.status);
    const was = this.open.get(o.id);
    const sent = this.sent.get(o.cid);
    const cid = this.mine(o.cid);
    const stop = !!KINDS[o.type];
    const market = !stop && (o.type === 'MARKET' || isMarketId(cid));
    const reduceOnly = o.reduce || o.whole || !!was?.reduceOnly || !!sent?.reduceOnly || (this.hedge && o.side !== 'BOTH' && (o.side === 'LONG') !== o.buy);
    const base = { coin: m.coin, cloid: cid || null, buy: o.buy, size: Math.max(0, num((o.size - o.filled).toFixed(m.szDecimals))), origSize: o.size, reduceOnly, time: o.made || was?.time || o.at, status: statusOf(o.status), statusTime: o.at };
    if (!stop) return { id: o.id, open, order: { ...base, price: market ? 0 : o.price, kind: market ? 'Market' : 'Limit', trigger: null, triggerCondition: '', positionTpsl: false, tif: market ? null : (sent?.tif ?? o.tif ?? was?.tif ?? 'Gtc') } };
    this.types.set(o.id, o.type);
    const trigger = o.trigger || (was?.trigger ?? 0);
    const rises = this.rises(m, o, trigger);
    // One that waits on either side is a stop where the price has to go against the order, a take profit where it goes with it.
    const kind = /^TRIGGER/.test(o.type) && rises !== o.buy ? KINDS[o.type]!.replace('Stop', 'Take Profit') : KINDS[o.type]!;
    return { id: o.id, open, order: { ...base, price: /_MARKET$|TP_SL$/.test(o.type) ? 0 : o.price || (was?.price ?? 0), kind, trigger, triggerCondition: `${rises ? '≥' : '≤'} ${trigger}`, positionTpsl: o.whole || !!was?.positionTpsl, tif: null, ...(o.status === 'FILLED' ? { status: 'triggered' } : {}) } };
  }

  /** Which way the price has to go to reach a stop: BingX's plain triggers fire from either side, so it is as when first seen. */
  private rises(m: Market, o: Row, trigger: number): boolean {
    if (!/^TRIGGER/.test(o.type)) return /^TAKE_PROFIT/.test(o.type) !== o.buy;
    let up = this.rising.get(o.id);
    if (up === undefined) {
      const now = this.hub.marks[m.coin] ?? 0;
      up = now > 0 ? trigger >= now : o.buy;
      if (now > 0) this.rising.set(o.id, up);
    }
    return up;
  }

  // ---- orders ----

  protected override wrongMode = (no: string) => no === MODE;

  /** A TP or SL that goes with its entry: at the mark price, at the market. */
  private leg = (m: Market, tp: boolean, at: number): string => json({ type: tp ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET', stopPrice: px(m, at), price: px(m, at), workingType: 'MARK_PRICE' });

  private noteSent(id: string, sent: Sent) {
    this.sent.set(id, sent);
    if (this.sent.size > 1000) this.sent.delete(this.sent.keys().next().value!);
  }

  private limit(m: Market, buy: boolean, size: number, price: number, tif: Ask['tif'], reduceOnly: boolean, id: string): Params {
    this.noteSent(id, { tif, reduceOnly, at: Date.now() });
    return { symbol: m.symbol, side: buy ? 'BUY' : 'SELL', positionSide: this.position(buy, reduceOnly), type: 'LIMIT', timeInForce: TIF_IN[tif], quantity: qty(m, size), price: px(m, price), clientOrderId: id, ...(reduceOnly && !this.hedge ? { reduceOnly: 'true' } : {}) };
  }

  private limitOf = (a: Ask): Params => ({ ...this.limit(a.m, a.buy, a.size, a.price, a.tif, a.reduceOnly, a.id), ...(a.tp ? { takeProfit: this.leg(a.m, true, a.tp) } : {}), ...(a.sl ? { stopLoss: this.leg(a.m, false, a.sl) } : {}) });

  protected async send(asks: Ask[]): Promise<(string | null)[]> {
    if (isSpot(asks[0]!.m.coin)) return pooled(asks, AT_ONCE, (a) => this.spot.place(a));
    const since = Date.now();
    const no = asks.length === 1 ? [(await this.api.ask('order', this.limitOf(asks[0]!))).error] : (await pooled(chunks(asks, BATCH), 4, (list) => this.batch(list))).flat();
    if (!this.streaming()) void this.snapshot();
    // A TP / SL that went with its entry is an order of its own once that fills.
    else if (asks.some((a) => a.tp || a.sl)) this.openSoon();
    this.word.due(since, no);
    return no;
  }

  private async batch(asks: Ask[]): Promise<(string | null)[]> {
    const r = await this.api.ask('orders', { batchOrders: json(asks.map(this.limitOf)) });
    const rows = (r.result?.orders ?? []) as any[];
    const bad = (r.result?.errors ?? r.result?.failed ?? []) as any[];
    if (r.error && !rows.length && !bad.length) return asks.map(() => r.error);
    // In the order they were asked, or each by its id; one BingX passes over may stand.
    const inTurn = rows.length === asks.length;
    const left = asks.filter((a, i) => !idIn(rows.find((o) => cidIn(o) === a.id) ?? (inTurn && !cidIn(rows[i]) ? rows[i] : null)));
    return asks.map((a) => {
      if (!left.includes(a)) return null;
      const why = [...bad, ...rows].find((e) => cidIn(e) === a.id) ?? (bad.length === left.length ? bad[left.indexOf(a)] : undefined);
      return why ? refusal(why) : UNSAID;
    });
  }

  private stopOf(m: Market, buy: boolean, type: string, trigger: number, size: number, price: number, reduce: boolean, by: string, whole = false): Params {
    return { symbol: m.symbol, side: buy ? 'BUY' : 'SELL', positionSide: this.position(buy, reduce), type, stopPrice: px(m, trigger), workingType: by, quantity: qty(m, size), ...(price > 0 ? { price: px(m, price) } : {}), ...(whole ? { closePosition: 'true' } : reduce && !this.hedge ? { reduceOnly: 'true' } : {}) };
  }

  /** A stop placed: `rise`, where BingX would not say which way it waits. */
  private async stop(params: Params, rise?: boolean): Promise<string | null> {
    const r = await this.api.ask('order', params);
    const id = idIn(r.result?.order);
    if (!r.error && id && rise !== undefined) this.rising.set(id, rise);
    return r.error;
  }

  /** An entry waits on BingX's plain trigger, by the last price; a stop that closes is one of its TP / SL kinds. */
  protected async sendStop(a: StopAsk): Promise<string | null> {
    const type = a.reduceOnly ? `${a.tp ? 'TAKE_PROFIT' : 'STOP'}${a.limit ? '' : '_MARKET'}` : `TRIGGER_${a.limit ? 'LIMIT' : 'MARKET'}`;
    const no = await this.stop(this.stopOf(a.m, a.buy, type, a.trigger, a.size, a.limit ? a.price : 0, a.reduceOnly, 'CONTRACT_PRICE'), a.rise);
    this.openSoon();
    return no;
  }

  /** BingX's own id for an order, or the client id it is under there now. */
  private named(r: Ref): { id: string | null; cid: string | null } {
    const cid = r.cid ?? r.order?.cloid ?? null;
    return { id: r.id, cid: cid === null ? null : (this.latest.get(cid) ?? cid) };
  }

  protected async amend(r: Ref, price: number, size: number, buy: boolean): Promise<string | null> {
    if (isSpot(r.m.coin)) return this.spot.amend(r, price, size, buy);
    const { id: from, cid: wire } = this.named(r);
    const cid = r.cid ?? r.order?.cloid ?? null;
    if (!from && !wire) return GONE;
    // What has filled stays filled: the new order is for the rest.
    const left = r.order?.size ?? size;
    if (left < r.m.minQty || left * price < r.m.minUsd) return 'What is left of it is too small for BingX to place again: it stays where it is';
    const sent = wire ? this.sent.get(wire) : undefined;
    const tif = (sent?.tif ?? r.order?.tif ?? 'Gtc') as Ask['tif'];
    const [id, since] = [this.childId(r.m.coin), Date.now()];
    if (cid) this.ours.set(id, cid);
    if (from) this.moving.set(from, null), this.asked.add(from), this.instead.set(id, from);
    const params = { ...this.limit(r.m, buy, left, price, tif, sent?.reduceOnly ?? !!r.order?.reduceOnly, id), cancelReplaceMode: 'STOP_ON_FAILURE', ...(from ? { cancelOrderId: from } : { cancelClientOrderId: wire! }) };
    // Filled in part on the way, it is left alone: the size asked for would be more than the rest.
    const only = async (cancelRestrictions: string) => movedOf(await this.api.ask('move', { ...params, cancelRestrictions }));
    const partly = !!r.order && r.order.size < r.order.origSize;
    // One filling already may fill more on the way: off first, and what its cancel says is left goes on.
    let done = await (partly
      ? offOn(r, price, () => this.api.ask('cancel', { symbol: r.m.symbol, ...(from ? { orderId: from } : { clientOrderId: wire! }) }), (rest) => this.api.ask('order', this.limit(r.m, buy, rest, price, tif, sent?.reduceOnly ?? !!r.order?.reduceOnly, id)))
      : only(this.resting));
    if (!partly && !done.off && done.why !== GONE && !unanswered(done.why!) && !KEY_REFUSED.test(done.why!) && !/fewer requests|was not sent/.test(done.why!)) {
      const other = this.resting === 'ONLY_PENDING' ? 'ONLY_NEW' : 'ONLY_PENDING';
      const again = await only(other);
      if (again.off) this.resting = other;
      done = again;
    }
    const ended = from ? this.moving.get(from) : null;
    if (from) this.moving.delete(from);
    if (!done.on) {
      this.instead.delete(id);
      if (cid && unanswered(done.why!)) this.renamed(cid, id, from, null);
      if (ended) this.tell([ended]);
      if (!this.streaming()) void this.snapshot();
      return unmoved(done);
    }
    if (cid) this.latest.set(cid, id);
    if (from) this.replaced.add(from), this.forget(from);
    if (cid) this.renamed(cid, id, from, done.had);
    if (!this.streaming()) void this.snapshot();
    this.word.due(since, [null]);
    return null;
  }

  protected async drop(refs: Ref[]): Promise<(string | null)[]> {
    if (isSpot(refs[0]!.m.coin)) return pooled(refs, AT_ONCE, (r) => this.spot.cancel(r));
    const since = Date.now();
    for (const r of refs) if (r.id) this.asked.add(r.id);
    // One by itself; more together. Where BingX has the one way shut, the other is its own.
    const alone = refs.length === 1 ? !this.api.pace.shutUntil('cancel') : !!this.api.pace.shutUntil('cancels');
    const no = alone ? await pooled(refs, AT_ONCE, (r) => this.dropOne(r)) : await this.dropMany(refs);
    if (!this.streaming()) void this.snapshot();
    else if (refs.some((r) => r.order && r.order.trigger !== null)) this.openSoon();
    // Its stream says little of a stop: an order's end is what it is held to.
    this.word.due(since, no.filter((_, i) => refs[i]!.order?.trigger === null));
    return no;
  }

  private async dropOne(r: Ref): Promise<string | null> {
    const { id, cid } = this.named(r);
    return (await this.api.ask('cancel', { symbol: r.m.symbol, ...(id ? { orderId: id } : { clientOrderId: cid ?? undefined }) })).error;
  }

  private async dropMany(refs: Ref[]): Promise<(string | null)[]> {
    const out = new Map<Ref, string | null>();
    const lists = [...new Set(refs.map((r) => r.m.symbol))].flatMap((symbol) => [true, false].flatMap((byId) => chunks(refs.filter((r) => r.m.symbol === symbol && !!r.id === byId), CANCELS).map((list) => ({ symbol, byId, list }))));
    await pooled(lists, 4, async ({ symbol, byId, list }) => {
      const names = list.map((r) => (byId ? r.id! : this.named(r).cid!));
      const r = await this.api.ask('cancels', { symbol, ...(byId ? { orderIdList: `[${names.join(',')}]` } : { clientOrderIdList: JSON.stringify(names) }) });
      const of = (rows: any[] | null | undefined, name: string) => (rows ?? []).find((o) => (byId ? idIn(o) : cidIn(o)) === name);
      list.forEach((ref, i) => {
        const failed = of(r.result?.failed, names[i]!);
        out.set(ref, failed ? refusal(failed) : r.error ? r.error : of(r.result?.success, names[i]!) ? null : UNSAID);
      });
    });
    return refs.map((r) => out.get(r) ?? null);
  }

  /** BingX's name for a stop's kind: as it told it, or as tradoor places one of its sort. */
  private typeOf = (id: string, o: OpenOrder): string => this.types.get(id) ?? `${!o.reduceOnly ? 'TRIGGER' : /^Take/.test(o.kind) ? 'TAKE_PROFIT' : 'STOP'}${o.price > 0 ? (o.reduceOnly ? '' : '_LIMIT') : '_MARKET'}`;

  /** Another goes in a stop's place. One that guards a position is there before the old one goes. */
  protected async moveTrigger(r: Ref & { id: string; order: OpenOrder }, trigger: number): Promise<string | null> {
    const { m, order: o } = r;
    if (/^Trailing/.test(o.kind)) return 'A trailing stop follows the price by itself: tradoor does not move it';
    if (o.positionTpsl) return this.whole(m, o.buy, /^Take/.test(o.kind), trigger, o.size, { id: r.id, order: o });
    const on = (t: number) => this.stop(this.stopOf(m, o.buy, this.typeOf(r.id, o), t, o.size, o.price > 0 ? o.price + (t - o.trigger!) : 0, o.reduceOnly, o.reduceOnly ? 'MARK_PRICE' : 'CONTRACT_PRICE'));
    const off = async () => (await this.drop([r]))[0]!;
    const no = o.reduceOnly ? await on(trigger) : null;
    // An entry's never stands twice: both could fill. Nor do two where BingX keeps one.
    const said = o.reduceOnly && no !== TAKEN ? (no ?? (await off())) : await this.swap(off, () => on(trigger), () => on(o.trigger!));
    this.openSoon();
    return said;
  }

  /** The TP or SL of all of a position: at its mark price, at the market, whatever its size is by then. */
  private async whole(m: Market, buy: boolean, tp: boolean, at: number, size: number, old?: Leg): Promise<string | null> {
    const on = (t: number) => this.stop(this.stopOf(m, buy, tp ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET', t, size, 0, true, 'MARK_PRICE', true));
    const off = async () => (await this.drop([{ m, id: old!.id, cid: null, order: old!.order }]))[0]!;
    const no = await on(at);
    this.openSoon();
    // Where BingX keeps one: refused for the one there, that one gives way.
    if (no === TAKEN && old) return this.swap(off, () => on(at), () => on(old.order.trigger!));
    if (!no && old) await off();
    return no;
  }

  protected async setExits(m: Market, p: Held, tp: number | null, sl: number | null, there: { tp?: Leg; sl?: Leg }): Promise<string | null> {
    const no: string[] = [];
    // The stop first: it is the one that guards.
    for (const [isTp, at] of [[false, sl], [true, tp]] as const) {
      const not = at === null ? null : await this.whole(m, p.size < 0, isTp, at, Math.abs(p.size), isTp ? there.tp : there.sl);
      if (not) no.push(`${isTp ? 'Take profit' : 'Stop'}: ${not}`);
    }
    return no.length ? no.join('. ') : null;
  }

  protected addExit(m: Market, p: Held, tp: boolean, at: number, size: number): Promise<string | null> {
    return this.stop(this.stopOf(m, p.size < 0, tp ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET', at, size, 0, true, 'MARK_PRICE'));
  }

  /** Asked in the mode the account is thought to be in; refused for that alone, once more in the other. */
  private async inMode(op: Op, params: () => Params[]): Promise<string | null> {
    for (const again of [false, true]) {
      let no: string | null = null;
      for (const p of params()) no ??= (await this.api.ask(op, p)).error;
      if (no !== MODE || again) return no;
      this.setHedge(!this.hedge);
    }
    return null;
  }

  protected async setLeverage(m: Market, leverage: number, cross: boolean): Promise<string | null> {
    if (this.setUp.get(m.symbol)?.cross !== cross) {
      const r = await this.api.ask('setMarginType', { symbol: m.symbol, marginType: cross ? 'CROSSED' : 'ISOLATED' });
      if (r.error) return r.error === WORDS['104103'] ? 'The margin mode cannot change while the coin has a position or an order open' : r.error;
    }
    return this.inMode('setLeverage', () => (this.hedge ? ['LONG', 'SHORT'] : ['BOTH']).map((side) => ({ symbol: m.symbol, side, leverage })));
  }

  protected addMargin(m: Market, p: Held, usd: number): Promise<string | null> {
    return this.inMode('addMargin', () => [{ symbol: m.symbol, amount: usd.toFixed(2), type: 1, positionSide: this.hedge ? p.side.toUpperCase() : 'BOTH' }]);
  }

  // ---- what is over ----

  protected async lookUp(m: Market, cid: string): Promise<Seen | null | string> {
    if (isSpot(m.coin)) return this.spot.lookUp(m, cid);
    const r = await this.api.ask('one', { symbol: m.symbol, clientOrderId: cid });
    if (r.error) return r.error;
    const o = r.result?.order ?? r.result;
    const t = idIn(o) ? this.told(this.rowOf(o)) : null;
    return t && { ...t, avg: num(o.avgPrice) };
  }

  protected async past(): Promise<PastOrder[]> {
    const [spot, ...lists] = await Promise.all([this.spot.past(), ...[this.hub.hosts.asset, ...(this.usdc > 0 ? ['USDC'] : [])].map((currency) => this.api.ask('past', { limit: 200, currency }))]);
    const perps = lists.flatMap((r) => (r.error ? [] : ((r.result?.orders ?? []) as any[]).flatMap((o) => this.told(this.rowOf(o)) ?? [])));
    return [...perps, ...spot].filter((t) => !t.open).map((t) => ({ ...t.order, oid: this.idOf(t.id) }));
  }

  async fundingHistory(since: number): Promise<FundingPay[]> {
    const out = new Map<string, FundingPay>();
    // It keeps three months, a thousand rows at a time, whole seconds.
    let from = Math.floor(Math.max(since, Date.now() - 89 * 86_400_000) / 1000) * 1000;
    let to = Math.ceil(Date.now() / 1000) * 1000 + 1000;
    for (let page = 0; page < 10; page++) {
      const r = await this.api.ask('income', { incomeType: 'FUNDING_FEE', startTime: from, endTime: to, limit: 1000 });
      if (r.error) throw new Error(r.error);
      const rows = (r.result ?? []) as any[];
      for (const f of rows) {
        const paid = readFunding(f, (s) => this.hub.bySymbol.get(s)?.coin);
        if (paid) out.set(`${f.symbol}:${f.tranId || f.time}`, paid);
      }
      if (rows.length < 1000) break;
      // The next page goes on from where this one ends, whichever end BingX starts at.
      const [first, last] = [num(rows[0].time), num(rows[rows.length - 1].time)];
      if (first <= last) from = Math.floor(last / 1000) * 1000;
      else to = Math.floor(last / 1000) * 1000 + 1000;
      if (first === last) break;
    }
    return [...out.values()].sort((a, b) => b.time - a.time);
  }
}

/** One funding payment of BingX's income list: taken above zero, paid below. It says neither the rate nor the size. */
export function readFunding(f: any, coinOf: (symbol: string) => string | undefined): FundingPay | null {
  const coin = coinOf(f.symbol);
  return f.incomeType === 'FUNDING_FEE' && coin && num(f.income) !== 0 ? { coin, time: num(f.time), amount: num(f.income), rate: NaN, size: 0 } : null;
}

/** What a BingX key may do, by its number there. */
const MAY = { read: 2, futures: 3, withdraw: 5 };

/** Tries a key on BingX, then keeps it: it must read the account and be let trade perpetuals, and not withdraw. */
export async function bingxImport(network: Network, label: string, apiKey: string, secret: string, keep: Parameters<typeof keepKey>[0], env: Env): Promise<string | null> {
  const c: Creds = { k: apiKey.trim(), s: secret.trim() };
  if (!c.k || !c.s) return 'BingX needs the API key and its secret';
  const { rest } = HOSTS[network];
  const reach = new Reach('BingX', 'bingx', network === 'testnet', true);
  await reach.clock(`${rest}/openApi/swap/v2/server/time?timestamp=${Date.now()}`, (a) => num(a.data?.serverTime));
  const api = new Api(reach, env, () => Promise.resolve(c));
  const mode = await api.ask('mode');
  if (mode.error) return mode.error;
  const may = await api.ask('allowed');
  const ids = may.error ? null : ((may.result?.permissions ?? []) as unknown[]).map(Number);
  if (ids?.includes(MAY.withdraw)) return 'This API key may withdraw, which tradoor never needs: make one without it';
  if (ids?.length && !(ids.includes(MAY.read) && ids.includes(MAY.futures))) return WORDS['100004']!;
  // An order checked and never placed: a key that may only read is refused here, not on the first real one.
  const tried = await api.ask('test', { symbol: 'BTC-USDT', side: 'BUY', positionSide: yes(mode.result?.dualSidePosition) ? 'LONG' : 'BOTH', type: 'MARKET', quantity: '0.001' });
  if (tried.error && KEY_REFUSED.test(tried.error)) return tried.error;
  return keepKey(keep, 'bingx', network, label || 'BingX', c);
}
