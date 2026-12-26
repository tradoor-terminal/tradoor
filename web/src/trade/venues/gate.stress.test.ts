/**
 * Gate's account connection against a pretend Gate that keeps an account's
 * position (in contracts, one-way), resting orders and price-triggered orders
 * (a position's TP / SL, a part of it, a stop), fills them as the price moves,
 * and refuses a request now and then. Random runs of what a trader does, each
 * checked after: what tradoor shows is what Gate holds, a TP or SL kept is at
 * the price it was set to, the kill switch leaves nothing, and nothing is lost
 * unsaid. Fields as Gate's futures API v4 names them.
 */
import { assertEquals } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type AccountRef } from '../protocol.ts';
import { GateConn, refusal } from './gate.ts';
import { exactly } from './rest.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });

/** BTC_USDT: a contract is 0.0001 BTC. */
const BTC = { coin: 'BTC', contract: 'BTC_USDT', q: 0.0001, tick: 0.1, minContracts: 1, slip: 0.05, szDecimals: 4, pxDecimals: 1, maxLeverage: 125, minUsd: 1 };
const REF = { id: 'acct', venue: 'gate', network: 'testnet', owner: 'k', label: 'Gate 1', mode: 'trade', agent: 'k' } as unknown as AccountRef;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const r1 = (v: number) => Math.round(v * 10) / 10;
const coins = (contracts: number) => Math.round(contracts) / 10_000;

interface Ord { id: string; text: string; size: number; left: number; price: number; tif: string; reduce: boolean }
interface Trig { id: string; size: number; close: boolean; price: number; trigger: number; rule: 1 | 2; text: string; orderType: string }

class Gate {
  mark = 45_000;
  /** Signed contracts. */
  pos = 0;
  avg = 0;
  orders = new Map<string, Ord>();
  trigs = new Map<string, Trig>();
  out: unknown[] = [];
  refuse = 0;
  /** The most slippage it takes on BTC: less than tradoor read when the page was opened. */
  slip = 0.01;
  /** Whether it moves a trigger order where it stands; not, tradoor takes it off and places it again. */
  amends = true;
  /** How much of a market order the book has, near the price. */
  depth = 1;
  log: string[] = [];
  /** The order just placed, as Gate answers it. */
  private last: Record<string, unknown> = {};
  private n = 0;
  constructor(readonly random: () => number) {}
  /** Nineteen digits, as Gate's are: past what a number holds exactly. */
  id = () => `58${String(++this.n).padStart(17, '0')}`;
  private no = () => this.refuse > 0 && this.random() < this.refuse;

  private pushOrder(o: Ord, status: 'open' | 'finished', finishAs = '') {
    this.out.push({ time: 1, channel: 'futures.orders', event: 'update', result: [this.orderRow(o, status, finishAs)] });
  }
  orderRow(o: Ord, status = 'open', finishAs = '') {
    return { contract: 'BTC_USDT', id: Number(o.id), id_string: o.id, size: o.size, left: o.left, price: o.price, fill_price: o.price || this.mark, tif: o.tif, text: o.text, status, finish_as: finishAs, is_reduce_only: o.reduce, is_close: false, create_time: 1_700_000_000, create_time_ms: 1_700_000_000_000 };
  }
  trigRow(t: Trig) {
    return { id: `#${t.id}`, id_string: t.id, status: 'open', order_type: t.orderType, create_time: 1_700_000_000, initial: { contract: 'BTC_USDT', size: t.size, price: String(t.price), tif: t.price ? 'gtc' : 'ioc', close: t.close, reduce_only: t.close || t.orderType.startsWith('plan-close'), text: t.text }, trigger: { strategy_type: 0, price_type: 1, price: String(t.trigger), rule: t.rule } };
  }
  private touched() {
    this.out.push({ time: 1, channel: 'futures.positions', event: 'update', result: [{ contract: 'BTC_USDT', size: this.pos }] });
  }
  private autoorders() {
    this.out.push({ time: 1, channel: 'futures.autoorders', event: 'update', result: [{}] });
  }

