/**
 * Bitget in the trade worker: USDT perpetuals and spot on its unified trading
 * account (UTA, API v3), on the real exchange or its demo. One hub a network: the
 * markets (read over public REST, which browsers may call), one public socket
 * for best bids and asks and the books a DOM draws. Each account has a
 * private socket of its own, logged in with an HMAC of its API secret:
 * orders, cancels and changes go over it, and its balance, positions,
 * orders, fills and TP / SL come back on it.
 *
 * WebSocket first: an order goes over the account's socket when it is logged
 * in, or is within 100 ms; otherwise over REST. Bitget refuses signed REST
 * calls from a browser (no CORS on its private routes), so REST goes through
 * tradoor's server (`/api/trade/bitget`), signed here: the server carries the
 * request and never sees the secret. REST also does what the socket cannot —
 * leverage, a position's TP / SL, the orders open before this page, history —
 * and stands in for the socket's streams while it will not log in.
 *
 * Spot trades on the same account, key and sockets, told apart by category: a
 * symbol alone does not say (BTCUSDT is both). It takes market and limit
 * orders; what the account owns is its `holdings`.
 *
 * Every order carries tradoor's partner code: `apiCode` on the socket (see
 * `../partner.ts`), `X-CHANNEL-API-CODE` added by the server on REST.
 */
import { PARTNER } from '../partner';
import { baseOf, isSpot, isUsdc, kindOf, LEFT, spotPair, usdcPerp, type AccountRef, type Fill, type FundingPay, type Guards, type Holding, type Link, type MarketInfo, type MarketKind, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Position } from '../protocol';
import { midOf, reprice } from '../reprice';
import { alive } from './alive';
import { carry, hmac256b64, queryOf } from './rest';
import { byRelay, Mover, proven, Route, routeOf, Unreached } from './route';
import { clientId, emptyState, ENDED, Follows, guard, isMarketId, isPartial, KEPT, marketBound, NO_SUCH, notNow, num, ownFault, partialSize, Reading, SPOT_REDUCE, SPOT_UNREAD, spotRefusal, USDC_UNREAD, throttle, TF_MS, type Candle, type Child, type ChildNow, type Conn, type Env, type Hub, type Look } from './common';
import { Kids, noneOr, OrderLists, Turns, type Asked } from './lists';

export const BITGET: Record<Network, { ws: string; app: string }> = {
  mainnet: { ws: 'wss://ws.bitget.com/v3/ws', app: 'https://www.bitget.com' },
  testnet: { ws: 'wss://wspap.bitget.com/v3/ws', app: 'https://www.bitget.com' },
};
const REST = 'https://api.bitget.com';
/** A market's category, as REST names it and as the sockets do. */
const CATEGORY: Record<MarketKind, string> = { perp: 'USDT-FUTURES', usdc: 'USDC-FUTURES', spot: 'SPOT' };
const categoryOf = (coin: string) => CATEGORY[kindOf(coin)];
const wsCategoryOf = (coin: string) => categoryOf(coin).toLowerCase();
const KINDS: MarketKind[] = ['perp', 'usdc', 'spot'];

/** Bitget does not document how its REST API takes a stop (a trigger order), so tradoor sends none. */
const NO_STOPS = 'Stop orders on Bitget are not in tradoor yet: place the entry with its TP / SL, or set the stop from the position';
/** How long an order waits for the account's socket before it goes over REST. */
const SOCKET_WAIT_MS = 100;

interface Market extends MarketInfo {
  symbol: string;
  tick: number;
  step: number;
  minQty: number;
}

/** An account's key as kept: the API key, its secret and passphrase, one JSON. */
interface Creds {
  k: string;
  s: string;
  p: string;
}

const enc = new TextEncoder();

/** Bitget's signature: HMAC-SHA256 in base64. */
export const sign = hmac256b64;

/** The docs give the login's time in ms and show it in seconds: the one that worked, kept. */
let loginUnit: 'ms' | 's' = 'ms';

/**
 * Whether Bitget answers this browser. Some networks block its names (a phone on an Indonesian carrier): there
 * every socket and call goes through tradoor's server instead, the public ones through its market relay, the
 * account's own through `/api/relay/ws/trade/bitget`, opened with a ticket. Found on the first try that fails. No
 * socket waits out the dead address again, but it is tried beside them, and they move back once it answers.
 */
const ROUTE = new Route(async () => {
  const read = fetch(`${REST}/api/v3/market/tickers?category=USDT-FUTURES&symbol=BTCUSDT`, { signal: AbortSignal.timeout(DIRECT_MS) }).then((r) => r.ok);
  const line = opened(`${BITGET.mainnet.ws}/public`, DIRECT_MS).then((ws) => proven(ws, 'ping', isPong).finally(() => ws.close()));
  return (await Promise.all([read, line])).every((yes) => yes);
});
/** How long Bitget itself gets to answer before the relay is tried: a blocked name fails at once or hangs. */
const DIRECT_MS = 4_000;
/** The relay's handshake crosses Cloudflare and the server: more time on a slow line. */
const RELAY_MS = 20_000;

const wsOrigin = () => self.location.origin.replace(/^http/, 'ws');

/** A socket, open: Bitget's own unless Bitget is blocked here, else tradoor's relay to it. `through`: a key bound to tradoor's server is good from there alone, so its line never moves. */
async function openSocket(direct: string, relayed: () => Promise<string>, through = false): Promise<WebSocket> {
  if (through) return opened(await relayed(), RELAY_MS);
  if (!ROUTE.blocked) {
    const ws = await opened(direct, DIRECT_MS).catch(() => null);
    if (ws) return ws;
    ROUTE.fail();
  }
  return byRelay(await opened(await relayed(), RELAY_MS), ROUTE);
}

function opened(url: string, ms: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => (ws.close(), reject(new Error('no answer'))), ms);
    ws.onopen = () => (clearTimeout(timer), (ws.onerror = ws.onclose = null), resolve(ws));
    ws.onerror = ws.onclose = () => (clearTimeout(timer), reject(new Error('closed')));
  });
}

/** The public socket through tradoor's market relay. */
const publicRelay = (network: Network) => `${wsOrigin()}/api/relay/ws?venue=bitget-uta${network === 'testnet' ? '-demo' : ''}`;

/** The account's socket through tradoor's server, with a ticket asked for with the session: a socket carries no header. */
async function privateRelay(auth: () => Record<string, string>, network: Network): Promise<string> {
  const res = await fetch('/api/trade/bitget/ticket', { method: 'POST', headers: auth() });
  const j = await res.json().catch(() => null);
  if (typeof j?.ticket !== 'string') throw new Error(j?.error ?? `tradoor's server answered ${res.status}`);
  return `${wsOrigin()}/api/relay/ws/trade/bitget?ticket=${j.ticket}${network === 'testnet' ? '&demo=true' : ''}`;
}

/** A plain GET of Bitget's market data: Bitget's own, or through tradoor's relay where it is blocked. */
async function getPublic(url: string): Promise<Response> {
  if (!ROUTE.blocked) {
    // The wait is for an answer to begin: a long list may take longer to arrive on a slow line, and that is no block.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), DIRECT_MS);
    try {
      return await fetch(url, { signal: abort.signal });
    } catch {
      ROUTE.fail();
    } finally {
      clearTimeout(timer);
    }
  }
  return fetch(`/api/relay/rest?url=${encodeURIComponent(url)}`);
}

/** A private socket, logged in: resolves once Bitget says so, rejects with its words. */
function login(network: Network, auth: () => Record<string, string>, c: Creds, through = false): Promise<WebSocket> {
  const attempt = async (unit: 'ms' | 's') => {
    let ws: WebSocket;
    try {
      ws = await openSocket(`${BITGET[network].ws}/private`, () => privateRelay(auth, network), through);
    } catch (e) {
      throw new Unreached(`Bitget could not be reached${ROUTE.blocked && !through ? ', nor through tradoor' : ''}: ${e instanceof Error ? e.message : e}`);
    }
    return new Promise<WebSocket>((resolve, reject) => {
      const timer = setTimeout(() => (ws.close(), reject(new Unreached('Bitget did not answer the login'))), 10_000);
      void (async () => {
        const ts = String(unit === 'ms' ? Date.now() : Math.floor(Date.now() / 1000));
        ws.send(JSON.stringify({ op: 'login', args: [{ apiKey: c.k, passphrase: c.p, timestamp: ts, sign: await sign(c.s, `${ts}GET/user/verify`) }] }));
      })();
      ws.onmessage = (e) => {
        const m = parse(e.data);
        if (m?.event === 'login' && String(m.code) === '0') {
          clearTimeout(timer);
          loginUnit = unit;
          ws.onmessage = null;
          resolve(ws);
        } else if (m?.event === 'error') {
          clearTimeout(timer);
          ws.close();
          reject(Object.assign(new Error(loginWords(m)), { code: String(m.code) }));
        }
      };
      ws.onerror = ws.onclose = () => (clearTimeout(timer), reject(new Error('Bitget closed the line during the login')));
    });
  };
  return attempt(loginUnit).catch((e: Error & { code?: string }) => {
    // A key Bitget does not know is not a matter of the clock: only another refusal tries the other unit.
    if (e.code === undefined || e.code === '30011') throw e;
    return attempt(loginUnit === 'ms' ? 's' : 'ms');
  });
}

const isPong = (raw: unknown) => raw === 'pong';
const parse = (d: unknown): any => {
  if (typeof d !== 'string' || d === 'pong') return null;
  try {
    return JSON.parse(d);
  } catch {
    return null;
  }
};

const loginWords = (m: any) => (String(m.code) === '30011' ? 'Bitget does not know this API key (a demo key works on Demo only, a real one on the real exchange)' : String(m.code) === '30012' || /passphrase/i.test(m.msg) ? 'Wrong passphrase for this API key' : String(m.code) === '30013' || /sign/i.test(m.msg) ? 'Wrong secret for this API key' : `Bitget refused the login: ${m.msg ?? m.code}`);

const NO_EXIT = 'Bitget has no such order: this TP or SL fired, or is off already';
/** Bitget's refusals in words, where its own are terse. */
const WORDS: Record<string, string> = {
  '12001': 'Not enough balance for it',
  '25000': ownFault('Bitget'),
  '25001': ownFault('Bitget'),
  '40762': 'Larger than the balance allows',
  '45110': "Under Bitget's smallest order for this market",
  '43027': "Under Bitget's smallest order for this market",
  '40774': 'The account is in hedge mode and the order is not, or the other way round: switch it on Bitget',
  '40014': "The API key lacks a permission this needs: on Bitget's API page give it UTA trade and UTA management, read-write",
  '25232': 'Reduce only, and there is no position for it to reduce',
  '25212': 'That order id is in use',
  '22046': "Past Bitget's lowest price for now",
  '22047': "Past Bitget's highest price for now",
  '40815': 'A buy above the best bid is refused here',
  '40816': 'A sell under the best ask is refused here',
  '45118': 'Too many open orders on this market',
  '22001': 'Bitget has no such order',
  '25204': 'Bitget has no such order',
  // A TP / SL: it fired, was cancelled, or went with its position.
  '25575': NO_EXIT,
  '25576': NO_EXIT,
  '25577': NO_EXIT,
  '25578': NO_EXIT,
  '25597': NO_EXIT,
  '30004': 'Not logged in yet: try again',
  '40037': 'Bitget no longer knows this API key: it was deleted or has expired. Make a new key on Bitget, then remove this account and add it again',
  '40006': 'Bitget no longer knows this API key: it was deleted or has expired. Make a new key on Bitget, then remove this account and add it again',
};
export const refusal = (code: unknown, msg: unknown) => WORDS[String(code)] ?? (msg ? `${msg} (${code})` : `Refused (${code})`);

/**
 * A signed request to Bitget's private REST API, carried by tradoor's server.
 * Signed as Bitget asks: time, method, path, the query (sorted, unencoded) and
 * the body, an HMAC-SHA256 of them with the secret, in base64.
 */
