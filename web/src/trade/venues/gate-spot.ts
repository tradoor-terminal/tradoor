/**
 * Gate's spot markets, beside its perpetuals (`gate.ts`): a wallet of their
 * own there, on sockets of their own (`spot.*` of API v4), under the same API
 * key when it is allowed spot. The hub's half reads the pairs priced in USDT
 * and their books, its socket open only while one is followed; the account's
 * half logs in, sends orders over the socket — or over REST when it is not
 * there within 100 ms, never both — and keeps the open orders, the fills and
 * what the account owns.
 *
 * It takes market and limit orders, and the algos' own. A market order goes as a limit that fills
 * at once or not at all, no further from the best price than the slippage
 * guard: Gate's own market buy takes its size in USDT, and this way both
 * sides take coins.
 */
import { PARTNER } from '../partner';
import { alive } from './alive';
import { baseOf, spotPair, type Books, type Fill, type Holding, type MarketInfo, type Network, type OpenOrder, type OrderRequest, type PastOrder } from '../protocol';
import { ENDED, guard, marketBound, notNow, num, SPOT_REDUCE, spotRefusal, throttle, TF_MS, type Candle, type Child, type ChildNow, type Look } from './common';
import { Kids, noneOr, OrderLists, Turns, type Asked } from './lists';
import { hmac512hex } from './rest';

const WS: Record<Network, string> = { mainnet: 'wss://api.gateio.ws/ws/v4/', testnet: 'wss://ws-testnet.gate.com/v4/ws/spot' };
const SOCKET_WAIT_MS = 100;
const HALTED = 'Not sent: the kill switch was pressed while it waited its turn';

export interface SpotMarket extends MarketInfo {
  pair: string;
  tick: number;
  step: number;
  minQty: number;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Answer = { error: string | null; data: any };

const parse = (d: unknown): any => {
  try {
    return JSON.parse(String(d));
  } catch {
    return null;
  }
};
const now = () => Math.floor(Date.now() / 1000);

/** Gate's refusals on spot, in words. */
const WORDS: Record<string, string> = {
  INVALID_KEY: 'Gate does not know this API key',
  INVALID_SIGNATURE: 'Wrong secret for this API key',
  FORBIDDEN: 'This API key may not trade spot: turn Spot and Margin Trade on for it on Gate',
  READ_ONLY: 'This API key may only read spot: give it Spot and Margin Trade, read and write, on Gate',
  BALANCE_NOT_ENOUGH: 'Not enough free in your Gate spot account: it is apart from the futures one',
  ORDER_NOT_FOUND: 'Gate has no such order',
  ORDER_CLOSED: 'Gate has no such order open: it filled',
  ORDER_CANCELLED: 'Gate has no such order open: it was cancelled',
  POC_FILL_IMMEDIATELY: 'Post only, and it would have crossed the book',
  INVALID_CURRENCY_PAIR: 'Gate does not trade this pair now',
  TRADING_RESTRICTED: 'Gate does not let this account trade the pair',
};
export const spotWords = (label: unknown, message: unknown): string => WORDS[String(label)] ?? (message ? `${message}${label ? ` (${label})` : ''}` : `Refused (${label})`);

/** The hub's half: the pairs, their best prices and the ladders a DOM draws. */
export class GateSpotHub {
  byCoin = new Map<string, SpotMarket>();
  byPair = new Map<string, SpotMarket>();
  private ws: WebSocket | null = null;
  private retry = 0;
  private timer = 0;
  private closed = false;
  private followed = new Set<string>();
  private ladders = new Set<string>();

  constructor(
    private network: Network,
    private get: (path: string, params?: Record<string, string | number>) => Promise<any>,
    private books: Books,
    private on: { markets: () => void; priced: () => void; depth: (coin: string, bids: [number, number][], asks: [number, number][]) => void },
  ) {}