  /** `d` contracts traded at `price`: the position moves, past nothing it turns. */
  private trade(d: number, price: number) {
    const next = this.pos + d;
    if (this.pos === 0 || Math.sign(d) === Math.sign(this.pos)) this.avg = r1((this.avg * Math.abs(this.pos) + price * Math.abs(d)) / (Math.abs(this.pos) + Math.abs(d)));
    else if (Math.sign(next) !== Math.sign(this.pos) && next !== 0) this.avg = price;
    this.pos = next;
    if (this.pos === 0) this.avg = 0;
    this.touched();
    this.out.push({ time: 1, channel: 'futures.usertrades', event: 'update', result: [{ id: Number(this.id().slice(-9)), contract: 'BTC_USDT', size: d, price: String(price), create_time_ms: Date.now(), order_id: '1', role: 'taker', fee: '0' }] });
  }
  /** A reduce-only order's size, clipped to the position it closes; 0 if it would add. */
  private reducible(size: number) {
    if (this.pos === 0 || Math.sign(size) === Math.sign(this.pos)) return 0;
    return Math.sign(size) * Math.min(Math.abs(size), Math.abs(this.pos));
  }

  move(to: number) {
    this.mark = r1(to);
    for (const o of [...this.orders.values()]) {
      if (!this.orders.has(o.id) || !(o.size > 0 ? this.mark <= o.price : this.mark >= o.price)) continue;
      this.orders.delete(o.id);
      const d = o.reduce ? this.reducible(o.left) : o.left;
      if (d === 0) {
        this.pushOrder(o, 'finished', 'reduce_only');
        continue;
      }
      this.trade(d, o.price);
      o.left -= d;
      this.pushOrder(o, 'finished', o.left ? 'reduce_only' : 'filled');
    }
    for (const t of [...this.trigs.values()]) {
      if (!this.trigs.has(t.id) || !(t.rule === 1 ? this.mark >= t.trigger : this.mark <= t.trigger)) continue;
      this.trigs.delete(t.id);
      this.autoorders();
      const reduce = t.close || t.orderType.startsWith('plan-close') || t.orderType.startsWith('close');
      const size = t.close ? -this.pos : t.size;
      const d = reduce ? this.reducible(size) : size;
      this.log.push(`fired ${t.orderType} ${t.trigger} → ${d}`);
      if (d !== 0) this.trade(d, this.mark);
    }
  }

  /** An order, over the socket or REST: Gate's label and words, or nothing. */
  place(p: any): { label: string; message: string } | null {
    if (this.no()) return { label: 'SERVER_ERROR', message: 'refused, by chance' };
    const size = Number(p.size);
    if (!Number.isInteger(size) || size === 0) return { label: 'INVALID_PARAM_VALUE', message: `size ${p.size}` };
    const reduce = !!p.reduce_only;
    if (reduce && this.reducible(size) === 0) return { label: 'REDUCE_ONLY_FAIL', message: 'reduce only' };
    const price = Number(p.price);
    if (p.market_order_slip_ratio !== undefined && !(Number(p.market_order_slip_ratio) <= this.slip)) return { label: 'INVALID_SLIP_RATIO', message: `valid range: (0, ${this.slip}]` };
    const o: Ord = { id: this.id(), text: String(p.text ?? ''), size, left: size, price, tif: p.tif, reduce };
    this.log.push(`place ${size}${reduce ? ' ro' : ''} ${price ? `@${price}` : 'market'} ${p.tif}`);
    const crosses = price === 0 || (size > 0 ? this.mark <= price : this.mark >= price);
    if (crosses && p.tif === 'poc') return { label: 'ORDER_POC_IMMEDIATE', message: 'poc' };
    if (crosses) {
      let d = reduce ? this.reducible(size) : size;
      if (!price && this.random() < 0.3) d = Math.sign(d) * Math.max(1, Math.floor(Math.abs(d) * this.depth));
      this.trade(d, price || this.mark);
      o.left = size - d;
      this.pushOrder(o, 'finished', o.left ? 'ioc' : 'filled');
    } else if (p.tif === 'ioc') {
      this.pushOrder(o, 'finished', 'ioc');
    } else {
      this.orders.set(o.id, o);
      this.pushOrder(o, 'open');
    }
    this.last = { id_string: o.id, text: o.text, left: o.left, status: this.orders.has(o.id) ? 'open' : 'finished' };
    return null;
  }
  cancel(id: string): { label: string; message: string } | null {
    if (this.no()) return { label: 'SERVER_ERROR', message: 'refused, by chance' };
    const o = this.orders.get(id);
    if (!o) return { label: 'ORDER_NOT_FOUND', message: 'no such order' };
    this.orders.delete(id);
    this.pushOrder(o, 'finished', 'cancelled');
    return null;
  }
  amend(id: string, p: any): { label: string; message: string } | null {
    if (this.no()) return { label: 'SERVER_ERROR', message: 'refused, by chance' };
    const o = this.orders.get(id);
    if (!o) return { label: 'ORDER_NOT_FOUND', message: 'no such order' };
    if (p.price !== undefined) o.price = Number(p.price);
    if (p.size !== undefined) o.left = o.size = Number(p.size);
    this.pushOrder(o, 'open');
    if (o.size > 0 ? this.mark <= o.price : this.mark >= o.price) this.move(this.mark);
    return null;
  }

