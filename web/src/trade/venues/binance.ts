/**
 * Binance in the trade worker: its USDⓈ-M perpetuals here, its spot wallet
 * beside them in `binance-spot.ts` (one API key, an exchange apart). Orders
 * go over the futures WebSocket API, or over REST when the socket is not
 * there within 100 ms, never both; TP / SL and stops are Binance's algo
 * orders, on the same two. What happens to the account comes on its own
 * stream, opened with a listen key.
 *
 * Binance's order ids are longer than a number holds, so an order is always
 * named by its client id: tradoor's own, or the one Binance gave it.
 */
import { PARTNER } from '../partner';
import { isSpot, usdcPerp, type AccountRef, type FundingPay, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Position } from '../protocol';
import { HOSTS, isOpen, KEY_REFUSED, PING, refusal, signedParams, signedQuery, statusOf, TIF_IN, TIF_OUT, WORDS, type Params } from './binance-api';
import { BinanceSpot } from './binance-spot';
import { CexConn, CexHub, clientId, decimals, keepKey, pooled, px, qty, type Ask, type Creds, type Held, type Leg, type Market, type Ref, type Seen, type StopAsk, type Told, type ToldFill } from './cex';
import { isMarketId, num, TF_MS, type Candle, type Env } from './common';
import { Feed, Line, Reach } from './reach';

type Answer = { error: string | null; result: any };

/** Requests at once: Binance takes 300 orders in 10 s, one by one. */
const AT_ONCE = 10;

const filters = (s: any): Record<string, any> => Object.fromEntries((s.filters as any[]).map((f) => [f.filterType, f]));

function market(s: any, coin: string): Market | null {
  const f = filters(s);
  const tick = num(f.PRICE_FILTER?.tickSize);
  const step = num(f.LOT_SIZE?.stepSize);
  if (!(tick > 0) || !(step > 0)) return null;
  const szDecimals = decimals(step);
  return { coin, symbol: s.symbol, szDecimals, digits: szDecimals, pxDecimals: decimals(tick), tick, step, lot: 1, minQty: num(f.LOT_SIZE.minQty), minUsd: 5, maxLeverage: 1, band: 0 };
}

/** The perpetuals priced in USDT and in USDC, stocks and metals with the coins. */
export function readPerps(list: any[]): Market[] {
  return list.flatMap((s) => {
    if (!/^USD[TC]$/.test(s.quoteAsset) || s.status !== 'TRADING' || !/^(TRADIFI_)?PERPETUAL$/.test(s.contractType)) return [];
    const m = market(s, s.quoteAsset === 'USDC' ? usdcPerp(s.baseAsset) : s.baseAsset);
    const f = filters(s);
    if (!m) return [];
    // An account is told each coin's highest leverage; until then, what its margin comes to.
    return [{ ...m, minUsd: num(f.MIN_NOTIONAL?.notional) || 5, maxLeverage: Math.max(1, Math.round(100 / (num(s.requiredMarginPercent) || 5))), band: Math.max(0, num(f.PERCENT_PRICE?.multiplierUp) - 1) }];
  });
}

export function readSpots(list: any[]): Market[] {
  return list.flatMap((s) => {
    if (s.quoteAsset !== 'USDT' || s.status !== 'TRADING' || !s.isSpotTradingAllowed) return [];
    const m = market(s, `${s.baseAsset}/USDT`);
    const f = filters(s);
    const by = f.PERCENT_PRICE_BY_SIDE;
    if (!m) return [];
    return [{ ...m, minUsd: num((f.NOTIONAL ?? f.MIN_NOTIONAL)?.minNotional) || 5, band: by ? Math.max(0, Math.min(num(by.bidMultiplierUp) - 1, 1 - num(by.askMultiplierDown))) : 0 }];
  });
}

const LIST = '{"method":"LIST_SUBSCRIPTIONS","id":1}';
const ping = { every: 15_000, text: LIST, pong: (_: string, m: any) => m?.id === 1 && Array.isArray(m.result) };
export class BinanceHub extends CexHub {
  readonly hosts;
  protected readonly feeds: Feed[];

  constructor(network: Network, env: Env) {
    super('binance', network, env);
    const h = (this.hosts = HOSTS[network]);
    const ask = (on: boolean, params: string[]) => ({ method: on ? 'SUBSCRIBE' : 'UNSUBSCRIBE', params, id: 2 });
    this.feeds = [
      // Prices and books come on one socket, marks on another: Binance splits its streams so.
      new Feed({ open: () => this.reach.stream(`${h.streams}/public/ws`, 'binance-perp-book'), ping, ask, most: 100, always: true, hear: (m) => this.hear(m), link: (l) => (l === 'closed' && this.forget(false), this.setLink(l)), rtt: this.sayRtt }),
      new Feed({ open: () => this.reach.stream(`${h.streams}/market/ws`, 'binance-perp'), ping, ask, most: 100, hear: (m) => this.hear(m) }),
      // Spot's partial books do not name their pair: asked for combined, each comes under its stream's name.
      new Feed({ open: () => this.reach.stream(h.spotStreams, 'binance-spot'), ping, ask, most: 100, hello: { method: 'SET_PROPERTY', params: ['combined', true], id: 3 }, hear: (m) => this.hearSpot(m), link: (l) => l === 'closed' && this.forget(true) }),
    ];
  }

