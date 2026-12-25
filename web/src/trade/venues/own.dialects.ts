/**
 * How Bitget and Gate speak, for the pretend exchange of the stress runs
 * (`cex.world.ts`), as `cex.dialects.ts` has the others: these two have an
 * account's connection of their own (`bitget.ts`, `gate.ts`).
 *
 * What their pages leave open goes one way or the other, a run at a time.
 */
import { Words } from './cex.dialects.ts';
import { q8, r1, SIDES, type Algo, type Dialect, type Fill, type Ord, type Side, type Sock, type Why } from './cex.world.ts';

const n = Number;
const s = String;
type Row = Record<string, any>;

/** What of it traded, at what price on average. */
const avgOf = (o: Ord, fills: Fill[]): number => (o.filled ? fills.filter((f) => f.order === o).reduce((sum, f) => sum + f.price * f.qty, 0) / o.filled : 0);

export class Bitget extends Words implements Dialect {
  readonly orders = /"op":"trade"/;
  protected override perps: [string, string] = ['BTCUSDT', 'BTCPERP'];
  protected override isPerp = (_: string, text: string): boolean => /futures/i.test(text);
  override named = (_: string, text: string): string => (this.x.nature.usdc ? text.replaceAll('"symbol":"BTCUSDT","category":"USDT-FUTURES"', '"symbol":"BTCPERP","category":"USDC-FUTURES"').replaceAll('"symbol":"BTCUSDT","posSide"', '"symbol":"BTCPERP","posSide"') : text);
  /** Whether its line tells of the positions in USDC's markets: its page does not say. */
  private quiet = !!this.x.nature.usdc && this.x.random() < 0.5;
  private codes: Record<Why, [string, string]> = { chance: ['99999', 'refused by chance'], gone: ['25204', 'Order does not exist'], reduce: ['25232', 'No position to reduce'], past: ['25209', 'Trigger price is past'], taken: ['25212', 'Duplicate clientOid'], cross: ['40815', 'Post only would cross'], mode: ['40774', 'The order type for unilateral position must also be the unilateral position type'], poor: ['40762', 'The order amount exceeds the balance'], state: ['25206', 'The size is below what has filled'], position: ['25232', 'No position'] };
  /** How it says there is no such order when asked for one, and whether its fills over REST carry tradoor's id. */
  private does = { missing: ['code', 'words', 'empty'][Math.floor(this.x.random() * 3)]!, namesFills: this.x.random() < 0.5, crossed: this.x.random() < 0.5 ? ('refuse' as const) : ('cancel' as const) };