  /** The pairs, read once; tried again every 30 s until they come. */
  async start(): Promise<void> {
    if (this.closed) return;
    let list: any[];
    try {
      list = (await this.get('/spot/currency_pairs')) as any[];
    } catch {
      return void setTimeout(() => void this.start(), 30_000);
    }
    for (const c of list) {
      if (c.quote !== 'USDT' || c.trade_status !== 'tradable') continue;
      const szDecimals = num(c.amount_precision);
      const pxDecimals = num(c.precision);
      const m: SpotMarket = { coin: spotPair(c.base), pair: c.id, szDecimals, pxDecimals, maxLeverage: 1, minUsd: num(c.min_quote_amount) || 1, tick: 10 ** -pxDecimals, step: 10 ** -szDecimals, minQty: num(c.min_base_amount) };
      this.byCoin.set(m.coin, m);
      this.byPair.set(m.pair, m);
    }
    this.on.markets();
  }

  close() {
    this.closed = true;
    this.drop();
  }

  private drop() {
    clearTimeout(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  private send(channel: string, event: string, payload: string[]) {
    if (payload.length && this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ time: now(), channel, event, payload }));
  }
  private pairs = (coins: Iterable<string>) => [...coins].flatMap((c) => this.byCoin.get(c)?.pair ?? []);
  private ladder = (c: string, event: string) => this.byCoin.has(c) && this.send('spot.order_book', event, [this.byCoin.get(c)!.pair, '20', '100ms']);

  follow(coins: string[], ladders: string[]) {
    const nextLadders = new Set(ladders.filter((c) => this.byCoin.has(c)));
    for (const c of this.ladders) if (!nextLadders.has(c)) this.ladder(c, 'unsubscribe');
    for (const c of nextLadders) if (!this.ladders.has(c)) this.ladder(c, 'subscribe');
    this.ladders = nextLadders;
    const next = new Set(coins.filter((c) => this.byCoin.has(c)));
    this.send('spot.book_ticker', 'unsubscribe', this.pairs([...this.followed].filter((c) => !next.has(c))));
    this.send('spot.book_ticker', 'subscribe', this.pairs([...next].filter((c) => !this.followed.has(c))));
    for (const c of this.followed) if (!next.has(c)) delete this.books[c];
    this.followed = next;
    // A socket only while something is followed: most accounts on Gate trade its perpetuals alone.
    if (!next.size && !nextLadders.size) this.drop();
    else if (!this.ws) this.connect();
  }

  private connect() {
    if (this.closed || this.ws) return;
    clearTimeout(this.timer);
    const sock = new WebSocket(WS[this.network]);
    this.ws = sock;
    sock.onopen = () => {
      if (this.ws !== sock) return;
      this.retry = 0;
      this.send('spot.book_ticker', 'subscribe', this.pairs(this.followed));
      for (const c of this.ladders) this.ladder(c, 'subscribe');
      alive(sock, 15_000, () => sock.send(JSON.stringify({ time: now(), channel: 'spot.ping' })), (raw) => raw.includes('"spot.pong"'));
    };
    sock.onmessage = (e) => this.ws === sock && this.onMessage(parse(e.data));
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      // Old prices are none: an order asks Gate for the price now instead.
      for (const c of this.followed) delete this.books[c];
      this.timer = setTimeout(() => this.connect(), [1000, 2000, 5000, 10_000][Math.min(this.retry++, 3)]) as unknown as number;
    };
  }

  onMessage(m: any) {
    const r = m?.event === 'update' ? m.result : null;
    const market = r && this.byPair.get(r.s);
    if (!market) return;
    if (m.channel === 'spot.book_ticker') {
      this.books[market.coin] = { bid: num(r.b), ask: num(r.a) };
      this.on.priced();
    } else if (m.channel === 'spot.order_book') {
      const side = (l: any[] | undefined) => (l ?? []).map((x): [number, number] => [num(x[0]), num(x[1])]);
      this.on.depth(market.coin, side(r.bids), side(r.asks));
    }
  }