  protected setClock = () => this.reach.clock(`${this.hosts.rest}/fapi/v1/time`, (a) => num(a.serverTime));
  protected perps = async () => readPerps((await this.read(`${this.hosts.rest}/fapi/v1/exchangeInfo`)).symbols ?? []);
  // Whole, the list is 18 MB: every pair ever listed, and hundreds of permission names under each.
  protected spots = async () => readSpots((await this.read(`${this.hosts.spot}/api/v3/exchangeInfo?symbolStatus=TRADING&showPermissionSets=false`)).symbols ?? []);

  protected topics(m: Market, ladder: boolean): [number, string][] {
    const s = m.symbol.toLowerCase();
    const book = `${s}@depth${ladder ? 20 : 5}@100ms`;
    return this.bySymbol.get(m.symbol) === m ? [[0, book], [1, `${s}@markPrice@1s`]] : [[2, book]];
  }

  private levels(m: Market, bids: string[][], asks: string[][]) {
    this.quote(m, num(bids[0]?.[0]), num(asks[0]?.[0]));
    this.book(m, bids, asks, true);
  }

  hear(m: any) {
    const at = this.bySymbol.get(m?.s);
    if (!at) return;
    if (m.e === 'depthUpdate') this.levels(at, m.b ?? [], m.a ?? []);
    else if (m.e === 'markPriceUpdate') this.mark(at, num(m.p));
  }

  hearSpot(m: any) {
    const at = typeof m?.stream === 'string' ? this.spotBySymbol.get(m.stream.split('@')[0]!.toUpperCase()) : undefined;
    if (at && m.data?.bids) this.levels(at, m.data.bids, m.data.asks ?? []);
  }

  private api = (m: Market) => (this.bySymbol.get(m.symbol) === m ? `${this.hosts.rest}/fapi/v1` : `${this.hosts.spot}/api/v3`);

  protected async askBest(m: Market) {
    const t = await this.read(`${this.api(m)}/ticker/bookTicker?symbol=${encodeURIComponent(m.symbol)}`);
    return { bid: num(t.bidPrice), ask: num(t.askPrice) };
  }

  protected async askCandles(m: Market, tf: string, count: number): Promise<Candle[]> {
    if (!TF_MS[tf]) return [];
    const rows = (await this.read(`${this.api(m)}/klines?symbol=${encodeURIComponent(m.symbol)}&interval=${tf}&limit=${Math.min(count, 1000)}`)) as unknown[][];
    return rows.map((r) => ({ t: num(r[0]), o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), usd: num(r[7]) }));
  }
}

/** Every order request, by the socket's name for it and REST's. */
const REST_OF = {
  'order.place': ['POST', '/fapi/v1/order'],
  'order.modify': ['PUT', '/fapi/v1/order'],
  'order.cancel': ['DELETE', '/fapi/v1/order'],
  'algoOrder.place': ['POST', '/fapi/v1/algoOrder'],
  'algoOrder.cancel': ['DELETE', '/fapi/v1/algoOrder'],
} as const;

/** Why an order expired, by Binance's number for it. */
const EXPIRED: Record<string, string> = {
  '1': 'it would have traded with your own order',
  '2': 'what did not fill at once was cancelled',
  '3': 'it would have traded with your own order',
  '4': 'there was nothing left for it to reduce',
  '5': 'the account was liquidated',
  '6': 'its position is closed',
  '7': 'the market is being delisted',
  '9': 'the book had too little to fill it',
};

const KINDS: Record<string, string> = { STOP_MARKET: 'Stop Market', STOP: 'Stop Limit', TAKE_PROFIT_MARKET: 'Take Profit Market', TAKE_PROFIT: 'Take Profit Limit', TRAILING_STOP_MARKET: 'Trailing Stop' };

/** An order by what its stream and its list both say of it. */
interface Row {
  symbol: string;
  id: string;
  cid: string;
  side: string;
  position: string;
  type: string;
  tif: string;
  size: number;
  filled: number;
  price: number;
  reduce: boolean;
  status: string;
  made: number;
  at: number;
}

export class BinanceConn extends CexConn<BinanceHub> {
  protected override readonly fundingApart = true;
  private orders: Line;
  private user: Line;
  private spot: BinanceSpot;
  private keepAlive = 0;
  private listenKey = '';
  /** The coins ordered or filled since the page opened: Binance lists fills and past orders one coin at a time. */
  private touched = new Set<string>();
  private leveragesAsked = false;
  private weekRead = false;

