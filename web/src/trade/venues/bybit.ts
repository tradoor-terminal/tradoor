/**
 * Bybit in the trade worker, over its v5 API: a unified account's
 * perpetuals and its spot, one wallet under both. Orders go over Bybit's
 * trade socket, or over REST when the socket is not there within 100 ms,
 * never both. Either way Bybit only says it took the request: what became of
 * the order comes on the account's own stream, a late refusal among it.
 */
import { PARTNER } from '../partner';
import { isSpot, isUsdc, kindOf, spotPair, usdcPerp, type AccountRef, type FundingPay, type Network, type OpenOrder, type PastOrder, type Tif } from '../protocol';
import { chunks, CexConn, CexHub, clientId, decimals, keepKey, pooled, px, qty, type Ask, type Creds, type Held, type Leg, type Market, type Ref, type Seen, type StopAsk, type Told, type ToldFill } from './cex';
import { isMarketId, num, ownFault, type Candle, type Env } from './common';
import { Feed, Line, loggedIn, Reach } from './reach';
import { hmac256hex, type Carried } from './rest';

const HOSTS: Record<Network, { rest: string; ws: string }> = {
  mainnet: { rest: 'https://api.bybit.com', ws: 'wss://stream.bybit.com' },
  testnet: { rest: 'https://api-testnet.bybit.com', ws: 'wss://stream-testnet.bybit.com' },
};

type Params = Record<string, string | number | boolean | undefined>;
type Answer = { error: string | null; result: any; /** A batch's own answer for each of its orders. */ each?: { code: number; msg: string }[] };

/** Its `10005` of an order priced in USDC: a key is given those apart. */
const NO_USDC = 'This API key may not trade what is priced in USDC: give it USDC contracts too, on Bybit';
/** Bybit's refusals in words. */
const WORDS: Record<string, string> = {
  '10000': ownFault('Bybit'),
  '10002': "This device's clock is off: set it to update by itself, then try again",
  '10003': 'Bybit does not know this API key',
  '10004': 'Wrong secret for this API key',
  '10005': 'This API key may not do this: give it Orders and Positions, read and write, on Bybit',
  '10006': 'Too many requests at once for Bybit: wait a moment',
  '10009': 'Bybit does not serve this network',
  '10010': 'This API key is bound to another IP address: on Bybit, take its IP addresses off',
  '10016': ownFault('Bybit'),
  '10018': 'Too many requests from this network for Bybit: wait a moment',
  '10024': 'Bybit does not offer this where the account is',
  '10028': 'Bybit takes this from a unified trading account alone',
  '33004': 'This API key has expired: make a new one on Bybit',
  '110001': 'Bybit has no such order open: it filled, or was cancelled',
  '110003': "The price is outside what Bybit takes now",
  '110004': 'Not enough free in your Bybit account',
  '110007': 'Not enough free in your Bybit account',
  '110008': 'Bybit has no such order open: it filled, or was cancelled',
  '110009': 'Too many stops open on this account',
  '110010': 'Bybit has no such order open: it was cancelled',
  '110012': 'Not enough free in your Bybit account',
  '110013': 'Bybit does not allow this leverage here',
  '110017': 'Reduce only, and there is nothing for it to reduce',
  '110020': 'Too many open orders on this account',
  '110023': 'Bybit takes only orders that reduce on this market now',
  '110044': 'Not enough margin free in your Bybit account',
  '110045': 'Not enough free in your Bybit account',
  '110052': 'Not enough free in your Bybit account',
  '110079': 'Bybit is still working on this order: try again in a moment',
  '110090': 'Larger than Bybit allows at this leverage: lower the leverage or the size',
  '110092': 'The price is already past this trigger: it would fire at once',
  '110093': 'The price is already past this trigger: it would fire at once',
  '110094': "Below Bybit's smallest order",
  '110120': "The price is past what Bybit takes from the market's own now",
  '110121': "The price is past what Bybit takes from the market's own now",
  '110123': 'Bybit wants its terms for this market accepted first: do that on Bybit',
  '110125': 'Bybit wants its terms for this market accepted first: do that on Bybit',
  '110132': 'Bybit does not offer this where the account is',
  '170131': 'Not enough free in your Bybit account',
  '170139': 'Bybit has no such order open: it filled',
  '170140': "Below Bybit's smallest order",
  '170142': 'Bybit has no such order open: it was cancelled',
  '170143': 'Bybit has no such order open: it filled, or was cancelled',
  '170190': 'Bybit has no such order open: it was cancelled',
  '170193': "The price is above what Bybit takes for a buy now",
  '170194': "The price is below what Bybit takes for a sell now",
  '170213': 'Bybit has no such order open: it filled, or was cancelled',
  '170218': 'Post only, and it would have crossed the book',
};
const refusal = (code: unknown, msg: unknown): string => WORDS[String(code)] ?? (msg ? `${msg} (${code})` : `Bybit refused it (${code})`);
/** The key itself refused: asking again changes nothing. */
const KEY_REFUSED = /does not know this API key|Wrong secret|has expired|bound to another IP/;
const NO_CHANGE = new Set([34040, 110025, 110026, 110043]);
const BUSY = 10006;

/** Bybit's signature: the time, the key, how long it holds, then the query or the body as sent. */
export async function signedHeaders(c: Creds, at: number, payload: string): Promise<Record<string, string>> {
  return { 'X-BAPI-API-KEY': c.k, 'X-BAPI-TIMESTAMP': String(at), 'X-BAPI-RECV-WINDOW': '5000', 'X-BAPI-SIGN': await hmac256hex(c.s, `${at}${c.k}5000${payload}`) };
}
/** Its sockets' login. */
export const login = async (c: Creds, now: number) => ({ op: 'auth', args: [c.k, now + 10_000, await hmac256hex(c.s, `GET/realtime${now + 10_000}`)] });