  line = (url: string) => (/\/private|ws\/trade\//.test(url) ? 'user' : '');

  heard(k: Sock, text: string) {
    if (text === 'ping') return this.net.tell(k, 'pong');
    const m = JSON.parse(text);
    if (m.op === 'login') return this.net.tell(k, { event: 'login', code: '0' });
    if (m.op === 'subscribe') {
      k.hears = true;
      this.net.tell(k, { action: 'snapshot', arg: { topic: 'account' }, data: [this.account()] });
      return this.net.tell(k, { action: 'snapshot', arg: { topic: 'position' }, data: this.quiet ? [] : SIDES.filter((side) => this.x.pos[side].size > 0).map(this.posRow) });
    }
    const list = (m.args as any[]).map((a) => this.one(m.topic.replace('batch-', '').replace('-order', ''), a, m.category === 'spot'));
    const bad = list.length === 1 && list[0]!.no;
    this.net.tell(k, bad ? { event: 'error', id: m.id, code: this.codes[bad][0], msg: this.codes[bad][1] } : { event: 'trade', id: m.id, code: '0', args: list.map((r) => ({ orderId: r.id ?? '', clientOid: r.cid ?? '', ...(r.no ? { code: this.codes[r.no][0], msg: this.codes[r.no][1] } : { code: '0' }) })) });
  }

  private one(op: string, a: any, spot: boolean): { no: Why | null; id?: string; cid?: string } {
    const by = a.orderId ? { id: s(a.orderId) } : { cid: s(a.clientOid) };
    if (op === 'cancel') return { no: this.x.cancel(by), ...by };
    if (op === 'modify') {
      const o = this.x.find(by);
      // The size is the order's whole one, and not under what it has filled.
      if (o && a.qty !== undefined && n(a.qty) <= o.filled) return { no: 'state' };
      return { no: this.x.amend(by, n(a.price), a.qty === undefined ? undefined : n(a.qty), this.does.crossed), ...by };
    }
    const buy = a.side === 'buy';
    const hedged = !!a.posSide;
    const reduce = hedged ? buy === (a.posSide === 'short') : /yes/i.test(a.reduceOnly ?? '');
    const market = a.orderType === 'market';
    const price = market ? r1(this.x.mark * (buy ? 1.1 : 0.9)) : n(a.price);
    const r = this.x.place({ cid: a.clientOid, spot, buy, reduce, price, size: n(a.qty), tif: market ? 'Ioc' : ({ gtc: 'Gtc', post_only: 'Alo', ioc: 'Ioc' } as const)[a.timeInForce as 'gtc'], hedged }, this.does.crossed);
    return 'no' in r ? { no: r.no } : { no: null, id: r.o.id, cid: r.o.cid };
  }

  attach() {}

  rest(method: string, path: string, q: Record<string, string>, b: any): unknown {
    const { x } = this;
    const ok = (data: unknown) => ({ code: '00000', msg: 'success', data });
    const bad = (why: Why) => ({ code: this.codes[why][0], msg: this.codes[why][1], data: null });
    const op = path.replace('/api/v3/', '');
    if (method === 'POST') {
      const what = /^trade\/(place|cancel|modify)-order$/.exec(op)?.[1];
      if (!what) throw new Error(`Bitget was asked ${method} ${op}`);
      const r = this.one(what, b, b.category === 'SPOT');
      return r.no ? bad(r.no) : ok({ orderId: r.id, clientOid: r.cid });
    }
    const v = x.view();
    const spot = q.category === 'SPOT';
    const other = !spot && !!q.category && !this.ours(q.category.slice(0, 4));
    if (other && /current-position|orders|fills/.test(op)) return ok({ list: [] });
    if (op === 'account/settings') return ok({ holdMode: x.nature.hedge ? 'hedge_mode' : 'one_way_mode', symbolConfigList: [{ category: 'USDT-FUTURES', symbol: 'BTCUSDT', leverage: '10', marginMode: 'crossed' }] });
    if (op === 'account/assets') return ok({ accountEquity: '100000', assets: this.account().coin });
    if (op === 'position/current-position') return ok({ list: SIDES.filter((k) => v.pos[k].size > 0).map((k) => this.posRow(k)) });
    if (op === 'trade/unfilled-orders') return ok({ list: v.orders.filter((o) => o.spot === spot).slice(-100).reverse().map((o) => this.row(o, spot)) });
    if (op === 'trade/unfilled-strategy-orders') return ok({ list: [] });
    if (op === 'trade/history-orders') return ok({ list: x.all.filter((o) => o.spot === spot && o.state !== 'open' && o.upd <= v.at).slice(-100).reverse().map((o) => this.row(o, spot)) });
    if (op === 'trade/fills') return ok({ list: v.fills.filter((f) => f.order.spot === spot).slice(-100).reverse().map((f) => ({ ...this.fillRow(f), ...(this.does.namesFills ? {} : { clientOid: undefined }) })) });
    if (op === 'trade/order-info') {
      const o = x.look(q.orderId ? { id: q.orderId } : { cid: q.clientOid });
      if (o) return ok(this.row(o, o.spot));
      return this.does.missing === 'code' ? bad('gone') : this.does.missing === 'empty' ? ok(null) : { code: '40109', msg: 'The data of the order cannot be found, please confirm the order number', data: null };
    }
    throw new Error(`Bitget was asked ${method} ${op}`);
  }

  private row = (o: Ord, spot: boolean): Row => ({
    orderId: o.id, clientOid: o.cid, symbol: 'BTCUSDT', category: spot ? 'SPOT' : 'USDT-FUTURES', side: o.buy ? 'buy' : 'sell', orderType: 'limit', price: s(o.price), qty: s(o.size), cumExecQty: s(o.filled), avgPrice: s(avgOf(o, this.x.fills)),
    orderStatus: o.state === 'open' ? (o.filled ? 'partially_filled' : 'new') : o.state === 'filled' ? 'filled' : 'cancelled', timeInForce: { Gtc: 'gtc', Alo: 'post_only', Ioc: 'ioc' }[o.tif],
    ...(spot ? {} : { posSide: this.x.nature.hedge ? o.side : 'net', reduceOnly: !this.x.nature.hedge && o.reduce ? 'yes' : 'no' }), createdTime: s(o.at), updatedTime: s(o.upd), ...(o.state === 'canceled' ? { cancelReason: o.why === 'user' ? 'normal_cancel' : `${o.why}_cancel` } : {}),
  });
  private fillRow = (f: Fill): Row => ({ execId: f.id, orderId: f.order.id, clientOid: f.order.cid, symbol: 'BTCUSDT', category: f.order.spot ? 'SPOT' : 'USDT-FUTURES', side: f.order.buy ? 'buy' : 'sell', execPrice: s(f.price), execQty: s(f.qty), execTime: s(f.at), execPnl: s(f.pnl), tradeScope: f.maker ? 'maker' : 'taker', tradeSide: this.x.nature.hedge ? (f.order.reduce ? 'close' : 'open') : f.order.buy ? 'buy_single' : 'sell_single', feeDetail: [{ feeCoin: 'USDT', fee: '0' }] });
  private posRow = (side: Side): Row => ((p) => ({ symbol: 'BTCUSDT', posSide: side, holdMode: this.x.nature.hedge ? 'hedge_mode' : 'one_way_mode', size: s(p.size), avgPrice: s(p.avg), markPrice: s(this.x.mark), unrealisedPnl: '0', marginSize: '10', leverage: '10', marginMode: 'crossed', liqPrice: '0' }))(this.x.pos[side]);
  private account = (): Row => ((free) => ({ totalEquity: '100000', imr: '0', coin: (['BTC', 'USDT'] as const).map((coin) => ({ coin, balance: s(this.x.owned[coin]), available: s(free[coin]), usdValue: s(this.x.owned[coin] * (coin === 'BTC' ? this.x.mark : 1)) })) }))(this.x.free());

  order(o: Ord, f?: Fill) {
    const order = { action: 'update', arg: { topic: 'order' }, data: [this.row(o, o.spot)] };
    this.news(order, ...(f ? [{ action: 'update', arg: { topic: 'fill' }, data: [this.fillRow(f)] }] : []));
  }
  position(side: Side) {
    if (!this.quiet) this.news({ action: 'update', arg: { topic: 'position' }, data: [this.posRow(side)] });
  }
  algo(_: Algo) {}
  wallet() {
    this.news({ action: 'update', arg: { topic: 'account' }, data: [this.account()] });
  }
}

/** Coins in one contract of the pretend BTC_USDT. */
export const Q = 0.0001;

export class Gate extends Words implements Dialect {
  readonly orders = /"channel":"(futures|spot)\.order_/;
  private labels: Record<Why, [string, string]> = { chance: ['CHANCE', 'refused by chance'], gone: ['ORDER_NOT_FOUND', 'Order not found'], reduce: ['REDUCE_ONLY_FAIL', 'nothing to reduce'], past: ['INVALID_PRICE', 'past'], taken: ['DUPLICATE_TEXT', 'taken'], cross: ['ORDER_POC_IMMEDIATE', 'would cross'], mode: ['POSITION_DUAL_MODE', 'position mode'], poor: ['BALANCE_NOT_ENOUGH', 'Not enough balance'], state: ['INVALID_PARAM', 'state'], position: ['POSITION_EMPTY', 'no position'] };
  /** What a move that would cross does, and how long a name is good for once a futures order is over (its page says 60 s, a note in its changes 30 minutes). */
  private does = { crossed: this.x.random() < 0.5 ? ('refuse' as const) : ('cancel' as const) };