  constructor(ref: AccountRef, hub: BinanceHub) {
    super(ref, hub);
    this.downEvery = 3;
    const { reach, hosts, env } = hub;
    this.orders = new Line({ name: 'Binance', open: () => reach.socket(hosts.orders, { env, line: 'orders' }), ping: PING, id: (m) => m.id ?? undefined, hear: () => {} });
    this.user = new Line({
      name: 'Binance',
      open: async () => {
        const r = await this.keyed('POST');
        if (r.error || !r.result?.listenKey) throw new Error(r.error ?? 'Binance gave no key for the account stream');
        this.listenKey = r.result.listenKey;
        return reach.socket(`${hosts.streams}/private/stream?streams=${this.listenKey}`, { env, key: this.listenKey });
      },
      ping,
      id: () => undefined,
      hear: (m) => this.hear(m.data ?? m),
      up: () => void this.snapshot(),
      down: (why, first) => {
        // Refused, the key is asked about once a minute; else the account is read until the stream is there.
        this.downEvery = KEY_REFUSED.test(why) ? 12 : 3;
        if (first) this.complain(why);
        void this.snapshot();
      },
    });
    this.spot = new BinanceSpot(hub, {
      creds: (quiet) => this.creds(quiet),
      tell: (list, asked) => this.tell(list, asked === undefined ? undefined : { of: (o) => o.coin.includes('/'), asked }),
      asked: () => this.asking(),
      forget: (id) => this.forget(id),
      renamed: (cid, to, id, filled) => this.renamed(cid, to, id, filled),
      own: (list, asked) => this.own(list, asked === undefined ? undefined : { asked }),
      filled: (list) => this.filled(list),
      usdOf: (asset, coin, at) => this.usdOf(asset, coin, at),
      known: () => ((this.spotKnown = true), this.changed()),
      unread: () => this.unread(),
      complain: (why) => this.complain(why),
      prefix: PARTNER.binanceSpot ? `x-${PARTNER.binanceSpot}` : '',
    });
  }

  /** Futures and spot each have a code of their own. */
  override childId(coin: string, market = false): string {
    const code = isSpot(coin) ? PARTNER.binanceSpot : PARTNER.binance;
    return clientId(code ? `x-${code}` : '', market);
  }

  protected begin() {
    this.orders.start();
    this.user.start();
    this.spot.start();
    // The account stream's key lasts an hour from when it is last asked about.
    this.keepAlive = setInterval(() => this.user.live && void this.keyed('PUT').catch(() => {}), 30 * 60_000) as unknown as number;
  }

  protected end() {
    clearInterval(this.keepAlive);
    this.orders.stop();
    this.user.stop();
    this.spot.stop();
  }

  protected streaming = () => this.user.live;

  // ---- requests ----

  /** The listen key asked for, or kept: the API key alone, no signature. */
  private async keyed(method: 'POST' | 'PUT'): Promise<Answer> {
    const c = await this.creds(true);
    return this.answer(await this.hub.reach.signed(this.hub.env, this.hub.hosts.rest, { method, path: '/fapi/v1/listenKey', headers: { 'X-MBX-APIKEY': c.k } }));
  }

  private answer(r: { json: any; status: number; refused: string | null }): Answer {
    if (r.refused) return { error: r.refused, result: null };
    return typeof r.json?.code === 'number' && r.json.code < 0 ? { error: refusal(r.json), result: null } : { error: null, result: r.json };
  }

  /** One signed request over REST. */
  private async rest(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params: Params = {}, quiet = method === 'GET'): Promise<Answer> {
    const c = await this.creds(quiet);
    const query = await signedQuery(c, params, this.hub.reach.now());
    return this.answer(await this.hub.reach.signed(this.hub.env, this.hub.hosts.rest, { method, path, query, headers: { 'X-MBX-APIKEY': c.k } }));
  }

  /** One order request: over the socket, or over REST when it is not there in time. */
  protected async order(op: keyof typeof REST_OF, params: Params): Promise<Answer> {
    if (!(await this.orders.soon())) {
      const [method, path] = REST_OF[op];
      return this.rest(method, path, params);
    }
    const id = clientId();
    const m = await this.orders.ask(id, { id, method: op, params: await signedParams(await this.creds(), params, this.hub.reach.now()) });
    if (m.lost) return { error: m.lost, result: null };
    return m.status === 200 ? { error: null, result: m.result } : { error: refusal(m.error), result: null };
  }

  // ---- the account ----

  /** The side an order acts on, where long and short are held apart. */
  private position = (buy: boolean, closing: boolean): Params => (this.hedge ? { positionSide: buy === closing ? 'SHORT' : 'LONG' } : {});

  protected async readAccount(quiet = true): Promise<boolean> {
    const asked = this.asking();
    const [a, p, set] = await Promise.all([this.rest('GET', '/fapi/v3/account', {}, quiet), this.rest('GET', '/fapi/v3/positionRisk', {}, quiet), this.rest('GET', '/fapi/v1/symbolConfig', {}, quiet)]);
    const known = this.readFigures(a, p, set, asked);
    this.listHoldings();
    this.readPaid();
    return known;
  }

  /** Every asset counts towards one margin; null until Binance has said. If not, its totals are of USDT alone. */
  private multi: boolean | null = null;