const queryOf = (p: Params) => Object.entries(p).filter((e) => e[1] !== undefined && e[1] !== '').map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&');

export function readMarkets(list: any[], spot: boolean): Market[] {
  return list.flatMap((s) => {
    const usdc = !spot && s.quoteCoin === 'USDC';
    if ((s.quoteCoin !== 'USDT' && !usdc) || s.status !== 'Trading' || (!spot && s.contractType !== 'LinearPerpetual')) return [];
    const lot = s.lotSizeFilter;
    const tick = num(s.priceFilter?.tickSize);
    const step = num(spot ? lot.basePrecision : lot.qtyStep);
    if (!(tick > 0) || !(step > 0)) return [];
    const szDecimals = decimals(step);
    return [{ coin: spot ? spotPair(s.baseCoin) : usdc ? usdcPerp(s.baseCoin) : s.baseCoin, symbol: s.symbol, szDecimals, digits: szDecimals, pxDecimals: decimals(tick), tick, step, lot: 1, minQty: num(lot.minOrderQty), minUsd: num(spot ? lot.minOrderAmt : lot.minNotionalValue) || 5, maxLeverage: spot ? 1 : num(s.leverageFilter?.maxLeverage) || 1, band: num(s.riskParameters?.priceLimitRatioX) }];
  });
}

const INTERVAL: Record<string, string> = { '1m': '1', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '4h': '240', '1d': 'D' };
/** Bybit closes a socket that says nothing for a while: asked every 15 s. */
const ping = { every: 15_000, text: '{"op":"ping"}', pong: (_: string, m: any) => m?.op === 'pong' || m?.ret_msg === 'pong' };

export class BybitHub extends CexHub {
  readonly hosts;
  protected readonly feeds: Feed[];

  constructor(network: Network, env: Env) {
    super('bybit', network, env);
    const h = (this.hosts = HOSTS[network]);
    const ask = (on: boolean, args: string[]) => ({ op: on ? 'subscribe' : 'unsubscribe', args });
    // Ten topics a request: what Bybit takes for spot.
    this.feeds = [
      new Feed({ open: () => this.reach.stream(`${h.ws}/v5/public/linear`, 'bybit-perp'), ping, ask, most: 10, always: true, hear: (m) => this.hear(m, false), link: (l) => (l === 'closed' && this.forget(false), this.setLink(l)), rtt: this.sayRtt }),
      new Feed({ open: () => this.reach.stream(`${h.ws}/v5/public/spot`, 'bybit-spot'), ping, ask, most: 10, hear: (m) => this.hear(m, true), link: (l) => l === 'closed' && this.forget(true) }),
    ];
  }

  private async rows(path: string): Promise<any[]> {
    const r = await this.read(`${this.hosts.rest}${path}`);
    if (r.retCode !== 0) throw new Error(refusal(r.retCode, r.retMsg));
    return r.result?.list ?? [];
  }

  protected setClock = () => this.reach.clock(`${this.hosts.rest}/v5/market/tickers?category=linear&symbol=BTCUSDT`, (a) => num(a.time));
  protected perps = async () => readMarkets(await this.rows('/v5/market/instruments-info?category=linear&limit=1000'), false);
  protected spots = async () => readMarkets(await this.rows('/v5/market/instruments-info?category=spot'), true);

  private isSpot = (m: Market) => isSpot(m.coin);

  /** A perpetual's ticker has its best prices and its mark; spot's has neither, so its best prices are its book's top. */
  protected topics(m: Market, ladder: boolean): [number, string][] {
    if (this.isSpot(m)) return [[1, `orderbook.${ladder ? 50 : 1}.${m.symbol}`]];
    return [[0, `tickers.${m.symbol}`], ...(ladder ? [[0, `orderbook.50.${m.symbol}`] as [number, string]] : [])];
  }

  hear(m: any, spot: boolean) {
    if (typeof m?.topic !== 'string') return;
    const [what, ...rest] = m.topic.split('.');
    const at = (spot ? this.spotBySymbol : this.bySymbol).get(rest[rest.length - 1]!);
    const d = m.data;
    if (!at || !d) return;
    if (what === 'tickers') {
      // After the first, only what changed.
      if (d.bid1Price || d.ask1Price) this.quote(at, num(d.bid1Price), num(d.ask1Price));
      this.mark(at, num(d.markPrice));
      return;
    }
    if (what !== 'orderbook') return;
    if (rest[0] === '1') return this.quote(at, num(d.b?.[0]?.[0]), num(d.a?.[0]?.[0]));
    this.book(at, d.b ?? [], d.a ?? [], m.type === 'snapshot');
    if (spot) this.quoteBook(at);
  }

  private of = (m: Market) => `category=${this.isSpot(m) ? 'spot' : 'linear'}&symbol=${encodeURIComponent(m.symbol)}`;

  protected async askBest(m: Market) {
    const t = (await this.rows(`/v5/market/tickers?${this.of(m)}`))[0];
    return { bid: num(t?.bid1Price), ask: num(t?.ask1Price) };
  }

  protected async askCandles(m: Market, tf: string, count: number): Promise<Candle[]> {
    if (!INTERVAL[tf]) return [];
    const rows = (await this.rows(`/v5/market/kline?${this.of(m)}&interval=${INTERVAL[tf]}&limit=${Math.min(count, 1000)}`)) as string[][];
    return rows.map((r) => ({ t: num(r[0]), o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), usd: num(r[6]) }));
  }
}

