/**
 * OKX in the trade worker, over its v5 API: one account's USDT perpetual
 * swaps and its spot, one wallet under both. Orders go over the account's own
 * socket, or over REST when the socket is not there within 100 ms, never
 * both; TP / SL and stops are OKX's algo orders, sent over REST, and what
 * happens to them comes on a second socket.
 *
 * OKX counts a swap in contracts, a fraction of a coin or many: sizes are
 * coins everywhere in tradoor, and contracts only on the way out and in. It
 * takes cross or isolated with each order, so the choice for a coin is kept
 * here until a position says.
 */
import { PARTNER } from '../partner';
import { isSpot, spotPair, type AccountRef, type FundingPay, type Network, type OpenOrder, type PastOrder, type Tif } from '../protocol';
import { midOf } from '../reprice';
import { chunks, CexConn, CexHub, clientId, decimals, keepKey, pooled, px, qty, type Ask, type Creds, type Held, type Leg, type Market, type Ref, type Seen, type StopAsk, type Told, type ToldFill } from './cex';
import { isMarketId, num, ownFault, unanswered, type Candle, type Env } from './common';
import { Feed, Line, loggedIn, Reach } from './reach';
import { hmac256b64, type Carried } from './rest';

const REST = 'https://openapi.okx.com';
const WS: Record<Network, string> = { mainnet: 'wss://ws.okx.com/ws/v5', testnet: 'wss://wspap.okx.com/ws/v5' };

type Params = Record<string, string | number | boolean | undefined>;
type Answer = { error: string | null; data: any[]; /** Each item's own refusal, or null. */ each: (string | null)[] };

/** OKX's refusals in words. */
const WORDS: Record<string, string> = {
  '50001': 'OKX is being worked on: try again in a while',
  '50004': ownFault('OKX'),
  '50011': 'Too many requests at once for OKX: wait a moment',
  '50013': 'OKX is overloaded now: try again in a moment',
  '50026': ownFault('OKX'),
  '50036': 'It reached OKX too late to be taken: send it again',
  '50061': 'Too many orders at once for OKX: wait a moment',
  '50101': "This API key is for OKX's other environment, demo or live",
  '50102': "This device's clock is off: set it to update by itself, then try again",
  '50105': 'Wrong passphrase for this API key',
  '50110': 'This API key is bound to another IP address',
  '50111': 'OKX does not know this API key',
  '50112': "This device's clock is off: set it to update by itself, then try again",
  '50113': 'Wrong secret for this API key',
  '50119': 'OKX does not know this API key',
  '50120': 'This API key may not do this: give it Trade on OKX',
  '51006': 'The price is past what OKX takes now',
  '51008': 'Not enough free in your OKX account',
  '51010': "The OKX account's mode does not take this: change its mode on OKX",
  '51020': "Below OKX's smallest order",
  '51024': 'OKX has blocked this account from trading',
  '51088': 'OKX keeps one TP / SL order for a whole position: change or cancel the one there first',
  '51112': 'Larger than the position there is to close',
  '51121': "Not a size OKX takes for this market",
  '51131': 'Not enough free in your OKX account',
  '51149': ownFault('OKX'),
  '51169': 'Reduce only, and there is nothing for it to reduce',
  '51205': 'Reduce only, and there is nothing for it to reduce',
  '51277': 'The take profit is on the wrong side of the price: it would fire at once',
  '51278': 'The stop is on the wrong side of the price: it would fire at once',
  '51279': 'The take profit is on the wrong side of the price: it would fire at once',
  '51280': 'The stop is on the wrong side of the price: it would fire at once',
  '51400': 'OKX has no such order open: it filled, or was cancelled',
  '51410': 'OKX is cancelling this order already',
  '51503': 'OKX has no such order open: it filled, or was cancelled',
  '51509': 'OKX has no such order open: it was cancelled',
  '51510': 'OKX has no such order open: it filled',
  '51511': 'Post only, and it would have crossed the book',
  '51513': 'This order has three changes waiting at OKX: try again in a moment',
  '51603': 'OKX has no such order',
  '59102': 'OKX does not allow this leverage here',
  '59301': 'More margin than this position can take',
  '60005': 'OKX does not know this API key',
  '60009': 'OKX refused the login: check the API key, its secret and its passphrase',
};
const refusal = (code: unknown, msg: unknown): string => WORDS[String(code)] ?? (msg ? `${msg} (${code})` : `OKX refused it (${code})`);
/** The key itself refused: asking again changes nothing. */
const KEY_REFUSED = /does not know this API key|Wrong (secret|passphrase)|other environment|bound to another IP|refused the login/;
const SPOT_MODE = 'Your OKX account is in Spot mode, which trades no perpetuals: change it to Futures mode on OKX';

/** OKX's signature: the time, the method, the path with its query, and the body as sent. */
export async function signedHeaders(c: Creds, at: number, method: string, path: string, body = ''): Promise<Record<string, string>> {
  const ts = new Date(at).toISOString();
  return { 'OK-ACCESS-KEY': c.k, 'OK-ACCESS-PASSPHRASE': c.p ?? '', 'OK-ACCESS-TIMESTAMP': ts, 'OK-ACCESS-SIGN': await hmac256b64(c.s, `${ts}${method}${path}${body}`) };
}
/** Its sockets' login, the time in seconds. */
export async function login(c: Creds, now: number) {
  const timestamp = String(Math.floor(now / 1000));
  return { op: 'login', args: [{ apiKey: c.k, passphrase: c.p ?? '', timestamp, sign: await hmac256b64(c.s, `${timestamp}GET/users/self/verify`) }] };
}