  private readFigures(a: Answer, p: Answer, set: Answer, asked: number): boolean {
    for (const s of set.error ? [] : (set.result as any[])) {
      const m = this.hub.bySymbol.get(s.symbol);
      if (m) this.setTo(m, num(s.leverage), s.marginType !== 'ISOLATED');
    }
    if (!p.error) this.hold((p.result as any[]).flatMap((x) => this.held(x)), { asked });
    if (!a.error) {
      const usdc = this.multi ? undefined : ((a.result.assets ?? []) as any[]).find((x) => x.asset === 'USDC');
      const more = (k: string) => (this.multi === false ? num(usdc?.[k]) : 0);
      this.balance(num(a.result.totalMarginBalance) + more('marginBalance'), num(a.result.totalInitialMargin) + more('initialMargin'), num(a.result.availableBalance), this.multi ? undefined : num(usdc?.availableBalance));
    }
    return !p.error && !a.error;
  }

  private held(x: any): [string, Held][] {
    const m = this.hub.bySymbol.get(x.symbol);
    const size = num(x.positionAmt);
    if (!m || !size) return [];
    const set = this.setUp.get(m.symbol);
    const isolated = num(x.isolatedMargin) > 0 || set?.cross === false;
    const value = Math.abs(num(x.notional)) || Math.abs(size) * num(x.markPrice);
    const at = num(x.positionInitialMargin) || num(x.initialMargin);
    const pnl = num(x.unRealizedProfit);
    const side = x.positionSide === 'SHORT' || (x.positionSide !== 'LONG' && size < 0) ? 'short' : 'long';
    return [[
      `${m.symbol}:${x.positionSide}`,
      { coin: m.coin, size, side, entry: num(x.entryPrice), value, pnl, roe: at > 0 ? pnl / at : 0, liquidation: num(x.liquidationPrice) || null, leverage: set?.leverage || (at > 0 ? Math.max(1, Math.round(value / at)) : 0), cross: !isolated, margin: isolated ? num(x.isolatedMargin) || at : at, funding: this.positions.get(`${m.symbol}:${x.positionSide}`)?.funding ?? 0, maint: num(x.maintMargin) / value || undefined },
    ]];
  }

  protected override spotWhole = () => this.spot.whole();

  protected async readAll(): Promise<boolean> {
    // Beside it, not after: a request here that is not answered is not to hold spot up as well.
    this.spot.read();
    const asked = this.asking();
    if (!this.leveragesAsked) void this.readLeverages();
    const get = (path: string) => this.rest('GET', path);
    const [mode, a, p, set, open, algos] = await Promise.all([get('/fapi/v1/accountConfig'), get('/fapi/v3/account'), get('/fapi/v3/positionRisk'), get('/fapi/v1/symbolConfig'), get('/fapi/v1/openOrders'), get('/fapi/v1/openAlgoOrders')]);
    const no = [a, p, open, algos].find((x) => x.error)?.error;
    if (no) this.complain(no);
    if (!mode.error) this.setHedge(!!mode.result.dualSidePosition), (this.multi = !!mode.result.multiAssetsMargin);
    const known = this.readFigures(a, p, set, asked);
    if (!open.error) this.tell((open.result as any[]).flatMap((o) => this.told(this.listed(o)) ?? []), { of: (o) => o.trigger === null && !o.coin.includes('/'), asked });
    if (!algos.error) this.tell((algos.result as any[]).flatMap((o) => this.toldAlgo(this.algoRow(o)) ?? []), { of: (o) => o.trigger !== null && !o.coin.includes('/'), asked });
    void this.readFills().then(() => this.readPaid());
    return known && !open.error && !algos.error;
  }

  /** The highest leverage of each coin, which Binance tells an account alone. */
  private async readLeverages() {
    this.leveragesAsked = true;
    const r = await this.rest('GET', '/fapi/v1/leverageBracket').catch(() => null);
    if (!r || r.error) return void (this.leveragesAsked = false);
    this.hub.levered(new Map((r.result as any[]).map((x) => [x.symbol, num(x.brackets?.[0]?.initialLeverage)])));
  }

  /** The latest fills, a coin at a time: those traded this past week, held or ordered now. */
  private async readFills() {
    if (!this.weekRead) {
      this.weekRead = true;
      const r = await this.rest('GET', '/fapi/v1/income', { incomeType: 'COMMISSION', startTime: Date.now() - 7 * 86_400_000, limit: 1000 });
      if (r.error) this.weekRead = false;
      else for (const x of (r.result as any[]).reverse()) if (this.touched.size < 20) this.touched.add(x.symbol);
    }
    const symbols = new Set([...this.touched, ...[...this.positions.values(), ...this.open.values()].flatMap((x) => (x.coin.includes('/') ? [] : (this.hub.byCoin.get(x.coin)?.symbol ?? [])))]);
    const lists = await pooled([...symbols].slice(0, 30), 5, (symbol) => this.rest('GET', '/fapi/v1/userTrades', { symbol, limit: 100 }));
    if (!this.weekRead || lists.some((r) => r.error)) this.unread();
    this.filled(lists.flatMap((r) => (r.error ? [] : (r.result as any[]).flatMap((f) => this.fill({ symbol: f.symbol, id: f.id, orderId: f.orderId, buy: f.side === 'BUY', price: f.price, size: f.qty, pnl: f.realizedPnl, fee: f.commission, feeAsset: f.commissionAsset, time: f.time, maker: f.maker, position: f.positionSide }) ?? []))).sort((x, y) => x.time - y.time));
  }