const TIF_IN: Record<Tif, string> = { Gtc: 'GTC', Alo: 'PostOnly', Ioc: 'IOC' };
const TIF_OUT: Record<string, string> = { GTC: 'Gtc', PostOnly: 'Alo', IOC: 'Ioc', FOK: 'Ioc' };
const OPEN = new Set(['Created', 'New', 'PartiallyFilled', 'Untriggered']);
const STATUS: Record<string, string> = { Filled: 'filled', Rejected: 'rejected', Deactivated: 'canceled', Cancelled: 'canceled', PartiallyFilledCanceled: 'canceled' };

/** Why Bybit ended an order, where nobody asked it to. */
const WHY: Record<string, string> = {
  EC_PostOnlyWillTakeLiquidity: 'post only, and it would have crossed the book',
  EC_NoImmediateQtyToFill: 'the book had too little to fill it',
  EC_NoEnoughQtyToFill: 'the book had too little to fill it',
  EC_CancelForNoFullFill: 'the book had too little to fill it',
  EC_BySelfMatch: 'it would have traded with your own order',
  EC_ReachRiskPriceLimit: 'its price was past what Bybit takes now',
  EC_ReachMarketPriceLimit: 'its price was past what Bybit takes now',
  EC_InvalidSymbolStatus: 'Bybit does not trade this market now',
  CancelByReduceOnly: 'there was nothing left for it to reduce',
  CancelByPrepareLiq: 'to free margin, the account near liquidation',
  CancelAllBeforeLiq: 'to free margin, the account near liquidation',
  CancelByPrepareAdl: 'the position was reduced by the exchange (ADL)',
  CancelAllBeforeAdl: 'the position was reduced by the exchange (ADL)',
  CancelBySettle: 'the market is being delisted',
  CancelByDelivery: 'the market is being delisted',
  CancelBySmp: 'it would have traded with your own order',
  CancelByCannotAffordOrderCost: 'not enough free for it any more',
  CancelByAdmin: 'Bybit took it off itself',
};
/** Ends a person asked for, or that go with something else they see. */
const QUIET = /^(CancelByUser|CancelByTpSlTsClear|CancelByOCO|CancelByDCP)/;

export class BybitConn extends CexConn<BybitHub> {
  protected override readonly fundingApart = true;
  private orders: Line;
  private user: Line;
  /** Bybit sets cross or isolated for the whole account. */
  private isolated = false;
  /** The key's last day was read. */
  private dated = false;
  /** A spot stop's kind there: it is cancelled by it. */
  private filters = new Map<string, string>();

  constructor(ref: AccountRef, hub: BybitHub) {
    super(ref, hub);
    const { reach, hosts, env } = hub;
    const open = async (path: string, line: string, ok: (m: any) => string | null | undefined) => {
      const ws = await reach.socket(`${hosts.ws}${path}`, { env, line }, !!ref.bound);
      try {
        return await loggedIn(ws, 'Bybit', await login(await this.creds(true), reach.now()), ok);
      } catch (e) {
        ws.close();
        throw e;
      }
    };
    this.orders = new Line({
      name: 'Bybit',
      open: () => open('/v5/trade', 'orders', (m) => (m.op !== 'auth' ? undefined : m.retCode === 0 ? null : refusal(m.retCode, m.retMsg))),
      ping,
      id: (m) => m.reqId || undefined,
      hear: () => {},
    });
    this.user = new Line({
      name: 'Bybit',
      open: () => open('/v5/private', '', (m) => (m.op !== 'auth' ? undefined : m.success ? null : /key.*(invalid|expired)|invalid.*key/i.test(m.ret_msg) ? WORDS['10003']! : (m.ret_msg ?? 'Bybit refused the login'))),
      ping,
      id: () => undefined,
      hear: (m) => this.hear(m),
      up: () => {
        this.downEvery = 1;
        this.upAt = Date.now();
        this.user.tell({ op: 'subscribe', args: ['order', 'execution', 'position', 'wallet'] });
        void this.snapshot();
      },
      down: (why, first) => {
        this.downEvery = KEY_REFUSED.test(why) ? 12 : 1;
        if (first) this.complain(why);
        void this.snapshot();
      },
    });
  }

  protected begin() {
    this.orders.start();
    this.user.start();
  }
  protected end() {
    this.orders.stop();
    this.user.stop();
  }
  protected streaming = () => this.user.live;

  // ---- requests ----

  private async rest(method: 'GET' | 'POST', path: string, params: unknown = {}, quiet = method === 'GET'): Promise<Answer> {
    const c = await this.creds(quiet);
    const query = method === 'GET' ? queryOf(params as Params) : '';
    const body = method === 'POST' ? JSON.stringify(params) : '';
    const headers = await signedHeaders(c, this.hub.reach.now(), query || body);
    return this.answer(await this.hub.reach.signed(this.hub.env, this.hub.hosts.rest, { method, path, query, body, headers, ...(PARTNER.bybit && method === 'POST' ? { partner: { 'X-Referer': PARTNER.bybit } } : {}) }, !!this.ref.bound));
  }

  private answer(r: Carried): Answer {
    // To a key it does not know, it may answer with no words at all.
    if (r.status === 401 && !r.json) return { error: WORDS['10003']!, result: null };
    return r.refused ? { error: r.refused, result: null } : this.read(r.json, r.json.result);
  }

  private read(m: any, result: any): Answer {
    const code = num(m.retCode);
    return { error: code === 0 || NO_CHANGE.has(code) ? null : refusal(code, m.retMsg), result, each: m.retExtInfo?.list };
  }