  /** The best bid and ask now, asked of Gate. */
  async best(coin: string): Promise<{ bid: number; ask: number }> {
    const m = this.byCoin.get(coin);
    if (!m) throw new Error(`${coin} is not traded on Gate`);
    const t = ((await this.get('/spot/tickers', { currency_pair: m.pair })) as any[])[0];
    const fresh = { bid: num(t?.highest_bid), ask: num(t?.lowest_ask) };
    if (!(fresh.bid > 0 && fresh.ask > 0)) throw new Error(`No price for ${coin}`);
    return fresh;
  }

  /** Candles as Gate lists them: start, volume in USDT, close, high, low, open. */
  async candles(coin: string, tf: string, count: number): Promise<Candle[]> {
    const m = this.byCoin.get(coin);
    if (!m || !TF_MS[tf]) return [];
    const rows = (await this.get('/spot/candlesticks', { currency_pair: m.pair, interval: tf, limit: Math.min(count, 1000) })) as string[][];
    return rows.map((r) => ({ t: num(r[0]) * 1000, o: num(r[5]), h: num(r[3]), l: num(r[4]), c: num(r[2]), usd: num(r[1]) })).sort((a, b) => a.t - b.t);
  }
}

const TIF_IN: Record<string, string> = { Gtc: 'gtc', Alo: 'poc', Ioc: 'ioc' };
const TIF_OUT: Record<string, string> = { gtc: 'Gtc', poc: 'Alo', ioc: 'Ioc', fok: 'Ioc' };

/** Why Gate ended a spot order that did not fill, where it was not asked to. */
const WHY: Record<string, string> = {
  ioc: 'what did not fill at once was cancelled',
  poc: 'post only, and it would have crossed the book',
  stp: 'it would have traded with your own order',
  depth_not_enough: 'the book had too little to fill it',
  trader_not_enough: 'the book had too little to fill it',
  small: 'what was left was too small to trade',
};

/** What the account's half takes from the account's connection (`GateConn`). */
export interface SpotEnv {
  hub: () => GateSpotHub | undefined;
  creds: () => Promise<{ k: string; s: string }>;
  rest: (method: Method, path: string, params?: Record<string, string | number | undefined>, json?: unknown) => Promise<Answer>;
  /** Notes a request in the activity. */
  note: (what: string) => (state: 'sent' | 'ok' | 'refused', detail: string, late?: boolean) => void;
  idOf: (id: string) => number;
  textId: () => string;
  network: Network;
  /** Its orders or what it owns changed. */
  changed: () => void;
  fills: (fresh: Fill[]) => void;
}

/** The account's half. Its order ids are kept with an `s` before them, apart from the perpetuals'. */
export class GateSpot {
  /** As `gate.ts`: a list made before a push came may land after it, and must not undo it. */
  private lists = new OrderLists();
  open = this.lists.open;
  owned = new Map<string, { amount: number; available: number }>();
  /** What the account owns, read at least once. */
  known = false;
  /** The key may not trade spot: there is nothing of it to read. */
  refused = false;
  private ws: WebSocket | null = null;
  private stopped = true;
  private retry = 0;
  private timer = 0;
  private seq = 0;
  private up = false;
  private waiting = new Map<string, (m: any) => void>();
  private atMarket = new Set<string>();
  private balances = new Turns();
  /** Algos' orders, by their text. */
  private kids = new Kids();
  /** When the latest orders and moves went, or are to go. */
  private slots: number[] = [];
  private halts = 0;
  /** It is to be read again, as a part of it was not answered; how often that was so in a row. */
  private again = 0;
  private unread = 0;
  /** The balances read again, once, a moment after something moved them. */
  private balanceSoon = throttle(500, () => void this.readBalances());
  /** Everything read again: with no socket, nothing else says how an order went. */
  private snapshotSoon = throttle(500, () => void this.snapshot());