  private fill(f: { symbol: string; id: unknown; orderId: unknown; buy: boolean; price: unknown; size: unknown; pnl: unknown; fee: unknown; feeAsset: string; time: unknown; maker: boolean; position: string; reduce?: boolean; cid?: string }): ToldFill | null {
    const m = this.hub.bySymbol.get(f.symbol);
    if (!m) return null;
    const price = num(f.price);
    const closing = f.position === 'LONG' ? !f.buy : f.position === 'SHORT' ? f.buy : !!f.reduce || num(f.pnl) !== 0 || (this.hedge ? false : null);
    return { coin: m.coin, price, size: num(f.size), buy: f.buy, time: num(f.time), dir: this.dirOf(m.coin, f.buy, closing), pnl: num(f.pnl), fee: num(f.fee) * this.usdOf(f.feeAsset, m.coin, price), orderId: String(f.orderId), xid: `${m.symbol}:${f.id}`, crossed: !f.maker, ...(f.cid ? { cloid: f.cid } : {}) };
  }

  // ---- what the account stream says ----

  hear(m: any) {
    switch (m?.e) {
      case 'ORDER_TRADE_UPDATE':
        return this.heardOrder(m.o);
      case 'ALGO_UPDATE': {
        const o = m.o;
        const t = this.toldAlgo({ symbol: o.s, id: String(o.aid), cid: o.caid, side: o.S, position: o.ps, type: o.o, size: num(o.q), price: num(o.p), trigger: num(o.tp), whole: !!o.cp, reduce: !!o.R, status: o.X, at: num(m.T ?? m.E) || Date.now(), why: o.rm });
        return t ? this.tell([t]) : undefined;
      }
      case 'ACCOUNT_UPDATE':
        return this.heardPositions(m.a?.P ?? []);
      case 'ACCOUNT_CONFIG_UPDATE': {
        const at = this.hub.bySymbol.get(m.ac?.s);
        if (at) this.setTo(at, num(m.ac.l), this.setUp.get(at.symbol)?.cross ?? true);
        if (m.ai) this.multi = !!m.ai.j;
        return this.refresh();
      }
      case 'CONDITIONAL_ORDER_TRIGGER_REJECT':
        return this.hub.env.activity(this.ref.id, `${this.hub.bySymbol.get(m.or?.s)?.coin ?? m.or?.s} stop or TP / SL`)('refused', `Its trigger was reached and Binance did not place the order: ${m.or?.r ?? 'no reason given'}`, true);
      case 'MARGIN_CALL':
        return this.complain('Binance warns that the margin is running low: positions may be liquidated', 10 * 60_000);
      case 'listenKeyExpired':
        return this.user.restart();
    }
  }

  private heardOrder(o: any) {
    const row: Row = { symbol: o.s, id: String(o.i), cid: o.c, side: o.S, position: o.ps, type: o.o, tif: o.f, size: num(o.q), filled: num(o.z), price: num(o.p), reduce: !!o.R, status: o.X, made: 0, at: num(o.T) };
    this.touched.add(o.s);
    if (o.x === 'TRADE') {
      const f = this.fill({ symbol: o.s, id: o.t, orderId: o.i, buy: o.S === 'BUY', price: o.L, size: o.l, pnl: o.rp, fee: o.n, feeAsset: o.N ?? 'USDT', time: o.T, maker: !!o.m, position: o.ps, reduce: !!o.R, cid: o.c });
      if (f) this.filled([f]);
    }
    const t = this.told(row);
    if (t) this.tell([{ ...t, ...(row.status === 'EXPIRED' || row.status === 'EXPIRED_IN_MATCH' ? { why: EXPIRED[String(o.er)] ?? (o.f === 'GTX' ? 'post only, and it would have crossed the book' : 'it expired') } : {}) }]);
    if (row.status !== 'NEW') this.refresh();
  }

  /** A position's new size and entry come at once; its margin and liquidation price are read again. */
  private heardPositions(list: any[]) {
    this.hold(
      list.flatMap((x): [string, Held][] => {
        const m = this.hub.bySymbol.get(x.s);
        if (!m) return [];
        const key = `${m.symbol}:${x.ps}`;
        const was = this.positions.get(key);
        const size = num(x.pa);
        const entry = num(x.ep);
        const pnl = num(x.up);
        const lev = was?.leverage || this.setUp.get(m.symbol)?.leverage || 0;
        const value = Math.abs(size * entry + pnl);
        const margin = was && was.size ? (was.margin * Math.abs(size)) / Math.abs(was.size) : lev > 0 ? value / lev : 0;
        return [[key, { coin: m.coin, size, side: x.ps === 'SHORT' || (x.ps !== 'LONG' && size < 0) ? 'short' : 'long', entry, value, pnl, roe: margin > 0 ? pnl / margin : 0, liquidation: was?.liquidation ?? null, leverage: lev, cross: x.mt !== 'isolated', margin, funding: was?.funding ?? 0 }]];
      }),
    );
    this.refresh();
  }