  /** One order request: over the trade socket, or over REST when it is not there in time. */
  private async order(op: 'create' | 'amend' | 'cancel' | 'create-batch' | 'cancel-batch', params: unknown): Promise<Answer> {
    if (!(await this.orders.soon())) return this.rest('POST', `/v5/order/${op}`, params);
    const reqId = clientId();
    const m = await this.orders.ask(reqId, { reqId, header: { 'X-BAPI-TIMESTAMP': String(this.hub.reach.now()), 'X-BAPI-RECV-WINDOW': '5000', ...(PARTNER.bybit ? { Referer: PARTNER.bybit } : {}) }, op: `order.${op}`, args: [params] });
    return m.lost ? { error: m.lost, result: null } : this.read(m, m.data);
  }

  private turn = 0;
  /** Many of one request: ten orders a second is what Bybit takes, each of them counted. Any it had no room for goes once more. */
  private async many(op: 'create' | 'cancel', rows: { m: Market; row: Params }[]): Promise<(string | null)[]> {
    if (rows.length === 1) {
      const { m, row } = rows[0]!;
      return [(await this.order(op, { category: isSpot(m.coin) ? 'spot' : 'linear', ...row })).error];
    }
    const category = isSpot(rows[0]!.m.coin) ? 'spot' : 'linear';
    const out: (string | null)[] = [];
    for (const part of chunks(rows, 10)) {
      let left = part.map((_, i) => i);
      const no = new Array<string | null>(part.length).fill(null);
      for (let pass = 0; pass < 2 && left.length; pass++) {
        const wait = this.turn - Date.now();
        this.turn = Math.max(Date.now(), this.turn) + 1050;
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const r = await this.order(`${op}-batch`, { category, request: left.map((i) => part[i]!.row) });
        const busy: number[] = [];
        left.forEach((i, n) => {
          const e = r.each?.[n];
          no[i] = r.error ?? (e && e.code !== 0 && !NO_CHANGE.has(e.code) ? refusal(e.code, e.msg) : null);
          if (e?.code === BUSY) busy.push(i);
        });
        left = busy;
      }
      out.push(...no);
    }
    return out;
  }

  // ---- the account ----

  /** Every page of a list, 50 at a time. */
  private async pages(path: string, params: Params, most = 10): Promise<{ error: string | null; list: any[] }> {
    const list: any[] = [];
    let cursor = '';
    for (let i = 0; i < most; i++) {
      const r = await this.rest('GET', path, { ...params, limit: 50, ...(cursor ? { cursor: decodeURIComponent(cursor) } : {}) });
      if (r.error) return { error: r.error, list };
      list.push(...(r.result?.list ?? []));
      cursor = r.result?.nextPageCursor ?? '';
      if (!cursor || !r.result.list?.length) break;
    }
    return { error: null, list };
  }

  protected async readAccount(quiet = true): Promise<boolean> {
    const no = await this.readFigures(quiet);
    this.readPaid();
    return !no;
  }

  /** Bybit keeps a position mode for each of its dollars: `hedge` is USDT's, this one USDC's. */
  private usdcHedge = false;
  /** The wallet holds margin for a position or an order priced in USDC. */
  private usdcAtWork = false;
  private usesUsdc = () => this.usdcAtWork || [...this.positions.values(), ...this.open.values()].some((x) => isUsdc(x.coin));

  /** Bybit lists the positions of one dollar at a time: USDC's in every whole read (`all`), and between where there are any. */
  private async readFigures(quiet = true, all = false): Promise<string | null> {
    const asked = this.asking();
    const list = (settleCoin: string) => this.rest('GET', '/v5/position/list', { category: 'linear', settleCoin, limit: 200 }, quiet);
    const [w, p, u] = await Promise.all([this.rest('GET', '/v5/account/wallet-balance', { accountType: 'UNIFIED' }, quiet), list('USDT'), all || this.usesUsdc() ? list('USDC') : null]);
    if (!p.error) {
      const usdt = p.result.list as any[];
      const usdc = u && !u.error ? (u.result.list as any[]) : null;
      const twoWay = (rows: any[]) => rows.some((x) => x.positionIdx > 0);
      if (usdt.length) this.setHedge(twoWay(usdt));
      if (usdc?.length) this.usdcHedge = twoWay(usdc);
      // Not read, those priced in USDC stay as they are.
      this.hold([...[...usdt, ...(usdc ?? [])].flatMap((x) => this.held(x)), ...(usdc ? [] : [...this.positions].filter(([, x]) => isUsdc(x.coin)))], { asked });
    }
    if (!w.error && w.result.list?.[0]) this.wallet(w.result.list[0], { asked });
    // A key may be let nothing there: that matters where the wallet says there is something.
    if (u) this.usdcUnread = !!u.error && this.usdcAtWork;
    return p.error ?? w.error;
  }

  private wallet(w: any, whole?: { asked: number }) {
    if (whole && this.newer('wallet', whole.asked)) return;
    const coins = (w.coin ?? []) as any[];
    const sum = (k: string) => coins.reduce((s, c) => s + num(c[k]), 0);
    // With isolated margin Bybit leaves the account's own figure empty: what is free is the wallet's, coin by coin.
    const [usdt, usdc] = ['USDT', 'USDC'].map((coin) => coins.find((c) => c.coin === coin));
    const free = (c: any) => num(c?.walletBalance) - num(c?.totalPositionIM) - num(c?.totalOrderIM) - num(c?.locked) - num(c?.bonus);
    if (whole || usdc) this.usdcAtWork = num(usdc?.totalPositionIM) + num(usdc?.totalOrderIM) > 0;
    if (whole || w.totalAvailableBalance || usdt) this.balance(num(w.totalEquity), num(w.totalInitialMargin) || sum('totalPositionIM') + sum('totalOrderIM'), w.totalAvailableBalance ? num(w.totalAvailableBalance) : free(usdt), w.totalAvailableBalance ? undefined : usdc ? free(usdc) : (this.state.usdcFree ?? 0));
    this.own(coins.map((c) => ({ asset: c.coin, amount: num(c.walletBalance), available: num(c.walletBalance) - num(c.locked) - (/^USD[TC]$/.test(c.coin) ? num(c.totalPositionIM) + num(c.totalOrderIM) : 0), value: num(c.usdValue) })), whole);
  }

