/**
 * Bitunix in the trade worker: its perpetuals. It takes orders over REST
 * alone and answers no page there, so each request is signed here and carried
 * by tradoor's server; prices, books and what happens to the account come on
 * its own sockets, straight to this browser.
 *
 * What it does not take, over its API: a stop that opens a position (a stop
 * here always closes one), and spot orders that fill at once or not at all,
 * without which a market order has no guard. Neither is offered.
 *
 * A take profit and a stop are one order there, with two legs. Here each is an
 * order of its own, as on every other exchange: `p{id}:tp` and `p{id}:sl`.
 */
import { isUsdc, usdcPerp, type AccountRef, type FundingPay, type Network, type OpenOrder, type PastOrder } from '../protocol';
import { Api, GONE, HOSTS, KEY_REFUSED, login, loginRefusal, refusal, type Answer, type Op, type Params } from './bitunix-api';
import { CexConn, CexHub, chunks, fixed, keepKey, onStep, pooled, px, qty, type Ask, type Creds, type Held, type Leg, type Market, type Ref, type Seen, type StopAsk, type Told, type ToldFill } from './cex';
import { isMarketId, num, ownFault, TF_MS, throttle, unanswered, type Candle, type Env } from './common';
import { Feed, Line, loggedIn, Reach } from './reach';

/** Requests at once: their pace is kept in `Api`. */
const AT_ONCE = 8;
/** The most orders in one cancel. */
const CANCELS = 20;
/** The rows in a page of any of its lists. */
const PAGE = 100;

/** The perpetuals priced in USDT and in USDC that take orders over the API, by their symbol: Bitunix calls 1000PEPEUSDT's coin PEPE. */
export function readPairs(list: any[], tickers: any[]): Market[] {
  const last = new Map(tickers.map((t) => [t.symbol, num(t.lastPrice)]));
  return list.flatMap((s) => {
    if (!/^USD[TC]$/.test(s.quote) || s.symbolStatus !== 'OPEN' || !s.isApiSupported) return [];
    const [szDecimals, pxDecimals, minQty] = [num(s.basePrecision), num(s.quotePrecision), num(s.minTradeVolume)];
    // Its smallest order is so many coins: what that is worth now, a little over, for what is planned in dollars.
    const minUsd = Math.ceil(minQty * (last.get(s.symbol) ?? 0) * 102) / 100;
    const base = s.symbol.slice(0, -4);
    return [{ coin: s.quote === 'USDC' ? usdcPerp(base) : base, symbol: s.symbol, tick: num(fixed(10 ** -pxDecimals, pxDecimals)), step: num(fixed(10 ** -szDecimals, szDecimals)), minQty, lot: 1, digits: szDecimals, szDecimals, pxDecimals, minUsd, maxLeverage: num(s.maxLeverage) || 1, band: num(s.priceProtectScope) }];
  });
}

/** The dollar a market is margined in, each a wallet of its own. */
const marginOf = (m: Market) => (isUsdc(m.coin) ? 'USDC' : 'USDT');

const PING = { every: 15_000, text: '{"op":"ping","ping":1}', pong: (_: string, m: any) => m?.op === 'ping' && m.pong !== undefined };

export class BitunixHub extends CexHub {
  protected readonly feeds: Feed[];

  constructor(network: Network, env: Env) {
    super('bitunix', network, env);
    const ask = (on: boolean, topics: string[]) => ({ op: on ? 'subscribe' : 'unsubscribe', args: topics.map((t) => ({ ch: t.split('|')[0], symbol: t.split('|')[1] })) });
    // It closes a line that is sent more than five messages a second.
    this.feeds = [new Feed({ open: () => this.reach.stream(HOSTS.streams, 'bitunix-perp'), ping: PING, ask, most: 50, gap: 600, always: true, hear: (m) => this.hear(m), link: (l) => (l === 'closed' && this.forget(false), this.setLink(l)), rtt: this.sayRtt })];
  }

  /** Public REST, past Bitunix's own refusals, which come with a status of 200. */
  async data(path: string): Promise<any> {
    const body = await this.read(`${HOSTS.rest}/api/v1/futures/market/${path}`);
    if (body.code) throw new Error(refusal(body));
    return body.data;
  }

  /** Each market's maintenance margin rates, by what a position is worth. */
  private tiers = new Map<string, { to: number; rate: number }[]>();
  /** What Bitunix holds a position worth `value` to, a share of it: read once a market, not known until then. */
  maintOf(symbol: string, value: number): number | undefined {
    const list = this.tiers.get(symbol);
    if (!list) {
      this.tiers.set(symbol, []);
      const read = this.read(`${HOSTS.rest}/api/v1/futures/position/get_position_tiers?symbol=${symbol}`);
      read.then((r) => this.tiers.set(symbol, (r.data as any[]).map((t) => ({ to: num(t.endValue), rate: num(t.maintenanceMarginRate) })))).catch(() => this.tiers.delete(symbol));
    }
    return list?.find((t) => value <= t.to)?.rate;
  }

  // Its REST does not say the time: its stream does, as it opens.
  protected setClock = async () => {};
  protected async perps() {
    const [pairs, tickers] = await Promise.all([this.data('trading_pairs'), this.data('tickers').catch(() => [])]);
    return readPairs(pairs ?? [], tickers ?? []);
  }
  protected spots = async (): Promise<Market[]> => [];
  protected topics = (m: Market, ladder: boolean): [number, string][] => [[0, `depth_book${ladder ? 15 : 1}|${m.symbol}`], [0, `price|${m.symbol}`]];

  hear(m: any) {
    if (m.op === 'connect') return this.reach.set(num(m.ts));
    const at = this.bySymbol.get(m.symbol);
    if (!at || !m.data) return;
    if (m.ch === 'price') return this.mark(at, num(m.data.mp));
    if (!String(m.ch).startsWith('depth_book')) return;
    const { b = [], a = [] } = m.data as { b?: string[][]; a?: string[][] };
    this.quote(at, num(b[0]?.[0]), num(a[0]?.[0]));
    if (m.ch === 'depth_book15') this.book(at, b, a, true);
  }