  constructor(private env: SpotEnv) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop() {
    this.stopped = true;
    this.up = false;
    clearTimeout(this.timer);
    clearTimeout(this.again);
    this.again = 0;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  private async connect() {
    if (this.stopped) return;
    // A key with no right to spot is an account of perpetuals alone: nothing more is asked for it, and its spot
    // orders are answered by Gate over REST, in words.
    const first = await this.snapshot();
    this.refused = !!first && /may not|INVALID|Wrong secret|does not know/i.test(first);
    if (this.stopped || this.refused) return;
    let c: { k: string; s: string };
    try {
      c = await this.env.creds();
    } catch {
      return void (this.timer = setTimeout(() => void this.connect(), 15_000) as unknown as number);
    }
    const sock = new WebSocket(WS[this.env.network]);
    this.ws = sock;
    sock.onopen = async () => {
      const time = now();
      // A login signs no parameters: the line for them is empty.
      sock.send(JSON.stringify({ time, channel: 'spot.login', event: 'api', payload: { req_id: 'login', timestamp: String(time), api_key: c.k, signature: await hmac512hex(c.s, `api\nspot.login\n\n${time}`) } }));
    };
    sock.onmessage = (e) => {
      if (this.ws !== sock) return;
      const m = parse(e.data);
      if (m?.header?.channel !== 'spot.login') return this.onMessage(m);
      if (String(m.header.status) !== '200') return sock.close();
      this.retry = 0;
      this.up = true;
      // What moved between the first reading and the channels is read once more.
      void this.listen(sock, c).then(() => this.snapshot());
      alive(sock, 15_000, () => sock.send(JSON.stringify({ time: now(), channel: 'spot.ping' })), (raw) => raw.includes('"spot.pong"'));
    };
    sock.onclose = () => {
      if (this.ws !== sock) return;
      this.ws = null;
      this.up = false;
      for (const w of this.waiting.values()) w({ header: { status: 'closed' }, data: { errs: { message: 'The line to Gate closed: check the order before sending it again' } } });
      this.waiting.clear();
      this.timer = setTimeout(() => void this.connect(), [1000, 5000, 15_000, 30_000][Math.min(this.retry++, 3)]) as unknown as number;
    };
  }

  private async listen(sock: WebSocket, c: { k: string; s: string }) {
    for (const [channel, payload] of [['spot.orders', ['!all']], ['spot.usertrades', ['!all']], ['spot.balances', undefined]] as const) {
      const time = now();
      const SIGN = await hmac512hex(c.s, `channel=${channel}&event=subscribe&time=${time}`);
      if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify({ time, channel, event: 'subscribe', ...(payload ? { payload } : {}), auth: { method: 'api_key', KEY: c.k, SIGN } }));
    }
  }

  /** What it owns, its open orders and latest fills, over REST; Gate's refusal, if it gave one. */
  async snapshot(): Promise<string | null> {
    const no = await this.read();
    // A part left unread stays so until something is said of it: read again.
    if (!no || !notNow(no)) this.unread = 0;
    else if (!this.again && !this.stopped)
      this.again = setTimeout(() => {
        this.again = 0;
        void this.snapshot();
      }, [1000, 3000, 10_000][Math.min(this.unread++, 2)]) as unknown as number;
    return no;
  }

  private async read(): Promise<string | null> {
    const no = await this.readBalances();
    if (no) return no;
    const asked = this.lists.asking();
    const [orders, fills] = await Promise.all([this.env.rest('GET', '/spot/open_orders', { limit: 100 }), this.env.rest('GET', '/spot/my_trades', { limit: 100 })]);
    if (!orders.error) this.readOrders(((orders.data ?? []) as any[]).flatMap((p) => p.orders ?? []), asked, true);
    if (!fills.error) this.readFills(fills.data ?? []);
    return orders.error ?? fills.error;
  }