  private held(x: any): [string, Held][] {
    const m = this.hub.bySymbol.get(x.symbol);
    if (!m || (x.category && x.category !== 'linear')) return [];
    const key = `${m.symbol}:${x.positionIdx}`;
    const short = x.side === 'Sell';
    const size = num(x.size) * (short ? -1 : 1);
    const pnl = num(x.unrealisedPnl);
    const margin = num(x.positionIM);
    const leverage = num(x.leverage);
    if (leverage > 0) this.setUp.set(m.symbol, { leverage, cross: !this.isolated });
    return [[key, { coin: m.coin, size, side: short ? 'short' : 'long', entry: num(x.avgPrice ?? x.entryPrice), value: Math.abs(size) * num(x.markPrice) || num(x.positionValue), pnl, roe: margin > 0 ? pnl / margin : 0, liquidation: num(x.liqPrice) || null, leverage, cross: !this.isolated, margin, funding: this.positions.get(key)?.funding ?? 0, maint: num(x.positionMM) / num(x.positionValue) || undefined }]];
  }

  /** Renewed on Bybit, a key bound to no IP address stays the same and lasts 90 days more: its day, once a session. */
  private async readExpiry() {
    if (this.dated || !this.ref.validUntil) return;
    this.dated = true;
    const r = await this.rest('GET', '/v5/user/query-api');
    if (r.error) this.dated = false;
    else this.hub.env.expires?.(this.ref.id, expiry(r.result));
  }

  protected async readAll(): Promise<boolean> {
    void this.readExpiry();
    const asked = this.asking();
    const info = await this.rest('GET', '/v5/account/info');
    if (info.error) this.complain(info.error);
    else this.isolated = info.result.marginMode === 'ISOLATED_MARGIN';
    const open = (settleCoin: string) => this.pages('/v5/order/realtime', { category: 'linear', settleCoin });
    const [no, perps, usdc, spots] = await Promise.all([this.readFigures(true, true), open('USDT'), open('USDC'), this.pages('/v5/order/realtime', { category: 'spot' })]);
    const why = no ?? perps.error;
    if (why) this.complain(why);
    if (!perps.error) this.tell(perps.list.flatMap((o) => this.told(o, false) ?? []), { of: (o) => kindOf(o.coin) === 'perp', asked });
    if (!usdc.error) this.tell(usdc.list.flatMap((o) => this.told(o, false) ?? []), { of: (o) => kindOf(o.coin) === 'usdc', asked });
    else if (this.usesUsdc()) this.usdcUnread = true;
    if (this.usdcUnread) this.unread();
    if (!spots.error && this.hub.spotBySymbol.size) {
      this.tell(spots.list.flatMap((o) => this.told(o, true) ?? []), { of: (o) => isSpot(o.coin), asked });
      this.spotKnown = true;
    } else if (spots.error) this.unread();
    void this.readFills().then(() => this.readPaid());
    return !why;
  }

  /** The latest fills. Only Bybit's log says what a close made, a trade at a time. */
  private async readFills() {
    const get = (path: string, params: Params) => this.rest('GET', path, params).then((r) => (r.error ? (this.unread(), []) : ((r.result?.list ?? []) as any[])));
    const [perps, spots, log] = await Promise.all([get('/v5/execution/list', { category: 'linear', limit: 100 }), get('/v5/execution/list', { category: 'spot', limit: 100 }), get('/v5/account/transaction-log', { accountType: 'UNIFIED', category: 'linear', type: 'TRADE', limit: 50 })]);
    const made = new Map(log.map((x) => [x.tradeId, num(x.cashFlow)]));
    const list = [...perps.map((f) => this.fill(f, false, made.get(f.execId))), ...spots.map((f) => this.fill(f, true))].filter((f): f is ToldFill => f !== null);
    this.filled(list.sort((x, y) => x.time - y.time));
  }

  private fill(f: any, spot: boolean, made?: number): ToldFill | null {
    const m = (spot ? this.hub.spotBySymbol : this.hub.bySymbol).get(f.symbol);
    // Funding is listed with the trades: not a fill.
    if (!m || !/Trade$/.test(f.execType)) return null;
    const buy = f.side === 'Buy';
    const price = num(f.execPrice);
    return { coin: m.coin, price, size: num(f.execQty), buy, time: num(f.execTime), dir: this.dirOf(m.coin, buy, num(f.closedSize) > 0), pnl: made ?? num(f.execPnl), fee: num(f.execFee) * this.usdOf(f.feeCurrency, m.coin, price), orderId: f.orderId, xid: f.execId, crossed: !f.isMaker, ...(f.orderLinkId ? { cloid: f.orderLinkId } : {}) };
  }

  /** A coin's leverage with no position open: Bybit answers for one coin even then. */
  protected override readSetUp(m: Market) {
    void this.rest('GET', '/v5/position/list', { category: 'linear', symbol: m.symbol }).then((r) => {
      const x = r.error ? null : r.result.list?.[0];
      if (!x) return;
      // Hedge mode lists both sides, held or not.
      const usdc = isUsdc(m.coin);
      const twoWay = r.result.list.some((y: any) => y.positionIdx > 0);
      if ([...this.positions.values()].every((p) => isUsdc(p.coin) !== usdc)) usdc ? (this.usdcHedge = twoWay) : this.setHedge(twoWay);
      this.setTo(m, num(x.leverage), !this.isolated);
      this.sizes(true);
      this.changed();
    }, () => {});
  }