  private listed = (o: any): Row => ({ symbol: o.symbol, id: String(o.orderId), cid: o.clientOrderId, side: o.side, position: o.positionSide, type: o.type, tif: o.timeInForce, size: num(o.origQty), filled: num(o.executedQty), price: num(o.price), reduce: !!o.reduceOnly, status: o.status, made: num(o.time), at: num(o.updateTime) });

  private closes = (o: { reduce: boolean; position: string; side: string }) => o.reduce || (o.position === 'LONG' && o.side === 'SELL') || (o.position === 'SHORT' && o.side === 'BUY');

  private told(o: Row): Told | null {
    const m = this.hub.bySymbol.get(o.symbol);
    if (!m) return null;
    const open = isOpen(o.status);
    const market = o.type === 'MARKET' || isMarketId(o.cid);
    return {
      id: o.id,
      open,
      order: { coin: m.coin, cloid: o.cid, buy: o.side === 'BUY', price: market ? 0 : o.price, size: Math.max(0, num((o.size - o.filled).toFixed(m.szDecimals))), origSize: o.size, kind: market ? 'Market' : 'Limit', trigger: null, triggerCondition: '', reduceOnly: this.closes(o), positionTpsl: false, tif: market ? null : (TIF_OUT[o.tif] ?? null), time: o.made || this.open.get(o.id)?.time || o.at, status: statusOf(o.status), statusTime: o.at },
    };
  }

  private algoRow = (o: any) => ({ symbol: o.symbol, id: String(o.algoId), cid: o.clientAlgoId, side: o.side, position: o.positionSide, type: o.orderType, size: num(o.quantity), price: num(o.price), trigger: num(o.triggerPrice), whole: !!o.closePosition, reduce: !!o.reduceOnly, status: o.algoStatus, at: num(o.updateTime) || num(o.createTime), why: undefined as string | undefined });

  private toldAlgo(o: ReturnType<BinanceConn['algoRow']>): Told | null {
    const m = this.hub.bySymbol.get(o.symbol);
    if (!m) return null;
    const buy = o.side === 'BUY';
    const rises = /^TAKE_PROFIT/.test(o.type) !== buy;
    const open = o.status === 'NEW';
    return {
      id: `t${o.id}`,
      open,
      order: { coin: m.coin, cloid: o.cid, buy, price: o.price, size: o.size, origSize: o.size, kind: KINDS[o.type] ?? 'Stop Market', trigger: o.trigger, triggerCondition: `${rises ? '≥' : '≤'} ${o.trigger}`, reduceOnly: o.whole || this.closes(o), positionTpsl: o.whole, tif: null, time: this.open.get(`t${o.id}`)?.time || o.at, status: /^(TRIGGER|FINISH)/.test(o.status) ? 'triggered' : statusOf(o.status), statusTime: o.at },
      ...(o.status === 'REJECTED' ? { why: o.why || 'it could not be placed when its trigger was reached' } : {}),
    };
  }

  // ---- orders ----

  protected override wrongMode = (no: string) => no === WORDS['-4061'];

  protected override entryExits(req: OrderRequest): string | null {
    return req.kind === 'market' ? null : 'Binance keeps a TP / SL on the position: place it from the position once the entry fills';
  }

  protected async send(asks: Ask[]): Promise<(string | null)[]> {
    if (isSpot(asks[0]!.m.coin)) return pooled(asks, AT_ONCE, (a) => this.spot.place(a));
    const no = await pooled(asks, AT_ONCE, async (a) => {
      this.touched.add(a.m.symbol);
      const r = await this.order('order.place', { symbol: a.m.symbol, side: a.buy ? 'BUY' : 'SELL', type: 'LIMIT', timeInForce: TIF_IN[a.tif], quantity: qty(a.m, a.size), price: px(a.m, a.price), newClientOrderId: a.id, newOrderRespType: 'RESULT', ...(a.reduceOnly && !this.hedge ? { reduceOnly: 'true' } : {}), ...this.position(a.buy, a.reduceOnly) });
      if (r.error || !(a.tp || a.sl)) return r.error;
      // Nothing filled, there is no position to guard, and why is told by the order itself.
      if (!num(r.result?.executedQty)) return null;
      const p = { coin: a.m.coin, size: a.buy ? a.size : -a.size } as Held;
      const not = await this.setExits(a.m, p, a.tp ?? null, a.sl ?? null, this.wholeLegs(p));
      return not && `The entry filled, its TP / SL did not go on. ${not}`;
    });
    if (!this.streaming()) void this.snapshot();
    return no;
  }

  /** Binance's name for a stop's kind. */
  private algo(params: Params): Promise<string | null> {
    return this.order('algoOrder.place', { algoType: 'CONDITIONAL', clientAlgoId: this.childId(''), ...params }).then((r) => r.error);
  }