  line = (url: string) => (/fx-ws/.test(url) ? 'user' : 'spot');

  heard(k: Sock, text: string) {
    const m = JSON.parse(text);
    const [kind, op] = m.channel.split('.');
    if (op === 'login') return this.net.tell(k, { header: { status: '200', channel: m.channel }, data: { result: { uid: '7' } } });
    if (op === 'ping') return this.net.tell(k, { channel: `${kind}.pong` });
    if (m.event === 'subscribe') return void (k.hears = true);
    const { req_id, req_param } = m.payload;
    const r = this.one(op.replace('order_', ''), req_param, kind === 'spot');
    // That it took the request, then how it went.
    if (!r.no) this.net.tell(k, { request_id: req_id, ack: true, header: { status: '200', channel: m.channel }, data: { result: { req_id } } });
    this.net.tell(k, { request_id: req_id, ack: false, header: { status: r.no ? '400' : '200', channel: m.channel }, data: r.no ? { errs: { label: this.labels[r.no][0], message: this.labels[r.no][1] } } : { result: {} } });
  }

  /** An order by Gate's id or the text it was sent with. */
  private by = (id: unknown) => (/^t-/.test(s(id)) ? { cid: s(id) } : { id: s(id) });

  private one(op: string, p: any, spot: boolean): { no: Why | null; o?: Ord } {
    if (op === 'cancel') return { no: this.x.cancel(this.by(p.order_id)) };
    if (op === 'amend') {
      // The size with what has filled; at or under that, the order goes.
      const size = spot ? p.amount : p.size;
      return { no: this.x.amend(this.by(p.order_id), n(p.price), size === undefined ? undefined : spot ? n(size) : q8(Math.abs(n(size)) * Q), this.does.crossed) };
    }
    const buy = spot ? p.side === 'buy' : n(p.size) > 0;
    const market = !(n(p.price) > 0);
    const tif = ({ gtc: 'Gtc', poc: 'Alo', ioc: 'Ioc' } as const)[(p.tif ?? p.time_in_force) as 'gtc'];
    const r = this.x.place({ cid: p.text, spot, buy, reduce: !!p.reduce_only, price: market ? r1(this.x.mark * (buy ? 1.1 : 0.9)) : n(p.price), size: spot ? n(p.amount) : q8(Math.abs(n(p.size)) * Q), tif, hedged: this.x.nature.hedge }, 'refuse');
    return 'no' in r ? { no: r.no } : { no: null, o: r.o };
  }