  private async readBalances(): Promise<string | null> {
    const n = this.balances.ask();
    const r = await this.env.rest('GET', '/spot/accounts');
    if (r.error) return r.error;
    if (!this.balances.takes(n) && this.known) return null;
    this.owned.clear();
    for (const b of (r.data ?? []) as any[]) this.own(b.currency, num(b.available) + num(b.locked), num(b.available));
    this.known = true;
    this.env.changed();
    return null;
  }

  private own(asset: string, amount: number, available: number) {
    if (amount > 0) this.owned.set(asset, { amount, available });
    else this.owned.delete(asset);
  }

  /** What is owned, each at the price now where it is known (Gate gives none with a balance). */
  holdings(books: Books): Holding[] {
    const hub = this.env.hub();
    return [...this.owned].map(([asset, h]) => {
      const coin = hub?.byCoin.has(spotPair(asset)) ? spotPair(asset) : null;
      return { asset, coin, ...h, value: h.amount * (asset === 'USDT' ? 1 : (coin && books[coin]?.bid) || 0) };
    });
  }

  onMessage(m: any) {
    if (!m) return;
    const id = m.request_id ?? m.data?.result?.req_id;
    if (id !== undefined && this.waiting.has(String(id))) {
      // Gate answers twice: that it took the request (`ack`), then how it went.
      if (m.ack === true) return;
      const w = this.waiting.get(String(id))!;
      this.waiting.delete(String(id));
      return w(m);
    }
    if (m.event !== 'update' || !Array.isArray(m.result)) return;
    if (m.channel === 'spot.orders') this.readOrders(m.result);
    else if (m.channel === 'spot.usertrades') (this.readFills(m.result), this.balanceSoon());
    else if (m.channel === 'spot.balances') {
      this.balances.told();
      for (const b of m.result) this.own(b.currency, num(b.available) + num(b.freeze), num(b.available));
      this.env.changed();
    }
  }

  private readOrder(o: any): PastOrder | null {
    const m = this.env.hub()?.byPair.get(o.currency_pair);
    if (!m) return null;
    const text = o.text ? String(o.text) : null;
    const market = String(o.type).startsWith('market');
    const time = Math.trunc(num(o.create_time_ms) || num(o.create_time) * 1000);
    return {
      coin: m.coin,
      oid: this.env.idOf(`s${o.id}`),
      cloid: text,
      buy: o.side === 'buy',
      price: num(o.price) || num(o.avg_deal_price),
      size: num(o.left),
      origSize: num(o.amount),
      kind: market || this.atMarket.has(text ?? '') ? 'Market' : 'Limit',
      trigger: null,
      triggerCondition: '',
      reduceOnly: false,
      positionTpsl: false,
      tif: TIF_OUT[o.time_in_force] ?? null,
      time,
      status: o.finish_as && o.finish_as !== 'open' ? String(o.finish_as) : String(o.status ?? ''),
      statusTime: Math.trunc(num(o.update_time_ms) || num(o.update_time) * 1000 || time),
    };
  }

  /** Orders pushed (`event`), or (`asked`) answered with (`status`); `whole`: every open one, so any other is gone. */
  private readOrders(list: any[], asked?: Asked, whole = false) {
    if (asked && whole && !this.lists.listed(list.map((o) => `s${o.id}`), asked)) return;
    for (const o of list) {
      const r = this.readOrder(o);
      if (!r) continue;
      const id = `s${o.id}`;
      const open = asked ? o.status === 'open' : o.event !== 'finish';
      this.kids.told(r.cloid, id, open ? undefined : { filled: r.origSize - r.size, avg: num(o.avg_deal_price) });
      if (!this.lists.take(id, r, open, asked) || open || asked) continue;
      const why = WHY[String(o.finish_as)];
      if (why && num(o.left) > 0 && !this.kids.has(r.cloid)) this.env.note(`${r.buy ? 'Buy' : 'Sell'} ${r.origSize} ${r.coin}${r.price ? ` @ ${r.price}` : ''}`)('refused', `Gate cancelled it: ${why}`, true);
    }
    this.env.changed();
  }