  socket(m: any): unknown {
    const p = m.payload.req_param;
    this.last = {};
    const no = m.channel === 'futures.order_place' ? this.place(p) : m.channel === 'futures.order_cancel' ? this.cancel(p.order_id) : this.amend(p.order_id, p);
    return no ? { request_id: m.payload.req_id, header: { status: '400', channel: m.channel }, data: { errs: { label: no.label, message: no.message } } } : { request_id: m.payload.req_id, header: { status: '200', channel: m.channel }, data: { result: { req_id: m.payload.req_id, ...this.last } } };
  }

  rest(method: string, path: string, _params: any, json: any): { error: string | null; data: any } {
    if (method === 'GET') {
      if (path === '/orders') return { error: null, data: [...this.orders.values()].map((o) => this.orderRow(o)) };
      // One order, by Gate's id or by its text while it is open.
      if (path.startsWith('/orders/')) {
        const o = [...this.orders.values()].find((x) => [x.id, x.text].includes(path.slice(8)));
        return o ? { error: null, data: this.orderRow(o) } : { error: refusal('ORDER_NOT_FOUND', 'Order not found'), data: null };
      }
      if (path === '/price_orders') return { error: null, data: [...this.trigs.values()].map((t) => this.trigRow(t)) };
      if (path === '/accounts') return { error: null, data: { user: 1, total: '10000', unrealised_pnl: '0', position_margin: '0', order_margin: '0', available: '10000' } };
      if (path === '/positions') return { error: null, data: this.pos ? [{ contract: 'BTC_USDT', size: this.pos, leverage: '0', cross_leverage_limit: '10', value: String(Math.abs(coins(this.pos)) * this.mark), margin: '10', entry_price: String(this.avg), mark_price: String(this.mark), liq_price: '0', unrealised_pnl: '0', pnl_fund: '0' }] : [] };
      return { error: null, data: [] };
    }
    if (path.endsWith('/leverage')) return { error: null, data: {} };
    const word = (no: { label: string; message: string } | null) => ({ error: no ? refusal(no.label, no.message) : null, data: {} });
    if (path === '/orders' && method === 'POST') {
      const no = this.place(json);
      return no ? word(no) : { error: null, data: this.last };
    }
    if (path.startsWith('/orders/') && method === 'DELETE') return word(this.cancel(path.slice(8)));
    if (path.startsWith('/orders/') && method === 'PUT') return word(this.amend(path.slice(8), json));
    if (this.no()) return { error: 'refused, by chance (SERVER_ERROR)', data: null };
    if (path.startsWith('/price_orders/') && method === 'DELETE') {
      const t = this.trigs.get(path.slice(14));
      if (!t) return { error: refusal('AUTO_ORDER_NOT_FOUND', 'No order found with the given ID'), data: null };
      this.trigs.delete(t.id);
      this.autoorders();
      this.log.push(`cancel trig ${t.orderType} ${t.trigger}`);
      return { error: null, data: {} };
    }
    const crossed = (rule: number, at: number) => (rule === 1 ? this.mark >= at : this.mark <= at);
    if (path.startsWith('/price_orders/amend/') && method === 'PUT') {
      // The body as Gate reads it: the number in it digit for digit.
      const body = exactly(json);
      const t = this.trigs.get(path.slice(20));
      if (!this.amends) return { error: refusal('INVALID_REQUEST', 'not here'), data: null };
      if (!t || body.order_id !== t.id) return { error: refusal('AUTO_ORDER_NOT_FOUND', 'No order found with the given ID'), data: null };
      if (body.size !== t.size || !!body.close !== t.close) return { error: `amended to another order: ${json}`, data: null };
      if (crossed(t.rule, Number(body.trigger_price))) return { error: 'trigger price already crossed (AUTO_TRIGGER_PRICE_LESS_LAST)', data: null };
      this.log.push(`amend trig ${t.orderType} ${t.trigger} → ${body.trigger_price}`);
      t.trigger = Number(body.trigger_price);
      this.autoorders();
      return { error: null, data: { id_string: t.id } };
    }
    if (path === '/price_orders' && method === 'POST') {
      const i = json.initial;
      const t: Trig = { id: this.id(), size: Number(i.size), close: !!i.close, price: Number(i.price), trigger: Number(json.trigger.price), rule: json.trigger.rule, text: String(i.text ?? ''), orderType: String(json.order_type ?? '') };
      // Fires at once: Gate refuses a trigger already crossed.
      if (t.close && [...this.trigs.values()].some((x) => x.close && x.rule === t.rule && x.orderType === t.orderType)) return { error: refusal('AUTO_USER_EXIST_POSITION_ORDER', `user exist close position order rule:${t.rule}`), data: null };
      if (crossed(t.rule, t.trigger)) return { error: 'trigger price already crossed (AUTO_TRIGGER_PRICE_LESS_LAST)', data: null };
      if ((t.close || t.orderType.startsWith('plan-close')) && this.pos === 0) return { error: 'no position (POSITION_EMPTY)', data: null };
      this.trigs.set(t.id, t);
      this.autoorders();
      this.log.push(`place trig ${t.orderType || 'stop'} ${t.size} ${t.trigger} r${t.rule}`);
      return { error: null, data: { id: Number(t.id), id_string: t.id } };
    }
    return { error: `unknown ${method} ${path}`, data: null };
  }
}