const queryOf = (p: Params) => Object.entries(p).filter((e) => e[1] !== undefined && e[1] !== '').map(([k, v]) => `${k}=${v}`).join('&');

export function readMarkets(list: any[], spot: boolean): Market[] {
  return list.flatMap((s) => {
    if (s.state !== 'live' || (spot ? s.quoteCcy !== 'USDT' : s.settleCcy !== 'USDT' || s.ctType !== 'linear')) return [];
    const lot = spot ? 1 : num(s.ctVal) * (num(s.ctMult) || 1);
    const tick = num(s.tickSz);
    const step = num((num(s.lotSz) * lot).toFixed(12));
    if (!(tick > 0) || !(step > 0) || !num(s.instIdCode)) return [];
    const base = s.instId.split('-')[0];
    // A limit at the market is brought inside OKX's band by OKX (`pxAmendType`). It has no smallest worth, only a smallest size.
    return [{ coin: spot ? spotPair(base) : base, symbol: s.instId, szDecimals: decimals(step), digits: decimals(num(s.lotSz)), pxDecimals: decimals(tick), tick, step, lot, minQty: num((num(s.minSz) * lot).toFixed(12)), minUsd: 0, maxLeverage: spot ? 1 : num(s.lever) || 1, band: 0, code: num(s.instIdCode) }];
  });
}

const BAR: Record<string, string> = { '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '4h': '4H', '1d': '1Dutc' };
/** OKX closes a socket silent for 30 s. */
const ping = { every: 15_000, text: 'ping', pong: (raw: string) => raw === 'pong' };

export class OkxHub extends CexHub {
  readonly ws: string;
  protected readonly feeds: Feed[];

  constructor(network: Network, env: Env) {
    super('okx', network, env);
    this.ws = WS[network];
    this.feeds = [
      new Feed({
        open: () => this.reach.stream(`${this.ws}/public`, 'okx-public'),
        ping,
        ask: (on, topics) => ({ op: on ? 'subscribe' : 'unsubscribe', args: topics.map((t) => ({ channel: t.split(' ')[0], instId: t.split(' ')[1] })) }),
        most: 50,
        always: true,
        hear: (m) => this.hear(m),
        link: (l) => (l === 'closed' && (this.forget(false), this.forget(true)), this.setLink(l)),
        rtt: this.sayRtt,
      }),
    ];
  }

  private async rows(path: string): Promise<any[]> {
    const r = await this.read(`${REST}${path}`);
    if (r.code !== '0') throw new Error(refusal(r.code, r.msg));
    return r.data ?? [];
  }

  protected setClock = () => this.reach.clock(`${REST}/api/v5/public/time`, (a) => num(a.data?.[0]?.ts));
  protected perps = async () => readMarkets(await this.rows('/api/v5/public/instruments?instType=SWAP'), false);
  protected spots = async () => readMarkets(await this.rows('/api/v5/public/instruments?instType=SPOT'), true);

  protected topics(m: Market, ladder: boolean): [number, string][] {
    return ['tickers', ...(isSpot(m.coin) ? [] : ['mark-price']), ...(ladder ? ['books'] : [])].map((c) => [0, `${c} ${m.symbol}`]);
  }

  hear(m: any) {
    const id = m?.arg?.instId;
    const at = this.bySymbol.get(id) ?? this.spotBySymbol.get(id);
    const d = m?.data?.[0];
    if (!at || !d) return;
    if (m.arg.channel === 'tickers') this.quote(at, num(d.bidPx), num(d.askPx));
    else if (m.arg.channel === 'mark-price') this.mark(at, num(d.markPx));
    else if (m.arg.channel === 'books') this.book(at, d.bids ?? [], d.asks ?? [], m.action === 'snapshot');
  }

  protected async askBest(m: Market) {
    const t = (await this.rows(`/api/v5/market/ticker?instId=${m.symbol}`))[0];
    return { bid: num(t?.bidPx), ask: num(t?.askPx) };
  }

  protected async askCandles(m: Market, tf: string, count: number): Promise<Candle[]> {
    if (!BAR[tf]) return [];
    const out: Candle[] = [];
    // Three hundred at a time, back from the newest.
    while (out.length < Math.min(count, 1000)) {
      const rows = (await this.rows(`/api/v5/market/candles?instId=${m.symbol}&bar=${BAR[tf]}&limit=300${out.length ? `&after=${out[out.length - 1]!.t}` : ''}`)) as string[][];
      out.push(...rows.map((r) => ({ t: num(r[0]), o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), usd: num(r[7]) })));
      if (rows.length < 300) break;
    }
    return out.slice(0, count);
  }
}

const TIF_IN: Record<Tif, string> = { Gtc: 'limit', Alo: 'post_only', Ioc: 'ioc' };
const TIF_OUT: Record<string, string> = { limit: 'Gtc', post_only: 'Alo', ioc: 'Ioc', fok: 'Ioc', optimal_limit_ioc: 'Ioc' };
/** Each order request, by the socket's name for it and REST's. */
/** How long an order may take to reach OKX, ms: as long as its answer is waited for. */
const LATE_MS = 10_000;
const REST_OF = { order: 'order', 'batch-orders': 'batch-orders', 'amend-order': 'amend-order', 'batch-cancel-orders': 'cancel-batch-orders' } as const;