  attach() {}

  rest(method: string, path: string, q: Record<string, string>, b: any): unknown {
    const { x } = this;
    const bad = (why: Why) => ({ label: this.labels[why][0], message: this.labels[why][1] });
    const spot = path.startsWith('/api/v4/spot');
    const op = path.replace(/^\/api\/v4\/(spot|futures\/usdt)\//, '');
    const row = (o: Ord) => (spot ? this.spotRow(o) : this.row(o));
    const id = /^orders\/(.+)$/.exec(op)?.[1];
    if (method === 'POST' && op === 'orders') return ((r) => (r.no ? bad(r.no) : row(r.o!)))(this.one('place', b, spot));
    if (id && (method === 'DELETE' || method === 'PUT' || method === 'PATCH')) return ((r) => (r.no ? bad(r.no) : {}))(this.one(method === 'DELETE' ? 'cancel' : 'amend', { ...b, order_id: id }, spot));
    if (method !== 'GET') throw new Error(`Gate was asked ${method} ${op}`);
    const v = x.view();
    const forgotten = (o: Ord) => o.state === 'canceled' && !o.filled && x.clock.now - o.upd > 600_000;
    if (id) {
      if (spot && !q.currency_pair) return { label: 'MISSING_REQUIRED_PARAM', message: 'currency_pair' };
      const by = this.by(id);
      const o = x.look(by);
      // By its text while it is open and, on futures, a minute after; by Gate's own id later too.
      if (!o || o.spot !== spot || forgotten(o) || ('cid' in by && o.state !== 'open' && (spot || x.clock.now - o.upd > 60_000))) return bad('gone');
      return row(o);
    }
    if (op === 'orders') return q.status === 'open' ? v.orders.filter((o) => !o.spot).slice(-100).reverse().map(row) : x.all.filter((o) => o.spot === spot && o.state !== 'open' && o.upd <= v.at && !forgotten(o)).sort((a, z) => z.upd - a.upd).slice(0, n(q.limit ?? 100)).map(row);
    if (op === 'my_trades') return v.fills.filter((f) => f.order.spot === spot).slice(-n(q.limit ?? 100)).reverse().map((f) => (spot ? this.spotFill(f) : this.fillRow(f)));
    if (op === 'price_orders') return [];
    if (op === 'accounts') return spot ? ((free) => (['BTC', 'USDT'] as const).map((currency) => ({ currency, available: s(free[currency]), locked: s(q8(v.owned[currency] - free[currency])) })))(x.free(v)) : { user: 7, total: '100000', unrealised_pnl: '0', position_margin: '0', order_margin: '0', available: '100000', position_mode: x.nature.hedge ? 'dual' : 'single' };
    if (op === 'positions') return SIDES.filter((k) => v.pos[k].size > 0).map((k) => ({ contract: 'BTC_USDT', mode: x.nature.hedge ? `dual_${k}` : 'single', size: this.lots(v.pos[k].size, k === 'long'), margin: '10', leverage: '0', cross_leverage_limit: '10', entry_price: s(v.pos[k].avg), value: s(v.pos[k].size * x.mark), mark_price: s(x.mark), unrealised_pnl: '0', liq_price: '0' }));
    if (op === 'open_orders') return ((list) => (list.length ? [{ currency_pair: 'BTC_USDT', total: list.length, orders: list }] : []))(v.orders.filter((o) => o.spot).map(row));
    throw new Error(`Gate was asked ${method} ${op}`);
  }

  private lots = (coins: number, buy: boolean): number => Math.round(coins / Q) * (buy ? 1 : -1);
  private row = (o: Ord): Row => ({
    id: n(o.id), id_string: o.id, contract: 'BTC_USDT', text: o.cid, size: this.lots(o.size, o.buy), left: this.lots(q8(o.size - o.filled), o.buy), price: s(o.price), fill_price: s(avgOf(o, this.x.fills)), tif: { Gtc: 'gtc', Alo: 'poc', Ioc: 'ioc' }[o.tif], is_reduce_only: o.reduce, is_close: false,
    status: o.state === 'open' ? 'open' : 'finished', ...(o.state === 'open' ? {} : { finish_as: o.state === 'filled' ? 'filled' : o.why === 'reduce' ? 'reduce_only' : o.why === 'ioc' ? 'ioc' : 'cancelled', finish_time: o.upd / 1000 }), create_time: o.at / 1000, update_time: o.upd / 1000,
  });
  private spotRow = (o: Ord): Row => ({
    id: o.id, text: o.cid, currency_pair: 'BTC_USDT', type: 'limit', account: 'spot', side: o.buy ? 'buy' : 'sell', amount: s(o.size), price: s(o.price), time_in_force: { Gtc: 'gtc', Alo: 'poc', Ioc: 'ioc' }[o.tif], left: s(q8(o.size - o.filled)), filled_amount: s(o.filled), avg_deal_price: s(avgOf(o, this.x.fills)),
    status: o.state === 'open' ? 'open' : o.state === 'filled' ? 'closed' : 'cancelled', finish_as: o.state === 'open' ? 'open' : o.state === 'filled' ? 'filled' : o.why === 'ioc' ? 'ioc' : 'cancelled', create_time_ms: o.at, update_time_ms: o.upd,
  });
  private fillRow = (f: Fill): Row => ({ id: n(f.id), contract: 'BTC_USDT', order_id: f.order.id, size: this.lots(f.qty, f.order.buy), close_size: 0, price: s(f.price), role: f.maker ? 'maker' : 'taker', text: f.order.cid, fee: '0', create_time_ms: f.at });
  private spotFill = (f: Fill): Row => ({ id: f.id, currency_pair: 'BTC_USDT', order_id: f.order.id, side: f.order.buy ? 'buy' : 'sell', role: f.maker ? 'maker' : 'taker', amount: s(f.qty), price: s(f.price), fee: '0', fee_currency: 'USDT', text: f.order.cid, create_time_ms: s(f.at) });

  order(o: Ord, f?: Fill) {
    if (o.spot) {
      const event = o.state !== 'open' ? 'finish' : o.filled ? 'update' : 'put';
      this.tell('spot', { channel: 'spot.orders', event: 'update', result: [{ ...this.spotRow(o), event }] }, ...(f ? [{ channel: 'spot.usertrades', event: 'update', result: [this.spotFill(f)] }] : []));
    } else this.tell('user', { channel: 'futures.orders', event: 'update', result: [this.row(o)] }, ...(f ? [{ channel: 'futures.usertrades', event: 'update', result: [this.fillRow(f)] }] : []));
  }
  private tell(line: string, ...list: unknown[]) {
    if (list.length > 1 && this.x.random() < 0.5) list.reverse();
    for (const m of list) this.net.news(line, m);
  }
  position(side: Side) {
    this.tell('user', { channel: 'futures.positions', event: 'update', result: [{ contract: 'BTC_USDT', mode: this.x.nature.hedge ? `dual_${side}` : 'single', size: this.lots(this.x.nature.hedge ? this.x.pos[side].size : this.x.pos.long.size || -this.x.pos.short.size, !this.x.nature.hedge || side === 'long') }] });
  }
  algo(_: Algo) {}
  wallet() {
    const free = this.x.free();
    this.tell('spot', { channel: 'spot.balances', event: 'update', result: (['BTC', 'USDT'] as const).map((currency) => ({ currency, available: s(free[currency]), freeze: s(q8(this.x.owned[currency] - free[currency])) })) });
  }
}