  protected async askBest(m: Market) {
    // The server's relay keeps an answer for two seconds: a price is asked for by the moment, so never an old one.
    const d = await this.data(`depth?symbol=${m.symbol}&limit=1&t=${Date.now()}`);
    return { bid: num(d?.bids?.[0]?.[0]), ask: num(d?.asks?.[0]?.[0]) };
  }

  protected async askCandles(m: Market, tf: string, count: number): Promise<Candle[]> {
    if (!TF_MS[tf]) return [];
    const rows = ((await this.data(`kline?symbol=${m.symbol}&interval=${tf}&limit=${Math.min(count, 200)}`)) ?? []) as any[];
    return rows.map((k) => ({ t: num(k.time), o: num(k.open), h: num(k.high), l: num(k.low), c: num(k.close), usd: num(k.quoteVol) }));
  }
}

/** A time: its lists' are in ms, its stream's are written out to the nanosecond. */
const when = (v: unknown): number => (typeof v === 'string' && v.includes('T') ? Date.parse(v.replace(/(\.\d{3})\d+/, '$1')) || 0 : num(v));
/** A status, which it has sent with a line after it (`NEW_`). */
const plain = (s: unknown): string => String(s ?? '').replace(/_+$/, '');
const isOpen = (s: string): boolean => /^(INIT|NEW|PART_FILLED)$/.test(s);
const OVER: Record<string, string> = { FILLED: 'filled', CANCELED: 'canceled', PART_FILLED_CANCELED: 'canceled', SYSTEM_CANCELED: 'canceled', EXPIRED: 'expired', FAILED: 'rejected' };
const TIF_IN = { Gtc: 'GTC', Alo: 'POST_ONLY', Ioc: 'IOC' } as const;
const TIF_OUT: Record<string, string> = { POST_ONLY: 'Alo', IOC: 'Ioc', FOK: 'Fok' };
/** Of an order that its answer passes over. */
const UNSAID = ownFault('Bitunix');
const NO_POSITION = 'There is no position for this order to close';

/** The fields of an order's or a position's TP and SL, as it takes and tells them. */
const LEGS = ['tp', 'sl'] as const;
type LegName = (typeof LEGS)[number];
const FIELDS = ['Price', 'StopType', 'OrderType', 'OrderPrice', 'Qty'] as const;
type Legs = Record<string, string>;
/** What a row says of its legs: those it has, each with all its fields. */
export function legsOf(row: any): Legs {
  const out: Legs = {};
  for (const leg of LEGS) if (num(row[`${leg}Price`]) > 0) for (const f of FIELDS) if (row[`${leg}${f}`] !== undefined && row[`${leg}${f}`] !== null && row[`${leg}${f}`] !== '') out[`${leg}${f}`] = String(row[`${leg}${f}`]);
  return out;
}
const only = (legs: Legs, leg: LegName): Legs => Object.fromEntries(Object.entries(legs).filter(([k]) => k.startsWith(leg)));

/** A TP / SL as Bitunix keeps it: one order, one leg or both. */
interface Exit {
  id: string;
  pid: string;
  symbol: string;
  legs: Legs;
  at: number;
}
/** Whether a leg closes all of its position, whatever its size is by then: it says no size of its own. */
const isWhole = (e: Exit, leg: LegName): boolean => !(num(e.legs[`${leg}Qty`]) > 0);

/** What tradoor asked of an order, by its client id: the stream does not say what it reduces. */
interface Sent {
  buy: boolean;
  reduceOnly: boolean;
  at: number;
}

export class BitunixConn extends CexConn<BitunixHub> {
  private api: Api;
  private user: Line;
  private sent = new Map<string, Sent>();
  private asked = new Set<string>();
  /** Each open position's id, by the key it is held under: a close names it in hedge mode, a TP / SL always. */
  private pids = new Map<string, string>();
  private exitRows = new Map<string, Exit>();
  /** Its lists come from another place than its stream and may be a moment behind: what was just heard outweighs them. */
  protected override lag = 2000;
  private heardExits = new Map<string, { at: number; e: Exit | null }>();
  private heardSizes = new Map<string, { at: number; size: number; pid: string }>();
  private again = 0;
  /** The TP / SL an open order carries: a move that leaves them out would drop them. */
  private carried = new Map<string, Legs>();
  /** How much of an order the stream said has filled, until the list of fills has it all. */
  private owed = new Map<string, number>();
  private owedTries = 0;
  /** What each market last filled at, for a position told without its entry. */
  private lastFill = new Map<string, { at: number; price: number }>();
  private filledTo = 0;
  /** A move takes what is left of an order, not its whole size: found out on the first one filled in part. */
  private takesLeft: boolean | null = null;
  get childAnew(): boolean {
    return this.takesLeft !== false;
  }
  /** Orders the stream told of that only the list says enough of, and how often it was read for them. */
  private unlisted = new Map<string, number>();
  private openSoon = throttle(120, () => void this.readOpen().catch(() => {}));
  private fillsSoon = throttle(150, () => void this.readFills().catch(() => {}));

  constructor(ref: AccountRef, hub: BitunixHub) {
    super(ref, hub);
    this.downEvery = 2;
    const { reach, env } = hub;
    this.api = new Api(reach, env, (quiet) => this.creds(quiet));
    this.user = new Line({
      name: 'Bitunix',
      open: async () => {
        const c = await this.creds(true);
        const ws = await reach.socket(HOSTS.account, { env });
        return loggedIn(ws, 'Bitunix', await login(c, reach.now()), (m) => (m.op !== 'login' ? undefined : m.data?.result === false || num(m.code) ? loginRefusal(m) : null));
      },
      ping: PING,
      id: () => undefined,
      hear: (m) => this.hear(m),
      up: () => {
        this.user.tell({ op: 'subscribe', args: ['order', 'position', 'balance', 'tpsl'].map((ch) => ({ ch })) });
        void this.snapshot();
        // What happened just before the line was up, its lists may not have yet, and nothing tells it again.
        setTimeout(() => this.user.live && void this.snapshot(), this.lag + 100);
      },
      down: (why, first) => {
        // Refused, the key is asked about once a minute; else the account is read until the stream is there.
        this.downEvery = KEY_REFUSED.test(why) ? 12 : 2;
        if (first) this.complain(why);
        void this.snapshot();
      },
    });
  }