/** Why OKX ended an order, by its number for it; 1 (the person's own) and what goes with a closed position left out. */
const WHY: Record<string, string> = {
  '0': 'OKX took it off itself',
  '2': 'not enough margin for it any more',
  '3': 'the account was near liquidation',
  '4': 'OKX has no more to lend of this coin',
  '6': 'the account was near liquidation',
  '7': 'the contract was delivered',
  '9': 'not enough free after funding was paid',
  '13': 'the book had too little to fill it',
  '14': 'what did not fill at once was cancelled',
  '15': 'its price was past what OKX takes now',
  '20': 'the cancel-all timer set on the account ran out',
  '27': 'its price was too far from the other side',
  '31': 'post only, and it would have crossed the book',
  '32': 'it would have traded with your own order',
  '33': 'it met too many orders at once',
  '34': 'not enough margin for it any more',
  '35': 'not enough margin for it any more',
  '50': 'the market is being delisted',
};

export class OkxConn extends CexConn<OkxHub> {
  private user: Line;
  private algos: Line;
  /** The account's mode: 1 spot, 2 futures, 3 multi-currency, 4 portfolio margin. */
  private level = '';

  constructor(ref: AccountRef, hub: OkxHub) {
    super(ref, hub);
    const { reach, env } = hub;
    const open = async (path: string, line: string) => {
      const ws = await reach.socket(`${hub.ws}/${path}`, { env, line });
      try {
        return await loggedIn(ws, 'OKX', await login(await this.creds(true), reach.now()), (m) => (m.event === 'login' ? (m.code === '0' ? null : refusal(m.code, m.msg)) : m.event === 'error' ? refusal(m.code, m.msg) : undefined));
      } catch (e) {
        ws.close();
        throw e;
      }
    };
    const down = (why: string, first: boolean) => {
      this.downEvery = KEY_REFUSED.test(why) ? 12 : 1;
      if (first) this.complain(why);
      void this.snapshot();
    };
    const line = (path: string, relay: string, channels: { channel: string; instType?: string }[], onDown?: typeof down): Line => {
      const l: Line = new Line({
        name: 'OKX',
        open: () => open(path, relay),
        ping,
        id: (m) => m.id || undefined,
        // It says a minute ahead that it is about to close.
        hear: (m) => (m.event === 'notice' ? l.restart() : this.hear(m)),
        up: () => {
          this.downEvery = 1;
          this.upAt = Date.now();
          l.tell({ op: 'subscribe', args: channels });
          void this.snapshot();
        },
        ...(onDown ? { down: onDown } : {}),
      });
      return l;
    };
    this.user = line('private', '', [{ channel: 'account' }, { channel: 'positions', instType: 'SWAP' }, { channel: 'orders', instType: 'SWAP' }, { channel: 'orders', instType: 'SPOT' }], down);
    this.algos = line('business', 'triggers', [{ channel: 'orders-algo', instType: 'SWAP' }, { channel: 'orders-algo', instType: 'SPOT' }]);
  }

  protected begin() {
    this.user.start();
    this.algos.start();
  }
  protected end() {
    this.user.stop();
    this.algos.stop();
  }
  protected streaming = () => this.user.live && this.algos.live;

  // ---- requests ----

  private async rest(method: 'GET' | 'POST', path: string, params: unknown = {}, quiet = method === 'GET'): Promise<Answer> {
    const c = await this.creds(quiet);
    const query = method === 'GET' ? queryOf(params as Params) : '';
    const body = method === 'POST' ? JSON.stringify(params) : '';
    const full = `/api/v5/${path}`;
    const headers = await signedHeaders(c, this.hub.reach.now(), method, `${full}${query ? `?${query}` : ''}`, body);
    return this.answer(await this.hub.reach.signed(this.hub.env, REST, { method, path: full, query, body, headers: this.hub.reach.demo ? { ...headers, 'x-simulated-trading': '1' } : headers }));
  }

  private answer(r: Carried): Answer {
    return r.refused ? { error: r.refused, data: [], each: [] } : this.read(r.json);
  }

  /** What OKX answers, over either way: refused whole, or item by item. */
  private read(m: any): Answer {
    const data = (m.data ?? []) as any[];
    const each = data.map((d) => (d.sCode === undefined || d.sCode === '0' ? null : refusal(d.sCode, d.sMsg)));
    const own = each.find((e) => e !== null);
    return { error: String(m.code) === '0' ? (own ?? null) : (own ?? refusal(m.code, m.msg)), data, each };
  }

  /** Order requests: over the socket, or over REST when it is not there in time. The first names a market by number, the second by name. */
  private async order(op: keyof typeof REST_OF, rows: { m: Market; row: Params }[]): Promise<Answer> {
    if (!(await this.user.soon())) {
      const body = rows.map(({ m, row }) => ({ instId: m.symbol, ...row }));
      return this.rest('POST', `trade/${REST_OF[op]}`, op.startsWith('batch') ? body : body[0]);
    }
    const id = clientId();
    // Past this OKX drops it: an order held up on the way is not placed after tradoor has stopped waiting. A cancel takes none.
    const by = op === 'batch-cancel-orders' ? {} : { expTime: String(this.hub.reach.now() + LATE_MS) };
    const m = await this.user.ask(id, { id, op, ...by, args: rows.map(({ m, row }) => ({ instIdCode: m.code, ...row })) });
    return m.lost ? { error: m.lost, data: [], each: [] } : this.read(m);
  }

