/**
 * Binance's spot wallet, beside its perpetuals (`binance.ts`): an account of
 * its own there, on a socket of its own. Everything goes over that one
 * socket — orders, what is read, and what happens to the account — since
 * Binance lets no page sign for its spot REST API.
 *
 * It takes market and limit orders, and the algos' own. Binance changes no
 * spot order's price: a moved one is cancelled and placed again in one
 * request, under a new id, and here it stays the same order.
 */
import type { BinanceHub } from './binance';
import { isOpen, PING, refusal, signedParams, statusOf, TIF_OUT, type Params } from './binance-api';
import { clientId, pooled, px, qty, restOf, type Ask, type Creds, type Market, type Ref, type Seen, type Told, type ToldFill } from './cex';
import { isMarketId, num, unanswered } from './common';
import { Line, loggedIn } from './reach';

/** What the wallet needs of its account's connection, and tells it. */
export interface SpotAccount {
  creds(quiet?: boolean): Promise<Creds>;
  /** Orders pushed; or, with `asked`, every open one as listed when that many pushes had come. */
  tell(list: Told[], asked?: number): void;
  asked(): number;
  forget(id: string): void;
  renamed(cid: string, to: string, id: string | null, filled: number | null): void;
  own(list: { asset: string; amount: number; available: number; value: number }[], asked?: number): void;
  filled(list: ToldFill[]): void;
  usdOf(asset: string, coin: string, at: number): number;
  /** Its open orders were read, or it has none tradoor may see. */
  known(): void;
  /** Something of it could not be read: the account is read again in a while. */
  unread(): void;
  complain(why: string): void;
  prefix: string;
}

const WHY: Record<string, string> = {
  INSUFFICIENT_LIQUIDITY: 'the book had too little to fill it',
  WOULD_MATCH_IMMEDIATELY: 'post only, and it would have crossed the book',
  INSUFFICIENT_BALANCES: 'not enough free in the spot wallet',
};
const NO_LINE = 'The line to Binance spot is not up: try again in a moment';

export class BinanceSpot {
  private line: Line;
  /** The coins ordered or filled since the page opened. */
  private touched = new Set<string>();
  /** Those of them with orders: what filled while the line was down is among them. */
  private ordered = new Set<string>();
  private fillsRead: 'no' | 'before' | 'yes' = 'no';
  /** An order moved gets a new client id: tradoor's own for it, by that id; and the latest id, by tradoor's own. */
  private ours = new Map<string, string>();
  private latest = new Map<string, string>();
  /** Orders on their way to another price: the old one's end is kept to itself until the new one is in. */
  private moving = new Map<string, Told | null>();
  private values = new Map<string, number>();

  constructor(
    private hub: BinanceHub,
    private account: SpotAccount,
  ) {
    this.line = new Line({
      name: 'Binance',
      open: async () => {
        const ws = await hub.reach.socket(hub.hosts.spotOrders, { env: hub.env, line: 'spot' });
        try {
          const params = await signedParams(await account.creds(true), {}, hub.reach.now());
          return await loggedIn(ws, 'Binance', { id: 'login', method: 'userDataStream.subscribe.signature', params }, (m) => (m.id === 'login' ? (m.status === 200 ? null : refusal(m.error, true)) : undefined));
        } catch (e) {
          ws.close();
          throw e;
        }
      },
      ping: PING,
      id: (m) => m.id ?? undefined,
      hear: (m) => this.hear(m.event),
      up: () => {
        this.barred = false;
        if (this.fillsRead === 'yes') this.fillsRead = 'before';
        void this.readAll();
      },
      down: (why, first) => {
        if (first) account.complain(`Spot: ${why}`);
        // A key Binance refuses for spot has no spot orders tradoor could cancel.
        this.barred = /for spot/.test(why);
        if (this.barred) account.known();
      },
    });
  }

  start = () => this.line.start();
  stop = () => this.line.stop();
  /** Read again, with the line up: beside what it pushes. */
  read(): void {
    if (this.line.live) void this.readAll();
  }
  /** Read whole, for one who waits for it: `false`, it could not be. A key that is not for spot has nothing there. */
  whole = async (): Promise<boolean> => this.barred || !this.hub.spotBySymbol.size || ((await this.line.soon()) && this.readAll());
  private barred = false;