  protected begin = () => this.user.start();
  protected end = () => this.user.stop();
  protected streaming = () => this.user.live;

  // ---- the account ----

  private keyOf = (symbol: string, side: 'long' | 'short'): string => (this.hedge ? `${symbol}:${side}` : symbol);

  /** Every row of a list that comes a page at a time. */
  private async pages(op: Op, params: Params, rows: (result: any) => any[], most = 10): Promise<Answer> {
    const all: any[] = [];
    for (let page = 0; page < most; page++) {
      const r = await this.api.ask(op, { ...params, skip: page * PAGE, limit: PAGE });
      if (r.error) return r;
      const got = rows(r.result) ?? [];
      all.push(...got);
      if (got.length < PAGE) break;
    }
    return { error: null, result: all };
  }

  protected async readAccount(quiet = true): Promise<boolean> {
    const asked = this.asking();
    const [a, p, u] = await Promise.all([this.api.ask('account', { marginCoin: 'USDT' }, quiet), this.api.ask('positions', {}, quiet), this.usdc.value > 0 || [...this.positions.values()].some((x) => isUsdc(x.coin)) ? this.readUsdc(quiet) : null]);
    const known = this.readFigures(a, p, asked, u);
    // A position first seen here: its TP / SL could not be told before.
    if ([...this.exitRows.values()].some((e) => this.held1(e.pid) && ![...this.open.keys()].some((id) => id.startsWith(`p${e.id}:`)))) this.openSoon();
    return known;
  }

  /** Its USDC wallet, asked for in every whole read, and between where there is anything in it. */
  private usdc = { value: 0, locked: 0, free: 0 };
  private readUsdc = (quiet?: boolean) => this.api.ask('account', { marginCoin: 'USDC' }, quiet);

  private readFigures(a: Answer, p: Answer, asked: number, u: Answer | null): boolean {
    const of = (r: Answer, coin: string) => (Array.isArray(r.result) ? r.result.find((x: any) => x.marginCoin === coin) : r.result?.marginCoin === undefined || r.result.marginCoin === coin ? r.result : null) ?? {};
    const x = of(a, 'USDT');
    if (!a.error) this.setHedge(x.positionMode === 'HEDGE');
    if (!p.error) {
      this.pids.clear();
      const rows = new Map(((p.result ?? []) as any[]).flatMap((r) => this.held(r)));
      for (const [key, h] of this.fresh(this.heardSizes, asked)) {
        const now = this.positions.get(key);
        if ((rows.get(key)?.size ?? 0) === h.size || (h.size && now?.size !== h.size)) continue;
        if (h.size) rows.set(key, now!), this.pids.set(key, h.pid);
        else rows.delete(key), this.pids.delete(key);
        this.catchUp();
      }
      this.hold([...rows], { asked });
    }
    // An account that never had USDC there may be told so as an error: none, then.
    if (u && !u.error) this.usdc = this.money(of(u, 'USDC'));
    if (!a.error) {
      const usdt = this.money(x);
      this.balance(usdt.value + this.usdc.value, usdt.locked + this.usdc.locked, usdt.free, this.usdc.free);
    }
    return !p.error && !a.error;
  }

  /** What one of its wallets says: its equity, what is locked, what is free. */
  private money(x: any) {
    const [cross, locked] = [num(x.crossUnrealizedPNL), num(x.frozen) + num(x.margin)];
    let free = num(x.available);
    // Now and then it counts what is locked as free as well, for a moment: what can be moved out tells the two apart.
    const sure = num(x.transfer) > 0 ? num(x.transfer) + num(x.bonus) - Math.min(0, cross) : NaN;
    if (locked > 0 && Math.abs(free - locked - sure) < 0.01) free = sure;
    return { value: free + locked + cross + num(x.isolationUnrealizedPNL), locked, free: free + cross };
  }

  private held(x: any): [string, Held][] {
    const m = this.hub.bySymbol.get(x.symbol);
    const amount = Math.abs(num(x.qty));
    if (!amount) return [];
    if (!m) return this.complain(`Bitunix holds a position in ${x.symbol}, which it lets no API trade: close it on Bitunix`), [];
    const side = /^(SHORT|SELL)/.test(x.side) ? 'short' : 'long';
    const size = side === 'short' ? -amount : amount;
    const [entry, pnl, leverage, margin] = [num(x.avgOpenPrice), num(x.unrealizedPNL), num(x.leverage), num(x.margin)];
    const cross = x.marginMode !== 'ISOLATION';
    const key = this.keyOf(m.symbol, side);
    this.pids.set(key, String(x.positionId));
    this.setUp.set(m.symbol, { leverage, cross });
    return [[key, { coin: m.coin, size, side, entry, value: Math.abs(size * entry + pnl), pnl, roe: margin > 0 ? pnl / margin : 0, liquidation: num(x.liqPrice) > 0 ? num(x.liqPrice) : null, leverage, cross, margin, funding: num(x.funding), maint: this.hub.maintOf(m.symbol, Math.abs(size * entry + pnl)) }]];
  }

  /** The position of an id, where it is held. */
  private held1(pid: string): Held | undefined {
    for (const [key, id] of this.pids) if (id === pid) return this.positions.get(key);
    return undefined;
  }