  // ---- what the account stream says ----

  hear(m: any) {
    const list = Array.isArray(m?.data) ? (m.data as any[]) : [];
    switch (m?.topic) {
      case 'order':
        this.tell(list.flatMap((o) => (/^(linear|spot)$/.test(o.category) ? (this.told(o, o.category === 'spot') ?? []) : [])));
        return;
      case 'execution':
        this.filled(list.flatMap((f) => (/^(linear|spot)$/.test(f.category) ? (this.fill(f, f.category === 'spot') ?? []) : [])));
        return this.refresh();
      case 'position':
        this.hold(list.flatMap((x) => this.held(x)));
        return this.refresh();
      case 'wallet':
        if (list[0]) this.wallet(list[0]);
    }
  }

  private told(o: any, spot: boolean): Told | null {
    const m = (spot ? this.hub.spotBySymbol : this.hub.bySymbol).get(o.symbol);
    // Between its trigger and its place in the book: the next message says where it went.
    if (!m || o.orderStatus === 'Triggered') return null;
    const buy = o.side === 'Buy';
    const open = OPEN.has(o.orderStatus);
    const size = num(o.qty);
    const type = String(o.stopOrderType ?? '');
    const exit = /^(Partial)?(TakeProfit|StopLoss)$/.test(type);
    const at = num(o.triggerPrice);
    const waits = at > 0 && (!open || o.orderStatus === 'Untriggered');
    const rises = num(o.triggerDirection) === 1 || (!num(o.triggerDirection) && /TakeProfit$/.test(type) !== buy);
    const tp = exit ? /TakeProfit$/.test(type) : rises !== buy;
    const market = o.orderType === 'Market' || isMarketId(o.orderLinkId);
    const whole = exit && !type.startsWith('Partial') && o.tpslMode !== 'Partial';
    if (spot && waits) this.filters.set(o.orderId, type === 'Stop' ? 'StopOrder' : /^(Oco|Bidirectional)/.test(type) ? type : 'tpslOrder');
    const ended = QUIET.test(o.cancelType) ? undefined : (WHY[o.rejectReason] ?? WHY[o.cancelType] ?? (o.orderStatus === 'Rejected' ? `no reason given (${o.rejectReason})` : o.timeInForce === 'IOC' && num(o.cumExecQty) < size ? 'what did not fill at once was cancelled' : undefined));
    return {
      id: o.orderId,
      open,
      order: {
        coin: m.coin,
        cloid: o.orderLinkId || null,
        buy,
        price: market ? 0 : num(o.price),
        size: Math.max(0, num((size - num(o.cumExecQty)).toFixed(m.szDecimals))),
        origSize: size,
        kind: type === 'TrailingStop' ? 'Trailing Stop' : waits ? `${tp ? 'Take Profit' : 'Stop'} ${market ? 'Market' : 'Limit'}` : market ? 'Market' : 'Limit',
        trigger: waits ? at : null,
        triggerCondition: waits ? `${rises ? '≥' : '≤'} ${at}` : '',
        reduceOnly: !spot && (!!o.reduceOnly || !!o.closeOnTrigger || exit),
        positionTpsl: whole && waits,
        tif: market ? null : (TIF_OUT[o.timeInForce] ?? null),
        time: num(o.createdTime),
        status: o.orderStatus === 'Filled' && waits ? 'triggered' : (STATUS[o.orderStatus] ?? String(o.orderStatus).toLowerCase()),
        statusTime: num(o.updatedTime),
      },
      ...(!open && o.orderStatus !== 'Filled' && ended ? { why: ended } : {}),
    };
  }

  // ---- orders ----

  protected override wrongMode = (no: string) => /position idx not match/i.test(no);

  protected override otherMode(asks: Ask[]) {
    if (asks.some((a) => isUsdc(a.m.coin))) this.usdcHedge = !this.usdcHedge;
    if (asks.some((a) => !isUsdc(a.m.coin))) super.otherMode(asks);
  }

  private idx = (m: Market, buy: boolean, closing: boolean) => ((isUsdc(m.coin) ? this.usdcHedge : this.hedge) ? (buy !== closing ? 1 : 2) : 0);

  /** What every perpetual order says besides its price. */
  private perp = (m: Market, buy: boolean, reduce: boolean): Params => ({ positionIdx: this.idx(m, buy, reduce), ...(reduce ? { reduceOnly: true } : {}) });

  protected async send(asks: Ask[]): Promise<(string | null)[]> {
    const no = await this.many(
      'create',
      asks.map((a) => ({
        m: a.m,
        row: {
          symbol: a.m.symbol,
          side: a.buy ? 'Buy' : 'Sell',
          orderType: 'Limit',
          qty: qty(a.m, a.size),
          price: px(a.m, a.price),
          timeInForce: TIF_IN[a.tif],
          orderLinkId: a.id,
          ...(isSpot(a.m.coin) ? { isLeverage: 0 } : this.perp(a.m, a.buy, a.reduceOnly)),
          ...(a.tp ? { takeProfit: px(a.m, a.tp), tpTriggerBy: 'MarkPrice' } : {}),
          ...(a.sl ? { stopLoss: px(a.m, a.sl), slTriggerBy: 'MarkPrice' } : {}),
          ...(a.tp || a.sl ? { tpslMode: 'Full' } : {}),
        },
      })),
    );
    if (!this.streaming()) void this.snapshot();
    return no.map((x, i) => (x === WORDS['10005'] && isUsdc(asks[i]!.m.coin) ? NO_USDC : x));
  }