  /** Many of one request, twenty at a time: each one's refusal, or null. */
  private async many(op: 'batch-orders' | 'batch-cancel-orders', rows: { m: Market; row: Params }[]): Promise<(string | null)[]> {
    const parts = await pooled(chunks(rows, 20), 3, async (part) => {
      const r = await this.order(op, part);
      return part.map((_, i) => (r.each.length ? (r.each[i] ?? null) : r.error));
    });
    return parts.flat();
  }

  // ---- the account ----

  protected async readAccount(quiet = true): Promise<boolean> {
    return !(await this.readFigures(quiet));
  }

  private async readFigures(quiet = true): Promise<string | null> {
    const asked = this.asking();
    const [b, p] = await Promise.all([this.rest('GET', 'account/balance', {}, quiet), this.rest('GET', 'account/positions', { instType: 'SWAP' }, quiet)]);
    if (!p.error) this.hold(p.data.flatMap((x) => this.held(x)), { asked });
    if (!b.error && b.data[0]) this.figures(b.data[0], { asked });
    return p.error ?? b.error;
  }

  private figures(a: any, whole?: { asked: number }) {
    if (whole && this.newer('wallet', whole.asked)) return;
    const coins = (a.details ?? []) as any[];
    const usdt = coins.find((c) => c.ccy === 'USDT');
    if (whole || usdt || a.availEq) this.balance(num(a.totalEq), num(a.imr) || coins.reduce((s, c) => s + num(c.imr), 0), num(a.availEq) || num(usdt?.availEq) || num(usdt?.availBal));
    this.own(
      coins.map((c) => {
        const amount = num(c.cashBal);
        // OKX's worth is of the equity, a position's PnL in it: the coins' own share here.
        return { asset: c.ccy, amount, available: Math.min(amount, num(c.availBal)), value: num(c.eq) ? (num(c.eqUsd) * amount) / num(c.eq) : 0 };
      }),
      whole,
    );
  }

  private held(x: any): [string, Held][] {
    const m = this.hub.bySymbol.get(x.instId);
    if (!m) return [];
    const size = num((num(x.pos) * m.lot * (x.posSide === 'short' ? -1 : 1)).toFixed(m.szDecimals));
    const cross = x.mgnMode !== 'isolated';
    const margin = num(cross ? x.imr : x.margin);
    const pnl = num(x.upl);
    if (size && num(x.lever)) this.setUp.set(m.symbol, { leverage: num(x.lever), cross });
    return [[x.posId || `${m.symbol}:${x.mgnMode}:${x.posSide}`, { coin: m.coin, size, side: size < 0 ? 'short' : 'long', entry: num(x.avgPx), value: Math.abs(size) * num(x.markPx) || num(x.notionalUsd), pnl, roe: margin > 0 ? pnl / margin : num(x.uplRatio), liquidation: num(x.liqPx) || null, leverage: num(x.lever), cross, margin, funding: num(x.fundingFee), maint: num(x.mmr) / num(x.notionalUsd) || undefined, mmr: num(x.mgnRatio) || undefined }]];
  }

  protected async readAll(): Promise<boolean> {
    const asked = this.asking();
    const conf = await this.rest('GET', 'account/config');
    if (conf.error) this.complain(conf.error);
    else if (conf.data[0]) {
      this.level = String(conf.data[0].acctLv);
      this.setHedge(conf.data[0].posMode === 'long_short_mode');
      if (this.level === '1') this.complain(SPOT_MODE);
    }
    const algo = (ordType: string) => this.rest('GET', 'trade/orders-algo-pending', { ordType });
    const [no, orders, ...stops] = await Promise.all([this.readFigures(), this.pending(), algo('conditional,oco'), algo('trigger'), algo('move_order_stop')]);
    const why = no ?? orders.error ?? stops.find((s) => s.error)?.error ?? null;
    if (why) this.complain(why);
    if (!orders.error) {
      const spotRead = this.hub.spotBySymbol.size > 0;
      this.tell(orders.data.flatMap((o) => this.told(o) ?? []), { of: (o) => o.trigger === null && (spotRead || !isSpot(o.coin)), asked });
      this.spotKnown = spotRead && stops.every((s) => !s.error);
    }
    if (stops.every((s) => !s.error)) this.tell(stops.flatMap((s) => s.data.flatMap((o) => this.toldAlgo(o))), { of: (o) => o.trigger !== null, asked });
    void this.readFills();
    return !why;
  }

  /** Every open order, a hundred at a time. */
  private async pending(): Promise<Answer> {
    const data: any[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await this.rest('GET', 'trade/orders-pending', { limit: 100, ...(data.length ? { after: data[data.length - 1].ordId } : {}) });
      if (r.error) return r;
      data.push(...r.data);
      if (r.data.length < 100) break;
    }
    return { error: null, data, each: [] };
  }

  private async readFills() {
    const r = await this.rest('GET', 'trade/fills', { limit: 100 });
    if (r.error) return this.unread();
    this.filled(r.data.map((f) => this.fill(f)).filter((f): f is ToldFill => f !== null).reverse());
  }