  private pidOf = (m: Market, p: { side: 'long' | 'short' }): string | undefined => this.pids.get(this.keyOf(m.symbol, p.side));

  protected async readAll(): Promise<boolean> {
    const asked = this.asking();
    const [a, u, p, open, exits] = await Promise.all([this.api.ask('account', { marginCoin: 'USDT' }), this.readUsdc(), this.api.ask('positions'), this.pages('open', {}, (r) => r?.orderList), this.pages('exits', {}, (r) => r)]);
    const no = [a, p, open, exits].find((x) => x.error)?.error;
    if (no) this.complain(no);
    const known = this.readFigures(a, p, asked, u);
    this.listed(open, exits, asked);
    void this.readFills().catch(() => {});
    return known && !open.error && !exits.error;
  }

  /** The open orders and the TP / SL alone. */
  private async readOpen() {
    const asked = this.asking();
    const [open, exits] = await Promise.all([this.pages('open', {}, (r) => r?.orderList), this.pages('exits', {}, (r) => r)]);
    if (open.error || exits.error) this.unread();
    this.listed(open, exits, asked);
  }

  private listed(open: Answer, exits: Answer, asked: number) {
    const take = (list: Told[], of: (o: OpenOrder) => boolean) => {
      this.tell(list, { of, asked });
      const ids = new Set(list.map((t) => t.id));
      const now = [...this.open].filter(([, o]) => of(o));
      if (now.length !== ids.size || now.some(([id]) => !ids.has(id))) this.catchUp();
    };
    if (!open.error) {
      this.carried.clear();
      take((open.result as any[]).flatMap((o) => this.told(o) ?? []), (o) => o.trigger === null);
      for (const [id, tries] of this.unlisted) this.open.has(id) || tries > 5 ? this.unlisted.delete(id) : this.unlisted.set(id, tries + 1);
      if (this.unlisted.size) this.catchUp();
    }
    if (!exits.error) {
      this.exitRows = new Map((exits.result as any[]).map((x) => [String(x.id), exitOf(x)]));
      for (const [id, h] of this.fresh(this.heardExits, asked)) h.e ? this.exitRows.set(id, h.e) : this.exitRows.delete(id);
      take([...this.exitRows.values()].flatMap((e) => this.toldExit(e, 'NEW')), (o) => o.trigger !== null);
    }
  }

  /** What was heard so lately that a list may not have it yet. */
  private fresh<T extends { at: number }>(heard: Map<string, T>, asked: number): [string, T][] {
    for (const [key, h] of heard) if (Date.now() - h.at >= 60_000) heard.delete(key);
    return [...heard].filter(([, h]) => h.at > this.asOf(asked));
  }

  protected override behind = () => this.catchUp();
  /** The lists and the stream say different things: read once more when the lists have surely caught up. */
  private catchUp() {
    this.again ||= setTimeout(() => {
      this.again = 0;
      if (this.stopped) return;
      this.refresh();
      this.openSoon();
    }, this.lag + 100) as unknown as number;
  }

  protected override readSetUp(m: Market) {
    void this.api.ask('setUp', { symbols: m.symbol }).then((r) => {
      const x = ((r.result ?? []) as any[]).find((s) => s.symbol === m.symbol);
      if (!x) return;
      this.setTo(m, num(x.leverage) || num(x.longLeverage) || num(x.shortLeverage), x.marginMode !== 'ISOLATION');
      this.sizes(true);
      this.changed();
    }).catch(() => {});
  }

  /** The latest fills: a week's at first, then what came since the last. */
  private async readFills() {
    const startTime = this.filledTo ? this.filledTo - 60_000 : Date.now() - 7 * 86_400_000;
    const r = await this.pages('fills', { startTime }, (x) => x?.tradeList);
    if (r.error) return this.unread();
    this.filled((r.result as any[]).flatMap((f) => this.fill(f) ?? []).sort((a, b) => a.time - b.time));
    this.filledTo = this.state.fills.reduce((t, f) => Math.max(t, f.time), this.filledTo);
    // The stream tells of a fill before the list has it: read again until it does.
    for (const [id, size] of this.owed) if (this.state.fills.reduce((s, f) => (f.oid === this.idOf(id) ? s + f.size : s), 0) >= size * 0.999999) this.owed.delete(id);
    if (!this.owed.size) this.owedTries = 0;
    else if (this.owedTries++ < 8) setTimeout(() => !this.stopped && this.fillsSoon(), 250 * this.owedTries);
    else this.owed.clear(), (this.owedTries = 0);
  }

  private fill(f: any): ToldFill | null {
    const m = this.hub.bySymbol.get(f.symbol);
    if (!m || !(num(f.qty) > 0)) return null;
    const buy = f.side === 'BUY';
    const pnl = num(f.realizedPNL);
    return { coin: m.coin, price: num(f.price), size: num(f.qty), buy, time: when(f.ctime), dir: this.dirOf(m.coin, buy, f.reduceOnly === true || pnl !== 0 || (this.hedge ? false : null)), pnl, fee: num(f.fee), orderId: String(f.orderId), xid: `${m.symbol}:${f.tradeId}`, crossed: f.roleType !== 'MAKER', ...(f.clientId ? { cloid: String(f.clientId) } : {}) };
  }

  // ---- what the account stream says ----

  hear(m: any) {
    for (const d of Array.isArray(m?.data) ? m.data : [m?.data]) {
      if (!d) continue;
      if (m.ch === 'order') this.heardOrder(d);
      else if (m.ch === 'position') this.heardPosition(d);
      else if (m.ch === 'tpsl') this.heardExit(d);
      else if (m.ch === 'balance') this.refresh();
    }
  }