  protected async sendStop(a: StopAsk): Promise<string | null> {
    const r = await this.order('create', { category: 'linear', symbol: a.m.symbol, side: a.buy ? 'Buy' : 'Sell', orderType: a.limit ? 'Limit' : 'Market', qty: qty(a.m, a.size), ...(a.limit ? { price: px(a.m, a.price), timeInForce: 'GTC' } : {}), triggerPrice: px(a.m, a.trigger), triggerDirection: a.rise ? 1 : 2, triggerBy: 'LastPrice', orderLinkId: a.id, ...this.perp(a.m, a.buy, a.reduceOnly) });
    if (!this.streaming()) void this.snapshot();
    return r.error;
  }

  private named = (r: Ref): Params => ({ symbol: r.m.symbol, ...(r.id ? { orderId: r.id } : { orderLinkId: r.cid! }) });

  protected async amend(r: Ref, price: number): Promise<string | null> {
    return (await this.order('amend', { category: isSpot(r.m.coin) ? 'spot' : 'linear', ...this.named(r), price: px(r.m, price) })).error;
  }

  protected async drop(refs: Ref[]): Promise<(string | null)[]> {
    // A whole position's TP / SL is taken off the position, and went with one closed by now; everything else is an order.
    const whole = refs.filter((r) => r.order?.positionTpsl);
    const rest = refs.filter((r) => !r.order?.positionTpsl);
    const off = await pooled(whole, 5, (r) => this.stops(r.m, { positionIdx: this.idx(r.m, r.order!.buy, true), tpslMode: 'Full', [/^Take/.test(r.order!.kind) ? 'takeProfit' : 'stopLoss']: '0' }).then((e) => (e && /zero position/i.test(e) ? WORDS['110001']! : e)));
    const no = rest.length ? await this.many('cancel', rest.map((r) => ({ m: r.m, row: { ...this.named(r), ...(r.id && this.filters.has(r.id) ? { orderFilter: this.filters.get(r.id) } : {}) } }))) : [];
    if (!this.streaming()) void this.snapshot();
    return refs.map((r) => (r.order?.positionTpsl ? off[whole.indexOf(r)]! : no[rest.indexOf(r)]!));
  }

  /** Ten a second is Bybit's most by themselves, and the positions wait for them: forty took four seconds. All at once is one request. */
  protected override async sweep(refs: Ref[]): Promise<(string | null)[]> {
    const said = new Map<Ref, string | null>();
    for (const kind of ['perp', 'usdc', 'spot'] as const) {
      const plain = refs.filter((r) => kindOf(r.m.coin) === kind && r.order?.trigger === null);
      if (plain.length <= 10) continue;
      const r = await this.rest('POST', '/v5/order/cancel-all', { ...(kind === 'spot' ? { category: 'spot' } : { category: 'linear', settleCoin: kind === 'usdc' ? 'USDC' : 'USDT' }), orderFilter: 'Order' });
      if (!r.error && r.result?.success !== '0') for (const x of plain) said.set(x, null);
    }
    const rest = refs.filter((r) => !said.has(r));
    const no = rest.length ? await super.sweep(rest) : [];
    return refs.map((r) => (said.has(r) ? null : no[rest.indexOf(r)]!));
  }

  private stops = async (m: Market, set: Params) => (await this.rest('POST', '/v5/position/trading-stop', { category: 'linear', symbol: m.symbol, ...set })).error;

  protected async moveTrigger(r: Ref & { order: OpenOrder }, trigger: number): Promise<string | null> {
    const { m, order: o } = r;
    if (o.kind === 'Trailing Stop') return 'A trailing stop follows the price by itself: tradoor does not move it';
    if (o.positionTpsl) return this.stops(m, { positionIdx: this.idx(m, o.buy, true), tpslMode: 'Full', ...this.leg(m, /^Take/.test(o.kind), trigger) });
    return (await this.order('amend', { category: 'linear', ...this.named(r), triggerPrice: px(m, trigger), ...(o.price > 0 ? { price: px(m, o.price + (trigger - o.trigger!)) } : {}) })).error;
  }

  private leg = (m: Market, tp: boolean, at: number): Params => (tp ? { takeProfit: px(m, at), tpTriggerBy: 'MarkPrice' } : { stopLoss: px(m, at), slTriggerBy: 'MarkPrice' });

  protected async setExits(m: Market, p: Held, tp: number | null, sl: number | null, there: { tp?: Leg; sl?: Leg }): Promise<string | null> {
    const no = await this.stops(m, { positionIdx: this.idx(m, p.size < 0, true), tpslMode: 'Full', ...(tp !== null ? this.leg(m, true, tp) : {}), ...(sl !== null ? this.leg(m, false, sl) : {}) });
    if (no) return no;
    // The whole position's is changed where it is; a part that had come to be all of it goes.
    const old = [...(tp !== null && there.tp ? [there.tp] : []), ...(sl !== null && there.sl ? [there.sl] : [])].filter((l) => !l.order.positionTpsl);
    return old.length ? this.standIn(m, old) : null;
  }

  protected addExit(m: Market, p: Held, tp: boolean, at: number, size: number): Promise<string | null> {
    return this.stops(m, { positionIdx: this.idx(m, p.size < 0, true), tpslMode: 'Partial', ...this.leg(m, tp, at), ...(tp ? { tpSize: qty(m, size), tpOrderType: 'Market' } : { slSize: qty(m, size), slOrderType: 'Market' }) });
  }