async function relay(env: Env, network: Network, c: Creds, method: 'GET' | 'POST', path: string, params: Record<string, string | number | undefined>): Promise<{ error: string | null; data: any }> {
  const ts = String(Date.now());
  const { query, body, text } = prehash(ts, method, path, params);
  const signature = await sign(c.s, text);
  const r = await carry(env, 'bitget', network === 'testnet', { method, path, query, body, headers: { 'ACCESS-KEY': c.k, 'ACCESS-SIGN': signature, 'ACCESS-TIMESTAMP': ts, 'ACCESS-PASSPHRASE': c.p } });
  if (r.refused) return { error: r.refused, data: null };
  if (String(r.json.code) !== '00000') return { error: refusal(r.json.code, r.json.msg), data: r.json.data ?? null };
  return { error: null, data: r.json.data };
}

/** What a REST request signs: the query (sorted, unencoded) for a GET, the JSON body for a POST; empty values left out. */
export function prehash(ts: string, method: 'GET' | 'POST', path: string, params: Record<string, string | number | undefined>): { query: string; body: string; text: string } {
  const kept = Object.fromEntries(Object.entries(params).flatMap(([k, v]) => (v === undefined || v === '' ? [] : [[k, String(v)]])));
  const query = method === 'GET' ? queryOf(params) : '';
  const body = method === 'POST' ? JSON.stringify(kept) : '';
  return { query, body, text: `${ts}${method}${path}${query ? `?${query}` : ''}${body}` };
}

/**
 * What a perpetual's fill did. Bitget has a word for each way it happens (its enumeration of `tradeSide`): `close`,
 * `close_long`, and for what it did itself `reduce_…`, `burst_…`, `delivery_…` and `…_adl_…`. In one-way mode a
 * trader's own is `buy_single` or `sell_single`, of an open and of a close alike: one that made or lost money
 * closed, and any other is told as the buy or the sell it was (`fillNames` works out which from the position).
 */
export const didOf = (f: { side: string; tradeSide?: string; holdSide?: string; execPnl?: unknown }, hedge: boolean): string => {
  const word = String(f.tradeSide ?? '');
  const buy = f.side === 'buy';
  const closing = num(f.execPnl) !== 0 || /close|reduce|burst|delivery|adl/.test(word);
  if (!closing && !hedge && !/long|short/.test(word)) return buy ? 'Buy' : 'Sell';
  const side = /long|short/.exec(word)?.[0] ?? ((hedge && f.holdSide) || (closing === buy ? 'short' : 'long'));
  return `${closing ? 'Close' : 'Open'} ${side === 'short' ? 'Short' : 'Long'}`;
};

/** A socket's order, as REST takes it: the same fields, but reduce-only in lower case and TP / SL in camel case. */
export const restOrder = ({ reduceOnly, takeprofit, stoploss, ...o }: Record<string, string>): Record<string, string> => ({ category: CATEGORY.perp, ...o, ...(reduceOnly ? { reduceOnly: 'yes' } : {}), ...(takeprofit ? { takeProfit: takeprofit } : {}), ...(stoploss ? { stopLoss: stoploss } : {}) });
const REST_OF: Record<string, string> = { 'place-order': '/api/v3/trade/place-order', 'batch-place': '/api/v3/trade/place-order', 'cancel-order': '/api/v3/trade/cancel-order', 'batch-cancel': '/api/v3/trade/cancel-order', 'modify-order': '/api/v3/trade/modify-order' };

/** A position as REST lists it, in the socket's names. */
const restPosition = (p: any) => ({ ...p, size: p.size ?? p.total, liqPrice: p.liqPrice ?? p.liquidationPrice, marginSize: p.marginSize ?? p.positionBalance, totalFundingFee: p.totalFundingFee ?? p.totalFunding });

export class BitgetHub implements Hub {
  markets = new Map<string, MarketInfo>();
  byCoin = new Map<string, Market>();
  /** The perpetuals, by symbol: USDC's are named apart from USDT's, `BTCPERP` beside `BTCUSDT`. */
  bySymbol = new Map<string, Market>();
  /** The spot markets, by symbol: the perpetuals' share their names. */
  spotBySymbol = new Map<string, Market>();
  /** Whether the perpetuals priced in USDC are in yet. */
  usdc: 'coming' | 'there' = 'coming';
  books: Record<string, { bid: number; ask: number }> = {};
  /** Each coin's mark price, from its ticker: what a position's PnL is worked out at. */
  marks: Record<string, number> = {};
  link: Link = 'closed';
  private ws: WebSocket | null = null;
  private retry = 0;
  private pingAt = 0;
  private conns = new Map<string, BitgetConn>();
  private followed = new Set<string>();
  private ladders = new Set<string>();
  private sides = new Map<string, { bids: Map<number, number>; asks: Map<number, number> }>();
  private depthOut = new Map<string, () => void>();
  private closed = false;
  /** Its way back off tradoor's relay, one for both networks. */
  readonly route = ROUTE;
  private leave = () => {};
  private mover = new Mover({ open: () => this.line(), ping: 'ping', pong: isPong, take: (sock) => this.adopt(sock) });
  private sayBooks = throttle(80, () => this.env.say({ t: 'books', venue: 'bitget', network: this.network, books: this.books }));

  constructor(
    readonly network: Network,
    readonly env: Env,
  ) {}

  get api() {
    return BITGET[this.network];
  }

  /** Public REST: plain GETs, which Bitget lets a browser make. */
  async get(path: string): Promise<any> {
    const res = await getPublic(`${REST}${path}`);
    const body = await res.json().catch(() => ({ code: res.status, msg: `Bitget answered ${res.status}` }));
    if (body.code !== '00000') throw new Error(body.msg ?? `Bitget answered ${body.code}`);
    return body.data;
  }

  async start() {
    // The demo trades the real exchange's symbols, so one list does for both.
    this.listPerps((await this.get(`/api/v3/market/instruments?category=${CATEGORY.perp}`)) as any[]);
    this.leave = this.route.start();
    void this.connect();
    // After USDT's perpetuals, which wait for nothing of the others.
    void this.startUsdc();
    void this.startSpot();
  }

  private listPerps(list: any[]) {
    for (const i of list) {
      if (i.status !== 'online' || !/^USD[TC]$/.test(i.quoteCoin) || i.type !== 'perpetual') continue;
      const coin = i.quoteCoin === 'USDC' ? usdcPerp(i.baseCoin) : String(i.symbol).replace(/USDT$/, '');
      const pxDecimals = num(i.pricePrecision);
      const m: Market = {
        coin,
        symbol: i.symbol,
        szDecimals: num(i.quantityPrecision),
        pxDecimals,
        maxLeverage: num(i.maxLeverage) || 1,
        minUsd: num(i.minOrderAmount) || 5,
        tick: num(i.priceMultiplier) || 10 ** -pxDecimals,
        step: num(i.quantityMultiplier) || 10 ** -num(i.quantityPrecision),
        minQty: num(i.minOrderQty),
      };
      this.byCoin.set(coin, m);
      this.bySymbol.set(m.symbol, m);
      this.markets.set(coin, m);
    }
    this.sayMarkets();
  }

  /** The perpetuals priced in USDC, read once; tried again every 30 s until they come. */
  private async startUsdc() {
    if (this.closed) return;
    try {
      this.listPerps((await this.get(`/api/v3/market/instruments?category=${CATEGORY.usdc}`)) as any[]);
    } catch {
      return void setTimeout(() => void this.startUsdc(), 30_000);
    }
    this.usdc = 'there';
    this.follows.refresh();
    for (const c of this.conns.values()) c.usdcRead();
  }

  private sayMarkets() {
    this.env.say({ t: 'markets', venue: 'bitget', network: this.network, markets: [...this.byCoin.values()].map(({ coin, szDecimals, pxDecimals, maxLeverage, minUsd }) => ({ coin, szDecimals, pxDecimals, maxLeverage, minUsd })) });
  }

  /** The spot markets priced in USDT, read once; tried again every 30 s until they come. Its tokenised stocks are
   *  left out: they trade by the US market's hours and their orders cannot be changed. */
  private async startSpot() {
    if (this.closed) return;
    let list: any[];
    try {
      list = (await this.get('/api/v3/market/instruments?category=SPOT')) as any[];
    } catch {
      return void setTimeout(() => void this.startSpot(), 30_000);
    }
    for (const i of list) {
      if (i.status !== 'online' || i.quoteCoin !== 'USDT' || i.isReality === 'yes') continue;
      const pxDecimals = num(i.pricePrecision);
      const szDecimals = num(i.quantityPrecision);
      const m: Market = { coin: spotPair(i.baseCoin), symbol: i.symbol, szDecimals, pxDecimals, maxLeverage: 1, minUsd: num(i.minOrderAmount) || 1, tick: 10 ** -pxDecimals, step: 10 ** -szDecimals, minQty: num(i.minOrderQty) };
      this.byCoin.set(m.coin, m);
      this.spotBySymbol.set(m.symbol, m);
      this.markets.set(m.coin, m);
    }
    this.sayMarkets();
    this.follows.refresh();
    for (const c of this.conns.values()) c.spotRead();
  }

  add(conn: Conn) {
    const c = conn as unknown as BitgetConn;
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
    this.mover.use(null);
    this.ws?.close();
    this.ws = null;
    for (const c of this.conns.values()) c.unsubscribe();
  }

  private open = () => this.ws?.readyState === WebSocket.OPEN;

  private setLink(l: Link) {
    if (this.link === l) return;
    this.link = l;
    this.env.say({ t: 'link', venue: 'bitget', network: this.network, link: l });
  }

  private send(msg: object) {
    if (this.open()) this.ws!.send(JSON.stringify(msg));
  }

  private topics = (coins: Iterable<string>, topic: string) => [...coins].flatMap((c) => (this.byCoin.has(c) ? [{ instType: wsCategoryOf(c), topic, symbol: this.byCoin.get(c)!.symbol }] : []));

  /** Subscribes or not, fifty to a message: Bitget counts messages, fifty in five seconds. */
  private ask(op: 'subscribe' | 'unsubscribe', args: object[]) {
    for (let i = 0; i < args.length; i += 50) this.send({ op, args: args.slice(i, i + 50) });
  }

  private line = () => openSocket(`${this.api.ws}/public`, async () => publicRelay(this.network));

  private async connect() {
    if (this.closed) return;
    this.setLink('connecting');
    let sock: WebSocket;
    try {
      sock = await this.line();
    } catch {
      this.setLink('closed');
      setTimeout(() => void this.connect(), [1000, 2000, 5000, 10_000][Math.min(this.retry++, 3)]);
      return;
    }
    if (this.closed) return sock.close();
    this.retry = 0;
    this.adopt(sock);
  }