  private readFills(list: any[]) {
    this.env.fills(
      list.flatMap((f): Fill[] => {
        const m = this.env.hub()?.byPair.get(f.currency_pair);
        if (!m) return [];
        const at = num(f.price);
        // A buy pays its fee in the coin bought: in USD, at the fill's price. One paid in GT or points is not counted.
        const fee = Math.abs(num(f.fee)) * (f.fee_currency === baseOf(m.coin) ? at : !f.fee_currency || f.fee_currency === 'USDT' ? 1 : 0);
        return [{ coin: m.coin, price: at, size: num(f.amount), buy: f.side === 'buy', time: Math.trunc(num(f.create_time_ms) || num(f.create_time) * 1000), dir: f.side === 'buy' ? 'Buy' : 'Sell', pnl: 0, fee, oid: this.env.idOf(`s${f.order_id}`), tid: this.env.idOf(`sx${f.id}`), xid: String(f.id), crossed: f.role === 'taker', ...(f.text ? { cloid: String(f.text) } : {}) }];
      }),
    );
  }

  // ---- orders ----

  private qty = (m: SpotMarket, size: number) => (Math.floor(size / m.step + 1e-9) * m.step).toFixed(m.szDecimals);
  private px = (m: SpotMarket, price: number) => (Math.round(price / m.tick) * m.tick).toFixed(m.pxDecimals);

  /**
   * Gate takes ten orders and moves a second on spot, cancels apart: past that, each waits its turn. False when the
   * kill switch was pressed meanwhile, or a ladder still waiting would go in after it.
   */
  private async turn(): Promise<boolean> {
    const [asked, t] = [this.halts, Date.now()];
    const at = Math.max(t, (this.slots.at(-10) ?? 0) + 1050);
    this.slots = [...this.slots.slice(-9), at];
    if (at > t) await new Promise((r) => setTimeout(r, at - t));
    return asked === this.halts;
  }

  /** The orders waiting their turn are not sent. */
  halt() {
    this.halts++;
    this.slots = this.slots.filter((at) => at <= Date.now());
  }

  /** One request: over the socket when it is logged in or is within 100 ms, else over REST. */
  private async request(channel: string, param: Record<string, unknown>, what: string, quiet = false): Promise<string | null> {
    const note = quiet ? () => {} : this.env.note(what);
    note('sent', '');
    if (channel !== 'spot.order_cancel' && !(await this.turn())) {
      note('refused', HALTED);
      return HALTED;
    }
    for (let waited = 0; !this.up && this.ws && waited < SOCKET_WAIT_MS; waited += 20) await new Promise((r) => setTimeout(r, 20));
    const error = this.up && this.ws?.readyState === WebSocket.OPEN ? await this.overSocket(channel, param) : await this.overRest(channel, param);
    note(error ? 'refused' : 'ok', error ?? 'accepted');
    (this.up ? this.balanceSoon : this.snapshotSoon)();
    return error;
  }