  private heardOrder(d: any) {
    const id = String(d.orderId);
    const was = this.open.get(id);
    const sent = this.sent.get(String(d.clientId ?? ''));
    const filled = num(d.dealAmount);
    if (filled > (was ? was.origSize - was.size : 0) + 1e-12 || /^(FILLED|PART_FILLED)/.test(plain(d.orderStatus))) {
      if (num(d.averagePrice) > 0) this.lastFill.set(d.symbol, { at: Date.now(), price: num(d.averagePrice) });
      if (filled > 0) this.owed.set(id, filled);
      this.owedTries = 0;
      this.fillsSoon();
      this.refresh();
    }
    // One made elsewhere: the stream leaves out what it reduces, so it is read from the list.
    if (!was && !sent) {
      // Over before a list showed it: one from a moment before is not to bring it on.
      if (!isOpen(plain(d.orderStatus))) return this.unlisted.delete(id), this.forget(id);
      this.unlisted.set(id, 0);
      return this.openSoon();
    }
    const t = this.told(d);
    if (!t) return;
    if (!t.open && !this.asked.has(id) && t.order.status !== 'filled') {
      if (t.order.tif === 'Ioc' || t.order.kind === 'Market') t.why = 'what did not fill at once was cancelled';
      else if (t.order.tif === 'Alo' && !filled && sent && Date.now() - sent.at < 5_000) t.why = 'post only, and it would have crossed the book';
    }
    this.tell([t]);
    if (!t.open) this.carried.delete(id);
  }

  /** A position's new size comes at once, without its entry or its liquidation price: those are read again. */
  private heardPosition(d: any) {
    const m = this.hub.bySymbol.get(d.symbol);
    this.refresh();
    if (!m) return;
    if (d.positionMode) this.setHedge(d.positionMode === 'HEDGE');
    const side = /^(SHORT|SELL)/.test(d.side) ? 'short' : 'long';
    const key = this.keyOf(m.symbol, side);
    const amount = d.event === 'CLOSE' ? 0 : Math.abs(num(d.qty));
    // One-way, a position turned over: the old one's end is not the new one's.
    if (!amount && this.pids.get(key) !== String(d.positionId)) return;
    if (amount) this.pids.set(key, String(d.positionId));
    else this.pids.delete(key);
    this.heardSizes.set(key, { at: Date.now(), size: side === 'short' ? -amount : amount, pid: String(d.positionId) });
    const was = this.positions.get(key)?.side === side ? this.positions.get(key) : undefined;
    const before = Math.abs(was?.size ?? 0);
    const size = side === 'short' ? -amount : amount;
    const [pnl, leverage, margin] = [num(d.unrealizedPNL), num(d.leverage), num(d.margin)];
    const last = this.lastFill.get(m.symbol);
    const price = last && Date.now() - last.at < 3_000 ? last.price : (this.hub.marks[m.coin] ?? 0) - (size ? pnl / size : 0);
    const entry = was && amount <= before ? was.entry : amount ? (before * (was?.entry ?? 0) + (amount - before) * price) / amount : 0;
    if (amount && !(entry > 0)) return;
    this.hold([[key, { coin: m.coin, size, side, entry, value: Math.abs(size * entry + pnl), pnl, roe: margin > 0 ? pnl / margin : 0, liquidation: was?.liquidation ?? null, leverage, cross: d.marginMode !== 'ISOLATION', margin, funding: num(d.funding) }]]);
  }

  private heardExit(d: any) {
    const e = exitOf(d);
    const before = this.exitRows.get(e.id);
    const status = plain(d.status);
    const on = d.event !== 'CLOSE' && status === 'NEW';
    this.heardExits.set(e.id, { at: Date.now(), e: on ? e : null });
    if (on) {
      // Without its position it cannot be said which way it closes: the lists say both.
      if (!this.held1(e.pid)) return this.exitRows.set(e.id, e), this.refresh();
      this.exitRows.set(e.id, e);
      return this.tell([...this.toldExit(e, 'NEW'), ...(before ? this.toldExit(before, 'CANCELED').filter((t) => !e.legs[`${t.id.slice(-2)}Price`]) : [])]);
    }
    this.exitRows.delete(e.id);
    this.tell(this.toldExit(before ?? e, status));
  }

  private told(o: any): Told | null {
    const m = this.hub.bySymbol.get(o.symbol);
    if (!m) return null;
    const id = String(o.orderId);
    const cid = String(o.clientId ?? '');
    const [was, sent] = [this.open.get(id), this.sent.get(cid)];
    const status = plain(o.status ?? o.orderStatus);
    const size = num(o.qty);
    const market = (o.orderType ?? o.type) === 'MARKET' || isMarketId(cid);
    const legs = legsOf(o);
    if (isOpen(status) && Object.keys(legs).length) this.carried.set(id, legs);
    const made = when(o.ctime);
    return {
      id,
      open: isOpen(status),
      order: { coin: m.coin, cloid: cid || null, buy: was?.buy ?? sent?.buy ?? o.side === 'BUY', price: market ? 0 : num(o.price), size: Math.max(0, num((size - num(o.tradeQty ?? o.dealAmount)).toFixed(m.szDecimals))), origSize: size, kind: market ? 'Market' : 'Limit', trigger: null, triggerCondition: '', reduceOnly: typeof o.reduceOnly === 'boolean' ? o.reduceOnly : !!(was?.reduceOnly ?? sent?.reduceOnly), positionTpsl: false, tif: market ? null : (TIF_OUT[o.effect] ?? 'Gtc'), time: made, status: OVER[status] ?? status.toLowerCase(), statusTime: when(o.mtime) || made },
    };
  }