  /** The socket from here on, in place of the one there was: the coins followed asked for on it, and the line timed. */
  private adopt(sock: WebSocket) {
    const old = this.ws;
    this.ws = sock;
    old?.close();
    this.setLink('open');
    this.ask('subscribe', [...this.topics(this.followed, 'ticker'), ...this.topics(this.ladders, 'books50')]);
    // A ping every five seconds keeps the socket (Bitget drops it after two minutes without) and times the line.
    const ping = () => this.open() && ((this.pingAt = performance.now()), sock.send('ping'));
    ping();
    alive(sock, 5_000, ping, isPong);
    // The first answer waits for the relay's own line to open: the next is timed.
    let warm = false;
    sock.onmessage = (e) => {
      if (this.ws !== sock) return;
      if (e.data === 'pong') {
        if (!warm) return (warm = true), void ping();
        if (this.pingAt) this.env.say({ t: 'rtt', venue: 'bitget', network: this.network, ms: Math.round(performance.now() - this.pingAt), relayed: !!routeOf(sock) });
        this.pingAt = 0;
        return;
      }
      this.onMessage(parse(e.data));
    };
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.mover.use(null);
      // Old prices are none: an order asks Bitget for the price now instead.
      for (const c of Object.keys(this.books)) delete this.books[c];
      this.setLink('closed');
      setTimeout(() => void this.connect(), [1000, 2000, 5000, 10_000][Math.min(this.retry++, 3)]);
    };
    this.mover.use(sock);
  }

  private onMessage(m: any) {
    if (!m?.arg || !Array.isArray(m.data)) return;
    const market = (m.arg.instType === 'spot' ? this.spotBySymbol : this.bySymbol).get(m.arg.symbol);
    if (!market) return;
    if (m.arg.topic === 'ticker') {
      const t = m.data[0];
      if (!t) return;
      this.books[market.coin] = { bid: num(t.bid1Price), ask: num(t.ask1Price) };
      if (num(t.markPrice) > 0) this.marks[market.coin] = num(t.markPrice);
      for (const c of this.conns.values()) c.priced();
      this.sayBooks();
    } else if (m.arg.topic === 'books50') this.readBook(market.coin, m.data[0], m.action === 'snapshot');
  }

  /** The book as a snapshot, then changes: a size of 0 takes a level away. */
  private readBook(coin: string, ob: any, snapshot: boolean) {
    if (!ob) return;
    let s = this.sides.get(coin);
    if (!s || snapshot) this.sides.set(coin, (s = { bids: new Map(), asks: new Map() }));
    for (const [key, side] of [['b', s.bids], ['a', s.asks]] as const)
      for (const [p, q] of (ob[key] ?? []) as [string, string][]) {
        if (num(q) > 0) side.set(num(p), num(q));
        else side.delete(num(p));
      }
    let say = this.depthOut.get(coin);
    if (!say) {
      say = throttle(100, () => {
        const cur = this.sides.get(coin);
        if (!cur) return;
        const bids = [...cur.bids].sort((x, y) => y[0] - x[0]).slice(0, 30);
        const asks = [...cur.asks].sort((x, y) => x[0] - y[0]).slice(0, 30);
        this.env.say({ t: 'depth', venue: 'bitget', network: this.network, coin, bids, asks });
      });
      this.depthOut.set(coin, say);
    }
    say();
  }

  private follows = new Follows((c, t, l) => this.apply(c, t, l));
  follow(coins: string[], tickets: { account: string; coin: string }[], ladders: string[] = []) {
    this.follows.panels(coins, tickets, ladders);
  }
  want(owner: string, coins: string[]) {
    this.follows.want(owner, coins);
  }

  private apply(coins: string[], tickets: { account: string; coin: string }[], ladders: string[]) {
    const nextLadders = new Set(ladders.filter((c) => this.byCoin.has(c)));
    this.ask('unsubscribe', this.topics([...this.ladders].filter((c) => !nextLadders.has(c)), 'books50'));
    for (const c of this.ladders) if (!nextLadders.has(c)) this.sides.delete(c);
    this.ask('subscribe', this.topics([...nextLadders].filter((c) => !this.ladders.has(c)), 'books50'));
    this.ladders = nextLadders;
    const next = new Set([...coins, ...tickets.map((t) => t.coin)].filter((c) => this.byCoin.has(c)));
    this.ask('unsubscribe', this.topics([...this.followed].filter((c) => !next.has(c)), 'ticker'));
    this.ask('subscribe', this.topics([...next].filter((c) => !this.followed.has(c)), 'ticker'));
    this.followed = next;
  }

  async candles(coin: string, tf: string, count: number): Promise<Candle[]> {
    const m = this.byCoin.get(coin);
    if (!m || !TF_MS[tf]) return [];
    const interval = tf.replace(/h$/, 'H').replace(/d$/, 'D');
    const rows = (await this.get(`/api/v3/market/candles?category=${categoryOf(coin)}&symbol=${m.symbol}&interval=${interval}&limit=${Math.min(count, 1000)}`)) as string[][];
    return rows.map((r) => ({ t: num(r[0]), o: num(r[1]), h: num(r[2]), l: num(r[3]), c: num(r[4]), usd: num(r[6]) })).sort((a, b) => a.t - b.t);
  }

  /** The best bid and ask now: the stream's, or asked for when the coin is not followed. */
  async best(coin: string): Promise<{ bid: number; ask: number }> {
    const b = this.books[coin];
    if (b && b.bid > 0 && b.ask > 0) return b;
    const m = this.byCoin.get(coin);
    if (!m) throw new Error(`${coin} is not traded on Bitget`);
    const t = ((await this.get(`/api/v3/market/tickers?category=${categoryOf(coin)}&symbol=${m.symbol}`)) as any[])[0];
    const fresh = { bid: num(t?.bid1Price), ask: num(t?.ask1Price) };
    if (!(fresh.bid > 0 && fresh.ask > 0)) throw new Error(`No price for ${coin}`);
    return fresh;
  }
}

/** A client order id of tradoor's own: Bitget takes up to 32 of [0-9A-Za-z_:#-+]. */
const clientOid = (market = false) => clientId('', market);

const TIF_IN: Record<string, string> = { Gtc: 'gtc', Alo: 'post_only', Ioc: 'ioc' };
const TIF_OUT: Record<string, string> = { gtc: 'Gtc', post_only: 'Alo', ioc: 'Ioc', fok: 'Ioc' };
const yes = (v: unknown) => String(v).toLowerCase() === 'yes';
/** An order's states: on the book, and over. */
const LIVE = /^(new|live|partially_filled)$/;
const OVER = /^(filled|cancell?ed|rejected|expired)$/;

export class BitgetConn implements Conn {
  state = emptyState();
  private ws: WebSocket | null = null;
  private stopped = true;
  private retry = 0;
  private timer = 0;
  private mover = new Mover({ open: () => this.line(), ping: 'ping', pong: isPong, idle: () => !this.waiting.size, take: (sock) => this.adopt(sock) });
  /** The equity less the positions' PnL when last read: with each position re-priced, equity moves with it. */
  private equityBase: number | null = null;
  /** Read the balance again soon: after an order, fill or position change, its margin and what is free have moved. */
  private balanceSoon = throttle(1000, () => void this.readBalance());
  /** Requests on the socket waiting for their answer, by id. */
  private waiting = new Map<string, (m: any) => void>();
  private seq = 0;
  /** Waiting for the socket to be logged in. */
  private ready: Promise<void> = new Promise(() => {});
  private readyNow: () => void = () => {};
  /** Bitget's order ids are 19 digits, past what a number holds: each gets a small one of tradoor's. */
  private ids = new Map<string, number>();
  private orderIds = new Map<number, string>();
  private positions = new Map<string, Position & { posSide: string }>();
  /** Each one's maintenance margin rate, as last told. */
  private maints = new Map<string, number>();
  /** When the stream last told of the positions. */
  private heldAt = 0;
  /** Standing in for the socket's streams while it will not log in. */
  private poller = 0;
  private lists = new OrderLists();
  private open = this.lists.open;
  private exitsOpen = new Map<string, OpenOrder>();
  /** The same of what else is read whole: an older answer landing later is dropped. */
  private turns = { exits: new Turns(), positions: new Turns(), usdc: new Turns(), balance: new Turns() };
  /** Algos' orders, by client id. */
  private kids = new Kids();
  /** The account to be read again, as a part of it was not answered; how often that was so in a row. */
  private again = 0;
  private unread = 0;
  private hedge = false;
  /** Each market's leverage and margin as set on Bitget (its account settings), by symbol: a coin with no position open keeps what was set. */
  private setUp = new Map<string, { leverage: number; cross: boolean }>();
  /** Free to open positions with: in the markets priced in USDT, and in those priced in USDC. */
  private available = 0;
  private usdcFree = 0;
  /** What is free of each dollar, as Bitget last said it; and the equity it counts as margin, less than the whole where a coin owned is none. */
  private cash = { USDT: 0, USDC: 0 };
  private counted: number | null = null;
  /** USDT and USDC are one pool of margin (its stablecoin and multi-asset margin modes); apart until Bitget says so. */
  private pooled = false;
  /** The account has, or had, something in the markets priced in USDC. */
  private usdc = false;
  /** Its positions there were read; and its stream has told of one, so it tells of them all. */
  private usdcKnown = false;
  private usdcTold = false;
  private usdcSoon = throttle(1000, () => void this.readUsdc());
  /** The second look after the last order or fill there: the list can be a moment behind them. */
  private usdcLate = 0;
  private owned = new Map<string, Holding>();
  /** Its open spot orders were read, or the key may not read them. */
  private spotKnown = false;
  private page = new Reading((why) => this.hub.env.say({ t: 'unread', account: this.ref.id, why }));
  private changed = throttle(50, () => {
    this.state.at = Date.now();
    this.hub.env.say({ t: 'state', account: this.ref.id, state: this.state });
  });

  constructor(
    public ref: AccountRef,
    private hub: BitgetHub,
  ) {
    this.renew();
  }

  private renew() {
    this.ready = new Promise((r) => (this.readyNow = r));
  }

  private idOf(orderId: string): number {
    let n = this.ids.get(orderId);
    if (n === undefined) {
      n = this.ids.size + 1;
      this.ids.set(orderId, n);
      this.orderIds.set(n, orderId);
    }
    return n;
  }

  /** The key for one use: read, parsed, and its bytes wiped. */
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

  subscribe() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  unsubscribe() {
    this.stopped = true;
    clearInterval(this.poller);
    this.poller = 0;
    clearTimeout(this.timer);
    clearTimeout(this.again);
    this.again = 0;
    this.mover.use(null);
    this.ws?.close();
    this.ws = null;
  }

  /** The spot markets came after the account: what it owns and its spot orders, read against them. */
  spotRead() {
    this.listHoldings();
    if (this.ws) void this.snapshot(false);
    this.balanceSoon();
  }

  /** The markets priced in USDC came after the account: its positions, orders and fills there. */
  usdcRead() {
    if (this.ws) void this.snapshot(false, true);
  }

  /** An order's or a fill's market: spot's share the perpetuals' names, so its category says. */
  private marketOf(o: any): Market | undefined {
    const category = String(o.category ?? '').toLowerCase();
    if (category === 'margin') return undefined;
    const m = category === 'spot' ? this.hub.spotBySymbol?.get(o.symbol) : this.hub.bySymbol.get(o.symbol);
    if (m && isUsdc(m.coin)) this.usdc = true;
    return m;
  }

  private async readBalance() {
    const n = this.turns.balance.ask();
    if (!this.stopped && this.ref.mode === 'trade') this.readAssets(await this.rest('GET', '/api/v3/account/assets', {}).catch(() => null), n);
  }

  /** The balance as REST answers it. */
  private readAssets(a: any, n: number) {
    if (a && !a.error && a.data && this.turns.balance.takes(n)) this.readAccount({ ...a.data, totalEquity: a.data.accountEquity, coin: a.data.assets }, true);
  }

  /** A socket of the account's, logged in. */
  private line = async () => login(this.hub.network, this.hub.env.auth, await this.creds(), !!this.ref.bound);

  private async connect() {
    if (this.stopped) return;
    let sock: WebSocket;
    try {
      sock = await this.line();
    } catch (e) {
      // Locked keys or a refusal: tried again, slower each time, until the keys open or the key is fixed.
      const msg = e instanceof Error ? e.message : String(e);
      if (!/locked/.test(msg) && this.retry === 0) this.hub.env.say({ t: 'error', message: `${this.ref.label}: ${msg}` });
      if (!/locked/.test(msg)) this.pollSoon();
      this.timer = setTimeout(() => void this.connect(), [5000, 15_000, 30_000, 60_000][Math.min(this.retry++, 3)]) as unknown as number;
      return;
    }
    if (this.stopped) return sock.close();
    this.retry = 0;
    this.adopt(sock);
  }