  private fill(f: any): ToldFill | null {
    const m = this.hub.bySymbol.get(f.instId) ?? this.hub.spotBySymbol.get(f.instId);
    if (!m || !f.tradeId) return null;
    const buy = f.side === 'buy';
    const price = num(f.fillPx);
    const closing = f.posSide === 'long' ? !buy : f.posSide === 'short' ? buy : f.reduceOnly === 'true' || num(f.fillPnl) !== 0 || null;
    // OKX's fee is below zero when paid.
    return { coin: m.coin, price, size: num((num(f.fillSz) * m.lot).toFixed(m.szDecimals)), buy, time: num(f.fillTime) || num(f.ts), dir: this.dirOf(m.coin, buy, closing), pnl: isSpot(m.coin) ? 0 : num(f.fillPnl), fee: -num(f.fillFee ?? f.fee) * this.usdOf(f.fillFeeCcy ?? f.feeCcy, m.coin, price), orderId: f.ordId, xid: `${m.symbol}:${f.tradeId}`, crossed: f.execType !== 'M', ...(f.clOrdId ? { cloid: f.clOrdId } : {}) };
  }

  /** A coin's leverage with no position open. */
  protected override readSetUp(m: Market) {
    const cross = this.setUp.get(m.symbol)?.cross ?? true;
    void this.rest('GET', 'account/leverage-info', { instId: m.symbol, mgnMode: cross ? 'cross' : 'isolated' }).then((r) => {
      if (r.error || !r.data[0]) return;
      this.setTo(m, num(r.data[0].lever), cross);
      this.sizes(true);
      this.changed();
    }, () => {});
  }

  // ---- what the account's streams say ----

  hear(m: any) {
    const list = Array.isArray(m?.data) ? (m.data as any[]) : [];
    switch (m?.arg?.channel) {
      case 'account':
        if (list[0]) this.figures(list[0]);
        return;
      case 'positions':
        return this.hold(list.flatMap((x) => this.held(x)));
      case 'orders':
        this.filled(list.flatMap((o) => (num(o.fillSz) > 0 ? (this.fill(o) ?? []) : [])));
        this.tell(list.flatMap((o) => this.told(o) ?? []));
        if (list.some((o) => o.state !== 'live')) this.refresh();
        return;
      case 'orders-algo':
        return this.tell(list.flatMap((o) => this.toldAlgo(o)));
    }
  }

  private told(o: any): Told | null {
    const spot = this.hub.spotBySymbol.get(o.instId);
    const m = this.hub.bySymbol.get(o.instId) ?? spot;
    if (!m) return null;
    const buy = o.side === 'buy';
    const open = o.state === 'live' || o.state === 'partially_filled';
    const coins = (contracts: number) => Math.max(0, num((contracts * m.lot).toFixed(m.szDecimals)));
    const market = o.ordType === 'market' || o.ordType === 'optimal_limit_ioc' || isMarketId(o.clOrdId);
    // A market buy on spot may be sized in USDT: what it bought is all there is to say of it.
    const size = spot && o.tgtCcy === 'quote_ccy' ? num(o.accFillSz) : num(o.sz);
    return {
      id: o.ordId,
      open,
      order: { coin: m.coin, cloid: o.clOrdId || null, buy, price: market ? 0 : num(o.px), size: coins(size - num(o.accFillSz)), origSize: coins(size), kind: market ? 'Market' : 'Limit', trigger: null, triggerCondition: '', reduceOnly: !spot && this.closes(o), positionTpsl: false, tif: market ? null : (TIF_OUT[o.ordType] ?? null), time: num(o.cTime), status: o.state === 'filled' ? 'filled' : open ? o.state : 'canceled', statusTime: num(o.uTime) },
      ...(!open && o.state !== 'filled' && WHY[o.cancelSource] ? { why: WHY[o.cancelSource] } : {}),
    };
  }

  private closes = (o: any): boolean => String(o.reduceOnly) === 'true' || (o.posSide === 'long' && o.side === 'sell') || (o.posSide === 'short' && o.side === 'buy');

  /** One algo order as the orders it stands for: its take profit and its stop apart, though OKX keeps the two as one. */
  private toldAlgo(o: any): Told[] {
    const spot = this.hub.spotBySymbol.get(o.instId);
    const m = this.hub.bySymbol.get(o.instId) ?? spot;
    if (!m) return [];
    const buy = o.side === 'buy';
    const open = o.state === 'live' || o.state === 'pause' || o.state === 'partially_effective';
    const whole = num(o.closeFraction) === 1;
    const size = Math.max(0, num((num(o.sz) * m.lot).toFixed(m.szDecimals)));
    const pair = o.ordType === 'conditional' || o.ordType === 'oco';
    // Against a position held one way, a TP / SL is that position's, whatever flag it was placed with.
    const reduces = !spot && (whole || this.closes(o) || (pair && !this.hedge && [...this.positions.values()].some((p) => p.coin === m.coin && p.size < 0 === buy)));
    const legs: [part: string, tp: boolean, trigger: number, price: number][] = pair
      ? [['tp', true, num(o.tpTriggerPx), num(o.tpOrdPx)], ['sl', false, num(o.slTriggerPx), num(o.slOrdPx)]]
      : [['t', false, num(o.triggerPx), num(o.ordPx)]];
    return legs.flatMap(([part, tp, trigger, price]): Told[] => {
      const id = `a${o.algoId}:${part}`;
      // A leg taken off is no more, though the order stands.
      const was = this.open.get(id);
      const there = trigger > 0 || o.ordType === 'move_order_stop';
      if (!there && !was) return [];
      const at = there ? trigger : (was?.trigger ?? 0);
      // A trigger order fires as the price crosses it, from wherever it was: so while it waits, from where the price is
      // now. OKX says where it was as the order was placed, which may be on the other side of one moved since.
      const now = (open && (this.hub.marks[m.coin] || midOf(this.hub.books[m.coin]))) || num(o.last);
      const rises = pair ? tp !== buy : !open && was ? was.triggerCondition.startsWith('≥') : at > now;
      const profit = pair ? tp : now > 0 && rises !== buy;
      const fired = o.state === 'effective' && (!pair || !o.actualSide || o.actualSide === part);
      const kind = o.ordType === 'move_order_stop' ? 'Trailing Stop' : `${profit ? 'Take Profit' : 'Stop'} ${price > 0 ? 'Limit' : 'Market'}`;
      return [
        {
          id,
          open: open && there,
          order: { coin: m.coin, cloid: o.algoClOrdId || null, buy, price: Math.max(0, price), size, origSize: size, kind, trigger: at, triggerCondition: pair || now > 0 ? `${rises ? '≥' : '≤'} ${at}` : '', reduceOnly: reduces, positionTpsl: whole, tif: null, time: num(o.cTime), status: fired ? 'triggered' : 'canceled', statusTime: num(o.uTime) || Date.now() },
          ...(/failed$/.test(o.state) ? { why: `it did not go through when its trigger was reached: ${refusal(o.failCode, '')}` } : {}),
        },
      ];
    });
  }