  private async ask(method: string, params: Params, quiet = false): Promise<{ error: string | null; result: any; raw?: any }> {
    if (!(await this.line.soon())) return { error: NO_LINE, result: null };
    const id = clientId();
    const m = await this.line.ask(id, { id, method, params: await signedParams(await this.account.creds(quiet), params, this.hub.reach.now()) });
    if (m.lost) return { error: m.lost, result: null };
    return m.status === 200 ? { error: null, result: m.result } : { error: refusal(m.error, true), result: null, raw: m.error };
  }

  private reading: Promise<boolean> | null = null;
  private again = false;
  /** One read at a time: asked for during one, it is read once more, and both askers wait for that. */
  private readAll(): Promise<boolean> {
    // The orders' names come with the list of pairs: read again once it is there.
    if (!this.hub.spotBySymbol.size) return Promise.resolve(false);
    if (this.reading) return (this.again = true), this.reading;
    return (this.reading = this.readOver().finally(() => (this.reading = null)));
  }
  private async readOver(): Promise<boolean> {
    let known = false;
    do {
      this.again = false;
      known = await this.readOnce().catch(() => false);
    } while (this.again && this.line.live);
    // With the line down, it is read as soon as that is up.
    if (!known && this.line.live) this.account.unread();
    return known;
  }

  private async readOnce(): Promise<boolean> {
    const asked = this.account.asked();
    const [a, o] = await Promise.all([this.ask('account.status', { omitZeroBalances: 'true' }, true), this.ask('openOrders.status', {}, true)]);
    const list = (a.result?.balances ?? []) as any[];
    // What filled is told before the orders that are gone for it.
    if (!a.error) await this.price(list.map((b) => b.asset));
    const read = this.fillsRead === 'yes' || (!a.error && (await this.readFills(list.map((b) => b.asset))));
    if (!o.error) {
      this.account.tell((o.result as any[]).flatMap((x) => (this.ordered.add(x.symbol), this.listed(x) ?? [])), asked);
      this.account.known();
    }
    if (!a.error) this.account.own(list.map((b) => this.holding(b.asset, num(b.free), num(b.locked))), asked);
    return !a.error && !o.error && read;
  }

  /** What one of each coin owned is worth, for those with a market. */
  private async price(assets: string[]) {
    const symbols = assets.map((x) => `${x}USDT`).filter((s) => this.hub.spotBySymbol.has(s));
    if (!symbols.length || !(await this.line.soon())) return;
    const id = clientId();
    const m = await this.line.ask(id, { id, method: 'ticker.price', params: { symbols } });
    for (const t of m.status === 200 ? (m.result as any[]) : []) this.values.set(t.symbol.slice(0, -4), num(t.price));
  }

  private holding(asset: string, free: number, locked: number) {
    const amount = free + locked;
    return { asset, amount, available: free, value: amount * (asset === 'USDT' ? 1 : (this.values.get(asset) ?? 0)) };
  }

  /** The latest fills of the coins owned or on order, and of those on order again after the line was down: Binance lists them a pair at a time. */
  private async readFills(assets: string[]): Promise<boolean> {
    if (this.fillsRead === 'no') for (const x of assets) if (this.touched.size < 10 && this.hub.spotBySymbol.has(`${x}USDT`)) this.touched.add(`${x}USDT`);
    const lists = await pooled([...(this.fillsRead === 'no' ? this.touched : this.ordered)].slice(-20), 3, (symbol) => this.ask('myTrades', { symbol, limit: 50 }, true));
    this.account.filled(lists.flatMap((r) => (r.error ? [] : (r.result as any[]).flatMap((f) => this.fill(f.symbol, f.id, f.orderId, !!f.isBuyer, f.price, f.qty, f.commission, f.commissionAsset, f.time, !!f.isMaker) ?? []))).sort((x, y) => x.time - y.time));
    const all = lists.every((r) => !r.error);
    if (all) this.fillsRead = 'yes';
    return all;
  }

  private fill(symbol: string, id: unknown, order: unknown, buy: boolean, price: unknown, size: unknown, fee: unknown, asset: string, time: unknown, maker: boolean, cid?: string): ToldFill | null {
    const m = this.hub.spotBySymbol.get(symbol);
    if (!m) return null;
    const at = num(price);
    return { coin: m.coin, price: at, size: num(size), buy, time: num(time), dir: buy ? 'Buy' : 'Sell', pnl: 0, fee: num(fee) * (this.values.get(asset) ?? this.account.usdOf(asset, m.coin, at)), orderId: `s${order}`, xid: `s${symbol}:${id}`, crossed: !maker, ...(cid ? { cloid: cid } : {}) };
  }

  // ---- what the account stream says ----