  /** The logged-in socket from here on, in place of the one there was: what is open read again, and the account's streams asked for on it. */
  private adopt(sock: WebSocket) {
    const old = this.ws;
    this.ws = sock;
    old?.close();
    clearInterval(this.poller);
    this.poller = 0;
    // What the socket does not push on subscribing: the orders and TP / SL already open, the latest fills, and the
    // leverage each market is set to. Asked for after it, so nothing falls between the two.
    sock.send(JSON.stringify({ op: 'subscribe', args: ['account', 'position', 'order', 'fill'].map((topic) => ({ instType: 'UTA', topic })).concat([{ instType: 'UTA', topic: 'strategy-order', symbol: 'default' } as never]) }));
    void this.snapshot(false, true);
    // With each ping the balance read again too: Bitget's account push does not come for every move. And the positions:
    // a cross one's liquidation price moves with the others, which is not told.
    alive(sock, 25_000, () => (sock.send('ping'), this.balanceSoon(), void this.readHeld(), this.usdc && this.usdcSoon()), isPong);
    sock.onmessage = (e) => this.ws === sock && this.onMessage(parse(e.data));
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.mover.use(null);
      this.renew();
      for (const w of this.waiting.values()) w({ event: 'error', code: 'closed', msg: 'The line to Bitget closed: check the order before sending it again' });
      this.waiting.clear();
      this.timer = setTimeout(() => void this.connect(), 1000) as unknown as number;
    };
    this.mover.use(sock);
    this.readyNow();
  }

  /** The account read over REST: its orders, TP / SL and fills; with `all`, its positions and balance too (the socket being down). */
  private async snapshot(all: boolean, withSettings = all) {
    if (this.ref.mode !== 'trade') return;
    const get = (path: string, q: Record<string, string>) => this.rest('GET', path, q).catch(() => ({ error: 'locked', data: null }));
    const spot = !!this.hub.spotBySymbol?.size;
    // USDC's markets are read with the account, and after that where it has something in them.
    const usdc = this.hub.usdc === 'there' && (withSettings || this.usdc);
    const none = Promise.resolve({ error: 'not read', data: null });
    const asked = this.lists.asking();
    const n = { exits: this.turns.exits.ask(), positions: this.turns.positions.ask(), balance: this.turns.balance.ask() };
    const [orders, exits, fills, positions, assets, settings, spotOrders, spotFills, usdcOrders, usdcExits, usdcFills, usdcHeld] = await Promise.all([
      get('/api/v3/trade/unfilled-orders', { category: CATEGORY.perp, limit: '100' }),
      get('/api/v3/trade/unfilled-strategy-orders', { category: CATEGORY.perp }),
      get('/api/v3/trade/fills', { category: CATEGORY.perp, limit: '100' }),
      all ? get('/api/v3/position/current-position', { category: CATEGORY.perp }) : Promise.resolve(null),
      all ? get('/api/v3/account/assets', {}) : Promise.resolve(null),
      withSettings ? get('/api/v3/account/settings', {}) : Promise.resolve(null),
      spot ? get('/api/v3/trade/unfilled-orders', { category: CATEGORY.spot, limit: '100' }) : none,
      spot ? get('/api/v3/trade/fills', { category: CATEGORY.spot, limit: '100' }) : none,
      usdc ? get('/api/v3/trade/unfilled-orders', { category: CATEGORY.usdc, limit: '100' }) : none,
      usdc ? get('/api/v3/trade/unfilled-strategy-orders', { category: CATEGORY.usdc }) : none,
      usdc ? get('/api/v3/trade/fills', { category: CATEGORY.usdc, limit: '100' }) : none,
      usdc ? this.readUsdc(all) : null,
    ]);
    // The account's position mode, so an order is right with no position open to tell it.
    const mode = settings && !settings.error ? (settings.data?.holdMode ?? settings.data?.posMode) : undefined;
    if (typeof mode === 'string') this.state.twoSided = this.hedge = /hedge/i.test(mode);
    // The leverage each market is set to: shown and used for its sizes with no position open, not a 10× guess.
    if (settings?.data?.uid) this.state.uid = String(settings.data.uid);
    if (settings?.data?.accountLevel) this.pooled = /^(basic|advanced)$/.test(settings.data.accountLevel), this.free();
    const configs = settings && !settings.error ? settings.data?.symbolConfigList : null;
    if (Array.isArray(configs)) {
      for (const c of configs) {
        const leverage = num(c?.leverage);
        if (!/^USD[TC]-FUTURES$/.test(c?.category) || !(leverage > 0)) continue;
        const cross = c.marginMode !== 'isolated';
        this.setUp.set(String(c.symbol), { leverage, cross });
        const m = this.hub.bySymbol.get(String(c.symbol));
        // A position's own leverage, where one is open, is the one it is at.
        if (!m || [...this.positions.values()].some((p) => p.coin === m.coin)) continue;
        const prev = this.state.assetData[m.coin];
        this.state.assetData[m.coin] = { leverage, cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
      }
      this.sizes(true);
      this.changed();
    }
    if (!orders.error) this.readOrders(orders.data?.list ?? [], asked, 'perp');
    if (spot && (!spotOrders.error || /permission/i.test(spotOrders.error))) this.spotKnown = true;
    if (!spotOrders.error) this.readOrders((spotOrders.data?.list ?? []).map((o: any) => ({ ...o, category: 'spot' })), asked, 'spot');
    if (!usdcOrders.error) this.readOrders(usdcOrders.data?.list ?? [], asked, 'usdc');
    const [here, there] = [exits, usdcExits].map((r) => (r.error ? null : Array.isArray(r.data) ? r.data : (r.data?.list ?? [])));
    if ((here || there) && this.turns.exits.takes(n.exits)) this.readExits([...(here ?? []), ...(there ?? [])], [...(here ? ['perp' as const] : []), ...(there ? ['usdc' as const] : [])]);
    if (!fills.error) this.readFills(fills.data?.list ?? []);
    if (!usdcFills.error) this.readFills(usdcFills.data?.list ?? []);
    if (!spotFills.error) this.readFills((spotFills.data?.list ?? []).map((f: any) => ({ ...f, category: 'spot' })));
    if (positions && !positions.error && this.turns.positions.takes(n.positions)) this.readPositions(((positions.data?.list ?? []) as any[]).map(restPosition), ['perp']);
    this.readAssets(assets, n.balance);
    const no = [orders, positions, assets].find((r) => r?.error)?.error;
    if (!this.stopped) no ? this.page.failed(no) : this.page.came();
    // A part left unread stays so until something is said of it: read again, unless it is being read every 3 s.
    if (![orders, exits, fills, settings, spotOrders, spotFills, usdcOrders, usdcExits, usdcFills, usdcHeld].some((r) => r?.error && notNow(r.error))) this.unread = 0;
    else if (!this.again && !this.poller && !this.stopped)
      this.again = setTimeout(() => {
        this.again = 0;
        void this.snapshot(false, !!settings?.error || (this.hub.usdc === 'there' && !this.usdcKnown));
      }, [1000, 3000, 10_000][Math.min(this.unread++, 2)]) as unknown as number;
  }

  /** The socket will not log in: the account read over REST every 3 s until it does. */
  private pollSoon() {
    if (this.poller || this.stopped) return;
    void this.snapshot(true);
    this.poller = setInterval(() => (this.ws ? (clearInterval(this.poller), (this.poller = 0)) : void this.snapshot(true)), 3000) as unknown as number;
  }

  /** Its positions in the markets priced in USDT read again, with any open; not just after the stream told of them, as REST may be a moment behind it. */
  private async readHeld() {
    if (this.stopped || this.ref.mode !== 'trade' || Date.now() - this.heldAt < 3000 || !this.state.positions.some((p) => !isUsdc(p.coin))) return;
    const n = this.turns.positions.ask();
    const r = await this.rest('GET', '/api/v3/position/current-position', { category: CATEGORY.perp }).catch(() => null);
    if (r && !r.error && this.turns.positions.takes(n)) this.readPositions(((r.data?.list ?? []) as any[]).map(restPosition), ['perp']);
  }

  /**
   * Its positions in the markets priced in USDC, over REST: Bitget does not document that its stream tells of them.
   * Once it has, it is the newer word, and they are read no more but with everything else (`all`).
   */
  private async readUsdc(all = false): Promise<{ error: string | null }> {
    if (this.stopped || this.ref.mode !== 'trade' || this.hub.usdc !== 'there' || (this.usdcTold && !all)) return { error: null };
    const n = this.turns.usdc.ask();
    const r = await this.rest('GET', '/api/v3/position/current-position', { category: CATEGORY.usdc }).catch(() => ({ error: 'locked', data: null as any }));
    // Refused outright (a demo without them), there are none; not answered, it is not known.
    if (!r.error || !notNow(r.error)) this.usdcKnown = true;
    if (!r.error && this.turns.usdc.takes(n)) this.readPositions(((r.data?.list ?? []) as any[]).map(restPosition), ['usdc']);
    return r;
  }

  private async rest(method: 'GET' | 'POST', path: string, params: Record<string, string | number | undefined>) {
    return relay(this.hub.env, this.hub.network, await this.creds(), method, path, params);
  }

  /** A REST request noted in the activity: sent, then how it went. */
  private async rested(what: string, path: string, params: Record<string, string | number | undefined>, off = false): Promise<{ error: string | null; data: any }> {
    if (this.ref.mode !== 'trade') return { error: 'Watching only: this account has no API key', data: null };
    const note = this.hub.env.activity(this.ref.id, what);
    note('sent', '');
    let r: { error: string | null; data: any };
    try {
      r = await this.rest('POST', path, params);
    } catch (e) {
      r = { error: e instanceof Error ? e.message : String(e), data: null };
    }
    if (off && r.error && NO_SUCH.test(r.error)) r = { error: null, data: null };
    note(r.error ? 'refused' : 'ok', r.error ?? 'accepted');
    return r;
  }

  private onMessage(m: any) {
    if (!m) return;
    if (m.id !== undefined && this.waiting.has(String(m.id))) {
      const w = this.waiting.get(String(m.id))!;
      this.waiting.delete(String(m.id));
      w(m);
      return this.mover.take();
    }
    const topic = m.arg?.topic;
    if (!topic || !Array.isArray(m.data)) return;
    if (topic === 'account') this.readAccount(m.data[0], m.action === 'snapshot');
    else if (topic === 'position') {
      this.turns.positions.told();
      this.heldAt = Date.now();
      if ((m.data as any[]).some((p) => this.usdcMarket(p.symbol))) this.turns.usdc.told(), (this.usdcTold = this.usdcKnown = this.usdc = true);
      this.readPositions(m.data, m.action !== 'snapshot' ? [] : this.usdcTold ? ['perp', 'usdc'] : ['perp']);
    }
    else if (topic === 'order') this.readOrders(m.data);
    else if (topic === 'fill') this.readFills(m.data);
    else if (topic === 'strategy-order') this.readExits(m.data);
    // Margin in use and what is free move with each of these, and Bitget's account push may not follow.
    if (topic === 'position' || topic === 'order' || topic === 'fill') this.balanceSoon();
    if ((topic === 'order' || topic === 'fill') && (m.data as any[]).some((o) => this.usdcMarket(o.symbol))) this.usdcMoved();
  }

  /** An order or a fill in the markets priced in USDC: their positions are read, and once more when it is quiet. */
  private usdcMoved() {
    this.usdc = true;
    if (this.usdcTold) return;
    this.usdcSoon();
    clearTimeout(this.usdcLate);
    this.usdcLate = setTimeout(() => ((this.usdcLate = 0), void this.readUsdc()), 2500) as unknown as number;
  }

  private usdcMarket = (symbol: string): boolean => isUsdc(this.hub.bySymbol.get(symbol)?.coin ?? '');

  private readAccount(a: any, snapshot: boolean) {
    if (!a) return;
    const has = (k: string) => snapshot || a[k] !== undefined;
    if (has('totalEquity')) {
      this.state.value = num(a.totalEquity);
      this.equityBase = this.state.value - this.state.positions.reduce((s, p) => s + p.pnl, 0);
    }
    if (has('imr')) this.state.marginUsed = num(a.imr);
    if (has('effEquity')) this.counted = a.effEquity === undefined ? null : num(a.effEquity);
    for (const dollar of ['USDT', 'USDC'] as const) {
      const c = (a.coin as any[] | undefined)?.find((x) => x.coin === dollar);
      if (c || snapshot) this.cash[dollar] = num(c?.available);
    }
    this.free();
    if (snapshot) this.owned.clear();
    for (const c of (a.coin as any[] | undefined) ?? []) {
      const amount = num(c.balance ?? c.equity);
      if (amount > 0) this.owned.set(c.coin, { asset: c.coin, coin: null, amount, available: Math.min(amount, Math.max(0, num(c.available))), value: num(c.usdValue) });
      else this.owned.delete(c.coin);
    }
    this.listHoldings();
    this.sizes(true);
    this.changed();
  }

  /**
   * What is free to open positions with. Where USDT and USDC are one pool, both: but no more than the account's
   * margin has left, as each coin may be told without what the other's positions take, and never less than the USDT there is.
   */
  private free() {
    const { USDT, USDC } = this.cash;
    const both = Math.max(USDT, Math.min(USDT + USDC, (this.counted ?? this.state.value) - this.state.marginUsed));
    this.available = Math.max(0, this.pooled && USDC > 0 ? both : USDT);
    this.usdcFree = Math.max(0, this.pooled ? this.available : USDC);
    this.state.withdrawable = this.available;
    this.state.usdcFree = this.usdcFree;
  }

  /** What is owned, the most worth first, each with its market where tradoor trades one. */
  private listHoldings() {
    this.state.holdings = [...this.owned.values()].map((h) => ({ ...h, coin: this.hub.byCoin.has(spotPair(h.asset)) ? spotPair(h.asset) : null })).sort((x, y) => y.value - x.value);
  }

  /** Positions told of; `whole`: every one there is of those kinds, so any other of them is gone. */
  private readPositions(list: any[], whole: MarketKind[]) {
    for (const [key, p] of this.positions) if (whole.includes(kindOf(p.coin))) this.positions.delete(key);
    for (const p of list) {
      const key = `${p.symbol}:${p.posSide}`;
      if (p.holdMode) this.state.twoSided = this.hedge = p.holdMode === 'hedge_mode';
      const m = this.hub.bySymbol.get(p.symbol);
      if (!m || p.positionStatus === 'ended' || !(num(p.size) > 0)) {
        this.positions.delete(key);
        continue;
      }
      const size = num(p.size) * (p.posSide === 'short' ? -1 : 1);
      const margin = num(p.marginSize);
      const mark = num(p.markPrice) || num(p.avgPrice);
      if (num(p.mmr) > 0) this.maints.set(key, num(p.mmr));
      this.positions.set(key, {
        coin: m.coin,
        size,
        entry: num(p.avgPrice),
        value: Math.abs(size) * mark,
        pnl: num(p.unrealisedPnl),
        roe: margin > 0 ? num(p.unrealisedPnl) / margin : 0,
        liquidation: num(p.liqPrice) > 0 ? num(p.liqPrice) : null,
        leverage: num(p.leverage),
        cross: p.marginMode !== 'isolated',
        margin,
        funding: num(p.totalFundingFee),
        maint: this.maints.get(key),
        posSide: p.posSide,
      });
      const prev = this.state.assetData[m.coin];
      this.state.assetData[m.coin] = { leverage: num(p.leverage) || (prev?.leverage ?? 0), cross: p.marginMode !== 'isolated', maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
    }
    this.state.positions = [...this.positions.values()].map(({ posSide: _, ...p }) => p);
    this.state.notional = this.state.positions.reduce((s, p) => s + p.value, 0);
    this.sizes();
    this.changed();
  }

  private readOrder(o: any): PastOrder | null {
    const m = this.marketOf(o);
    if (!m) return null;
    const qty = num(o.qty);
    return {
      coin: m.coin,
      oid: this.idOf(String(o.orderId)),
      cloid: o.clientOid ? String(o.clientOid) : null,
      buy: o.side === 'buy',
      price: num(o.price) || num(o.avgPrice),
      size: Math.max(0, qty - num(o.cumExecQty)),
      origSize: qty,
      kind: o.orderType === 'market' || isMarketId(o.clientOid) ? 'Market' : 'Limit',
      trigger: null,
      triggerCondition: '',
      // In hedge mode a close may say so by its side and posSide alone: a sell of the long, a buy of the short.
      reduceOnly: yes(o.reduceOnly) || o.tradeSide === 'close' || (this.hedge && (o.posSide === 'long' || o.posSide === 'short') && (o.side === 'buy') === (o.posSide === 'short')),
      positionTpsl: false,
      tif: TIF_OUT[o.timeInForce] ?? null,
      time: num(o.createdTime),
      status: o.orderStatus ?? '',
      statusTime: num(o.updatedTime) || num(o.createdTime),
    };
  }

  /** Orders pushed, or (`asked`) answered with; `whole`: every open order of that kind, so any other of it is gone. */
  private readOrders(list: any[], asked?: Asked, whole: MarketKind | null = null) {
    if (asked && whole && !this.lists.listed(list.map((o) => String(o.orderId)), asked, (o) => kindOf(o.coin) === whole)) return;
    for (const o of list) {
      const r = this.readOrder(o);
      if (!r) continue;
      const id = String(o.orderId);
      const open = LIVE.test(o.orderStatus);
      this.kids.told(r.cloid, id, open ? undefined : { filled: r.origSize - r.size, avg: num(o.avgPrice) });
      if (!this.lists.take(id, r, open, asked) || open || asked) continue;
      // Bitget undoing an order it took is said aloud, but not an algo's (a chase re-places its own).
      if (o.orderStatus === 'cancelled' && o.cancelReason && o.cancelReason !== 'normal_cancel' && !this.kids.has(r.cloid))
        this.hub.env.activity(this.ref.id, `${r.buy ? 'Buy' : 'Sell'} ${r.origSize} ${r.coin}${r.price ? ` @ ${r.price}` : ''}`)('refused', `Bitget cancelled it: ${String(o.cancelReason).replace(/_/g, ' ')}`, true);
    }
    this.listOrders();
  }

  /**
   * TP / SL set on a position (here, on Bitget, or by an entry's preset). One
   * Bitget order may hold both: each is a row of its own here, and cancelling
   * either cancels that order.
   */
  private readExits(list: any[], whole: MarketKind[] = []) {
    for (const [key, o] of this.exitsOpen) if (whole.includes(kindOf(o.coin))) this.exitsOpen.delete(key);
    for (const o of list) {
      const found = this.marketOf(o);
      // A TP / SL is a position's here: spot's own are left to Bitget.
      const m = found && !isSpot(found.coin) ? found : undefined;
      const id = String(o.orderId);
      for (const leg of ['tp', 'sl']) this.exitsOpen.delete(`${id}:${leg}`);
      if (!m || (o.status !== undefined && o.status !== 'pending' && o.status !== 'live')) continue;
      const legs = o.triggerType === 'takeProfit' ? ['tp'] : o.triggerType === 'stopLoss' ? ['sl'] : [...(num(o.takeProfit) > 0 ? ['tp'] : []), ...(num(o.stopLoss) > 0 ? ['sl'] : []), ...(num(o.triggerPrice) > 0 && !(num(o.takeProfit) > 0) && !(num(o.stopLoss) > 0) ? ['sl'] : [])];
      const pos = this.positions.get(`${o.symbol}:${o.posSide}`) ?? [...this.positions.values()].find((p) => p.coin === m.coin);
      for (const leg of legs) {
        const tp = leg === 'tp';
        const trigger = num(tp ? o.takeProfit : o.stopLoss) || num(o.triggerPrice);
        const key = `${id}:${leg}`;
        const oid = this.idOf(key);
        this.orderIds.set(oid, key);
        const qty = num(o.qty) || Math.abs(pos?.size ?? 0);
        this.exitsOpen.set(key, {
          coin: m.coin,
          oid,
          cloid: o.clientOid ? String(o.clientOid) : null,
          buy: o.side ? o.side === 'buy' : pos ? pos.size < 0 : o.posSide === 'short',
          price: num(tp ? o.tpLimitPrice : o.slLimitPrice),
          size: qty,
          origSize: qty,
          kind: tp ? 'Take Profit Market' : 'Stop Market',
          trigger: trigger || null,
          triggerCondition: trigger ? `at ${trigger}` : '',
          reduceOnly: true,
          // The whole position's, unless it is a part of it.
          positionTpsl: o.tpslMode ? o.tpslMode !== 'partial' : !(num(o.qty) > 0 && pos && num(o.qty) < Math.abs(pos.size) * 0.999),
          tif: null,
          time: num(o.createdTime),
        });
      }
    }
    this.listOrders();
  }

  private listOrders() {
    this.state.orders = [...this.open.values(), ...this.exitsOpen.values()];
    this.changed();
  }

  private readFills(list: any[]) {
    const known = new Set(this.state.fills.map((f) => f.tid));
    const fresh: Fill[] = [];
    for (const f of list) {
      const m = this.marketOf(f);
      const tid = this.idOf(`x${f.execId}`);
      if (!m || known.has(tid)) continue;
      // A spot buy pays its fee in the coin bought: in USD, at the fill's price.
      const spot = isSpot(m.coin);
      const fee = ((f.feeDetail ?? []) as any[]).reduce((s, d) => s + Math.abs(num(d.fee)) * (spot ? this.usdOf(d.feeCoin, m.coin, num(f.execPrice)) : 1), 0);
      fresh.push({
        coin: m.coin,
        price: num(f.execPrice),
        size: num(f.execQty),
        buy: f.side === 'buy',
        time: num(f.execTime) || num(f.createdTime) || num(f.updatedTime),
        dir: spot ? (f.side === 'buy' ? 'Buy' : 'Sell') : didOf(f, this.hedge),
        pnl: num(f.execPnl),
        fee,
        oid: this.idOf(String(f.orderId)),
        tid,
        xid: String(f.execId),
        crossed: f.tradeScope === 'taker',
        ...(f.clientOid ? { cloid: String(f.clientOid) } : {}),
      });
    }
    if (!fresh.length) return;
    this.state.fills = [...fresh, ...this.state.fills].sort((a, b) => b.time - a.time).slice(0, 2000);
    this.changed();
  }

  /** What one of a coin is worth in USD, for a fee paid in it: the coin traded at its fill's price, another (BGB) at its holding's. */
  private usdOf(feeCoin: unknown, coin: string, at: number): number {
    if (feeCoin === baseOf(coin)) return at;
    const h = this.owned.get(String(feeCoin));
    return feeCoin === 'USDT' || !feeCoin ? 1 : h && h.amount > 0 ? h.value / h.amount : 0;
  }

  /** A new price: the most a buy or sell can be moves with it. */
  priced() {
    const sized = this.sizes();
    if (this.repriced() || sized) this.changed();
  }

  /** Each position at the mark now: Bitget sends a position only when it changes, not as the price moves. */
  private repriced(): boolean {
    let any = false;
    for (const [key, p] of this.positions) {
      const next = reprice(p, this.hub.marks[p.coin] || midOf(this.hub.books[p.coin]));
      if (next) this.positions.set(key, next), (any = true);
    }
    if (any) {
      this.state.positions = [...this.positions.values()].map(({ posSide: _, ...p }) => p);
      this.state.notional = this.state.positions.reduce((s, p) => s + p.value, 0);
      // The equity as the positions move, between reads of the balance.
      if (this.equityBase !== null) this.state.value = this.equityBase + this.state.positions.reduce((s, p) => s + p.pnl, 0);
    }
    return any;
  }

  /** The most a buy or a sell can be, in coins, for each priced market: what is free times the leverage. */
  private sizes(force = false): boolean {
    let any = false;
    for (const [coin, b] of Object.entries(this.hub.books)) {
      const mid = b.bid > 0 && b.ask > 0 ? (b.bid + b.ask) / 2 : b.bid || b.ask;
      const m = this.hub.byCoin.get(coin);
      if (!(mid > 0) || !m) continue;
      const prev = this.state.assetData[coin];
      if (isSpot(coin)) {
        // No leverage: a buy is what USDT is free, a sell what is owned and free.
        const [maxBuy, maxSell] = [(this.owned.get('USDT')?.available ?? 0) / mid, this.owned.get(baseOf(coin))?.available ?? 0];
        if (!force && prev && prev.maxSell === maxSell && Math.abs(prev.maxBuy - maxBuy) <= maxBuy * 1e-4) continue;
        this.state.assetData[coin] = { leverage: 1, cross: false, maxBuy, maxSell };
        any = true;
        continue;
      }
      const set = this.setUp.get(m.symbol);
      const lev = prev?.leverage || set?.leverage || Math.min(10, m.maxLeverage);
      const max = ((isUsdc(coin) ? this.usdcFree : this.available) * lev) / mid;
      if (!force && prev && Math.abs(prev.maxBuy - max) < max * 1e-4) continue;
      this.state.assetData[coin] = { leverage: lev, cross: prev?.cross ?? set?.cross ?? true, maxBuy: max, maxSell: max };
      any = true;
    }
    return any;
  }

  // ---- requests over the private socket ----

  /** One request: its answer, or Bitget's refusal in words, and with several orders each one's own. A request is never sent twice. */
  private async request(topic: string, args: object[], partner: boolean, coin = ''): Promise<{ error: string | null; data: any; each?: (string | null)[] }> {
    if (this.ref.mode !== 'trade') return { error: 'Watching only: this account has no API key', data: null };
    // The key is read for each, though a socket logged in needs it no more: locked keys trade nothing, and one used stays open.
    try {
      await this.creds();
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e), data: null };
    }
    if (this.stopped) this.subscribe();
    // The socket if it is logged in, or is within 100 ms; else REST, through tradoor's server. Never both: a request sent on the socket is not sent again.
    const up = await Promise.race([this.ready.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), SOCKET_WAIT_MS))]);
    if (!up || !this.ws || this.ws.readyState !== WebSocket.OPEN) return this.overRest(topic, args as Record<string, string>[], coin);
    const id = String(++this.seq);
    const reply = new Promise<any>((resolve) => {
      this.waiting.set(id, resolve);
      setTimeout(() => {
        if (!this.waiting.delete(id)) return;
        resolve({ event: 'error', code: 'timeout', msg: 'Bitget did not answer in 10 s: check the order before sending it again' });
        this.mover.take();
      }, 10_000);
    });
    this.ws!.send(JSON.stringify({ op: 'trade', id, category: wsCategoryOf(coin), topic, args, ...(partner ? { apiCode: PARTNER.bitget } : {}) }));
    const m = await reply;
    if (m.event === 'error' || String(m.code) !== '0') return { error: refusal(m.code, m.msg), data: m.args };
    // A batch answers per order: the first refusal is the batch's.
    const each = ((m.args as any[] | undefined) ?? []).map((a) => (a.code !== undefined && String(a.code) !== '0' && String(a.code) !== '00000' ? refusal(a.code, a.msg) : null));
    return { error: each.find((no) => no !== null) ?? null, data: m.args, each };
  }

  /** A socket's request over REST, one order at a time (Bitget's REST batches are not documented): the first refusal is the lot's. */
  private async overRest(topic: string, args: Record<string, string>[], coin: string): Promise<{ error: string | null; data: any; each?: (string | null)[] }> {
    const path = REST_OF[topic];
    if (!path) return { error: `No REST route for ${topic}`, data: null };
    const each: (string | null)[] = [];
    const data: unknown[] = [];
    for (const a of args) {
      let r: { error: string | null; data: any };
      try {
        r = await this.rest('POST', path, { ...(topic.includes('place') ? restOrder(a) : a), category: categoryOf(coin) });
      } catch (e) {
        r = { error: e instanceof Error ? e.message : String(e), data: null };
      }
      each.push(r.error);
      data.push(r.data);
    }
    return { error: each.find((no) => no !== null) ?? null, data, each };
  }

  /** A request noted in the activity: sent, then how it went. */
  /** `coin`: whose market it is for, a perpetual's or spot's; a perpetual's when it is not said. */
  private async run(what: string, topic: string, args: object[], partner: boolean, quiet = false, coin = '', off = false): Promise<string | null> {
    const note = quiet ? () => {} : this.hub.env.activity(this.ref.id, what);
    note('sent', '');
    const r = await this.request(topic, args, partner, coin);
    if (off) r.error = (r.each ?? [r.error]).find((no) => no && !NO_SUCH.test(no)) ?? null;
    note(r.error ? 'refused' : 'ok', r.error ?? 'accepted');
    if (isUsdc(coin)) this.usdcMoved();
    if (topic.includes('place')) (args as { clientOid: string }[]).forEach((o, i) => this.kids.answered(o.clientOid, r.each ? r.each[i] : r.error));
    return r.error;
  }

  private qty = (m: Market, size: number) => fixed(Math.floor(size / m.step + 1e-9) * m.step, m.szDecimals);
  private px = (m: Market, price: number) => fixed(Math.round(price / m.tick) * m.tick, m.pxDecimals);

  /** The side of a position an order takes: in hedge mode said by `posSide`, else by reduce-only. */
  private sideOf(buy: boolean, reduce: boolean): Record<string, string> {
    if (this.hedge) return { side: buy ? 'buy' : 'sell', posSide: reduce ? (buy ? 'short' : 'long') : buy ? 'long' : 'short' };
    return { side: buy ? 'buy' : 'sell', ...(reduce ? { reduceOnly: 'YES' } : {}) };
  }

  async place(req: OrderRequest): Promise<string | null> {
    const m = this.hub.byCoin.get(req.coin);
    if (!m) return `${req.coin} is not traded on Bitget`;
    if (isSpot(req.coin)) return this.placeSpot(m, req);
    if (req.kind === 'stop' || req.kind === 'stopLimit') return NO_STOPS;
    const g = req.guards;
    const book = await this.hub.best(req.coin).catch(() => this.hub.books[req.coin]);
    const size = num(this.qty(m, req.size));
    if (!(size > 0) || (size < m.minQty && !req.reduceOnly)) return `Below ${m.coin}'s smallest size on Bitget, ${m.minQty}`;
    const ref = req.kind === 'market' ? (req.buy ? (book?.ask ?? 0) : (book?.bid ?? 0)) : (req.price ?? 0);
    const no = guard(m, book, req.buy, size, ref, g, !!req.reduceOnly);
    if (no) return no;
    const order: Record<string, string> = { symbol: m.symbol, qty: this.qty(m, req.size), orderType: req.kind, clientOid: clientOid(), ...this.sideOf(req.buy, !!req.reduceOnly) };
    if (req.kind === 'limit') Object.assign(order, { price: this.px(m, req.price ?? 0), timeInForce: TIF_IN[req.tif ?? 'Gtc'] ?? 'gtc' });
    else order.slippageTolerance = String(Math.min(0.05, Math.max(0.01, Math.round(g.slippage * 100) / 100)));
    if (req.tp) order.takeprofit = this.px(m, req.tp);
    if (req.sl) order.stoploss = this.px(m, req.sl);
    const what = `${req.buy ? 'Buy' : 'Sell'} ${size} ${req.coin} ${req.kind === 'market' ? 'at market' : `@ ${req.price}`}${req.tp ? `, TP ${req.tp}` : ''}${req.sl ? `, SL ${req.sl}` : ''}`;
    const sent = await this.run(what, 'place-order', [order], true, false, m.coin);
    if (sent !== WORDS['40774']) return sent;
    // Refused for the position mode, so nothing was placed: the account is in the other mode, and the order goes once more in it.
    this.state.twoSided = this.hedge = !this.hedge;
    delete order.posSide;
    delete order.reduceOnly;
    Object.assign(order, this.sideOf(req.buy, !!req.reduceOnly), { clientOid: clientOid() });
    return this.run(what, 'place-order', [order], true, false, m.coin);
  }

  /**
   * A spot order: a limit, or a market order sent as a limit that fills at once or not at all, no further from the
   * best price than the slippage guard. Bitget's own market buy takes its size in USDT; this way both sides take coins.
   */
  private async placeSpot(m: Market, req: OrderRequest): Promise<string | null> {
    const no = spotRefusal(req);
    if (no) return no;
    const book = await this.hub.best(req.coin).catch(() => this.hub.books[req.coin]);
    const size = num(this.qty(m, req.size));
    if (!(size > 0) || size < m.minQty) return `Below ${m.coin}'s smallest size on Bitget, ${Math.max(m.minQty, m.step)}`;
    const market = req.kind === 'market';
    const best = req.buy ? (book?.ask ?? 0) : (book?.bid ?? 0);
    const not = guard(m, book, req.buy, size, market ? best : (req.price ?? 0), req.guards, false);
    if (not) return not;
    const id = clientOid(market);
    const order: Record<string, string> = {
      symbol: m.symbol, side: req.buy ? 'buy' : 'sell', qty: this.qty(m, req.size), orderType: 'limit', clientOid: id,
      // Bitget refuses a limit past its own band: a market order's is brought inside it instead.
      ...(market ? { price: this.px(m, marketBound(req, best)), timeInForce: 'ioc', pxAmendType: 'yes' } : { price: this.px(m, req.price ?? 0), timeInForce: TIF_IN[req.tif ?? 'Gtc'] ?? 'gtc' }),
    };
    return this.run(`${req.buy ? 'Buy' : 'Sell'} ${size} ${m.coin} ${market ? 'at market' : `@ ${req.price}`}`, 'place-order', [order], true, false, m.coin);
  }

  async cancel(orders: { coin: string; oid: number }[]): Promise<string | null> {
    const spot = orders.filter((o) => isSpot(o.coin));
    if (spot.length) {
      const no = await this.cancelIds(spot.flatMap((o) => (this.orderIds.has(o.oid) ? [{ orderId: this.orderIds.get(o.oid)! }] : [])), spot.length === 1 ? `Cancel ${spot[0]!.coin} order` : `Cancel ${spot.length} spot orders`, false, spot[0]!.coin);
      // The perpetuals' are asked too, spot's refused or not.
      const rest = orders.filter((o) => !isSpot(o.coin));
      const other = rest.length ? await this.cancel(rest) : null;
      return no ?? other;
    }
    // USDC's perpetuals and USDT's go in requests of their own too.
    const usdc = orders.filter((o) => isUsdc(o.coin));
    if (usdc.length && usdc.length < orders.length) {
      const no = await this.cancel(usdc);
      const other = await this.cancel(orders.filter((o) => !isUsdc(o.coin)));
      return no ?? other;
    }
    const coin = orders[0]?.coin ?? '';
    const ids = orders.flatMap((o) => (this.orderIds.has(o.oid) && !this.isExit(o.oid) ? [this.orderIds.get(o.oid)!] : []));
    // A TP / SL is a strategy order of Bitget's: REST only. One order may hold both legs: the one cancelled goes, the
    // other is placed again on its own, as it was (Bitget documents no way to clear one leg of it).
    const legs = orders.flatMap((o) => (this.isExit(o.oid) ? [this.orderIds.get(o.oid)!] : []));
    const exits = [...new Set(legs.map((k) => k.split(':')[0]!))];
    let first: string | null = null;
    for (const orderId of exits) {
      const kept = ['tp', 'sl'].map((leg) => `${orderId}:${leg}`).filter((k) => this.exitsOpen.has(k) && !legs.includes(k)).map((k) => this.exitsOpen.get(k)!);
      const no = (await this.rested(`Cancel ${orders[0]!.coin} TP / SL`, '/api/v3/trade/cancel-strategy-order', { category: categoryOf(coin), orderId })).error;
      // One refused stops none of the others: `first` is only what is said.
      const lost = !no && kept.length ? await this.placeAgain(kept[0]!) : null;
      first ??= no ?? lost;
    }
    if (ids.length) {
      const no = await this.cancelIds(ids.map((orderId) => ({ orderId })), ids.length === 1 ? `Cancel ${coin} order` : `Cancel ${ids.length} orders`, false, coin);
      first ??= no;
    }
    // One that is over and still shown: its end was told while the line was down.
    if (exits.length || (first && ENDED.test(first))) void this.snapshot(false);
    return first;
  }

  private isExit = (oid: number) => this.exitsOpen.has(this.orderIds.get(oid) ?? '');

  /** A TP or SL placed again alone, as it was: the other leg of its order was cancelled. Said so if it fails. */
  private async placeAgain(o: OpenOrder): Promise<string | null> {
    const m = this.hub.byCoin.get(o.coin);
    // The side it closes: in hedge mode the coin may be held both ways.
    const p = [...this.positions.values()].find((x) => x.coin === o.coin && x.size !== 0 && x.size < 0 === o.buy);
    if (!m || !p || o.trigger === null) return null;
    const tp = /take profit/i.test(o.kind);
    const type = o.price > 0 ? 'limit' : 'market';
    const leg = tp
      ? { tpTriggerBy: 'mark', tpOrderType: type, takeProfit: this.px(m, o.trigger), ...(o.price > 0 ? { tpLimitPrice: this.px(m, o.price) } : {}) }
      : { slTriggerBy: 'mark', slOrderType: type, stopLoss: this.px(m, o.trigger), ...(o.price > 0 ? { slLimitPrice: this.px(m, o.price) } : {}) };
    const r = await this.rested(`${o.coin} ${tp ? 'TP' : 'SL'} ${o.trigger} kept`, '/api/v3/trade/place-strategy-order', {
      category: categoryOf(o.coin), symbol: m.symbol, posSide: p.posSide, marginMode: p.cross ? 'crossed' : 'isolated', type: 'tpsl', clientOid: clientOid(), ...leg,
      ...(o.positionTpsl ? { tpslMode: 'full' } : { tpslMode: 'partial', qty: this.qty(m, o.size) }),
    });
    return r.error ? `The ${tp ? 'take profit' : 'stop loss'} at ${o.trigger} went with it and could not be placed again: set it again. ${r.error}` : null;
  }

  /** A TP / SL order's new triggers, known here at once: a leg placed again before Bitget's own word of them would go at the old. */
  private retrigger(id: string, at: { tp?: number | null; sl?: number | null }) {
    for (const leg of ['tp', 'sl'] as const) {
      const o = this.exitsOpen.get(`${id}:${leg}`);
      const trigger = at[leg];
      if (o && trigger) this.exitsOpen.set(`${id}:${leg}`, { ...o, trigger, triggerCondition: `at ${trigger}` });
    }
    this.listOrders();
  }

  /** Cancels twenty to a batch, as many batches as it takes: one refused stops none of the others. */
  /** `off`: they are to be gone, and one that is already is no refusal. */
  private async cancelIds(list: ({ orderId: string } | { clientOid: string })[], what: string, quiet = false, coin = '', off = false): Promise<string | null> {
    if (list.length === 1) return this.run(what, 'cancel-order', list, false, quiet, coin, off);
    let first: string | null = null;
    for (let i = 0; i < list.length; i += 20) {
      const no = await this.run(what, 'batch-cancel', list.slice(i, i + 20), false, quiet, coin, off);
      first ??= no;
    }
    return first;
  }

  async move(o: OpenOrder, price: number): Promise<string | null> {
    const m = this.hub.byCoin.get(o.coin);
    const orderId = this.orderIds.get(o.oid);
    if (!m || !orderId) return `No such ${o.coin} order`;
    if (this.isExit(o.oid)) {
      const [id, leg] = orderId.split(':');
      const r = await this.rested(`Move ${o.coin} ${leg === 'tp' ? 'TP' : 'SL'} to ${price}`, '/api/v3/trade/modify-strategy-order', { category: categoryOf(o.coin), orderId: id, qty: this.qty(m, o.size), [leg === 'tp' ? 'takeProfit' : 'stopLoss']: this.px(m, price) });
      if (!r.error) this.retrigger(id!, { [leg!]: price });
      void this.snapshot(false);
      return r.error;
    }
    return this.run(`Move ${o.coin} ${o.buy ? 'buy' : 'sell'} to ${price}`, 'modify-order', [{ orderId, symbol: m.symbol, price: this.px(m, price), autoCancel: 'no' }], false, false, o.coin);
  }

  async leverage(coin: string, lev: number, cross: boolean): Promise<string | null> {
    const m = this.hub.byCoin.get(coin);
    if (!m) return `${coin} is not traded on Bitget`;
    const l = Math.min(Math.max(1, Math.round(lev)), m.maxLeverage);
    const pos = [...this.positions.values()].find((p) => p.coin === coin);
    // Isolated margin is set per side: the position's, or a long's when there is none.
    const r = await this.rested(`${coin} ${cross ? 'cross' : 'isolated'} ${l}×`, '/api/v3/account/set-leverage', { category: categoryOf(coin), symbol: m.symbol, leverage: String(l), marginMode: cross ? 'crossed' : 'isolated', posSide: cross ? undefined : (pos?.posSide ?? 'long') });
    if (!r.error) {
      const prev = this.state.assetData[coin];
      this.setUp.set(m.symbol, { leverage: l, cross });
      this.state.assetData[coin] = { leverage: l, cross, maxBuy: prev?.maxBuy ?? 0, maxSell: prev?.maxSell ?? 0 };
      this.sizes();
      this.changed();
    }
    return r.error;
  }

  /**
   * The position's TP or SL (or both): for all of it, changing the one there or
   * placing one; or, with a `share`, a part of it beside the others.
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
    const mine = (o: OpenOrder) => o.coin === coin && o.buy === p.size < 0;
    const base = { category: categoryOf(coin), symbol: m.symbol, posSide: p.posSide, marginMode: p.cross ? 'crossed' : 'isolated' };
    // Each leg's trigger and order type only with its price: an SL alone carries no TP settings, nor a TP alone SL ones.
    const legs = (hasTp: boolean, hasSl: boolean) => ({ ...(hasTp ? { tpTriggerBy: 'mark', tpOrderType: 'market' } : {}), ...(hasSl ? { slTriggerBy: 'mark', slOrderType: 'market' } : {}) });
    const words = `${coin} ${tp !== null ? `TP ${tp}` : ''}${tp !== null && sl !== null ? ', ' : ''}${sl !== null ? `SL ${sl}` : ''}`;
    let r: { error: string | null; data: any };
    if (share < 1) {
      const at = tp ?? sl;
      if (at === null) return null;
      const isTp = tp !== null;
      const taken = this.state.orders.filter((o) => mine(o) && o.trigger !== null && isPartial(o, p.size) && isTp === /take profit/i.test(o.kind)).reduce((n, o) => n + o.size, 0);
      const size = partialSize(p.size, share, taken, (x) => num(this.qty(m, x)));
      if (!(size > 0)) return isTp ? 'Partial take profits already cover the whole position' : 'Partial stops already cover the whole position';
      r = await this.rested(`${coin} ${isTp ? 'TP' : 'SL'} ${Math.round(share * 100)}% at ${at}`, '/api/v3/trade/place-strategy-order', { ...base, ...legs(isTp, !isTp), type: 'tpsl', tpslMode: 'partial', qty: this.qty(m, size), clientOid: clientOid(), ...(isTp ? { takeProfit: this.px(m, at) } : { stopLoss: this.px(m, at) }) });
    } else {
      // The whole position's: the order already there changed, so the other leg it holds stays.
      const there = [...this.exitsOpen.entries()].find(([, o]) => mine(o) && o.positionTpsl);
      const prices = { ...(tp !== null ? { takeProfit: this.px(m, tp) } : {}), ...(sl !== null ? { stopLoss: this.px(m, sl) } : {}) };
      r = there
        ? await this.rested(words, '/api/v3/trade/modify-strategy-order', { category: categoryOf(coin), orderId: there[0].split(':')[0], qty: this.qty(m, Math.abs(p.size)), ...prices })
        : await this.rested(words, '/api/v3/trade/place-strategy-order', { ...base, ...legs(tp !== null, sl !== null), type: 'tpsl', tpslMode: 'full', clientOid: clientOid(), ...prices });
      if (there && !r.error) this.retrigger(there[0].split(':')[0]!, { tp, sl });
    }
    void this.snapshot(false);
    return r.error;
  }

  async flatten(coin: string | null, g: Guards, long?: boolean): Promise<string | null> {
    const errors: string[] = [];
    // One side's orders out: a long's sell, a short's buy.
    // Those whose close was refused or never answered keep theirs.
    const kept = new Set<string>();
    const closes = (o: OpenOrder) => (coin === null || o.coin === coin) && (long === undefined || o.buy !== long) && !kept.has(`${o.coin} ${o.buy}`);
    // The kill switch takes the entries off first, as Training and Hyperliquid do: one resting while the positions
    // closed could fill and open one again. One coin closed keeps its entries.
    if (coin === null && this.hub.spotBySymbol && !this.spotKnown) errors.push(SPOT_UNREAD);
    if (coin === null && this.hub.usdc && !this.usdcKnown) errors.push(USDC_UNREAD);
    // Something filled in USDC's markets a moment ago: what it opened may not be shown yet, and is closed at the end.
    const late = this.usdcLate > 0 && (coin === null || isUsdc(coin));
    // Spot's orders go with them; the coins owned are no position, and stay.
    for (const kind of KINDS) {
      const entries = coin === null ? [...this.open.entries()].filter(([, o]) => !o.reduceOnly && kindOf(o.coin) === kind) : [];
      if (!entries.length) continue;
      const no = await this.cancelIds(entries.map(([orderId]) => ({ orderId })), kind === 'spot' ? 'Cancel every spot order' : 'Cancel every order', false, entries[0]![1].coin, true);
      if (no) errors.push(no);
    }
    const close = (which: (coin: string) => boolean) => Promise.all(
      this.state.positions.filter((x) => x.size !== 0 && which(x.coin) && (coin === null || x.coin === coin) && (long === undefined || x.size > 0 === long)).map(async (p) => {
        const buy = p.size < 0;
        const no = await this.place({ coin: p.coin, buy, size: Math.abs(p.size), kind: 'market', reduceOnly: true, guards: { ...g, maxUsd: 0, slippage: Math.max(g.slippage, 0.02) } });
        if (!no) return;
        kept.add(`${p.coin} ${buy}`);
        errors.push(`${p.coin}: ${no}${[...this.open.values(), ...this.exitsOpen.values()].some((o) => o.reduceOnly && o.coin === p.coin && o.buy === buy) ? KEPT : ''}`);
      }),
    );
    await close(() => true);
    // Then the reduce-only ones, once the closes are through. Bitget takes them and the TP / SL off with the position,
    // and may have done so before it is asked to: that is no refusal, and none of the close.
    const closed = coin !== null && !errors.length;
    for (const kind of KINDS) {
      const orders = [...this.open.entries()].filter(([, o]) => o.reduceOnly && closes(o) && kindOf(o.coin) === kind);
      if (!orders.length) continue;
      const no = await this.cancelIds(orders.map(([orderId]) => ({ orderId })), coin === null ? 'Cancel every order' : `Cancel ${coin}'s reduce-only orders`, false, orders[0]![1].coin, true);
      if (no) errors.push(no);
    }
    // TP / SL: Bitget's own, cancelled over REST.
    const exits = new Map([...this.exitsOpen.entries()].filter(([, o]) => closes(o)).map(([k, o]) => [k.split(':')[0]!, categoryOf(o.coin)]));
    for (const [orderId, category] of exits) {
      const r = await this.rested(`Cancel ${coin ?? 'every'} TP / SL`, '/api/v3/trade/cancel-strategy-order', { category, orderId }, true);
      if (r.error) errors.push(r.error);
    }
    if (exits.size) void this.snapshot(false);
    if (late && !this.usdcTold) {
      await new Promise((done) => setTimeout(done, 1500));
      if ((await this.readUsdc(true)).error) errors.push(USDC_UNREAD);
      await close(isUsdc);
    }
    return errors.length ? `${closed ? `${LEFT}: ` : ''}${errors.join('; ')}` : null;
  }

  async history(): Promise<PastOrder[]> {
    const past = new Map<number, PastOrder>(this.lists.closed.map((o) => [o.oid, o]));
    const read = (category: string) => this.rest('GET', '/api/v3/trade/history-orders', { category, limit: '100' }).catch(() => null);
    const [perp, usdc, spot] = await Promise.all([read(CATEGORY.perp), this.usdc ? read(CATEGORY.usdc) : null, this.hub.spotBySymbol?.size ? read(CATEGORY.spot) : null]);
    for (const o of [...(perp?.data?.list ?? []), ...(usdc?.data?.list ?? []), ...(spot?.data?.list ?? []).map((x: any) => ({ ...x, category: 'spot' }))] as any[]) {
      const x = this.readOrder(o);
      if (x) past.set(x.oid, x);
    }
    return [...past.values()].sort((a, b) => b.statusTime - a.statusTime);
  }

  async fundingHistory(since: number): Promise<FundingPay[]> {
    if (this.ref.mode !== 'trade') return [];
    // Bitget keeps 90 days and asks for 30 at most: the last 30. Each kind of funding record on its own (cross,
    // isolated; in, out), a hundred a page.
    const from = Math.max(since, Date.now() - 30 * 86_400_000);
    const out: FundingPay[] = [];
    const markets = this.usdc ? [CATEGORY.perp, CATEGORY.usdc] : [CATEGORY.perp];
    await Promise.all(
      markets.flatMap((category) => FUNDING_TYPES.map((type) => ({ category, type }))).map(async ({ category, type }) => {
        let cursor = '';
        for (let page = 0; page < 3; page++) {
          const r = await this.rest('GET', '/api/v3/account/financial-records', { category, type, startTime: String(from), limit: '100', ...(cursor ? { cursor } : {}) }).catch(() => null);
          const list = (r?.data?.list ?? []) as any[];
          for (const f of list) {
            const fp = readFunding(f, (s) => this.hub.bySymbol.get(s)?.coin);
            if (fp) out.push(fp);
          }
          cursor = r?.data?.cursor ?? '';
          if (!cursor || list.length < 100) break;
        }
      }),
    );
    return out.sort((a, b) => b.time - a.time);
  }

  // ---- an algo's own orders, by client order id ----

  tick(coin: string): number {
    return this.hub.byCoin.get(coin)?.tick ?? 0;
  }

  childId(_coin: string, market = false): string {
    return clientOid(market);
  }

  private childOrder(c: Child): Record<string, string> {
    const m = this.hub.byCoin.get(c.coin)!;
    // Spot has no side of a position and nothing to reduce; a slice at the market is brought inside Bitget's own band, as a market order is.
    if (isSpot(c.coin)) return { symbol: m.symbol, side: c.buy ? 'buy' : 'sell', qty: this.qty(m, c.size), orderType: 'limit', price: this.px(m, c.price), timeInForce: TIF_IN[c.tif] ?? 'gtc', clientOid: c.id, ...(c.tif === 'Ioc' ? { pxAmendType: 'yes' } : {}) };
    return { symbol: m.symbol, qty: this.qty(m, c.size), orderType: 'limit', price: this.px(m, c.price), timeInForce: TIF_IN[c.tif] ?? 'gtc', clientOid: c.id, ...this.sideOf(c.buy, c.reduceOnly) };
  }

  async childPlace(children: Child[], what: string | null): Promise<string | null> {
    if (children.some((c) => !this.hub.byCoin.has(c.coin))) return 'Not traded on Bitget';
    const coin = children[0]?.coin ?? '';
    const spot = isSpot(coin);
    // One coin's to a call: the request says whose market it is for, and spot's symbols are the perpetuals' too.
    if (children.some((c) => kindOf(c.coin) !== kindOf(coin))) return 'Spot and perpetual orders go apart';
    if (spot && children.some((c) => c.reduceOnly)) return SPOT_REDUCE;
    for (const c of children) this.kids.add(c.id);
    const orders = children.map((c) => this.childOrder(c));
    // A batch takes no reduce-only (nor, so, a hedge-mode close): those go one by one.
    const apart = orders.length === 1 || orders.some((o) => o.reduceOnly || (!spot && this.hedge && o.posSide !== (o.side === 'buy' ? 'long' : 'short')));
    const at = apart ? 1 : 20;
    let first: string | null = null;
    for (let i = 0; i < orders.length; i += at) {
      const some = orders.slice(i, i + at);
      // Once one is refused, or not answered, those after it are not sent.
      if (first !== null) for (const o of some) this.kids.answered(o.clientOid!, 'not sent');
      else first = await this.run(what ?? '', apart ? 'place-order' : 'batch-place', some, true, what === null, coin);
    }
    return first;
  }

  async childMove(c: Child, what: string | null): Promise<string | null> {
    const m = this.hub.byCoin.get(c.coin);
    if (!m) return 'Not traded on Bitget';
    // The price alone, as a drag moves it: the order keeps its size, what has filled with it. `c.size` is what is left, and Bitget
    // counts a size as the order's whole one: sent, it cut an order that had filled in part.
    const no = await this.run(what ?? '', 'modify-order', [{ clientOid: c.id, symbol: m.symbol, price: this.px(m, c.price), autoCancel: 'no' }], false, what === null, c.coin);
    if (no && ENDED.test(no)) void this.childLook(c);
    return no;
  }

  async childCancel(children: Child[], what: string | null): Promise<string | null> {
    let no: string | null = null;
    for (const kind of KINDS) {
      const some = children.filter((c) => kindOf(c.coin) === kind);
      const not = some.length ? await this.cancelIds(some.map((c) => ({ clientOid: c.id })), what ?? '', what === null, some[0]!.coin) : null;
      no ??= not;
    }
    // One it says is over, and still shown open: its end was told while the line was down.
    if (no && ENDED.test(no)) for (const c of children) if (this.childState(c).open) void this.childLook(c);
    return no;
  }

  childState(c: Child): ChildNow {
    return this.kids.now(c.id, this.state.orders, this.state.fills, this.lists.closed);
  }

  async childLook(c: Child): Promise<Look> {
    const asked = this.lists.asking();
    // It may throw: the keys are locked.
    const r = await this.rest('GET', '/api/v3/trade/order-info', { clientOid: c.id }).catch(() => ({ error: 'locked', data: null as any }));
    const said = r.error ? noneOr(r.error) : null;
    if (said === 'none') return this.lists.none(c.id, asked), this.listOrders(), 'absent';
    if (said) return said;
    // Only what names the order and says how it stands is an answer: its pages do not say how it tells of one it never had.
    const open = LIVE.test(r.data?.orderStatus);
    if (String(r.data?.clientOid) !== c.id || !(open || OVER.test(r.data.orderStatus))) return 'refused';
    this.readOrders([r.data], asked);
    return open ? 'open' : 'over';
  }
}

/** A number as Bitget takes it: a plain decimal string, never an exponent. */
export const fixed = (v: number, decimals: number) => v.toFixed(Math.max(0, Math.min(20, decimals)));