  protected async setLeverage(m: Market, leverage: number, cross: boolean): Promise<string | null> {
    if (cross === this.isolated) return `Bybit sets cross or isolated for the whole account, not for one coin: this one is ${this.isolated ? 'isolated' : 'cross'}. Change it on Bybit, under margin mode`;
    return (await this.rest('POST', '/v5/position/set-leverage', { category: 'linear', symbol: m.symbol, buyLeverage: String(leverage), sellLeverage: String(leverage) })).error;
  }

  protected async addMargin(m: Market, p: Held, usd: number): Promise<string | null> {
    return (await this.rest('POST', '/v5/position/add-margin', { category: 'linear', symbol: m.symbol, margin: usd.toFixed(2), positionIdx: this.idx(m, p.size < 0, true) })).error;
  }

  // ---- what is over ----

  protected async lookUp(m: Market, cid: string): Promise<Seen | null | string> {
    const spot = isSpot(m.coin);
    // The first has those open and the latest of those over, the second the rest.
    for (const path of ['/v5/order/realtime', '/v5/order/history']) {
      const r = await this.rest('GET', path, { category: spot ? 'spot' : 'linear', symbol: m.symbol, orderLinkId: cid });
      if (r.error) return r.error;
      const o = r.result?.list?.[0];
      const t = o && this.told(o, spot);
      if (t) return { ...t, avg: num(o.avgPrice) };
    }
    return null;
  }

  protected async past(): Promise<PastOrder[]> {
    const lists = await Promise.all((['linear', 'spot'] as const).map((category) => this.rest('GET', '/v5/order/history', { category, limit: 50 }).then((r) => (r.error ? [] : (r.result.list as any[]).flatMap((o) => this.told(o, category === 'spot') ?? [])))));
    return lists.flat().filter((t) => !t.open).map((t) => ({ ...t.order, oid: this.idOf(t.id) }));
  }

  async fundingHistory(since: number): Promise<FundingPay[]> {
    // Bybit lists a week at most at a time.
    const week = 7 * 86_400_000;
    const now = Date.now();
    const weeks = Array.from({ length: Math.min(60, Math.ceil((now - since) / week)) }, (_, i) => now - i * week);
    const lists = await pooled(weeks, 4, async (endTime) => {
      const r = await this.pages('/v5/account/transaction-log', { accountType: 'UNIFIED', category: 'linear', type: 'SETTLEMENT', startTime: Math.max(since, endTime - week + 1), endTime }, 20);
      if (r.error) throw new Error(r.error);
      return r.list;
    });
    return lists.flat().flatMap((f) => readFunding(f, (s) => this.hub.bySymbol.get(s)?.coin) ?? []).sort((a, b) => b.time - a.time);
  }
}

/** One funding payment of Bybit's log: taken above zero, paid below. */
export function readFunding(f: any, coinOf: (symbol: string) => string | undefined): FundingPay | null {
  const coin = coinOf(f.symbol);
  const amount = num(f.funding);
  if (f.type !== 'SETTLEMENT' || !coin || !amount) return null;
  const rate = f.feeRate === '' || f.feeRate === undefined ? NaN : num(f.feeRate);
  // The position after a settlement is the one before it, signed.
  return { coin, time: num(f.transactionTime), amount, rate, size: num(f.size) };
}

/** When a key stops: one bound to no IP address lasts 90 days. 0 for one that does not. */
const expiry = (k: any): number => {
  const until = Date.parse(k?.expiredAt ?? '');
  return until > Date.now() ? until : 0;
};

/** Tries a key on Bybit, then keeps it: a unified account's, let read and trade, and not withdraw. `bound`: one Bybit made for tradoor, tried through its server. */
export async function bybitImport(network: Network, label: string, apiKey: string, secret: string, keep: Parameters<typeof keepKey>[0], env: Env, bound = false): Promise<string | null> {
  const c: Creds = { k: apiKey.trim(), s: secret.trim() };
  if (!c.k || !c.s) return 'Bybit needs the API key and its secret';
  const host = HOSTS[network].rest;
  const reach = new Reach('Bybit', 'bybit', network === 'testnet', bound);
  await reach.clock(`${host}/v5/market/tickers?category=linear&symbol=BTCUSDT`, (a) => num(a.time));
  const r = await reach.signed(env, host, { method: 'GET', path: '/v5/user/query-api', headers: await signedHeaders(c, reach.now(), '') });
  if (r.refused) return r.refused;
  if (r.json.retCode !== 0) return refusal(r.json.retCode, r.json.retMsg);
  const k = r.json.result;
  const may = (k.permissions ?? {}) as Record<string, string[]>;
  if (num(k.uta) !== 1) return WORDS['10028']!;
  if (num(k.readOnly) === 1 || !may.ContractTrade?.includes('Order') || !may.ContractTrade.includes('Position')) return WORDS['10005']!;
  if (may.Wallet?.includes('Withdraw')) return 'This API key may withdraw, which tradoor never needs: make one without it';
  return keepKey(keep, 'bybit', network, label || 'Bybit', c, expiry(k), bound);
}

/** Connect with Bybit: Bybit's code, traded by tradoor's server for a key Bybit makes for it, which is tried and kept here, in the worker. */
export async function bybitOauth(label: string, code: string, keep: Parameters<typeof keepKey>[0], env: Env): Promise<string | null> {
  const res = await fetch('/api/oauth/bybit', { method: 'POST', headers: { ...env.auth(), 'content-type': 'application/json' }, body: JSON.stringify({ code }) }).catch(() => null);
  if (!res) return "tradoor's server could not be reached";
  const j = await res.json().catch(() => null);
  if (!res.ok || typeof j?.api_key !== 'string' || typeof j?.api_secret !== 'string') return j?.error ?? `tradoor's server answered ${res.status}`;
  return bybitImport('mainnet', label, j.api_key, j.api_secret, keep, env, true);
}