  /** A TP / SL order's legs, each an order here; nothing of one whose position is not known. */
  private toldExit(e: Exit, status: string): Told[] {
    const m = this.hub.bySymbol.get(e.symbol);
    const p = this.held1(e.pid);
    const there = LEGS.filter((leg) => e.legs[`${leg}Price`]);
    // Fired, the two go together: the one nearer the price is the one that did.
    const now = m ? (this.hub.marks[m.coin] ?? 0) : 0;
    const fired = status === 'FILLED' ? [...there].sort((a, b) => Math.abs(num(e.legs[`${a}Price`]) - now) - Math.abs(num(e.legs[`${b}Price`]) - now))[0] : undefined;
    return there.flatMap((leg): Told[] => {
      const id = `p${e.id}:${leg}`;
      const was = this.open.get(id);
      if (!m || (!p && !was)) return [];
      const buy = p ? p.size < 0 : was!.buy;
      const [trigger, limit, whole] = [num(e.legs[`${leg}Price`]), e.legs[`${leg}OrderType`] === 'LIMIT', isWhole(e, leg)];
      const size = whole ? Math.abs(p?.size ?? was!.size) : num(e.legs[`${leg}Qty`]);
      const tp = leg === 'tp';
      return [{ id, open: status === 'NEW', order: { coin: m.coin, cloid: null, buy, price: limit ? num(e.legs[`${leg}OrderPrice`]) : 0, size, origSize: size, kind: `${tp ? 'Take Profit' : 'Stop'} ${limit ? 'Limit' : 'Market'}`, trigger, triggerCondition: `${tp !== buy ? '≥' : '≤'} ${trigger}`, reduceOnly: true, positionTpsl: whole, tif: null, time: e.at || was?.time || Date.now(), status: leg === fired ? 'triggered' : status === 'FILLED' ? 'canceled' : (OVER[status] ?? status.toLowerCase()), statusTime: Date.now() } }];
    });
  }

  // ---- orders ----

  /** A TP or SL that goes with its entry, or stands on a position: at the mark price, at the market. */
  private leg = (m: Market, leg: LegName, at: number): Legs => ({ [`${leg}Price`]: px(m, at), [`${leg}StopType`]: 'MARK_PRICE', [`${leg}OrderType`]: 'MARKET' });

  protected async send(asks: Ask[]): Promise<(string | null)[]> {
    // One by one: twenty go in a second so, and ten in its batches of five.
    const no = await pooled(asks, AT_ONCE, (a) => this.sendOne(a));
    if (!this.streaming()) void this.snapshot();
    return no;
  }

  private async sendOne(a: Ask): Promise<string | null> {
    this.sent.set(a.id, { buy: a.buy, reduceOnly: a.reduceOnly, at: Date.now() });
    if (this.sent.size > 1000) this.sent.delete(this.sent.keys().next().value!);
    const pid = this.hedge && a.reduceOnly ? this.pidOf(a.m, { side: a.buy ? 'short' : 'long' }) : undefined;
    if (this.hedge && a.reduceOnly && !pid) return NO_POSITION;
    // In hedge mode a close goes by its position's side: a long is closed with BUY and CLOSE.
    const way: Params = this.hedge ? { side: a.buy === a.reduceOnly ? 'SELL' : 'BUY', tradeSide: a.reduceOnly ? 'CLOSE' : 'OPEN', positionId: pid } : { side: a.buy ? 'BUY' : 'SELL' };
    const r = await this.api.ask('order', { symbol: a.m.symbol, ...way, ...(a.reduceOnly ? { reduceOnly: true } : {}), qty: qty(a.m, a.size), price: px(a.m, a.price), orderType: 'LIMIT', effect: TIF_IN[a.tif as keyof typeof TIF_IN], clientId: a.id, ...(a.tp ? this.leg(a.m, 'tp', a.tp) : {}), ...(a.sl ? this.leg(a.m, 'sl', a.sl) : {}) });
    // It may be a mode or a position changed elsewhere: read again, so the next goes right.
    if (r.error && !unanswered(r.error)) this.refresh();
    return r.error;
  }

  /** A stop here closes a position, all or part of it: Bitunix takes none that opens one. */
  protected async sendStop(a: StopAsk): Promise<string | null> {
    if (!a.reduceOnly) return "Bitunix takes no stop that opens a position over its API: use a limit order here, or place the stop on Bitunix's own site";
    const pid = this.pidOf(a.m, { side: a.buy ? 'short' : 'long' });
    if (!pid) return NO_POSITION;
    const leg = a.tp ? 'tp' : 'sl';
    const r = await this.api.ask('exit', { symbol: a.m.symbol, positionId: pid, [`${leg}Price`]: px(a.m, a.trigger), [`${leg}StopType`]: 'LAST_PRICE', [`${leg}OrderType`]: a.limit ? 'LIMIT' : 'MARKET', ...(a.limit ? { [`${leg}OrderPrice`]: px(a.m, a.price) } : {}), [`${leg}Qty`]: qty(a.m, a.size) });
    this.openSoon();
    return r.error;
  }

  protected async amend(r: Ref, price: number, size: number): Promise<string | null> {
    if (!r.id && !r.cid) return GONE;
    const left = r.order?.size ?? size;
    const partly = !!r.order && left < r.order.origSize;
    const { tpQty: _t, slQty: _s, ...legs } = (r.id && this.carried.get(r.id)) || ({} as Legs);
    const to = (n: number) => this.api.ask('move', { symbol: r.m.symbol, ...(r.id ? { orderId: r.id } : { clientId: r.cid! }), qty: qty(r.m, n), price: px(r.m, price), ...legs });
    const { error } = await to(partly && this.takesLeft ? left : size);
    if (!this.streaming()) void this.snapshot();
    if (error || this.takesLeft === false) return error;
    // Its page does not say whether a size is the order's whole one or what is left of it, and more may have filled on
    // the way: looked at once it is there, while nobody waits for it, and put right.
    const mark = {};
    const key = r.id ?? r.cid!;
    this.looking.set(key, mark);
    void this.sizeOf(r, price, size, partly, to, () => this.looking.get(key) === mark).finally(() => this.looking.get(key) === mark && this.looking.delete(key));
    return null;
  }