  // ---- orders ----

  protected override wrongMode = (no: string) => /posSide/.test(no);

  /** Cross or isolated for an order: its position's, else the coin's as it was set. */
  private mode(m: Market): string {
    if (isSpot(m.coin)) return this.level === '3' || this.level === '4' ? 'cross' : 'cash';
    const held = [...this.positions.values()].find((p) => p.coin === m.coin);
    return (held ? held.cross : (this.setUp.get(m.symbol)?.cross ?? true)) ? 'cross' : 'isolated';
  }

  /** What every order says of its side: hedge mode names the position, one-way mode says what only reduces. */
  private side = (m: Market, buy: boolean, reduce: boolean): Params => ({ tdMode: this.mode(m), side: buy ? 'buy' : 'sell', ...(isSpot(m.coin) ? {} : this.hedge ? { posSide: buy !== reduce ? 'long' : 'short' } : reduce ? { reduceOnly: true } : {}), ...(PARTNER.okx ? { tag: PARTNER.okx } : {}) });

  protected async send(asks: Ask[]): Promise<(string | null)[]> {
    if (this.level === '1' && !isSpot(asks[0]!.m.coin)) return asks.map(() => SPOT_MODE);
    const rows = asks.map((a) => ({
      m: a.m,
      row: {
        ...this.side(a.m, a.buy, a.reduceOnly),
        ordType: TIF_IN[a.tif],
        sz: qty(a.m, a.size),
        px: px(a.m, a.price),
        clOrdId: a.id,
        // At the market, a price past OKX's band is brought to its edge; a limit's own price is never changed.
        ...(a.market ? { pxAmendType: '1' } : {}),
        ...(a.tp || a.sl ? { attachAlgoOrds: [{ attachAlgoClOrdId: clientId(), ...(a.tp ? this.leg(a.m, 'tp', a.tp) : {}), ...(a.sl ? this.leg(a.m, 'sl', a.sl) : {}) }] } : {}),
      } as unknown as Params,
    }));
    const no = rows.length === 1 ? [(await this.order('order', rows)).error] : await this.many('batch-orders', rows);
    if (!this.streaming()) void this.snapshot();
    return no;
  }

  /** A TP or SL leg: at the mark price, then at the market (or at `limit`). */
  private leg = (m: Market, part: 'tp' | 'sl', at: number, limit = 0, by = 'mark'): Params => ({ [`${part}TriggerPx`]: px(m, at), [`${part}OrdPx`]: limit > 0 ? px(m, limit) : '-1', [`${part}TriggerPxType`]: by });

  private async algo(m: Market, params: Params): Promise<string | null> {
    if (this.level === '1' && !isSpot(m.coin)) return SPOT_MODE;
    const r = await this.rest('POST', 'trade/order-algo', { instId: m.symbol, algoClOrdId: clientId(), ...params });
    if (!this.streaming()) void this.snapshot();
    return r.error;
  }

  /** It goes with its position: one left behind would close what is opened after it. Portfolio margin takes no such word. */
  private tied = (): Params => (this.level === '4' ? {} : { reduceOnly: true, cxlOnClosePos: true });

  protected sendStop(a: StopAsk): Promise<string | null> {
    const side = this.side(a.m, a.buy, a.reduceOnly);
    // One that only reduces is a TP / SL to OKX; one that may open is a trigger order.
    if (a.reduceOnly) return this.algo(a.m, { ...side, ...this.tied(), ordType: 'conditional', sz: qty(a.m, a.size), ...this.leg(a.m, a.tp ? 'tp' : 'sl', a.trigger, a.limit ? a.price : 0, 'last') });
    return this.algo(a.m, { ...side, ordType: 'trigger', sz: qty(a.m, a.size), triggerPx: px(a.m, a.trigger), triggerPxType: 'last', orderPx: a.limit ? px(a.m, a.price) : '-1' });
  }

  private named = (r: Ref): Params => (r.id ? { ordId: r.id } : { clOrdId: r.cid! });

  protected async amend(r: Ref, price: number): Promise<string | null> {
    return (await this.order('amend-order', [{ m: r.m, row: { ...this.named(r), newPx: px(r.m, price) } }])).error;
  }