/**
 * A key made on Bitget's API page, pasted: kept once Bitget takes a login
 * signed with it and shows its unified account. `keep` is the worker's. `bound`:
 * one Bitget made for tradoor, tried through its server.
 */
export async function bitgetImport(
  network: Network,
  label: string,
  apiKey: string,
  secret: string,
  passphrase: string,
  keep: (ref: Omit<AccountRef, 'id' | 'created'>, secret?: Uint8Array) => Promise<string | null>,
  auth: () => Record<string, string>,
  bound = false,
): Promise<string | null> {
  const c: Creds = { k: apiKey.trim(), s: secret.trim(), p: passphrase };
  if (!c.k || !c.s || !c.p) return 'The API key, its secret and its passphrase are all needed';
  let ws: WebSocket;
  try {
    ws = await login(network, auth, c, bound);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  // A key of a classic account logs in but has no unified account to show.
  const uta = await new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => resolve('Bitget showed no unified account for this key: switch the account to UTA on Bitget'), 8000);
    ws.onmessage = (e) => {
      const m = parse(e.data);
      if (m?.arg?.topic === 'account' && Array.isArray(m.data)) (clearTimeout(timer), resolve(null));
      else if (m?.event === 'error') (clearTimeout(timer), resolve(`Bitget refused the account's stream: ${m.msg ?? m.code} — is the account on UTA?`));
    };
    ws.send(JSON.stringify({ op: 'subscribe', args: [{ instType: 'UTA', topic: 'account' }] }));
  });
  ws.close();
  if (uta) return uta;
  const bytes = enc.encode(JSON.stringify(c));
  try {
    return await keep({ venue: 'bitget', network, owner: c.k, label, mode: 'trade', agent: c.k, validUntil: 0, ...(bound ? { bound } : {}) }, bytes);
  } finally {
    bytes.fill(0);
  }
}

