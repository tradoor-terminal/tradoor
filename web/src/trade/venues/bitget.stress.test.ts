/**
 * Bitget's account connection against a pretend Bitget that keeps an account's
 * positions (one per side in hedge mode), resting orders and TP / SL orders,
 * fills them as the price moves, and refuses a request now and then. Random
 * runs of what a trader does (entries with a TP / SL, a TP or SL set, a part's,
 * one removed, moved, a side closed, the kill switch), each checked after:
 * what tradoor shows is what Bitget holds, a TP or SL kept is at the price it
 * was set to, closing one side leaves the other, and nothing is lost unsaid.
 */
import { assertEquals } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type AccountRef } from '../protocol.ts';
import { BitgetConn, refusal } from './bitget.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

const BTC = { coin: 'BTC', symbol: 'BTCUSDT', szDecimals: 3, pxDecimals: 1, maxLeverage: 100, minUsd: 5, tick: 0.1, step: 0.001, minQty: 0.001 };
const REF = { id: 'acct', venue: 'bitget', network: 'testnet', owner: '', label: 'Bitget 1', mode: 'trade', agent: 'key' } as unknown as AccountRef;

/** A seeded random: the same run every time, and its seed said when one fails. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const r1 = (v: number) => Math.round(v * 10) / 10;
const q3 = (v: number) => Math.round(v * 1000) / 1000;

type Side = 'long' | 'short';
interface Pos { size: number; avg: number }
interface Ord { orderId: string; clientOid: string; side: 'buy' | 'sell'; posSide: Side; reduce: boolean; type: 'limit' | 'market'; price: number; qty: number; tp?: number; sl?: number }
interface Exit { orderId: string; posSide: Side; full: boolean; qty: number; tp: number | null; sl: number | null; tpLimit: number; slLimit: number }

class Bitget {
  hedge: boolean;
  mark = 45_000;
  pos: Record<Side, Pos> = { long: { size: 0, avg: 0 }, short: { size: 0, avg: 0 } };
  orders = new Map<string, Ord>();
  exits = new Map<string, Exit>();
  /** What goes to the connection after each answer. */
  out: unknown[] = [];
  refuse = 0;
  random: () => number;
  log: string[] = [];
  private n = 0;
  constructor(hedge: boolean, random: () => number) {
    this.hedge = hedge;
    this.random = random;
  }
  // Nineteen digits, as Bitget's are: past what a number holds exactly.
  private id = () => `70000000${String(++this.n).padStart(11, '0')}`;
  private no = () => this.refuse > 0 && this.random() < this.refuse;

  // ---- what it pushes ----
  private pushPos(side: Side) {
    const p = this.pos[side];
    this.out.push({ action: 'update', arg: { topic: 'position' }, data: [{ symbol: 'BTCUSDT', posSide: side, holdMode: this.hedge ? 'hedge_mode' : 'one_way_mode', size: p.size > 0 ? String(q3(p.size)) : '0', avgPrice: String(p.avg), markPrice: String(this.mark), marginMode: 'crossed', leverage: '10', marginSize: '10', unrealisedPnl: '0', positionStatus: p.size > 0 ? 'normal' : 'ended' }] });
  }
  private pushOrder(o: Ord, status: string, reason = '') {
    // In hedge mode a close says so by its side and posSide alone: no reduce-only flag.
    const reduceOnly = !this.hedge && o.reduce ? 'yes' : 'no';
    this.out.push({ action: 'update', arg: { topic: 'order' }, data: [{ symbol: 'BTCUSDT', orderId: o.orderId, clientOid: o.clientOid, side: o.side, posSide: o.posSide, orderType: o.type, price: String(o.price), qty: String(o.qty), cumExecQty: status === 'filled' ? String(o.qty) : '0', orderStatus: status, reduceOnly, timeInForce: 'gtc', createdTime: '1', updatedTime: '2', ...(reason ? { cancelReason: reason } : {}) }] });
  }
  private pushExit(e: Exit, status: string) {
    this.out.push({ action: 'update', arg: { topic: 'strategy-order' }, data: [this.exitRow(e, status)] });
  }
  exitRow(e: Exit, status = 'live') {
    return { symbol: 'BTCUSDT', orderId: e.orderId, posSide: e.posSide, side: e.posSide === 'long' ? 'sell' : 'buy', status, tpslMode: e.full ? 'full' : 'partial', qty: e.full ? '' : String(e.qty), takeProfit: e.tp ? String(e.tp) : '', stopLoss: e.sl ? String(e.sl) : '', tpOrderType: e.tpLimit ? 'limit' : 'market', tpLimitPrice: e.tpLimit ? String(e.tpLimit) : '', slOrderType: e.slLimit ? 'limit' : 'market', slLimitPrice: e.slLimit ? String(e.slLimit) : '' };
  }

  // ---- the account moving ----
  /** A side's size changed by `d` at `price`; at nothing, its TP / SL go with it. */
  private trade(side: Side, d: number, price: number) {
    const p = this.pos[side];
    const size = q3(p.size + d);
    if (d > 0) p.avg = r1((p.avg * p.size + price * d) / (p.size + d));
    p.size = Math.max(0, size);
    if (p.size === 0) {
      p.avg = 0;
      for (const e of [...this.exits.values()]) if (e.posSide === side) (this.exits.delete(e.orderId), this.pushExit(e, 'cancelled'));
    }
    this.pushPos(side);
  }
  /** An order filled: the side it opens or closes. One-way, a sell past a long turns it short. */
  private fill(o: Ord, price: number) {
    if (this.hedge) {
      this.trade(o.posSide, o.reduce ? -o.qty : o.qty, price);
    } else {
      const sideOf: Side = this.pos.long.size > 0 ? 'long' : 'short';
      const held = this.pos[sideOf].size;
      const adds = held === 0 || (o.side === 'buy') === (sideOf === 'long');
      if (adds) this.trade(o.side === 'buy' ? 'long' : 'short', o.qty, price);
      else {
        const off = Math.min(held, o.qty);
        this.trade(sideOf, -off, price);
        if (!o.reduce && o.qty > off) this.trade(o.side === 'buy' ? 'long' : 'short', q3(o.qty - off), price);
      }
    }
    this.pushOrder(o, 'filled');
    // An entry's own TP / SL: the position's whole TP / SL once it fills.
    if ((o.tp || o.sl) && !o.reduce) {
      const side: Side = o.side === 'buy' ? 'long' : 'short';
      const there = [...this.exits.values()].find((e) => e.full && e.posSide === side);
      if (there) {
        if (o.tp) there.tp = o.tp;
        if (o.sl) there.sl = o.sl;
        this.pushExit(there, 'live');
      } else {
        const e: Exit = { orderId: this.id(), posSide: side, full: true, qty: 0, tp: o.tp ?? null, sl: o.sl ?? null, tpLimit: 0, slLimit: 0 };
        this.exits.set(e.orderId, e);
        this.pushExit(e, 'live');
      }
    }
  }
  /** Whether a close of `qty` on `side` has anything to close. */
  private closable(side: Side, qty: number) {
    return this.pos[side].size >= qty - 1e-9;
  }

  /** The price moves: resting orders it reaches fill, TP / SL it crosses fire. */
  move(to: number) {
    this.mark = r1(to);
    // Positions are pushed again at the new mark, as Bitget does as the price moves.
    for (const side of ['long', 'short'] as Side[]) if (this.pos[side].size > 0) this.pushPos(side);
    for (const o of [...this.orders.values()]) {
      if (!((o.side === 'buy' && this.mark <= o.price) || (o.side === 'sell' && this.mark >= o.price))) continue;
      this.orders.delete(o.orderId);
      const side: Side = this.hedge ? o.posSide : o.side === 'buy' ? 'short' : 'long';
      if (o.reduce && !this.closable(side, o.qty)) {
        this.pushOrder(o, 'cancelled', 'reduce_only_cancel');
        continue;
      }
      this.fill(o, o.price);
    }
    for (const e of [...this.exits.values()]) {
      if (!this.exits.has(e.orderId)) continue;
      const long = e.posSide === 'long';
      const tpHit = e.tp !== null && (long ? this.mark >= e.tp : this.mark <= e.tp);
      const slHit = e.sl !== null && (long ? this.mark <= e.sl : this.mark >= e.sl);
      if (!tpHit && !slHit) continue;
      this.exits.delete(e.orderId);
      this.pushExit(e, 'executed');
      const qty = e.full ? this.pos[e.posSide].size : Math.min(e.qty, this.pos[e.posSide].size);
      if (qty > 0) this.trade(e.posSide, -qty, this.mark);
    }
  }

  // ---- requests ----
  /** One order over the socket; a refusal's code and words, or its id. */
  place(a: any): { code: string; msg?: string; orderId?: string } {
    if (this.no()) return { code: '45001', msg: 'refused, by chance' };
    if (this.hedge !== (a.posSide !== undefined)) return { code: '40774', msg: 'mode' };
    const side: 'buy' | 'sell' = a.side;
    const posSide: Side = this.hedge ? a.posSide : side === 'buy' ? 'long' : 'short';
    // The socket says YES, REST yes.
    const reduce = this.hedge ? (side === 'buy') !== (posSide === 'long') : String(a.reduceOnly).toLowerCase() === 'yes';
    const qty = Number(a.qty);
    const closes: Side = this.hedge ? posSide : side === 'buy' ? 'short' : 'long';
    if (reduce && !this.closable(closes, a.orderType === 'market' ? qty : 0)) return { code: '22002', msg: 'No position to close' };
    const o: Ord = { orderId: this.id(), clientOid: a.clientOid, side, posSide, reduce, type: a.orderType, price: Number(a.price ?? 0), qty, ...(a.takeprofit || a.takeProfit ? { tp: Number(a.takeprofit ?? a.takeProfit) } : {}), ...(a.stoploss || a.stopLoss ? { sl: Number(a.stoploss ?? a.stopLoss) } : {}) };
    this.log.push(`place ${side} ${posSide}${reduce ? ' close' : ''} ${qty} ${o.type}${o.price ? ` @${o.price}` : ''}`);
    if (o.type === 'market' || (o.side === 'buy' ? this.mark <= o.price : this.mark >= o.price)) this.fill(o, this.mark);
    else {
      this.orders.set(o.orderId, o);
      this.pushOrder(o, 'live');
    }
    return { code: '0', orderId: o.orderId };
  }
  cancel(a: any): { code: string; msg?: string } {
    if (this.no()) return { code: '45001', msg: 'refused, by chance' };
    const o = a.orderId ? this.orders.get(a.orderId) : [...this.orders.values()].find((x) => x.clientOid === a.clientOid);
    if (!o) return { code: '22001', msg: 'No order to cancel' };
    this.orders.delete(o.orderId);
    this.pushOrder(o, 'cancelled', 'normal_cancel');
    return { code: '0' };
  }
  modify(a: any): { code: string; msg?: string } {
    if (this.no()) return { code: '45001', msg: 'refused, by chance' };
    const o = a.orderId ? this.orders.get(a.orderId) : [...this.orders.values()].find((x) => x.clientOid === a.clientOid);
    if (!o) return { code: '22001', msg: 'No order' };
    o.price = Number(a.price);
    this.pushOrder(o, 'live');
    if (o.side === 'buy' ? this.mark <= o.price : this.mark >= o.price) this.move(this.mark);
    return { code: '0' };
  }

  /** The socket's answer to one request. */
  socket(m: any): unknown {
    const run = (a: any) => (m.topic.includes('cancel') ? this.cancel(a) : m.topic.includes('modify') ? this.modify(a) : this.place(a));
    const each: { code: string; msg?: string; orderId?: string }[] = (m.args as any[]).map(run);
    if (m.args.length === 1 && each[0]!.code !== '0') return { event: 'error', id: m.id, code: each[0]!.code, msg: each[0]!.msg };
    return { event: 'trade', id: m.id, code: '0', args: each.map((r) => ({ code: r.code, msg: r.msg, orderId: r.orderId })) };
  }

  /** A REST request through the relay. */
  rest(method: string, path: string, p: any): { error: string | null; data: any } {
    if (method === 'GET') {
      if (path.endsWith('unfilled-orders')) return { error: null, data: { list: [...this.orders.values()].map((o) => ({ symbol: 'BTCUSDT', orderId: o.orderId, clientOid: o.clientOid, side: o.side, posSide: o.posSide, orderType: o.type, price: String(o.price), qty: String(o.qty), cumExecQty: '0', orderStatus: 'live', reduceOnly: !this.hedge && o.reduce ? 'yes' : 'no', timeInForce: 'gtc' })) } };
      if (path.endsWith('unfilled-strategy-orders')) return { error: null, data: { list: [...this.exits.values()].map((e) => this.exitRow(e)) } };
      if (path.endsWith('current-position')) return { error: null, data: { list: (['long', 'short'] as Side[]).filter((s) => this.pos[s].size > 0).map((s) => ({ symbol: 'BTCUSDT', posSide: s, holdMode: this.hedge ? 'hedge_mode' : 'one_way_mode', total: String(this.pos[s].size), avgPrice: String(this.pos[s].avg), markPrice: String(this.mark), marginMode: 'crossed', leverage: '10' })) } };
      if (path.endsWith('settings')) return { error: null, data: { holdMode: this.hedge ? 'hedge_mode' : 'one_way_mode', symbolConfigList: [] } };
      return { error: null, data: { list: [] } };
    }
    if (path.endsWith('set-leverage')) return { error: null, data: {} };
    // The socket's requests, over REST while it is down: one order each.
    const order = path.endsWith('/trade/place-order') ? this.place(p) : path.endsWith('/trade/cancel-order') ? this.cancel(p) : path.endsWith('/trade/modify-order') ? this.modify(p) : null;
    if (order) return { error: order.code === '0' ? null : refusal(order.code, order.msg), data: order };
    if (this.no()) return { error: 'refused, by chance', data: null };
    if (path.endsWith('cancel-strategy-order')) {
      const e = this.exits.get(p.orderId);
      if (!e) return { error: refusal('25575', 'Failed to stop the strategy because the corresponding strategy ID could not be found'), data: null };
      this.exits.delete(e.orderId);
      this.pushExit(e, 'cancelled');
      this.log.push(`cancel tpsl ${e.posSide} ${e.tp ?? '-'}/${e.sl ?? '-'}`);
      return { error: null, data: {} };
    }
    if (path.endsWith('modify-strategy-order')) {
      const e = this.exits.get(p.orderId);
      if (!e) return { error: 'No such TP / SL', data: null };
      if (p.takeProfit) e.tp = Number(p.takeProfit);
      if (p.stopLoss) e.sl = Number(p.stopLoss);
      if (!this.valid(e)) return { error: 'TP or SL on the wrong side of the price', data: null };
      this.pushExit(e, 'live');
      this.log.push(`modify tpsl ${e.posSide} ${e.tp ?? '-'}/${e.sl ?? '-'}`);
      return { error: null, data: {} };
    }
    if (path.endsWith('place-strategy-order')) {
      const side: Side = p.posSide;
      if (!(this.pos[side].size > 0)) return { error: 'No position for this TP / SL', data: null };
      const full = p.tpslMode === 'full';
      if (full && [...this.exits.values()].some((e) => e.full && e.posSide === side)) return { error: 'This position has a TP / SL already: change it', data: null };
      const e: Exit = { orderId: this.id(), posSide: side, full, qty: Number(p.qty ?? 0), tp: p.takeProfit ? Number(p.takeProfit) : null, sl: p.stopLoss ? Number(p.stopLoss) : null, tpLimit: Number(p.tpLimitPrice ?? 0), slLimit: Number(p.slLimitPrice ?? 0) };
      if (!this.valid(e)) return { error: 'TP or SL on the wrong side of the price', data: null };
      this.exits.set(e.orderId, e);
      this.pushExit(e, 'live');
      this.log.push(`place tpsl ${side} ${full ? 'full' : `part ${e.qty}`} ${e.tp ?? '-'}/${e.sl ?? '-'}`);
      return { error: null, data: { orderId: e.orderId } };
    }
    return { error: `unknown ${path}`, data: null };
  }
  /** A long's TP above the price and its SL below; a short's the other way. */
  private valid(e: Exit) {
    const long = e.posSide === 'long';
    return (e.tp === null || (long ? e.tp > this.mark : e.tp < this.mark)) && (e.sl === null || (long ? e.sl < this.mark : e.sl > this.mark));
  }
}