  hear(e: any) {
    switch (e?.e) {
      case 'executionReport':
        return this.heardOrder(e);
      case 'outboundAccountPosition': {
        this.account.own((e.B as any[]).map((b) => this.holding(b.a, num(b.f), num(b.l))));
        // A coin just bought has no price here yet.
        if ((e.B as any[]).some((b) => num(b.f) + num(b.l) > 0 && b.a !== 'USDT' && !this.values.has(b.a) && this.hub.spotBySymbol.has(`${b.a}USDT`))) this.read();
        return;
      }
      case 'eventStreamTerminated':
        return this.line.restart();
    }
  }

  private heardOrder(e: any) {
    // A cancel comes under an id of its own, the order's beside it.
    const wire = e.C || e.c;
    const cid = this.ours.get(wire) ?? wire;
    this.touched.add(e.s), this.ordered.add(e.s);
    if (e.x === 'TRADE') {
      const f = this.fill(e.s, e.t, e.i, e.S === 'BUY', e.L, e.l, e.n, e.N ?? 'USDT', e.T, !!e.m, cid);
      if (f) this.account.filled([f]);
    }
    const t = this.told({ symbol: e.s, id: `s${e.i}`, cid, side: e.S, type: e.o, tif: e.f, size: num(e.q), filled: num(e.z), price: num(e.p), stop: num(e.P), status: e.X, made: num(e.O), at: num(e.T) });
    if (!t) return;
    if (/^EXPIRED/.test(e.X)) t.why = WHY[e.eR] ?? (e.X === 'EXPIRED_IN_MATCH' ? 'it would have traded with your own order' : 'what did not fill at once was cancelled');
    else if (e.X === 'REJECTED') t.why = WHY[e.r] ?? 'Binance refused it';
    if (t.open && wire !== cid) this.latest.set(cid, wire);
    if (!t.open && this.moving.has(t.id)) this.moving.set(t.id, t);
    else this.account.tell([t]);
  }

  private listed(o: any): Told | null {
    // One whose move was never answered is known by its new name from here.
    const cid = this.ours.get(o.clientOrderId) ?? o.clientOrderId;
    if (cid !== o.clientOrderId && isOpen(o.status)) this.latest.set(cid, o.clientOrderId);
    return this.told({ symbol: o.symbol, id: `s${o.orderId}`, cid, side: o.side, type: o.type, tif: o.timeInForce, size: num(o.origQty), filled: num(o.executedQty), price: num(o.price), stop: num(o.stopPrice), status: o.status, made: num(o.time), at: num(o.updateTime) });
  }

  private told(o: { symbol: string; id: string; cid: string; side: string; type: string; tif: string; size: number; filled: number; price: number; stop: number; status: string; made: number; at: number }): Told | null {
    const m = this.hub.spotBySymbol.get(o.symbol);
    if (!m) return null;
    const buy = o.side === 'BUY';
    const market = o.type === 'MARKET' || isMarketId(o.cid);
    // A stop placed on Binance itself: listed, and cancelled like any other.
    const stop = o.stop > 0 && /STOP_LOSS|TAKE_PROFIT/.test(o.type);
    const tp = /TAKE_PROFIT/.test(o.type);
    return {
      id: o.id,
      open: isOpen(o.status),
      order: { coin: m.coin, cloid: o.cid, buy, price: market ? 0 : o.price, size: Math.max(0, num((o.size - o.filled).toFixed(m.szDecimals))), origSize: o.size, kind: stop ? `${tp ? 'Take Profit' : 'Stop'} ${/LIMIT/.test(o.type) ? 'Limit' : 'Market'}` : market ? 'Market' : 'Limit', trigger: stop ? o.stop : null, triggerCondition: stop ? `${tp !== buy ? '≥' : '≤'} ${o.stop}` : '', reduceOnly: false, positionTpsl: false, tif: market ? null : o.type === 'LIMIT_MAKER' ? 'Alo' : (TIF_OUT[o.tif] ?? null), time: o.made || o.at, status: statusOf(o.status), statusTime: o.at },
    };
  }

  // ---- orders ----

  /** Post only is a type of its own on spot, with no time in force. */
  private kind = (tif: string | null) => (tif === 'Alo' ? { type: 'LIMIT_MAKER' } : { type: 'LIMIT', timeInForce: tif === 'Ioc' ? 'IOC' : 'GTC' });

  async place(a: Ask): Promise<string | null> {
    this.touched.add(a.m.symbol), this.ordered.add(a.m.symbol);
    return (await this.ask('order.place', { symbol: a.m.symbol, side: a.buy ? 'BUY' : 'SELL', ...this.kind(a.tif), quantity: qty(a.m, a.size), price: px(a.m, a.price), newClientOrderId: a.id, newOrderRespType: 'RESULT' })).error;
  }