function connect(ex: Gate) {
  const env = { say() {}, secret: async () => new TextEncoder().encode('{"k":"k","s":"s"}'), activity: () => () => {}, auth: () => ({}) };
  const hub = { env, network: 'testnet', books: { BTC: { bid: ex.mark, ask: ex.mark } }, byCoin: new Map([['BTC', BTC]]), byContract: new Map([['BTC_USDT', BTC]]), best: async () => ({ bid: ex.mark, ask: r1(ex.mark + 0.1) }) };
  const c = new GateConn(REF, hub as never) as any;
  c.stopped = false;
  // The account read again at once where the page waits 300 ms for more pushes: the same reads, sooner.
  c.refresh = () => void c.readAccount();
  const flush = () => {
    hub.books.BTC = { bid: ex.mark, ask: ex.mark };
    for (const m of ex.out.splice(0)) c.onMessage(m);
  };
  // As Bitget's (`bitget.stress.test.ts`): with the answer, or some time after it.
  const pushed = () => (ex.random() < 0.5 ? flush() : void setTimeout(flush, 0));
  c.ws = {
    readyState: WebSocket.OPEN,
    send(s: string) {
      const m = JSON.parse(s);
      const answer = ex.socket(m);
      queueMicrotask(() => (c.onMessage({ request_id: m.payload.req_id, ack: true }), c.onMessage(answer), pushed()));
    },
  };
  c.readyNow();
  c.rest = async (method: string, path: string, params: any = {}, json?: any) => {
    const r = ex.rest(method, path, params, json);
    queueMicrotask(pushed);
    return r;
  };
  return { c, flush };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

function mirror(c: any, ex: Gate): string | null {
  const shown = (c.state.positions as any[]).map((p) => String(Math.round(p.size * 10_000))).join();
  const held = ex.pos ? String(ex.pos) : '';
  if (shown !== held) return `position: shown ${shown || '-'}, held ${held || '-'}`;
  const so = (c.state.orders as any[]).filter((o) => o.trigger === null).map((o) => `${o.buy ? '' : '-'}${Math.round(o.size * 10_000)} @${o.price}${o.reduceOnly ? ' ro' : ''}`).sort();
  const ho = [...ex.orders.values()].map((o) => `${o.left} @${o.price}${o.reduce ? ' ro' : ''}`).sort();
  if (so.join() !== ho.join()) return `orders: shown ${so.join() || '-'}, held ${ho.join() || '-'}`;
  const sx = (c.state.orders as any[]).filter((o) => o.trigger !== null).map((o) => `${o.trigger}${o.positionTpsl ? ' whole' : ''}`).sort();
  const hx = [...ex.trigs.values()].map((t) => `${t.trigger}${t.close ? ' whole' : ''}`).sort();
  if (sx.join() !== hx.join()) return `triggers: shown ${sx.join() || '-'}, held ${hx.join() || '-'}`;
  return null;
}

/** The position's whole TP and SL on Gate, by the way each fires. */
function wholeOf(ex: Gate) {
  const long = ex.pos > 0;
  // A close order left from a side no longer held (Gate leaves it) is not this side's.
  const list = [...ex.trigs.values()].filter((t) => t.close && t.orderType.includes(long ? 'long' : 'short'));
  const tp = list.filter((t) => (t.rule === 1) === long).map((t) => t.trigger).sort();
  const sl = list.filter((t) => (t.rule === 1) !== long).map((t) => t.trigger).sort();
  return { tp: tp.join() || null, sl: sl.join() || null };
}

async function run(seed: number, steps: number, refuse: number): Promise<string[]> {
  const random = rng(seed);
  const ex = new Gate(random);
  ex.amends = seed % 2 === 0;
  ex.depth = seed % 3 ? 1 : 0.5;
  const { c, flush } = connect(ex);
  await c.snapshot();
  await settle();
  const g = { ...DEFAULT_GUARDS, maxUsd: 0 };
  const problems: string[] = [];
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)]!;
  const away = (up: boolean) => r1(ex.mark * (1 + (up ? 1 : -1) * (0.003 + random() * 0.017)));
  const held = () => ex.pos !== 0;
  for (let step = 0; step < steps; step++) {
    ex.refuse = refuse;
    const before = { ...wholeOf(ex), pos: ex.pos };
    const kind = pick(['entry', 'entry', 'exits', 'exits', 'part', 'cancel', 'cancel', 'move', 'close', 'reduce', 'reduce', 'price', 'price', 'price', 'kill', 'reread', 'scale', 'line', 'stop']);
    let what = kind;
    let no: string | null = null;
    let kept: { tp: string | null; sl: string | null } | null = null;
    if (kind === 'entry') {
      const buy = random() < 0.5;
      const market = random() < 0.5;
      const withExits = market && random() < 0.4;
      const price = market ? undefined : away(!buy);
      const size = Math.round(10 + random() * 200) / 10_000;
      const tp = withExits ? away(buy) : undefined;
      const sl = withExits ? away(!buy) : undefined;
      what = `${buy ? 'buy' : 'sell'} ${size} ${market ? 'market' : `@${price}`}${tp ? ` tp ${tp} sl ${sl}` : ''}`;
      no = await c.place({ coin: 'BTC', buy, size, kind: market ? 'market' : 'limit', price, tp, sl, tif: random() < 0.2 ? 'Alo' : 'Gtc', guards: g });
    } else if (kind === 'exits' && held()) {
      const long = ex.pos > 0;
      const tp = random() < 0.7 ? away(long) : null;
      const sl = tp === null || random() < 0.6 ? away(!long) : null;
      what = `exits tp ${tp} sl ${sl}`;
      no = await c.exits('BTC', tp, sl);
      if (!no) kept = { tp: tp !== null ? String(tp) : before.tp, sl: sl !== null ? String(sl) : before.sl };
    } else if (kind === 'part' && held()) {
      const isTp = random() < 0.5;
      const at = away(isTp === ex.pos > 0);
      what = `part ${isTp ? 'tp' : 'sl'} ${at}`;
      no = await c.exits('BTC', isTp ? at : null, isTp ? null : at, 0.25 + random() * 0.5);
      kept = { tp: before.tp, sl: before.sl };
    } else if (kind === 'cancel' && c.state.orders.length) {
      const list = (c.state.orders as any[]).filter(() => random() < 0.5);
      if (!list.length) list.push(pick(c.state.orders as any[]));
      what = `cancel ${list.map((o) => `${o.kind} ${o.trigger ?? o.price}`).join(', ')}`;
      no = await c.cancel(list.map((o) => ({ coin: 'BTC', oid: o.oid })));
      // The legs not cancelled stay, at their prices.
      const gone = new Set(list.filter((o) => o.positionTpsl).map((o) => String(o.trigger)));
      const left = (s: string | null) => (s === null ? null : s.split(',').filter((x) => !gone.has(x)).join() || null);
      if (!no) kept = { tp: left(before.tp), sl: left(before.sl) };
    } else if (kind === 'move' && c.state.orders.length) {
      const o = pick(c.state.orders as any[]);
      const to = o.trigger !== null ? away(o.buy === /stop/i.test(o.kind)) : away(o.buy ? false : true);
      what = `move ${o.kind} ${o.trigger ?? o.price} to ${to}`;
      no = await c.move(o, to);
    } else if (kind === 'close' && held()) {
      what = 'close the position';
      no = await c.flatten('BTC', g);
    } else if (kind === 'reduce' && held()) {
      const size = Math.max(1, Math.floor(Math.abs(ex.pos) / 2)) / 10_000;
      const market = random() < 0.5;
      const price = market ? undefined : away(ex.pos > 0);
      what = `close ${size} ${market ? 'at the market' : `@${price}`}`;
      no = await c.place({ coin: 'BTC', buy: ex.pos < 0, size, kind: market ? 'market' : 'limit', price, reduceOnly: true, guards: g });
    } else if (kind === 'stop') {
      const buy = random() < 0.5;
      const trigger = away(buy);
      const limit = random() < 0.5;
      what = `stop ${buy ? 'buy' : 'sell'} at ${trigger}${limit ? ' limit' : ''}`;
      no = await c.place({ coin: 'BTC', buy, size: 0.002, kind: limit ? 'stopLimit' : 'stop', trigger, price: limit ? r1(trigger * (buy ? 1.001 : 0.999)) : undefined, guards: g });
    } else if (kind === 'price') {
      const to = r1(ex.mark * (1 + (random() - 0.5) * 0.03));
      what = `price ${ex.mark} → ${to}`;
      ex.refuse = 0;
      ex.move(to);
      flush();
    } else if (kind === 'kill') {
      what = 'kill switch';
      no = await c.flatten(null, g);
    } else if (kind === 'reread') {
      what = 'read again';
      await c.snapshot();
    } else if (kind === 'scale') {
      const buy = random() < 0.5;
      const kids = [0, 1, 2].map((i) => ({ id: c.childId('BTC'), coin: 'BTC', buy, size: 0.002, price: away(!buy), tif: i === 0 ? 'Alo' : 'Gtc', reduceOnly: false }));
      what = `scale ${buy ? 'buy' : 'sell'} ${kids.map((k) => k.price).join(' ')}`;
      no = await c.childPlace(kids, 'Scale');
      if (!no && random() < 0.5) no = await c.childMove({ ...kids[1]!, price: away(!buy) }, 'Scale');
      if (!no && random() < 0.5) no = await c.childCancel(kids.slice(1), 'Scale');
    } else if (kind === 'line') {
      const up = c.ws.readyState === WebSocket.OPEN;
      c.ws.readyState = up ? WebSocket.CLOSED : WebSocket.OPEN;
      what = up ? 'socket down' : 'socket up';
    } else continue;
    ex.refuse = 0;
    for (let i = 0; i < 5; i++) {
      flush();
      await settle();
    }
    const where = `seed ${seed} step ${step} (${what})${no ? ` → "${no}"` : ''}`;
    const tail = () => `\n    ${ex.log.slice(-6).join(' | ')}`;
    const off = mirror(c, ex);
    if (off) {
      problems.push(`${where}: ${off}${tail()}`);
      await c.snapshot();
      await settle();
    }
    if (kept && ex.pos !== 0 && Math.sign(ex.pos) === Math.sign(before.pos || ex.pos)) {
      const now = wholeOf(ex);
      if (now.tp !== kept.tp || now.sl !== kept.sl) problems.push(`${where}: TP / SL should be ${kept.tp}/${kept.sl}, Gate has ${now.tp}/${now.sl}${tail()}`);
    }
    // Not closed, it keeps the TP / SL it had.
    if ((kind === 'close' || kind === 'kill') && ex.pos !== 0 && Math.sign(ex.pos) === Math.sign(before.pos)) {
      const now = wholeOf(ex);
      if (!no) problems.push(`${where}: ${ex.pos} left, nothing said${tail()}`);
      if (now.tp !== before.tp || now.sl !== before.sl) problems.push(`${where}: left open without its TP / SL, ${before.tp}/${before.sl} → ${now.tp}/${now.sl}${tail()}`);
    }
    if (kind === 'kill' && !no && (ex.pos !== 0 || ex.orders.size || ex.trigs.size)) problems.push(`${where}: left ${ex.pos}, ${ex.orders.size} orders, ${ex.trigs.size} triggers${tail()}`);
    if (no && refuse === 0 && !/smallest|already cover|No BTC position|keeps a TP|Post only|crossed|position for it to reduce|POSITION_EMPTY|still open/.test(no)) problems.push(`${where}: refused${tail()}`);
  }
  return problems;
}

export { run };

for (const refuse of [0, 0.15]) {
  test(`Gate stress, ${refuse ? 'some requests refused' : 'nothing refused'}: what tradoor shows is what Gate holds, nothing lost unsaid`, async () => {
    const all: string[] = [];
    for (let seed = 1; seed <= 10; seed++) all.push(...(await run(seed * 6151 + refuse * 100, 60, refuse)));
    if (all.length) console.log(`${all.length} problems:\n${all.slice(0, 25).join('\n')}`);
    assertEquals(all.length, 0);
  });
}