/** A connection to the pretend Bitget, its pushes delivered as the real socket would: with an answer, or some time after it. */
function connect(ex: Bitget) {
  const env = { say() {}, secret: async () => new TextEncoder().encode('{"k":"k","s":"s","p":"p"}'), activity: () => () => {}, auth: () => ({}) };
  const hub = { env, network: 'testnet', books: {}, byCoin: new Map([['BTC', BTC]]), bySymbol: new Map([['BTCUSDT', BTC]]), best: async () => ({ bid: ex.mark, ask: r1(ex.mark + 0.1) }) };
  const c = new BitgetConn(REF, hub as never) as any;
  c.stopped = false;
  const flush = () => {
    for (const m of ex.out.splice(0)) c.onMessage(m);
  };
  // Late, what it answers next may be asked before it told what the last did: a TP / SL gone with its position.
  const pushed = () => (ex.random() < 0.5 ? flush() : void setTimeout(flush, 0));
  c.ws = {
    readyState: WebSocket.OPEN,
    send(s: string) {
      const m = JSON.parse(s);
      const answer = ex.socket(m);
      queueMicrotask(() => (c.onMessage(answer), pushed()));
    },
  };
  c.readyNow();
  c.rest = async (method: string, path: string, params: any) => {
    const r = ex.rest(method, path, params);
    queueMicrotask(pushed);
    return r;
  };
  return { c, flush };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

/** What tradoor shows against what Bitget holds: positions, resting orders, TP / SL legs. */
function mirror(c: any, ex: Bitget): string | null {
  const shown = (c.state.positions as any[]).map((p) => `${p.size > 0 ? 'long' : 'short'} ${q3(Math.abs(p.size))}`).sort();
  const held = (['long', 'short'] as Side[]).filter((s) => ex.pos[s].size > 0).map((s) => `${s} ${q3(ex.pos[s].size)}`).sort();
  if (shown.join() !== held.join()) return `positions: shown ${shown.join() || '-'}, held ${held.join() || '-'}`;
  const so = (c.state.orders as any[]).filter((o) => o.trigger === null).map((o) => `${o.buy ? 'buy' : 'sell'} ${o.size} @${o.price}${o.reduceOnly ? ' ro' : ''}`).sort();
  const ho = [...ex.orders.values()].map((o) => `${o.side} ${o.qty} @${o.price}${o.reduce ? ' ro' : ''}`).sort();
  if (so.join() !== ho.join()) return `orders: shown ${so.join() || '-'}, held ${ho.join() || '-'}`;
  const sx = (c.state.orders as any[]).filter((o) => o.trigger !== null).map((o) => `${o.buy ? 'short' : 'long'} ${/take/i.test(o.kind) ? 'tp' : 'sl'} ${o.trigger}${o.positionTpsl ? '' : ' part'}`).sort();
  const hx = [...ex.exits.values()].flatMap((e) => [...(e.tp ? [`${e.posSide} tp ${e.tp}${e.full ? '' : ' part'}`] : []), ...(e.sl ? [`${e.posSide} sl ${e.sl}${e.full ? '' : ' part'}`] : [])]).sort();
  if (sx.join() !== hx.join()) return `TP / SL: shown ${sx.join() || '-'}, held ${hx.join() || '-'}`;
  return null;
}

/** A side's whole-position TP and SL as Bitget holds them. */
const fullOf = (ex: Bitget, side: Side) => {
  const e = [...ex.exits.values()].find((x) => x.full && x.posSide === side);
  return { tp: e?.tp ?? null, sl: e?.sl ?? null };
};

/** One run: `steps` things a trader does, each checked. */
async function run(seed: number, hedge: boolean, steps: number, refuse: number): Promise<string[]> {
  const random = rng(seed);
  const ex = new Bitget(hedge, random);
  const { c, flush } = connect(ex);
  await c.snapshot(true, true);
  await settle();
  const g = { ...DEFAULT_GUARDS, maxUsd: 0 };
  const problems: string[] = [];
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)]!;
  const sides = (): Side[] => (['long', 'short'] as Side[]).filter((s) => ex.pos[s].size > 0);
  // Above or below the price by a few tenths of a percent to two percent.
  const away = (up: boolean) => r1(ex.mark * (1 + (up ? 1 : -1) * (0.003 + random() * 0.017)));
  for (let step = 0; step < steps; step++) {
    ex.refuse = refuse;
    const before = { long: fullOf(ex, 'long'), short: fullOf(ex, 'short'), pos: { long: ex.pos.long.size, short: ex.pos.short.size } };
    const kinds = ['entry', 'entry', 'exits', 'exits', 'part', 'cancel', 'cancel', 'move', 'close', 'reduce', 'reduce', 'price', 'price', 'price', 'kill', 'reread', 'scale', 'line'];
    const kind = pick(kinds);
    let what = kind;
    let no: string | null = null;
    let kept: { side: Side; tp: number | null; sl: number | null } | null = null;
    let untouched: Side | null = null;
    if (kind === 'entry') {
      const buy = random() < 0.5;
      const market = random() < 0.5;
      const withExits = random() < 0.4;
      const price = market ? undefined : away(!buy);
      const size = q3(0.001 * (1 + Math.floor(random() * 20)));
      const tp = withExits ? away(buy) : undefined;
      const sl = withExits ? away(!buy) : undefined;
      what = `${buy ? 'buy' : 'sell'} ${size} ${market ? 'market' : `@${price}`}${tp ? ` tp ${tp} sl ${sl}` : ''}`;
      no = await c.place({ coin: 'BTC', buy, size, kind: market ? 'market' : 'limit', price, tp, sl, guards: g });
    } else if (kind === 'exits' && sides().length) {
      const side = pick(sides());
      const long = side === 'long';
      const tp = random() < 0.7 ? away(long) : null;
      const sl = tp === null || random() < 0.6 ? away(!long) : null;
      what = `${side} exits tp ${tp} sl ${sl}`;
      no = await c.exits('BTC', tp, sl);
      if (!no) {
        const was = before[side];
        kept = { side, tp: tp ?? was.tp, sl: sl ?? was.sl };
      }
    } else if (kind === 'part' && sides().length) {
      const side = pick(sides());
      const isTp = random() < 0.5;
      const at = away(isTp === (side === 'long'));
      what = `${side} part ${isTp ? 'tp' : 'sl'} ${at}`;
      no = await c.exits('BTC', isTp ? at : null, isTp ? null : at, 0.25 + random() * 0.5);
      kept = { side, ...before[side] };
    } else if (kind === 'cancel' && c.state.orders.length) {
      const list = (c.state.orders as any[]).filter(() => random() < 0.5);
      if (!list.length) list.push(pick(c.state.orders as any[]));
      what = `cancel ${list.map((o) => `${o.kind} ${o.trigger ?? o.price}`).join(', ')}`;
      no = await c.cancel(list.map((o) => ({ coin: 'BTC', oid: o.oid })));
      // A leg removed: the other leg of its side stays, at its price.
      const gone = new Set(list.filter((o) => o.trigger !== null && o.positionTpsl).map((o) => `${o.buy ? 'short' : 'long'}:${/take/i.test(o.kind) ? 'tp' : 'sl'}`));
      for (const side of ['long', 'short'] as Side[]) {
        if (!gone.has(`${side}:tp`) && !gone.has(`${side}:sl`)) continue;
        kept = { side, tp: gone.has(`${side}:tp`) ? null : before[side].tp, sl: gone.has(`${side}:sl`) ? null : before[side].sl };
      }
    } else if (kind === 'move' && c.state.orders.length) {
      const o = pick(c.state.orders as any[]);
      const exit = o.trigger !== null;
      const side: Side = o.buy ? 'short' : 'long';
      const to = exit ? away(/take/i.test(o.kind) === (side === 'long')) : away(o.buy);
      what = `move ${o.kind} ${o.trigger ?? o.price} to ${to}`;
      no = await c.move(o, to);
      if (!no && exit && o.positionTpsl) kept = { side, ...before[side], [/take/i.test(o.kind) ? 'tp' : 'sl']: to };
    } else if (kind === 'close' && sides().length) {
      const side = pick(sides());
      what = `close the ${side}`;
      no = await c.flatten('BTC', g, side === 'long');
      untouched = side === 'long' ? 'short' : 'long';
    } else if (kind === 'reduce' && sides().length) {
      const side = pick(sides());
      const size = q3(Math.max(0.001, Math.floor((ex.pos[side].size / 2) * 1000) / 1000));
      // At the market, or resting where it takes profit.
      const market = random() < 0.5;
      const price = market ? undefined : away(side === 'long');
      what = `close ${size} of the ${side} ${market ? 'at the market' : `@${price}`}`;
      no = await c.place({ coin: 'BTC', buy: side === 'short', size, kind: market ? 'market' : 'limit', price, reduceOnly: true, guards: g });
    } else if (kind === 'price') {
      const to = r1(ex.mark * (1 + (random() - 0.5) * 0.03));
      what = `price ${ex.mark} → ${to}`;
      ex.refuse = 0;
      ex.move(to);
      flush();
    } else if (kind === 'scale') {
      // An algo's orders: a few at once, then maybe taken off again.
      const buy = random() < 0.5;
      const kids = [0, 1, 2].map((i) => ({ id: c.childId('BTC'), coin: 'BTC', buy, size: 0.002, price: away(!buy), tif: i === 0 ? 'Alo' : 'Gtc', reduceOnly: false }));
      what = `scale ${buy ? 'buy' : 'sell'} ${kids.map((k) => k.price).join(' ')}`;
      no = await c.childPlace(kids, 'Scale');
      if (!no && random() < 0.5) no = await c.childCancel(kids.slice(1), 'Scale');
    } else if (kind === 'line') {
      // The socket goes down or comes back: requests go over REST through tradoor's server meanwhile.
      const up = c.ws.readyState === WebSocket.OPEN;
      c.ws.readyState = up ? WebSocket.CLOSED : WebSocket.OPEN;
      what = up ? 'socket down' : 'socket up';
    } else if (kind === 'kill') {
      what = 'kill switch';
      no = await c.flatten(null, g);
    } else if (kind === 'reread') {
      what = 'read again';
      await c.snapshot(true, true);
    } else continue;
    ex.refuse = 0;
    // Let the pushes and the reads after an action land, as they would in a moment.
    for (let i = 0; i < 4; i++) {
      flush();
      await settle();
    }
    const where = `seed ${seed} ${hedge ? 'hedge' : 'one-way'} step ${step} (${what})${no ? ` → "${no}"` : ''}`;
    const off = mirror(c, ex);
    if (off) {
      problems.push(`${where}: ${off}\n    ${ex.log.slice(-6).join(' | ')}`);
      // Read again, as the page does: the next steps start from what Bitget holds.
      await c.snapshot(true, true);
      await settle();
    }
    // Kept: a TP or SL the step left (or set) is on Bitget at its price, unless the step said otherwise.
    if (kept && ex.pos[kept.side].size > 0) {
      const now = fullOf(ex, kept.side);
      const lostTp = kept.tp !== null && now.tp !== kept.tp;
      const lostSl = kept.sl !== null && now.sl !== kept.sl;
      if ((lostTp || lostSl) && !no) problems.push(`${where}: the ${kept.side}'s TP / SL should be ${kept.tp}/${kept.sl}, Bitget has ${now.tp}/${now.sl}, nothing said\n    ${ex.log.slice(-6).join(' | ')}`);
    }
    // Closing one side leaves the other, and its TP / SL.
    if (untouched && before.pos[untouched] > 0) {
      const o = before[untouched];
      const n = fullOf(ex, untouched);
      if (ex.pos[untouched].size !== before.pos[untouched] || n.tp !== o.tp || n.sl !== o.sl) problems.push(`${where}: the ${untouched} changed: ${before.pos[untouched]} ${o.tp}/${o.sl} → ${ex.pos[untouched].size} ${n.tp}/${n.sl}`);
    }
    // The kill switch, nothing refused: nothing left.
    if (kind === 'kill' && !no && (ex.pos.long.size > 0 || ex.pos.short.size > 0 || ex.orders.size || ex.exits.size)) problems.push(`${where}: left ${ex.pos.long.size}/${ex.pos.short.size}, ${ex.orders.size} orders, ${ex.exits.size} TP / SL`);
    // Refused with nothing refused by chance: worth a look.
    if (no && refuse === 0 && !/smallest size|already cover|No BTC position|wrong side/.test(no)) problems.push(`${where}: refused`);
  }
  return problems;
}

export { run };

// Kept short here; a longer run (60 seeds of 80 steps each) passed before this went in.
for (const hedge of [false, true]) {
  for (const refuse of [0, 0.15]) {
    test(`Bitget stress, ${hedge ? 'hedge mode' : 'one-way'}, ${refuse ? 'some requests refused' : 'nothing refused'}: what tradoor shows is what Bitget holds, nothing lost unsaid`, async () => {
      const all: string[] = [];
      for (let seed = 1; seed <= 10; seed++) all.push(...(await run(seed * 7919 + (hedge ? 1 : 0) + refuse * 100, hedge, 60, refuse)));
      if (all.length) console.log(`${all.length} problems:\n${all.slice(0, 25).join('\n')}`);
      assertEquals(all.length, 0);
    });
  }
}