  /** An algo order and which leg of it an id names: `a{algoId}:tp`. */
  private algoOf = (id: string): [algo: string, part: string] => [id.slice(1, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
  private twin = (id: string): string => (id.endsWith(':tp') ? id.replace(/tp$/, 'sl') : id.replace(/sl$/, 'tp'));

  protected async drop(refs: Ref[]): Promise<(string | null)[]> {
    const out = new Array<string | null>(refs.length).fill(null);
    const at = refs.map((_, i) => i);
    const isAlgo = (i: number) => refs[i]!.id?.startsWith('a') ?? false;
    const orders = at.filter((i) => !isAlgo(i));
    const no = orders.length ? await this.many('batch-cancel-orders', orders.map((i) => ({ m: refs[i]!.m, row: this.named(refs[i]!) }))) : [];
    orders.forEach((i, n) => (out[i] = no[n] ?? null));
    // A leg whose twin stays is taken off its order; else the order goes, once for both.
    const names = new Set(refs.map((r) => r.id));
    const alone = at.filter((i) => isAlgo(i) && this.open.has(this.twin(refs[i]!.id!)) && this.twin(refs[i]!.id!) !== refs[i]!.id && !names.has(this.twin(refs[i]!.id!)));
    await pooled(alone, 5, async (i) => {
      const [algoId, part] = this.algoOf(refs[i]!.id!);
      out[i] = await this.change(refs[i]!.m, algoId, part === 'tp' ? { newTpTriggerPx: '0', newTpOrdPx: '0' } : { newSlTriggerPx: '0', newSlOrdPx: '0' });
    });
    const gone = new Map<string, number[]>();
    for (const i of at.filter((x) => isAlgo(x) && !alone.includes(x))) {
      const [algoId] = this.algoOf(refs[i]!.id!);
      gone.set(algoId, [...(gone.get(algoId) ?? []), i]);
    }
    for (const part of chunks([...gone], 10)) {
      const r = await this.rest('POST', 'trade/cancel-algos', part.map(([algoId, is]) => ({ instId: refs[is[0]!]!.m.symbol, algoId })));
      part.forEach(([, is], n) => is.forEach((i) => (out[i] = r.each.length ? (r.each[n] ?? null) : r.error)));
    }
    if (!this.streaming()) void this.snapshot();
    return out;
  }

  private change = async (m: Market, algoId: string, set: Params) => (await this.rest('POST', 'trade/amend-algos', { instId: m.symbol, algoId, ...set })).error;

  private newLeg = (m: Market, tp: boolean, at: number, limit = 0): Params => {
    const p = limit > 0 ? px(m, limit) : '-1';
    return tp ? { newTpTriggerPx: px(m, at), newTpOrdPx: p } : { newSlTriggerPx: px(m, at), newSlOrdPx: p };
  };

  protected async moveTrigger(r: Ref & { id: string; order: OpenOrder }, trigger: number): Promise<string | null> {
    const { m, order: o } = r;
    if (o.kind === 'Trailing Stop') return 'A trailing stop follows the price by itself: tradoor does not move it';
    const [algoId, part] = this.algoOf(r.id);
    const limit = o.price > 0 ? o.price + (trigger - o.trigger!) : 0;
    if (part === 't') return this.change(m, algoId, { newTriggerPx: px(m, trigger), newOrdPx: limit > 0 ? px(m, limit) : '-1' });
    return this.change(m, algoId, this.newLeg(m, part === 'tp', trigger, limit));
  }

  protected async setExits(m: Market, p: Held, tp: number | null, sl: number | null, there: { tp?: Leg; sl?: Leg }): Promise<string | null> {
    const buy = p.size < 0;
    // OKX closes all of a position by fraction, whatever its size is by then; portfolio margin takes only a size.
    const all: Params = this.level === '4' ? { sz: qty(m, Math.abs(p.size)) } : { closeFraction: '1' };
    const on = (t: number | null, s: number | null) => this.algo(m, { ...this.side(m, buy, true), ordType: t !== null && s !== null ? 'oco' : 'conditional', ...all, ...(t !== null ? this.leg(m, 'tp', t) : {}), ...(s !== null ? this.leg(m, 'sl', s) : {}) });
    const old = [there.tp, there.sl].filter((l): l is Leg => !!l);
    if (!old.length) return on(tp, sl);
    const [wasTp, wasSl] = [there.tp?.order.trigger ?? null, there.sl?.order.trigger ?? null];
    const own = (l: Leg | undefined) => !!l && (l.order.positionTpsl || this.level === '4');
    // An entry's own, as large as the position is now but no larger once it grows: the whole position's goes on beside
    // it, and it goes. Where OKX takes no two, it is changed where it is, as below.
    if (!old.some(own)) {
      const no = await on(tp ?? wasTp, sl ?? wasSl);
      if (!no || unanswered(no)) return no ?? this.standIn(m, old);
    }
    // One order for a whole position: a leg that is there moves where it is.
    const stays = (l: Leg | undefined) => own(l) || (!!l && !old.some(own));
    if ((tp === null || stays(there.tp)) && (sl === null || stays(there.sl))) {
      const set = new Map<string, Params>();
      for (const [isTp, at, l] of [[true, tp, there.tp], [false, sl, there.sl]] as const) {
        if (at === null || !l) continue;
        const [algoId] = this.algoOf(l.id);
        set.set(algoId, { ...set.get(algoId), ...this.newLeg(m, isTp, at) });
      }
      const no = await pooled([...set], 2, ([algoId, params]) => this.change(m, algoId, params));
      return no.find((x) => x !== null) ?? null;
    }
    // A leg to add: the one order makes way for another with both.
    const off = async () => (await this.drop(old.map((l) => ({ m, id: l.id, cid: null, order: l.order })))).find((x) => x !== null) ?? null;
    return this.swap(off, () => on(tp ?? wasTp, sl ?? wasSl), () => on(wasTp, wasSl));
  }

  protected addExit(m: Market, p: Held, tp: boolean, at: number, size: number): Promise<string | null> {
    return this.algo(m, { ...this.side(m, p.size < 0, true), ...this.tied(), ordType: 'conditional', sz: qty(m, size), ...this.leg(m, tp ? 'tp' : 'sl', at) });
  }

  protected async setLeverage(m: Market, leverage: number, cross: boolean): Promise<string | null> {
    if (this.level === '1') return SPOT_MODE;
    const held = [...this.positions.values()].find((p) => p.coin === m.coin);
    if (held && held.cross !== cross) return `The ${m.coin} position is ${held.cross ? 'cross' : 'isolated'}: OKX changes that only once it is closed`;
    const set = { instId: m.symbol, lever: String(leverage), mgnMode: cross ? 'cross' : 'isolated' };
    // Isolated in hedge mode, the long and the short each have their own.
    const sides = !cross && this.hedge ? [{ posSide: 'long' }, { posSide: 'short' }] : [{}];
    for (const s of sides) {
      const r = await this.rest('POST', 'account/set-leverage', { ...set, ...s });
      if (r.error) return r.error;
    }
    return null;
  }

  protected async addMargin(m: Market, p: Held, usd: number): Promise<string | null> {
    return (await this.rest('POST', 'account/position/margin-balance', { instId: m.symbol, posSide: this.hedge ? p.side : 'net', type: 'add', amt: usd.toFixed(2) })).error;
  }

  // ---- what is over ----

  protected async lookUp(m: Market, cid: string): Promise<Seen | null | string> {
    const r = await this.rest('GET', 'trade/order', { instId: m.symbol, clOrdId: cid });
    if (r.error) return r.error;
    const t = r.data[0] ? this.told(r.data[0]) : null;
    return t && { ...t, avg: num(r.data[0].avgPx) };
  }

  protected async past(): Promise<PastOrder[]> {
    const lists = await Promise.all(['SWAP', 'SPOT'].map((instType) => this.rest('GET', 'trade/orders-history', { instType, limit: 100 })));
    return lists.flatMap((r) => r.data.flatMap((o) => this.told(o) ?? [])).filter((t) => !t.open).map((t) => ({ ...t.order, oid: this.idOf(t.id) }));
  }

  async fundingHistory(since: number): Promise<FundingPay[]> {
    const out: FundingPay[] = [];
    // A week is one list, three months another; a hundred at a time, back from the newest.
    const path = Date.now() - since > 7 * 86_400_000 ? 'account/bills-archive' : 'account/bills';
    for (let page = 0, after = ''; page < 30; page++) {
      const r = await this.rest('GET', path, { instType: 'SWAP', type: 8, limit: 100, after });
      if (r.error) throw new Error(r.error);
      out.push(...r.data.flatMap((f) => (num(f.ts) >= since ? (readFunding(f, (id) => this.hub.bySymbol.get(id)) ?? []) : [])));
      const last = r.data[r.data.length - 1];
      if (r.data.length < 100 || num(last.ts) < since) break;
      after = last.billId;
    }
    return out;
  }
}

/** One funding payment of OKX's bills: taken above zero, paid below. It gives no rate. */
export function readFunding(f: any, marketOf: (instId: string) => { coin: string; lot: number } | undefined): FundingPay | null {
  const m = marketOf(f.instId);
  // An isolated position's is taken from its own margin, not the account's balance.
  const amount = num(f.balChg) || num(f.posBalChg) || num(f.pnl);
  return String(f.type) === '8' && m && amount ? { coin: m.coin, time: num(f.ts), amount, rate: NaN, size: num((num(f.sz) * m.lot).toFixed(10)) } : null;
}

/** Tries a key on OKX, then keeps it: one let read and trade, and not withdraw. */
export async function okxImport(network: Network, label: string, apiKey: string, secret: string, passphrase: string, keep: Parameters<typeof keepKey>[0], env: Env): Promise<string | null> {
  const c: Creds = { k: apiKey.trim(), s: secret.trim(), p: passphrase };
  if (!c.k || !c.s || !c.p) return 'The API key, its secret and its passphrase are all needed';
  const reach = new Reach('OKX', 'okx', network === 'testnet');
  await reach.clock(`${REST}/api/v5/public/time`, (a) => num(a.data?.[0]?.ts));
  const path = '/api/v5/account/config';
  const headers = await signedHeaders(c, reach.now(), 'GET', path);
  const r = await reach.signed(env, REST, { method: 'GET', path, headers: reach.demo ? { ...headers, 'x-simulated-trading': '1' } : headers });
  if (r.refused) return r.refused;
  if (String(r.json.code) !== '0') return refusal(r.json.code, r.json.msg);
  const may = String(r.json.data?.[0]?.perm ?? '');
  if (!may.includes('trade')) return WORDS['50120']!;
  if (may.includes('withdraw')) return 'This API key may withdraw, which tradoor never needs: make one without it';
  return keepKey(keep, 'okx', network, label || 'OKX', c);
}