  private async overSocket(channel: string, param: Record<string, unknown>): Promise<string | null> {
    let c: { k: string; s: string };
    try {
      c = await this.env.creds();
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    const id = `s${++this.seq}`;
    const time = now();
    const signature = await hmac512hex(c.s, `api\n${channel}\n${JSON.stringify(param)}\n${time}`);
    if (this.ws?.readyState !== WebSocket.OPEN) return 'The line to Gate closed: nothing was sent, try again';
    const reply = new Promise<any>((resolve) => {
      this.waiting.set(id, resolve);
      setTimeout(() => this.waiting.delete(id) && resolve({ header: { status: 'timeout' }, data: { errs: { message: 'Gate did not answer in 10 s: check the order before sending it again' } } }), 10_000);
    });
    this.ws.send(JSON.stringify({ time, channel, event: 'api', payload: { req_id: id, timestamp: String(time), api_key: c.k, signature, req_param: param, ...(channel === 'spot.order_place' ? { req_header: { 'X-Gate-Channel-Id': PARTNER.gate } } : {}) } }));
    const m = await reply;
    return String(m.header?.status) === '200' ? null : spotWords(m.data?.errs?.label, m.data?.errs?.message);
  }

  private async overRest(channel: string, param: Record<string, unknown>): Promise<string | null> {
    const { order_id, currency_pair, ...rest } = param as { order_id?: string; currency_pair: string } & Record<string, unknown>;
    if (channel === 'spot.order_place') return (await this.env.rest('POST', '/spot/orders', {}, param)).error;
    if (channel === 'spot.order_cancel') return (await this.env.rest('DELETE', `/spot/orders/${order_id}`, { currency_pair })).error;
    return (await this.env.rest('PATCH', `/spot/orders/${order_id}`, { currency_pair }, rest)).error;
  }

  async place(req: OrderRequest, best: () => Promise<{ bid: number; ask: number } | undefined>): Promise<string | null> {
    const no = spotRefusal(req);
    if (no) return no;
    const m = this.env.hub()?.byCoin.get(req.coin);
    if (!m) return `${req.coin} is not traded on Gate`;
    const book = await best();
    const size = num(this.qty(m, req.size));
    if (!(size > 0) || size < m.minQty) return `Below ${m.coin}'s smallest size on Gate, ${Math.max(m.minQty, m.step)}`;
    const market = req.kind === 'market';
    const at = req.buy ? (book?.ask ?? 0) : (book?.bid ?? 0);
    const not = guard(m, book, req.buy, size, market ? at : (req.price ?? 0), req.guards, false);
    if (not) return not;
    const text = this.env.textId();
    if (market) this.atMarket.add(text);
    const order = { text, currency_pair: m.pair, type: 'limit', side: req.buy ? 'buy' : 'sell', amount: this.qty(m, req.size), price: this.px(m, market ? marketBound(req, at) : (req.price ?? 0)), time_in_force: market ? 'ioc' : (TIF_IN[req.tif ?? 'Gtc'] ?? 'gtc') };
    return this.request('spot.order_place', order, `${req.buy ? 'Buy' : 'Sell'} ${size} ${m.coin} ${market ? 'at market' : `@ ${req.price}`}`);
  }

  /** `id`: as kept, with its `s`. */
  async cancel(coin: string, id: string): Promise<string | null> {
    const pair = this.env.hub()?.byCoin.get(coin)?.pair;
    return pair ? this.request('spot.order_cancel', { order_id: id.slice(1), currency_pair: pair }, `Cancel ${coin} order`) : `${coin} is not traded on Gate`;
  }

  async move(o: OpenOrder, id: string, price: number): Promise<string | null> {
    const m = this.env.hub()?.byCoin.get(o.coin);
    return m ? this.request('spot.order_amend', { order_id: id.slice(1), currency_pair: m.pair, price: this.px(m, price) }, `Move ${o.coin} ${o.buy ? 'buy' : 'sell'} to ${price}`) : `${o.coin} is not traded on Gate`;
  }

  // ---- an algo's own orders, by their text ----

  async childPlace(children: Child[], what: string | null): Promise<string | null> {
    const hub = this.env.hub();
    if (children.some((c) => !hub?.byCoin.has(c.coin))) return 'Not traded on Gate';
    if (children.some((c) => c.reduceOnly)) return SPOT_REDUCE;
    const results = await Promise.all(
      children.map((c) => {
        const m = hub!.byCoin.get(c.coin)!;
        this.kids.add(c.id);
        if (c.tif === 'Ioc') this.atMarket.add(c.id);
        return this.request('spot.order_place', { text: c.id, currency_pair: m.pair, type: 'limit', side: c.buy ? 'buy' : 'sell', amount: this.qty(m, c.size), price: this.px(m, c.price), time_in_force: TIF_IN[c.tif] ?? 'gtc' }, what ?? '', what === null);
      }),
    );
    children.forEach((c, i) => this.kids.answered(c.id, results[i]));
    return results.find((r) => r !== null) ?? null;
  }

  /** Gate's id of an order, or its text: one just placed may not have been pushed yet, and Gate takes either while it is open. */
  private idByText = (text: string): string => this.kids.idOf(text).slice(1) || text;

  /** The price alone: the order keeps its size, what has filled with it. */
  async childMove(c: Child, what: string | null): Promise<string | null> {
    const m = this.env.hub()?.byCoin.get(c.coin);
    if (!m) return 'Not traded on Gate';
    const no = await this.request('spot.order_amend', { order_id: this.idByText(c.id), currency_pair: m.pair, price: this.px(m, c.price) }, what ?? '', what === null);
    if (no && ENDED.test(no)) void this.childLook(c);
    return no;
  }

  async childCancel(c: Child, what: string | null): Promise<string | null> {
    const pair = this.env.hub()?.byCoin.get(c.coin)?.pair;
    if (!pair) return 'Not traded on Gate';
    const no = await this.request('spot.order_cancel', { order_id: this.idByText(c.id), currency_pair: pair }, what ?? '', what === null);
    // Over, and still shown open: its end was told while the line was down.
    if (no && ENDED.test(no) && this.open.has(this.kids.idOf(c.id))) void this.childLook(c);
    return no;
  }

  childState = (c: Child, fills: Fill[]): ChildNow => this.kids.now(c.id, [...this.open.values()], fills, this.lists.closed);

  async childLook(c: Child): Promise<Look> {
    const currency_pair = this.env.hub()?.byCoin.get(c.coin)?.pair;
    if (!currency_pair) return 'absent';
    const asked = this.lists.asking();
    const said = await became(this.kids, c.id, (id) => this.env.rest('GET', `/spot/orders/${id.replace(/^s/, '')}`, { currency_pair }), () => this.env.rest('GET', '/spot/orders', { status: 'finished', currency_pair, limit: 100 }), (o) => this.readOrders([o], asked));
    if (said === 'absent') this.lists.none(c.id, asked), this.env.changed();
    return said;
  }

  async history(): Promise<PastOrder[]> {
    const past = new Map<number, PastOrder>(this.lists.closed.map((o) => [o.oid, o]));
    const r = await this.env.rest('GET', '/spot/orders', { status: 'finished', limit: 100 });
    for (const o of (r.error ? [] : (r.data ?? [])) as any[]) {
      const x = this.readOrder(o);
      if (x) past.set(x.oid, x);
    }
    return [...past.values()];
  }
}

/** How long after an order was first not found it may be taken as not there: Gate's lists may be a moment behind. */
const SURE_MS = 2000;

/**
 * What became of an algo's order, asked of Gate for its spot and its perpetuals alike. Gate finds an order by its text
 * only while it is open (on the perpetuals for a minute after too), by its own id for longer: one not found is looked
 * for among those that are over, and taken as never there once it was not in either twice.
 */
export async function became(kids: Kids, text: string, one: (id: string) => Promise<Answer>, over: () => Promise<Answer>, read: (order: any) => void): Promise<Look> {
  let r = await one(kids.idOf(text) || text);
  if (r.error && noneOr(r.error) === 'none') {
    r = await over();
    if (!r.error && !Array.isArray(r.data)) return 'refused';
    if (!r.error) r = { error: null, data: r.data.find((o: any) => o.text === text) };
    if (!r.error && !r.data) return kids.notThere(text, SURE_MS) ? 'absent' : 'unanswered';
  }
  if (r.error) return noneOr(r.error) === 'refused' ? 'refused' : 'unanswered';
  // Only what names the order and says how it stands is an answer.
  if (r.data?.text !== text || !r.data.status) return 'refused';
  read(r.data);
  return r.data.status === 'open' ? 'open' : 'over';
}