  protected async sendStop(a: StopAsk): Promise<string | null> {
    this.touched.add(a.m.symbol);
    const no = await this.algo(this.stopOf(a.m, a.buy, `${a.tp ? 'TAKE_PROFIT' : 'STOP'}${a.limit ? '' : '_MARKET'}`, a.trigger, a.size, a.limit ? a.price : 0, a.reduceOnly, 'CONTRACT_PRICE'));
    void this.snapshot();
    return no;
  }

  private stopOf(m: Market, buy: boolean, type: string, trigger: number, size: number, price: number, reduce: boolean, by: string): Params {
    return { symbol: m.symbol, side: buy ? 'BUY' : 'SELL', type, triggerPrice: px(m, trigger), workingType: by, quantity: qty(m, size), ...(price > 0 ? { price: px(m, price), timeInForce: 'GTC' } : {}), ...(reduce && !this.hedge ? { reduceOnly: 'true' } : {}), ...this.position(buy, reduce) };
  }

  private nameOf = (r: Ref): string | null => r.cid ?? (r.id ? (r.order?.cloid ?? this.cids.get(r.id) ?? null) : null);

  protected async amend(r: Ref, price: number, size: number, buy: boolean): Promise<string | null> {
    if (isSpot(r.m.coin)) return this.spot.amend(r, price, size, buy);
    const name = this.nameOf(r);
    if (!name) return WORDS['-2013']!;
    const a = await this.order('order.modify', { symbol: r.m.symbol, side: buy ? 'BUY' : 'SELL', origClientOrderId: name, quantity: qty(r.m, size), price: px(r.m, price) });
    if (!a.error && /^(CANCELED|EXPIRED)/.test(a.result?.status ?? '')) return 'Binance cancelled the order as it moved: post only, and it would have crossed the book';
    // The same price again is no change, and no fault.
    return a.error && /\(-5027\)/.test(a.error) ? null : a.error;
  }

  protected drop(refs: Ref[]): Promise<(string | null)[]> {
    if (isSpot(refs[0]!.m.coin)) return pooled(refs, AT_ONCE, (r) => this.spot.cancel(r));
    return pooled(refs, AT_ONCE, async (r) => {
      const name = this.nameOf(r);
      if (!name) return WORDS['-2013']!;
      if (r.order && r.order.trigger !== null) return (await this.order('algoOrder.cancel', { clientAlgoId: name })).error;
      return (await this.order('order.cancel', { symbol: r.m.symbol, origClientOrderId: name })).error;
    }).finally(() => !this.streaming() && void this.snapshot());
  }

  /** The type Binance knows a listed stop by. */
  private typeOf = (o: OpenOrder) => Object.keys(KINDS).find((k) => KINDS[k] === o.kind) ?? 'STOP_MARKET';

  /** Binance changes no algo order: another goes in its place. A stop that guards a position is there before the old one goes. */
  protected async moveTrigger(r: Ref & { order: OpenOrder }, trigger: number): Promise<string | null> {
    const { m, order: o } = r;
    if (o.kind === KINDS.TRAILING_STOP_MARKET) return 'A trailing stop follows the price by itself: tradoor does not move it';
    if (o.positionTpsl) return this.whole(m, o.buy, /^Take/.test(o.kind), trigger, { id: r.id!, order: o });
    const at = (t: number) => this.algo(this.stopOf(m, o.buy, this.typeOf(o), t, o.size, o.price > 0 ? o.price + (t - o.trigger!) : 0, o.reduceOnly, o.reduceOnly ? 'MARK_PRICE' : 'CONTRACT_PRICE'));
    const off = async () => (await this.drop([r]))[0]!;
    if (o.reduceOnly) {
      const no = await at(trigger);
      return no ?? (await off());
    }
    // An entry's never stands twice: both could fill.
    return this.swap(off, () => at(trigger), () => at(o.trigger!));
  }