  /** Orders moved whose size is still to be looked at, each with its last move: a later one looks for itself. */
  private looking = new Map<string, object>();
  private async sizeOf(r: Ref, price: number, size: number, partly: boolean, to: (n: number) => Promise<Answer>, last: () => boolean): Promise<void> {
    let no: string | null = null;
    for (const ms of [100, 300, 300, 600, 1_000, 2_000]) {
      await new Promise((ok) => setTimeout(ok, ms));
      if (!last()) return;
      const { result: now } = await this.api.ask('detail', r.id ? { orderId: r.id } : { clientId: r.cid! });
      if (!last()) return;
      if (!now || num(now.price) !== num(px(r.m, price))) continue;
      if (!isOpen(plain(now.status))) return;
      if (num(now.qty) <= size + r.m.step / 2) return void (partly && this.takesLeft === null && (this.takesLeft = false));
      this.takesLeft = true;
      const rest = onStep(r.m, size - num(now.tradeQty));
      // Refused, it is looked at and asked for again; put right, it is looked at once more.
      no = await this.shift(r, async (x) => (!last() ? null : rest >= r.m.minQty ? (await to(rest)).error : (await this.drop([x]))[0]!));
      if (no && /no such order/i.test(no)) return;
    }
    if (no) this.complain(`Bitunix made your ${r.m.coin} order larger than ${size} as it was moved, and it could not be put right: ${no}`, 60_000);
  }

  protected async drop(refs: Ref[]): Promise<(string | null)[]> {
    const out = new Map<Ref, string | null>();
    for (const r of refs) if (r.id) this.asked.add(r.id);
    const exits = refs.filter((r) => r.id?.startsWith('p'));
    const orders = refs.filter((r) => !exits.includes(r));
    const lists = [...new Set(orders.map((r) => r.m.symbol))].flatMap((symbol) => chunks(orders.filter((r) => r.m.symbol === symbol), CANCELS));
    await Promise.all([
      pooled(lists, AT_ONCE, async (list) => {
        const r = await this.api.ask('cancel', { symbol: list[0]!.m.symbol, orderList: list.map((x) => (x.id ? { orderId: x.id } : { clientId: x.cid! })) });
        const of = (rows: any[] | undefined, x: Ref) => (rows ?? []).find((o) => (x.id ? String(o.orderId ?? o.id) === x.id : o.clientId === x.cid));
        for (const x of list) {
          const failed = of(r.result?.failureList, x);
          out.set(x, r.error ?? (failed ? refusal(failed) : of(r.result?.successList, x) ? null : UNSAID));
        }
      }),
      // The two legs of one TP / SL go together, where both are to go.
      pooled([...new Set(exits.map((r) => r.id!.slice(1, -3)))], AT_ONCE, async (id) => {
        const mine = exits.filter((r) => r.id!.slice(1, -3) === id);
        const row = this.exitRows.get(id);
        const stays = row ? LEGS.filter((leg) => row.legs[`${leg}Price`] && !mine.some((r) => r.id!.endsWith(leg))) : [];
        const no = row && stays.length ? await this.without(mine[0]!.m, row, only(row.legs, stays[0]!)) : await this.dropExit(mine[0]!.m, id);
        for (const r of mine) out.set(r, no);
      }),
    ]);
    if (!this.streaming()) void this.snapshot();
    else if (exits.length) this.openSoon();
    return refs.map((r) => out.get(r) ?? null);
  }

  private dropExit = async (m: Market, id: string): Promise<string | null> => (await this.api.ask('dropExit', { symbol: m.symbol, orderId: id })).error;

  /** The words Bitunix takes for one leg or two, on the whole of a position or a part of it. */
  private exitWords(row: { id?: string; pid: string; symbol: string }, legs: Legs): [Op, Params] {
    if (num(legs.tpQty) > 0 || num(legs.slQty) > 0) return row.id ? ['moveExit', { orderId: row.id, ...legs }] : ['exit', { symbol: row.symbol, positionId: row.pid, ...legs }];
    const of = Object.fromEntries(Object.entries(legs).filter(([k]) => /(Price|StopType)$/.test(k) && !/Order/.test(k)));
    return [row.id ? 'moveWhole' : 'whole', { symbol: row.symbol, positionId: row.pid, ...of }];
  }

  /** One leg of a TP / SL taken off, the other left: changed in place; or, where that leaves both, off and on again with the one. */
  private async without(m: Market, row: Exit, left: Legs): Promise<string | null> {
    const no = (await this.api.ask(...this.exitWords(row, left))).error;
    if (no && unanswered(no)) return no;
    await this.readOpen();
    const now = this.exitRows.get(row.id);
    // Gone altogether, with its position or by another hand.
    if (!now) return GONE;
    if (!no && Object.keys(legsOf(now.legs)).every((k) => k in left)) {
      // Read as gone: a list from a moment before does not bring it back.
      for (const leg of LEGS) if (!(`${leg}Price` in left)) this.forget(`p${row.id}:${leg}`);
      return null;
    }
    const on = async (legs: Legs) => (await this.api.ask(...this.exitWords({ pid: row.pid, symbol: row.symbol }, legs))).error;
    return this.swap(() => this.dropExit(m, row.id), () => on(left), () => on(row.legs));
  }

  /** A trigger moved in place, the other leg of its order as it was. */
  protected async moveTrigger(r: Ref & { id: string; order: OpenOrder }, trigger: number): Promise<string | null> {
    const row = this.exitRows.get(r.id.slice(1, -3));
    const leg = r.id.slice(-2) as LegName;
    if (!row) return GONE;
    const limit = num(row.legs[`${leg}OrderPrice`]);
    const legs = { ...row.legs, [`${leg}Price`]: px(r.m, trigger), ...(limit > 0 && row.legs[`${leg}OrderType`] === 'LIMIT' ? { [`${leg}OrderPrice`]: px(r.m, limit + (trigger - r.order.trigger!)) } : {}) };
    const { error } = await this.api.ask(...this.exitWords(row, legs));
    this.openSoon();
    return error;
  }