  /** The id Binance has an order under now. */
  private wire(r: Ref): string | null {
    const cid = r.cid ?? r.order?.cloid ?? null;
    return cid === null ? null : (this.latest.get(cid) ?? cid);
  }

  async cancel(r: Ref): Promise<string | null> {
    const wire = this.wire(r);
    return wire === null ? 'Binance has no such order' : (await this.ask('order.cancel', { symbol: r.m.symbol, origClientOrderId: wire })).error;
  }

  async amend(r: Ref, price: number, size: number, buy: boolean): Promise<string | null> {
    const wire = this.wire(r);
    const cid = r.cid ?? r.order?.cloid ?? null;
    if (wire === null || cid === null) return 'Binance has no such order';
    // What has filled stays filled: the new order is for the rest.
    const left = r.order?.size ?? size;
    if (left < r.m.minQty || left * price < r.m.minUsd) return 'What is left of it is too small for Binance to place again: it stays where it is';
    const id = clientId(this.account.prefix);
    this.ours.set(id, cid);
    if (r.id) this.moving.set(r.id, null);
    const partly = !!r.order && r.order.size < r.order.origSize;
    // One filling already may fill more on the way: off first, and what its cancel says is left goes on.
    const a: { error: string | null; had: number; raw?: any } = partly ? await this.offOn(r, wire, price, buy, id) : { had: 0, ...(await this.ask('order.cancelReplace', {
      symbol: r.m.symbol,
      side: buy ? 'BUY' : 'SELL',
      ...this.kind(r.order?.tif ?? null),
      quantity: qty(r.m, left),
      price: px(r.m, price),
      cancelReplaceMode: 'STOP_ON_FAILURE',
      // Filled in part on the way, it is left alone: the size asked for would be more than the rest.
      cancelRestrictions: 'ONLY_NEW',
      cancelOrigClientOrderId: wire,
      newClientOrderId: id,
    })) };
    const ended = r.id ? this.moving.get(r.id) : null;
    if (r.id) this.moving.delete(r.id);
    if (!a.error) {
      this.latest.set(cid, id);
      if (r.id) this.account.forget(r.id);
      this.account.renamed(cid, id, r.id, a.had);
      return null;
    }
    if (unanswered(a.error)) this.account.renamed(cid, id, r.id, null);
    if (ended) this.account.tell([ended]);
    const d = a.raw?.data;
    if (d?.cancelResult === 'SUCCESS') return `${refusal(d.newOrderResponse, true)}. The order was cancelled to move it, and is not at its old price any more`;
    if (d?.cancelResult === 'FAILURE') return refusal(d.cancelResponse, true);
    return a.error;
  }

  private async offOn(r: Ref, wire: string, price: number, buy: boolean, id: string): Promise<{ error: string | null; had: number; raw?: any }> {
    const off = await this.ask('order.cancel', { symbol: r.m.symbol, origClientOrderId: wire });
    const had = num(off.result?.executedQty);
    if (off.error) return { ...off, had };
    const rest = restOf(r.m, r.order!, had, price);
    const gone = '. The order was cancelled to move it, and is not at its old price any more';
    if (!rest) return { error: `What is left of it is too small for Binance to place again${gone}`, had };
    const on = await this.ask('order.place', { symbol: r.m.symbol, side: buy ? 'BUY' : 'SELL', ...this.kind(r.order!.tif), quantity: qty(r.m, rest), price: px(r.m, price), newClientOrderId: id, newOrderRespType: 'RESULT' });
    return { error: on.error && !unanswered(on.error) ? on.error + gone : on.error, had };
  }

  async lookUp(m: Market, cid: string): Promise<Seen | null | string> {
    const { error, result: o } = await this.ask('order.status', { symbol: m.symbol, origClientOrderId: cid }, true);
    if (error) return error;
    const t = this.listed(o);
    return t && { ...t, avg: num(o.executedQty) > 0 ? num(o.cummulativeQuoteQty) / num(o.executedQty) : 0 };
  }

  async past(): Promise<Told[]> {
    if (!this.line.live) return [];
    const lists = await pooled([...this.touched].slice(0, 10), 3, (symbol) => this.ask('allOrders', { symbol, limit: 50 }, true));
    return lists.flatMap((r) => (r.error ? [] : (r.result as any[]).flatMap((o) => this.listed(o) ?? [])));
  }
}