  /** The TP or SL of all of a position: at its mark price, at the market, whatever its size is by then. */
  private async whole(m: Market, buy: boolean, tp: boolean, at: number, old?: Leg): Promise<string | null> {
    const on = (t: number) => this.algo({ symbol: m.symbol, side: buy ? 'BUY' : 'SELL', type: tp ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET', triggerPrice: px(m, t), workingType: 'MARK_PRICE', closePosition: 'true', ...this.position(buy, true) });
    const off = async () => (await this.drop([{ m, id: old!.id, cid: null, order: old!.order }]))[0]!;
    const no = await on(at);
    // Binance keeps one: refused for the one there, that one gives way.
    if (no === WORDS['-4130'] && old) return this.swap(off, () => on(at), () => on(old.order.trigger!));
    if (!no && old) await off();
    return no;
  }

  protected async setExits(m: Market, p: Position, tp: number | null, sl: number | null, there: { tp?: Leg; sl?: Leg }): Promise<string | null> {
    const no: string[] = [];
    for (const [isTp, at] of [[false, sl], [true, tp]] as const) {
      const not = at === null ? null : await this.whole(m, p.size < 0, isTp, at, isTp ? there.tp : there.sl);
      if (not) no.push(`${isTp ? 'Take profit' : 'Stop'}: ${not}`);
    }
    return no.length ? no.join('. ') : null;
  }

  protected addExit(m: Market, p: Held, tp: boolean, at: number, size: number): Promise<string | null> {
    return this.algo(this.stopOf(m, p.size < 0, tp ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET', at, size, 0, true, 'MARK_PRICE'));
  }

  protected async setLeverage(m: Market, leverage: number, cross: boolean): Promise<string | null> {
    if (this.setUp.get(m.symbol)?.cross !== cross) {
      const r = await this.rest('POST', '/fapi/v1/marginType', { symbol: m.symbol, marginType: cross ? 'CROSSED' : 'ISOLATED' });
      // -4046: it is that already.
      if (r.error && !/\(-4046\)/.test(r.error)) return r.error;
    }
    return (await this.rest('POST', '/fapi/v1/leverage', { symbol: m.symbol, leverage })).error;
  }

  protected async addMargin(m: Market, p: Held, usd: number): Promise<string | null> {
    return (await this.rest('POST', '/fapi/v1/positionMargin', { symbol: m.symbol, amount: usd.toFixed(2), type: 1, ...(this.hedge ? { positionSide: p.side === 'short' ? 'SHORT' : 'LONG' } : {}) })).error;
  }

  // ---- what is over ----

  protected async lookUp(m: Market, cid: string): Promise<Seen | null | string> {
    if (isSpot(m.coin)) return this.spot.lookUp(m, cid);
    const r = await this.rest('GET', '/fapi/v1/order', { symbol: m.symbol, origClientOrderId: cid });
    if (r.error) return r.error;
    const t = this.told(this.listed(r.result));
    return t && { ...t, avg: num(r.result.avgPrice) };
  }

  protected async past(): Promise<PastOrder[]> {
    const [lists, spot] = await Promise.all([pooled([...this.touched].slice(0, 20), 5, (symbol) => this.rest('GET', '/fapi/v1/allOrders', { symbol, limit: 100 })), this.spot.past()]);
    const told = lists.flatMap((r) => (r.error ? [] : (r.result as any[]).flatMap((o) => this.told(this.listed(o)) ?? [])));
    return [...told, ...spot].filter((t) => !t.open).map((t) => ({ ...t.order, oid: this.idOf(t.id) }));
  }

  async fundingHistory(since: number): Promise<FundingPay[]> {
    const out: FundingPay[] = [];
    // The oldest first, a thousand at a time.
    for (let from = since, page = 0; page < 10; page++) {
      const r = await this.rest('GET', '/fapi/v1/income', { incomeType: 'FUNDING_FEE', startTime: from, limit: 1000 });
      if (r.error) throw new Error(r.error);
      const rows = r.result as any[];
      out.push(...rows.flatMap((f) => readFunding(f, (s) => this.hub.bySymbol.get(s)?.coin) ?? []));
      if (rows.length < 1000) break;
      from = num(rows[rows.length - 1].time) + 1;
    }
    return out.reverse();
  }
}

/** One funding payment of Binance's income list: taken above zero, paid below. It says neither the rate nor the size. */
export function readFunding(f: any, coinOf: (symbol: string) => string | undefined): FundingPay | null {
  const coin = coinOf(f.symbol);
  return f.incomeType === 'FUNDING_FEE' && coin && num(f.income) !== 0 ? { coin, time: num(f.time), amount: num(f.income), rate: NaN, size: 0 } : null;
}

/** Tries a key on Binance, then keeps it: it must read the account and be let trade futures. */
export async function binanceImport(network: Network, label: string, apiKey: string, secret: string, keep: Parameters<typeof keepKey>[0], env: Env): Promise<string | null> {
  const c: Creds = { k: apiKey.trim(), s: secret.trim() };
  if (!c.k || !c.s) return 'Binance needs the API key and its secret';
  const host = HOSTS[network].rest;
  const reach = new Reach('Binance', 'binance', network === 'testnet');
  await reach.clock(`${host}/fapi/v1/time`, (a) => num(a.serverTime));
  const ask = async (method: 'GET' | 'POST', path: string, params: Params) => {
    const r = await reach.signed(env, host, { method, path, query: await signedQuery(c, params, reach.now()), headers: { 'X-MBX-APIKEY': c.k } });
    return r.refused ? { error: r.refused, json: null } : { error: r.json?.code < 0 ? refusal(r.json) : null, json: r.json };
  };
  let set;
  try {
    set = await ask('GET', '/fapi/v1/accountConfig', {});
  } catch {
    return 'This is not a key Binance signs with: paste its secret, or the private key of the pair you made, whole';
  }
  if (set.error) return set.error;
  if (set.json.canTrade === false) return 'Binance does not let this account trade futures now: open Futures on Binance first';
  // An order checked and never placed: a key that may only read is refused here, not on the first real one.
  const tried = await ask('POST', '/fapi/v1/order/test', { symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.002', ...(set.json.dualSidePosition ? { positionSide: 'LONG' } : {}) });
  if (tried.error && KEY_REFUSED.test(tried.error)) return 'This API key may only read: turn Futures on for it on Binance. Binance lets a key trade only when it is bound to IP addresses, or when it is a key pair you made yourself';
  return keepKey(keep, 'binance', network, label || 'Binance', c);
}