  /** All of a position's TP / SL is one order there: one leg set, the other is said again as it stands. */
  protected async setExits(m: Market, p: Held, tp: number | null, sl: number | null, there: { tp?: Leg; sl?: Leg }): Promise<string | null> {
    const pid = this.pidOf(m, p);
    if (!pid) return NO_POSITION;
    const whole = (least: number) => [...this.exitRows.values()].find((e) => e.pid === pid && LEGS.some((leg) => e.legs[`${leg}Price`] && (isWhole(e, leg) || num(e.legs[`${leg}Qty`]) >= least)));
    const set = async (row: Exit | undefined) => {
      const { tpQty: _t, slQty: _s, ...legs } = { ...row?.legs, ...(tp !== null ? this.leg(m, 'tp', tp) : {}), ...(sl !== null ? this.leg(m, 'sl', sl) : {}) } as Legs;
      return (await this.api.ask(...this.exitWords({ id: row?.id, pid, symbol: m.symbol }, legs))).error;
    };
    let row = whole(Infinity);
    let no = await set(row);
    if (no && !unanswered(no)) {
      // One made or gone since the list was read, or told with the position's size: read again, and asked the other way.
      await this.readOpen();
      const now = whole(Infinity) ?? whole(Math.abs(p.size) * 0.999);
      if (now?.id !== row?.id) no = await set((row = now));
    }
    if (no) return no;
    // A part that had come to be all of the position gives way, once the new one stands.
    const old = [tp !== null ? there.tp : undefined, sl !== null ? there.sl : undefined].filter((l): l is Leg => !!l && !l.order.positionTpsl && l.id.slice(1, -3) !== row?.id);
    return old.length ? this.standIn(m, old) : null;
  }

  protected async addExit(m: Market, p: Held, tp: boolean, at: number, size: number): Promise<string | null> {
    const pid = this.pidOf(m, p);
    if (!pid) return NO_POSITION;
    const leg = tp ? 'tp' : 'sl';
    return (await this.api.ask('exit', { symbol: m.symbol, positionId: pid, ...this.leg(m, leg, at), [`${leg}Qty`]: qty(m, size) })).error;
  }

  protected async setLeverage(m: Market, leverage: number, cross: boolean): Promise<string | null> {
    if (this.setUp.get(m.symbol)?.cross !== cross) {
      const { error } = await this.api.ask('marginMode', { marginMode: cross ? 'CROSS' : 'ISOLATION', symbol: m.symbol, marginCoin: marginOf(m) });
      if (error) return error;
    }
    return (await this.api.ask('leverage', { symbol: m.symbol, leverage, marginCoin: marginOf(m) })).error;
  }

  protected async addMargin(m: Market, p: Held, usd: number): Promise<string | null> {
    return (await this.api.ask('addMargin', { symbol: m.symbol, marginCoin: marginOf(m), amount: usd.toFixed(2), positionId: this.pidOf(m, p) })).error;
  }

  // ---- what is over ----

  protected async lookUp(_: Market, cid: string): Promise<Seen | null | string> {
    const r = await this.api.ask('detail', { clientId: cid });
    if (r.error) return r.error;
    const t = r.result?.orderId ? this.told(r.result) : null;
    return t && { ...t, avg: num(r.result.avgPrice) };
  }

  protected async past(): Promise<PastOrder[]> {
    // Those cancelled are a list of their own.
    const lists = await Promise.all([this.api.ask('past', { limit: PAGE }), this.api.ask('past', { limit: PAGE, queryCanceled: true })]);
    return lists.flatMap((r) => ((r.result?.orderList ?? []) as any[]).flatMap((o) => this.told(o) ?? [])).filter((t) => !t.open).map((t) => ({ ...t.order, oid: this.idOf(t.id) }));
  }

  /** It lists no payments, only what each position took or paid in all: a row a position, as it closed, or now for an open one. */
  async fundingHistory(since: number): Promise<FundingPay[]> {
    const [over, open] = await Promise.all([this.pages('pastPositions', { startTime: Math.floor(since) }, (r) => r?.positionList), this.api.ask('positions')]);
    const no = over.error ?? open.error;
    if (no) throw new Error(no);
    return [...((open.result ?? []) as any[]).map((x) => readFunding(x, Date.now(), this.hub)), ...(over.result as any[]).map((x) => readFunding(x, Math.max(when(x.ctime), when(x.mtime) - 1000), this.hub))].flatMap((f) => f ?? []).sort((a, b) => b.time - a.time);
  }
}

const exitOf = (x: any): Exit => ({ id: String(x.id ?? x.orderId), pid: String(x.positionId), symbol: x.symbol, legs: legsOf(x), at: when(x.ctime) });

/** What funding came to over one position: taken above zero, paid below. */
export function readFunding(x: any, time: number, hub: { bySymbol: Map<string, Market> }): FundingPay | null {
  const m = hub.bySymbol.get(x.symbol);
  return m && num(x.funding) ? { coin: m.coin, time, amount: num(x.funding), rate: NaN, size: 0 } : null;
}

/** Tries a key on Bitunix, then keeps it: it must read the account and be let trade futures. */
export async function bitunixImport(network: Network, label: string, apiKey: string, secret: string, keep: Parameters<typeof keepKey>[0], env: Env): Promise<string | null> {
  const c: Creds = { k: apiKey.trim(), s: secret.trim() };
  if (!c.k || !c.s) return 'Bitunix needs the API key and its secret';
  const api = new Api(new Reach('Bitunix', 'bitunix', false, true), env, () => Promise.resolve(c));
  const account = await api.ask('account', { marginCoin: 'USDT' });
  if (account.error) return account.error;
  // An order that is not there cancelled: a key that may only read is refused here, not on the first real one.
  const tried = await api.ask('cancel', { symbol: 'BTCUSDT', orderList: [{ orderId: '1' }] });
  if (tried.error && KEY_REFUSED.test(tried.error)) return tried.error;
  return keepKey(keep, 'bitunix', network, label || 'Bitunix', c);
}