/** How long the owner has to agree on Bitget's page: the server lets the try go then. */
const CONSENT_MS = 10 * 60_000;

/** Connect with Bitget: the key Bitget makes for tradoor, waited for at tradoor's server, then tried and kept here, in the worker. */
export async function bitgetOauth(label: string, serial: string, keep: Parameters<typeof bitgetImport>[5], auth: () => Record<string, string>): Promise<string | null> {
  const until = Date.now() + CONSENT_MS;
  while (Date.now() < until) {
    // The server holds the question for twenty seconds. A line lost meanwhile, as a phone goes to sleep, is asked again.
    const res = await fetch('/api/oauth/bitget/key', { method: 'POST', headers: { ...auth(), 'content-type': 'application/json' }, body: JSON.stringify({ serial }) }).catch(() => null);
    if (!res || res.status === 202 || res.status === 429 || res.status >= 500) {
      if (res?.status !== 202) await new Promise((done) => setTimeout(done, 2000));
      continue;
    }
    const j = await res.json().catch(() => null);
    if (!res.ok || typeof j?.api_key !== 'string' || typeof j?.api_secret !== 'string' || typeof j?.passphrase !== 'string') return j?.error ?? `tradoor's server answered ${res.status}`;
    return bitgetImport('mainnet', label, j.api_key, j.api_secret, j.passphrase, keep, auth, true);
  }
  return 'Bitget gave no answer: press Connect with Bitget again';
}

/** Bitget's funding records, by margin mode and way: in is taken, out paid. */
const FUNDING_TYPES = ['CONTRACT_MAIN_SETTLE_FEE_USER_IN', 'CONTRACT_MAIN_SETTLE_FEE_USER_OUT', 'MARGIN_SETTLE_FEE_USER_IN', 'MARGIN_SETTLE_FEE_USER_OUT'];

/** One funding record: the side from its type, as the amount's sign is not said; no rate is given. */
export function readFunding(f: any, coinOf: (symbol: string) => string | undefined): FundingPay | null {
  const coin = coinOf(f.symbol);
  if (!coin || !/SETTLE_FEE/.test(f.type ?? '')) return null;
  const amount = Math.abs(num(f.amount));
  return { coin, time: num(f.ts), amount: /_OUT$/.test(f.type) ? -amount : amount, rate: NaN, size: num(f.positionAmount) };
}
