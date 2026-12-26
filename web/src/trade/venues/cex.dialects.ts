/**
 * How each exchange speaks, for the pretend one of the stress runs
 * (`cex.world.ts`): its requests read, its answers, lists and pushes written
 * in the fields of its own documentation.
 */
import { isWhole, q8, SIDES, type Algo, type Dialect, type Exchange, type Fill, type Leg, type Net, type Ord, type Side, type Sock, type View, type Why } from './cex.world.ts';

const n = Number;
const s = String;
type Row = Record<string, any>;

/** What they have in common: the account's news told on one line, two of the same moment in either order. */
export abstract class Words {
  constructor(
    protected x: Exchange,
    protected net: Net,
  ) {
    x.say = this as unknown as Dialect;
  }
  protected news(...list: unknown[]) {
    if (list.length > 1 && this.x.random() < 0.5) list.reverse();
    for (const m of list) this.net.news('user', m);
  }
  /** The coin's perpetual in USDT, and in USDC. */
  protected perps: [string, string] = ['BTCUSDT', 'BTCUSDC'];
  /** What is asked by the dollar it is priced in is of the market traded. */
  protected ours = (dollar: string | undefined): boolean => !dollar || (dollar === 'USDC') === !!this.x.nature.usdc;
  protected isPerp = (where: string, _text: string): boolean => !/spot/.test(where);
  named = (where: string, text: string): string => (this.x.nature.usdc && this.isPerp(where, text) ? text.replaceAll(this.perps[0], this.perps[1]) : text);
  astray = (where: string, text: string): boolean => this.isPerp(where, text) && text.includes(`${this.perps[this.x.nature.usdc ? 0 : 1]}`);
  protected held = (): Side => (this.x.pos.short.size > 0 ? 'short' : 'long');
  protected legOf = (a: Algo): ['tp' | 'sl', Leg] => (a.tp ? ['tp', a.tp] : ['sl', a.sl!]);
  protected rises = (a: Algo, which: 'tp' | 'sl'): boolean => (which === 'tp') !== a.buy;
  /** The whole position's TP or SL there. */
  protected whole = (side: Side, which: 'tp' | 'sl'): Algo | undefined => [...this.x.algos.values()].find((a) => a.reduce && !a.cid && a.side === side && a[which] && isWhole(a));
}

class Bybit extends Words implements Dialect {
  readonly orders = /"op":"order\./;
  protected override perps: [string, string] = ['BTCUSDT', 'BTCPERP'];
  protected override isPerp = (_: string, text: string): boolean => /linear/.test(text);
  /** Spot and perpetuals come on one line, each row with its category. */
  override named = (_: string, text: string): string => (this.x.nature.usdc ? text.replaceAll('"category":"linear","symbol":"BTCUSDT"', '"category":"linear","symbol":"BTCPERP"') : text);
  private codes: Record<Why, [number, string]> = { chance: [99_999, 'refused by chance'], gone: [110001, 'order not exists or too late to cancel'], reduce: [110017, 'current position is zero'], past: [110093, 'expect Falling'], taken: [0, ''], cross: [0, ''], state: [0, ''], mode: [10001, 'position idx not match position mode'], poor: [170131, 'Insufficient balance.'], position: [10001, 'can not set tp/sl/ts for zero position'] };

  line = (url: string) => (/v5\/trade|line=orders/.test(url) ? 'orders' : /v5\/private|ws\/trade\//.test(url) ? 'user' : '');

  heard(k: Sock, text: string) {
    const m = JSON.parse(text);
    if (m.op === 'auth') return this.net.tell(k, k.line === 'orders' ? { op: 'auth', retCode: 0, retMsg: 'OK' } : { op: 'auth', success: true });
    if (m.op === 'ping') return this.net.tell(k, { op: 'pong', retCode: 0 });
    if (m.op === 'subscribe') return void (k.hears = true);
    const { result, ...rest } = this.asked(m.op.slice(6), m.args[0]);
    this.net.tell(k, { reqId: m.reqId, op: m.op, ...rest, data: result });
  }

  private no = (why: Why | null) => (why ? { retCode: this.codes[why][0], retMsg: this.codes[why][1], result: {} } : { retCode: 0, retMsg: 'OK', result: {} });

  private asked(op: string, p: any): Row {
    // The resting orders of a category, not its stops.
    if (op === 'cancel-all') {
      for (const o of [...this.x.orders.values()]) if (o.state === 'open' && o.spot === (p.category === 'spot') && (o.spot || this.ours(p.settleCoin))) this.x.cancel({ id: o.id });
      return { retCode: 0, retMsg: 'OK', result: { list: [], success: '1' } };
    }
    if (op.endsWith('-batch')) {
      const list = (p.request as any[]).map((r) => this.one(op.slice(0, -6), { ...r, category: p.category }));
      return { retCode: 0, retMsg: 'OK', result: { list: [] }, retExtInfo: { list: list.map((r) => ({ code: r.retCode, msg: r.retMsg })) } };
    }
    return this.one(op, p);
  }

  private one(op: string, p: any): Row {
    const by = p.orderId ? { id: p.orderId } : { cid: p.orderLinkId };
    const stop = [...this.x.algos.values()].find((a) => (by.id ? a.id === by.id : a.cid === by.cid));
    if (op === 'cancel') return this.no(stop ? this.x.algoCancel(stop.id) : this.x.cancel(by));
    if (op === 'amend') {
      if (!stop) return this.no(this.x.amend(by, n(p.price)));
      return this.no(this.x.algoChange(stop.id, { [this.legOf(stop)[0]]: { trigger: n(p.triggerPrice), ...(p.price ? { price: n(p.price) } : {}) } }));
    }
    const buy = p.side === 'Buy';
    const reduce = !!p.reduceOnly;
    const hedged = p.positionIdx > 0;
    if (!p.triggerPrice) return this.no(((r) => ('no' in r ? r.no : null))(this.x.place({ cid: p.orderLinkId, spot: p.category === 'spot', buy, reduce, price: n(p.price), size: n(p.qty), tif: ({ GTC: 'Gtc', PostOnly: 'Alo', IOC: 'Ioc' } as const)[p.timeInForce as 'GTC'], tp: n(p.takeProfit ?? 0), sl: n(p.stopLoss ?? 0), hedged }, 'cancel')));
    if (hedged !== this.x.nature.hedge) return this.no('mode');
    const which = (p.triggerDirection === 1) !== buy ? 'tp' : 'sl';
    const leg = { trigger: n(p.triggerPrice), price: n(p.price ?? 0), size: n(p.qty) };
    const r = this.x.algoOn({ cid: p.orderLinkId, side: buy !== reduce ? 'long' : 'short', buy, reduce, tp: null, sl: null, [which]: leg });
    return this.no('no' in r ? (r.no === 'position' ? 'reduce' : r.no) : null);
  }

  attach = (side: Side, tp: number, sl: number) => void this.set(side, tp, sl);

  /** The position's own TP and SL: one of each, changed where it is or put in the other's place. */
  private set(side: Side, tp: number | null, sl: number | null): Why | null {
    const buy = side === 'short';
    if (!this.x.pos[side].size) return 'position';
    const want = ([['tp', tp], ['sl', sl]] as const).filter((w) => w[1] !== null && !Number.isNaN(w[1]));
    if (want.some(([which, at]) => at! > 0 && this.x.past(buy, which, at!))) return 'past';
    this.x.sure(() => {
      for (const [which, at] of want) {
        const there = this.whole(side, which);
        if (!at) there && this.x.algoCancel(there.id);
        else if (there && this.x.random() < 0.5) this.x.algoChange(there.id, { [which]: { trigger: at } });
        else {
          if (there) this.x.algoCancel(there.id);
          this.x.algoOn({ cid: '', side, buy, reduce: true, tp: null, sl: null, [which]: { trigger: at, price: 0, size: 0 } });
        }
      }
    });
    return null;
  }

  private tradingStop(p: any): Why | null {
    if (p.positionIdx > 0 !== this.x.nature.hedge) return 'mode';
    if (this.x.no()) return 'chance';
    const side: Side = p.positionIdx === 1 ? 'long' : p.positionIdx === 2 ? 'short' : this.held();
    const at = (v: unknown) => (v === undefined ? null : n(v));
    if (p.tpslMode === 'Full') return this.set(side, at(p.takeProfit), at(p.stopLoss));
    const which = p.takeProfit ? 'tp' : 'sl';
    return this.x.sure(() => {
      const r = this.x.algoOn({ cid: '', side, buy: side === 'short', reduce: true, tp: null, sl: null, [which]: { trigger: n(p.takeProfit ?? p.stopLoss), price: 0, size: n(p.tpSize ?? p.slSize) } });
      return 'no' in r ? r.no : null;
    });
  }

  rest(method: string, path: string, q: Record<string, string>, body: any): unknown {
    const list = (rows: unknown[], more = {}) => ({ retCode: 0, retMsg: 'OK', result: { list: rows, ...more }, time: this.net.clock.now });
    const { x } = this;
    if (method === 'POST') {
      if (path.startsWith('/v5/order/')) return this.asked(path.slice(10), body);
      if (path.endsWith('trading-stop')) return this.no(this.tradingStop(body));
      return this.no(null);
    }
    const v = x.view();
    if (path === '/v5/market/tickers') return list([{ bid1Price: s(x.bid), ask1Price: s(x.ask) }]);
    if (path === '/v5/account/info') return { retCode: 0, result: { marginMode: 'REGULAR_MARGIN' } };
    if (path === '/v5/account/wallet-balance') return list([this.walletOf(v)]);
    if (!this.ours(q.settleCoin)) return list([], { nextPageCursor: '' });
    // By settle coin, the positions held; by symbol, each side of it, held or not.
    if (path === '/v5/position/list') return list((x.nature.hedge ? SIDES : [v.pos.short.size > 0 ? 'short' as const : 'long' as const]).filter((side) => q.symbol || v.pos[side].size > 0).map((side) => this.pos(side, v)));
    if (/^.v5.order.(realtime|history)$/.test(path) && q.orderLinkId) return list(((o) => (o && (o.state === 'open') === path.endsWith('realtime') ? [this.row(o)] : []))(x.look({ cid: q.orderLinkId })));
    if (path === '/v5/order/realtime') {
      const spot = q.category === 'spot';
      const rows = [...v.orders.filter((o) => o.spot === spot).map((o) => this.row(o)), ...(spot ? [] : v.algos.map((a) => this.stop(a, 'Untriggered', v)))].reverse();
      const from = n(q.cursor ?? 0);
      return list(rows.slice(from, from + 50), { nextPageCursor: rows.length > from + 50 ? s(from + 50) : '' });
    }
    if (path === '/v5/execution/list') return list(v.fills.filter((f) => f.order.spot === (q.category === 'spot')).slice(-100).reverse().map((f) => this.exec(f)));
    if (path === '/v5/account/transaction-log') return list(q.type === 'TRADE' ? v.fills.filter((f) => !f.order.spot).slice(-50).reverse().map((f) => ({ tradeId: f.id, cashFlow: s(f.pnl) })) : []);
    if (path === '/v5/order/history') return list(x.all.filter((o) => o.spot === (q.category === 'spot') && o.state !== 'open').slice(-50).reverse().map((o) => this.row(o)));
    throw new Error(`Bybit was asked ${method} ${path}`);
  }

  private walletOf(v: View | Exchange) {
    const free = this.x.free(v);
    return { totalEquity: '100000', totalInitialMargin: '0', totalAvailableBalance: '100000', coin: [{ coin: 'BTC', walletBalance: s(v.owned.BTC), locked: s(q8(v.owned.BTC - free.BTC)), usdValue: s(v.owned.BTC * this.x.mark), totalPositionIM: '0', totalOrderIM: '0' }, { coin: 'USDT', walletBalance: s(v.owned.USDT), locked: s(v.owned.USDT - free.USDT), usdValue: s(v.owned.USDT), totalPositionIM: '0', totalOrderIM: '0' }] };
  }
  private pos(side: Side, v: View | Exchange = this.x) {
    const p = v.pos[side];
    const idx = this.x.nature.hedge ? (side === 'long' ? 1 : 2) : 0;
    return { category: 'linear', symbol: 'BTCUSDT', positionIdx: idx, side: p.size ? (side === 'long' ? 'Buy' : 'Sell') : '', size: s(p.size), avgPrice: s(p.avg), entryPrice: s(p.avg), markPrice: s(this.x.mark), positionValue: s(p.size * p.avg), unrealisedPnl: s((this.x.mark - p.avg) * p.size * (side === 'long' ? 1 : -1)), positionIM: '45', leverage: '10', liqPrice: '' };
  }
  private row(o: Ord): Row {
    const st = o.state === 'open' ? (o.filled ? 'PartiallyFilled' : 'New') : o.state === 'filled' ? 'Filled' : 'Cancelled';
    const [cancelType, rejectReason] = o.state !== 'canceled' ? ['UNKNOWN', 'EC_NoError'] : ({ cross: ['UNKNOWN', 'EC_PostOnlyWillTakeLiquidity'], ioc: ['UNKNOWN', 'EC_NoImmediateQtyToFill'], reduce: ['CancelByReduceOnly', 'EC_NoError'], moved: ['', ''], user: ['CancelByUser', 'EC_PerCancelRequest'], '': ['', ''] } as const)[o.why];
    return { ...(o.from ? this.stop(o.from.a, st) : {}), category: o.spot ? 'spot' : 'linear', symbol: 'BTCUSDT', orderId: o.id, orderLinkId: o.cid, side: o.buy ? 'Buy' : 'Sell', orderType: o.from && o.tif === 'Ioc' ? 'Market' : 'Limit', price: s(o.price), qty: s(o.size), cumExecQty: s(o.filled), orderStatus: st, timeInForce: { Gtc: 'GTC', Alo: 'PostOnly', Ioc: 'IOC' }[o.tif], reduceOnly: o.reduce, ...(o.from ? {} : { stopOrderType: '', triggerPrice: '', triggerDirection: 0 }), cancelType, rejectReason, createdTime: s(o.at), updatedTime: s(o.upd) };
  }
  private stop(a: Algo, st: string, v: View | Exchange = this.x): Row {
    const [which, leg] = this.legOf(a);
    const own = !a.cid;
    return { category: 'linear', symbol: 'BTCUSDT', orderId: a.id, orderLinkId: a.cid, side: a.buy ? 'Buy' : 'Sell', orderType: leg.price ? 'Limit' : 'Market', price: s(leg.price), qty: s(leg.size || v.pos[a.side].size), cumExecQty: '0', orderStatus: st, timeInForce: leg.price ? 'GTC' : 'IOC', reduceOnly: a.reduce, closeOnTrigger: own, stopOrderType: own ? `${leg.size ? 'Partial' : ''}${which === 'tp' ? 'TakeProfit' : 'StopLoss'}` : 'Stop', tpslMode: own ? (leg.size ? 'Partial' : 'Full') : '', triggerPrice: s(leg.trigger), triggerDirection: this.rises(a, which) ? 1 : 2, cancelType: 'CancelByTpSlTsClear', rejectReason: 'EC_NoError', createdTime: s(a.at), updatedTime: s(this.net.clock.now) };
  }
  private exec = (f: Fill) => ({ category: f.order.spot ? 'spot' : 'linear', symbol: 'BTCUSDT', execId: f.id, orderId: f.order.id, orderLinkId: f.order.cid, side: f.order.buy ? 'Buy' : 'Sell', execPrice: s(f.price), execQty: s(f.qty), execTime: s(f.at), execType: 'Trade', execFee: '0', execPnl: s(f.pnl), feeCurrency: 'USDT', isMaker: f.maker, closedSize: f.order.reduce ? s(f.qty) : '0' });

  order(o: Ord, f?: Fill) {
    this.news({ topic: 'order', data: [this.row(o)] }, ...(f ? [{ topic: 'execution', data: [this.exec(f)] }] : []));
  }
  position(side: Side) {
    this.news({ topic: 'position', data: [this.pos(side)] });
  }
  algo(a: Algo, how: 'on' | 'off' | 'fired') {
    this.news({ topic: 'order', data: [this.stop(a, { on: 'Untriggered', off: a.cid ? 'Cancelled' : 'Deactivated', fired: 'Triggered' }[how])] });
  }
  wallet() {
    this.news({ topic: 'wallet', data: [this.walletOf(this.x)] });
  }
}

class Okx extends Words implements Dialect {
  readonly orders = /"op":"(order|batch-orders|amend-order|batch-cancel-orders)"/;
  private codes: Record<Why, [string, string]> = { chance: ['59999', 'refused by chance'], gone: ['51400', 'Order cancellation failed'], reduce: ['51169', ''], past: ['51278', ''], taken: ['51088', 'You can only place 1 TP/SL order to close an entire position'], cross: ['0', ''], state: ['0', ''], mode: ['51000', 'Parameter posSide error'], poor: ['51008', ''], position: ['51169', ''] };
  /** The price as each trigger order was placed. */
  private last = new Map<string, number>();

  line = (url: string) => (/\/private/.test(url) ? 'user' : /\/business/.test(url) ? 'algos' : /ws\/trade/.test(url) ? (/triggers/.test(url) ? 'algos' : 'user') : '');

  heard(k: Sock, text: string) {
    if (text === 'ping') return this.net.tell(k, 'pong');
    const m = JSON.parse(text);
    if (m.op === 'login') return this.net.tell(k, { event: 'login', code: '0' });
    if (m.op === 'subscribe') return void (k.hears = true);
    if (m.expTime && n(m.expTime) < this.net.clock.now) return this.net.tell(k, { id: m.id, op: m.op, code: '50036', msg: 'expired', data: [] });
    this.net.tell(k, { id: m.id, op: m.op, ...this.asked(m.op, m.args) });
  }

  private no = (why: Why | null) => (why ? { sCode: this.codes[why][0], sMsg: this.codes[why][1] } : { sCode: '0', sMsg: '' });
  private all = (rows: { sCode: string }[]) => ({ code: rows.every((r) => r.sCode === '0') ? '0' : rows.length === 1 || rows.every((r) => r.sCode !== '0') ? '1' : '2', msg: '', data: rows });

  private asked(op: string, rows: any[]) {
    const spot = (o: any) => o.instIdCode === 3 || o.instId === 'BTC-USDT';
    const by = (o: any) => (o.ordId ? { id: s(o.ordId) } : { cid: o.clOrdId });
    if (op.includes('cancel')) return this.all(rows.map((o) => this.no(this.x.cancel(by(o)))));
    if (op === 'amend-order') return this.all(rows.map((o) => this.no(this.x.amend(by(o), n(o.newPx)))));
    return this.all(
      rows.map((o) => {
        const at = o.attachAlgoOrds?.[0] ?? {};
        const buy = o.side === 'buy';
        const reduce = o.posSide ? (o.posSide === 'long') !== buy : !!o.reduceOnly;
        const r = this.x.place({ cid: o.clOrdId, spot: spot(o), buy, reduce, price: n(o.px), size: q8(n(o.sz) * (spot(o) ? 1 : 0.01)), tif: ({ limit: 'Gtc', post_only: 'Alo', ioc: 'Ioc' } as const)[o.ordType as 'limit'], tp: n(at.tpTriggerPx ?? 0), sl: n(at.slTriggerPx ?? 0), hedged: !!o.posSide }, 'cancel');
        return this.no('no' in r ? r.no : null);
      }),
    );
  }

  /** An entry's own is as large as what filled of it, its two legs one order. */
  attach(side: Side, tp: number, sl: number, size: number) {
    this.on({ cid: `at${this.x.id()}`, side, buy: side === 'short', reduce: true, tp: tp ? { trigger: tp, price: 0, size } : null, sl: sl ? { trigger: sl, price: 0, size } : null });
  }
  private on(a: Omit<Algo, 'id' | 'at'>): Why | null {
    const r = this.x.algoOn(a, 'order');
    if ('no' in r) return r.no;
    this.last.set(r.a.id, this.x.mark);
    return null;
  }

  private algos(op: string, body: any): unknown {
    if (op === 'cancel-algos') return this.all((body as any[]).map((o) => this.no(this.x.algoCancel(s(o.algoId)))));
    if (op === 'amend-algos') {
      const leg = (px: unknown, limit: unknown) => (px === undefined ? undefined : n(px) === 0 ? null : { trigger: n(px), price: Math.max(0, n(limit)) });
      if (body.newTriggerPx) {
        const a = this.x.algos.get(s(body.algoId));
        return this.all([this.no(a ? this.x.algoChange(a.id, { [this.legOf(a)[0]]: leg(body.newTriggerPx, body.newOrdPx) }) : 'gone')]);
      }
      return this.all([this.no(this.x.algoChange(s(body.algoId), { tp: leg(body.newTpTriggerPx, body.newTpOrdPx), sl: leg(body.newSlTriggerPx, body.newSlOrdPx) }))]);
    }
    const buy = body.side === 'buy';
    if (!!body.posSide !== this.x.nature.hedge) return this.all([this.no('mode')]);
    const size = body.closeFraction === '1' ? 0 : q8(n(body.sz) * 0.01);
    const leg = (px: unknown, limit: unknown): Leg | null => (px ? { trigger: n(px), price: Math.max(0, n(limit)), size } : null);
    const reduce = body.ordType !== 'trigger';
    const side: Side = body.posSide ?? (buy !== reduce ? 'long' : 'short');
    const [tp, sl] = reduce ? [leg(body.tpTriggerPx, body.tpOrdPx), leg(body.slTriggerPx, body.slOrdPx)] : n(body.triggerPx) > this.x.mark !== buy ? [leg(body.triggerPx, body.orderPx), null] : [null, leg(body.triggerPx, body.orderPx)];
    return this.all([this.no(this.on({ cid: body.algoClOrdId, side, buy, reduce, tp, sl, tied: !!body.cxlOnClosePos }))]);
  }

  rest(method: string, path: string, q: Record<string, string>, body: any): unknown {
    const op = path.replace('/api/v5/', '');
    const v = this.x.view();
    const list = (data: unknown[]) => ({ code: '0', msg: '', data });
    if (method === 'POST') {
      if (/algo/.test(op)) return this.algos(op.slice(6), body);
      if (op.startsWith('trade/')) return this.asked(op.slice(6), Array.isArray(body) ? body : [body]);
      return list([{}]);
    }
    if (op === 'market/ticker') return list([{ bidPx: s(this.x.bid), askPx: s(this.x.ask) }]);
    if (op === 'account/config') return list([{ acctLv: '2', posMode: this.x.nature.hedge ? 'long_short_mode' : 'net_mode' }]);
    if (op === 'account/balance') return list([this.account(v)]);
    if (op === 'account/positions') return list(SIDES.filter((k) => v.pos[k].size > 0).map((k) => this.pos(k, v)));
    if (op === 'account/leverage-info') return list([{ lever: '10' }]);
    if (op === 'trade/order') return ((o) => (o ? list([this.row(o)]) : { code: '51603', msg: 'Order does not exist', data: [] }))(this.x.look({ cid: q.clOrdId }));
    if (op === 'trade/orders-pending') {
      const rows = v.orders.slice().reverse();
      const from = q.after ? rows.findIndex((o) => o.id === q.after) + 1 : 0;
      return list(rows.slice(from, from + 100).map((o) => this.row(o)));
    }
    if (op === 'trade/orders-algo-pending') return list(v.algos.map((a) => this.stop(a, 'live')).filter((a) => q.ordType!.split(',').includes(a.ordType)));
    if (op === 'trade/fills') return list(v.fills.slice(-100).reverse().map((f) => ({ ...this.fill(f), ordId: f.order.id })));
    if (op === 'trade/orders-history') return list(this.x.all.filter((o) => o.state !== 'open' && o.spot === (q.instType === 'SPOT')).slice(-100).reverse().map((o) => this.row(o)));
    throw new Error(`OKX was asked ${method} ${path}`);
  }

  private ct = (size: number) => s(q8(size / 0.01));
  private account(v: View | Exchange) {
    const free = this.x.free(v);
    return { totalEq: '100000', imr: '', availEq: '100000', details: (['BTC', 'USDT'] as const).map((c) => ({ ccy: c, cashBal: s(v.owned[c]), availBal: s(free[c]), availEq: s(free[c]), eq: s(v.owned[c]), eqUsd: s(v.owned[c] * (c === 'BTC' ? this.x.mark : 1)) })) };
  }
  private pos(side: Side, v: View | Exchange = this.x) {
    const p = v.pos[side];
    const { hedge } = this.x.nature;
    const sign = !hedge && side === 'short' ? -1 : 1;
    return { instId: 'BTC-USDT-SWAP', posId: hedge ? `p${side}` : 'p1', posSide: hedge ? side : 'net', pos: s(sign * n(this.ct(p.size))), avgPx: s(p.avg), markPx: s(this.x.mark), upl: s((this.x.mark - p.avg) * p.size * (side === 'long' ? 1 : -1)), lever: '10', mgnMode: 'cross', imr: '45', liqPx: '', fundingFee: '0' };
  }
  private row(o: Ord): Row {
    const size = (v: number) => (o.spot ? s(v) : this.ct(v));
    return { instId: o.spot ? 'BTC-USDT' : 'BTC-USDT-SWAP', ordId: o.id, clOrdId: o.cid, side: o.buy ? 'buy' : 'sell', posSide: o.spot || !this.x.nature.hedge ? 'net' : o.side, ordType: o.from && o.tif === 'Ioc' ? 'market' : { Gtc: 'limit', Alo: 'post_only', Ioc: 'ioc' }[o.tif], px: s(o.price), sz: size(o.size), accFillSz: size(o.filled), fillSz: '0', tradeId: '', state: o.state === 'open' ? (o.filled ? 'partially_filled' : 'live') : o.state, reduceOnly: s(o.reduce && !this.x.nature.hedge), cancelSource: o.state === 'canceled' ? { cross: '31', ioc: '14', reduce: '21', moved: '1', user: '1', '': '' }[o.why] : '', cTime: s(o.at), uTime: s(o.upd) };
  }
  private fill = (f: Fill): Row => ({ ...this.row(f.order), tradeId: f.id, fillPx: s(f.price), fillSz: f.order.spot ? s(f.qty) : this.ct(f.qty), fillTime: s(f.at), ts: s(f.at), fillPnl: s(f.pnl), fillFee: '0', fee: '0', feeCcy: 'USDT', fillFeeCcy: 'USDT', execType: f.maker ? 'M' : 'T' });
  private stop(a: Algo, state: string, which?: string): Row {
    const px = (l: Leg | null, k: string) => ({ [`${k}TriggerPx`]: l ? s(l.trigger) : '', [`${k}OrdPx`]: l ? (l.price ? s(l.price) : '-1') : '' });
    const [, leg] = this.legOf(a);
    const legs = a.reduce ? { ...px(a.tp, 'tp'), ...px(a.sl, 'sl') } : { triggerPx: s(leg.trigger), ordPx: leg.price ? s(leg.price) : '-1' };
    return { instId: 'BTC-USDT-SWAP', algoId: a.id, algoClOrdId: a.cid, ordType: a.reduce ? (a.tp && a.sl ? 'oco' : 'conditional') : 'trigger', side: a.buy ? 'buy' : 'sell', posSide: this.x.nature.hedge ? a.side : 'net', sz: leg.size ? this.ct(leg.size) : '', closeFraction: leg.size ? '' : '1', reduceOnly: s(a.reduce && !this.x.nature.hedge), state, last: s(this.last.get(a.id) ?? this.x.mark), actualSide: which ?? '', cTime: s(a.at), uTime: s(this.net.clock.now), ...legs };
  }

  order(o: Ord, f?: Fill) {
    this.news({ arg: { channel: 'orders' }, data: [f ? { ...this.fill(f), ...this.state(o) } : this.row(o)] });
  }
  private state = (o: Ord) => ({ accFillSz: this.row(o).accFillSz, state: this.row(o).state });
  position(side: Side) {
    this.news({ arg: { channel: 'positions' }, data: [this.pos(side)] });
  }
  algo(a: Algo, how: 'on' | 'off' | 'fired', which?: 'tp' | 'sl') {
    if (how === 'on') this.last.set(a.id, this.last.get(a.id) ?? this.x.mark);
    this.net.news('algos', { arg: { channel: 'orders-algo' }, data: [this.stop(a, { on: 'live', off: 'canceled', fired: 'effective' }[how], how === 'fired' ? which : undefined)] });
  }
  wallet() {
    this.news({ arg: { channel: 'account' }, data: [this.account(this.x)] });
  }
}

class Binance extends Words implements Dialect {
  readonly orders = /"method":"(order|algoOrder)\./;
  readonly keyed = 'user';
  private codes: Record<Why, [number, string]> = { chance: [-9999, 'refused by chance'], gone: [-2011, 'Unknown order sent.'], reduce: [-2022, 'ReduceOnly Order is rejected.'], past: [-2021, 'Order would immediately trigger.'], taken: [-4130, 'An open stop or take profit order with GTE and closePosition in the direction is existing.'], cross: [-5022, ''], state: [-2011, 'Order was not canceled due to cancel restrictions.'], mode: [-4061, ''], poor: [-2010, 'Account has insufficient balance for requested action.'], position: [-4509, 'TIF GTE can only be used with open positions'] };
  private no = (why: Why) => ({ code: this.codes[why][0], msg: this.codes[why][1] });

  line = (url: string) => (/ws-fapi|line=orders/.test(url) ? 'orders' : /ws-api|line=spot/.test(url) ? 'spot' : /private|ws\/trade\//.test(url) ? 'user' : '');

  heard(k: Sock, text: string) {
    const m = JSON.parse(text);
    if (m.method === 'ping') return this.net.tell(k, { id: 'ping', status: 200, result: {} });
    if (m.method === 'LIST_SUBSCRIPTIONS') return this.net.tell(k, { result: ['key'], id: m.id });
    if (m.method === 'userDataStream.subscribe.signature') return (k.hears = true), this.net.tell(k, { id: m.id, status: 200, result: { subscriptionId: 0 } });
    if (!m.method) return;
    const r = k.line === 'spot' ? this.spot(m.method, m.params) : this.perp(m.method, m.params);
    this.net.tell(k, { id: m.id, ...('code' in r ? { status: 400, error: r } : { status: 200, result: r.result }) });
  }

  private tif = (p: any): Ord['tif'] => (p.type === 'LIMIT_MAKER' ? 'Alo' : ({ GTC: 'Gtc', GTX: 'Alo', IOC: 'Ioc' } as const)[p.timeInForce as 'GTC']);

  private perp(op: string, p: any): { code: number; msg: string } | { result: unknown } {
    const hedged = p.positionSide === 'LONG' || p.positionSide === 'SHORT';
    const buy = p.side === 'BUY';
    const reduce = hedged ? (p.positionSide === 'LONG') !== buy : s(p.reduceOnly) === 'true' || s(p.closePosition) === 'true';
    const { x } = this;
    if (op === 'order.place') {
      if ((hedged || x.nature.hedge) && p.reduceOnly !== undefined) return { code: -1106, msg: "Parameter 'reduceonly' sent when not required." };
      const r = x.place({ cid: p.newClientOrderId, spot: false, buy, reduce, price: n(p.price), size: n(p.quantity), tif: this.tif(p), hedged }, x.random() < 0.5 ? 'refuse' : 'cancel');
      return 'no' in r ? this.no(r.no) : { result: { status: this.state(r.o), executedQty: s(r.o.filled) } };
    }
    // What a stop became has a name of the exchange's own.
    const by = /^algo_/.test(p.origClientOrderId) ? { id: p.origClientOrderId.slice(5) } : { cid: p.origClientOrderId };
    if (op === 'order.modify') {
      const o = x.find(by);
      if (o && o.price === n(p.price) && o.size === n(p.quantity)) return { code: -5027, msg: 'No need to modify the order.' };
      const crossed = x.random() < 0.5 ? 'refuse' : 'cancel';
      const no = x.amend(by, n(p.price), n(p.quantity), crossed);
      return no === 'cross' && crossed === 'cancel' ? { result: { status: 'EXPIRED' } } : no ? this.no(no) : { result: { status: this.state(o!) } };
    }
    if (op === 'order.cancel') {
      const no = x.cancel(by);
      return no ? this.no(no) : { result: { executedQty: s(x.had(by)) } };
    }
    if (op === 'algoOrder.cancel') {
      const a = [...x.algos.values()].find((a) => a.cid === p.clientAlgoId);
      const no = a ? x.algoCancel(a.id) : 'gone';
      return no ? this.no(no) : { result: {} };
    }
    if (op !== 'algoOrder.place') throw new Error(`Binance was asked ${op}`);
    if (hedged !== x.nature.hedge) return this.no('mode');
    const whole = s(p.closePosition) === 'true';
    if (whole && (p.quantity || p.reduceOnly)) return { code: -4137, msg: 'Quantity must be zero with closePosition equals true' };
    if (x.stops.some((a) => a.cid === p.clientAlgoId)) throw new Error(`the id ${p.clientAlgoId} was sent twice`);
    const which = /^TAKE_PROFIT/.test(p.type) ? 'tp' : 'sl';
    const r = x.algoOn({ cid: p.clientAlgoId, side: buy !== reduce ? 'long' : 'short', buy, reduce, tp: null, sl: null, [which]: { trigger: n(p.triggerPrice), price: n(p.price ?? 0), size: whole ? 0 : n(p.quantity) } }, 'leg');
    return 'no' in r ? this.no(r.no === 'position' && !whole ? 'reduce' : r.no) : { result: { algoId: `#${r.a.id}` } };
  }

  private spot(op: string, p: any): { code: number; msg: string; data?: unknown } | { result: unknown } {
    const { x } = this;
    const v = x.view();
    if (op === 'account.status') return { result: { balances: this.balances(v).map((b) => ({ asset: b.a, free: b.f, locked: b.l })) } };
    if (op === 'openOrders.status') return { result: v.orders.filter((o) => o.spot).map(this.listed) };
    if (op === 'order.status') return ((o) => (o ? { result: this.listed(o) } : { code: -2013, msg: 'Order does not exist.' }))(x.look({ cid: p.origClientOrderId }));
    if (op === 'allOrders') return { result: x.all.filter((o) => o.spot).slice(-50).map(this.listed) };
    if (op === 'ticker.price') return { result: [{ symbol: 'BTCUSDT', price: s(x.mark) }] };
    if (op === 'myTrades') return { result: v.fills.filter((f) => f.order.spot).slice(-n(p.limit ?? 500)).map((f) => ({ symbol: 'BTCUSDT', id: `#${f.id}`, orderId: `#${f.order.id}`, price: s(f.price), qty: s(f.qty), commission: '0', commissionAsset: 'USDT', time: f.at, isBuyer: f.order.buy, isMaker: f.maker })) };
    const o = { cid: p.newClientOrderId, spot: true, buy: p.side === 'BUY', reduce: false, price: n(p.price), size: n(p.quantity), tif: this.tif(p), hedged: false };
    const said = (why: Why) => (why === 'cross' ? { code: -2010, msg: 'Order would immediately match and take.' } : this.no(why));
    if (op === 'order.place') {
      const r = x.place(o, 'refuse');
      return 'no' in r ? said(r.no) : { result: { status: this.state(r.o) } };
    }
    if (op === 'order.cancel') {
      const no = x.cancel({ cid: p.origClientOrderId });
      return no ? this.no(no) : { result: { executedQty: s(x.had({ cid: p.origClientOrderId })) } };
    }
    if (op !== 'order.cancelReplace') throw new Error(`Binance spot was asked ${op}`);
    const r = x.replace({ cid: p.cancelOrigClientOrderId }, p.cancelRestrictions === 'ONLY_PARTIALLY_FILLED' ? 'partly' : 'new', o, 'refuse');
    if (r.off) return { code: -2022, msg: 'Order cancel-replace failed.', data: { cancelResult: 'FAILURE', newOrderResult: 'NOT_ATTEMPTED', cancelResponse: this.no(r.off), newOrderResponse: null } };
    if (r.on) return { code: -2021, msg: 'Order cancel-replace partially failed.', data: { cancelResult: 'SUCCESS', newOrderResult: 'FAILURE', cancelResponse: {}, newOrderResponse: said(r.on) } };
    return { result: {} };
  }

  attach() {}

  rest(method: string, path: string, q: Record<string, string>): unknown {
    const { x } = this;
    if (path === '/fapi/v1/listenKey') return { listenKey: 'key' };
    const op = ({ 'POST /fapi/v1/order': 'order.place', 'PUT /fapi/v1/order': 'order.modify', 'DELETE /fapi/v1/order': 'order.cancel', 'POST /fapi/v1/algoOrder': 'algoOrder.place', 'DELETE /fapi/v1/algoOrder': 'algoOrder.cancel' } as Record<string, string>)[`${method} ${path}`];
    if (op) return ((r) => ('code' in r ? r : r.result))(this.perp(op, q));
    if (method !== 'GET') return {};
    const v = x.view();
    if (/ticker\/bookTicker$/.test(path)) return { bidPrice: s(x.bid), askPrice: s(x.ask) };
    if (path === '/fapi/v1/accountConfig') return { dualSidePosition: x.nature.hedge };
    if (path === '/fapi/v3/account') return { totalMarginBalance: '100000', totalInitialMargin: '0', availableBalance: '100000', assets: ['USDT', 'USDC'].map((asset) => ({ asset, marginBalance: '100000', initialMargin: '0', availableBalance: '100000' })) };
    if (path === '/fapi/v1/symbolConfig') return [{ symbol: 'BTCUSDT', leverage: 10, marginType: 'CROSSED' }];
    if (path === '/fapi/v1/leverageBracket') return [{ symbol: 'BTCUSDT', brackets: [{ initialLeverage: 125 }] }];
    if (path === '/fapi/v3/positionRisk') return SIDES.filter((k) => v.pos[k].size > 0).map((k) => ({ symbol: 'BTCUSDT', positionSide: this.ps(k), positionAmt: s(v.pos[k].size * (k === 'long' ? 1 : -1)), entryPrice: s(v.pos[k].avg), markPrice: s(x.mark), unRealizedProfit: '0', liquidationPrice: '0', notional: s(v.pos[k].size * x.mark), isolatedMargin: '0', positionInitialMargin: '45' }));
    if (path === '/fapi/v1/order') return ((o) => (o ? this.listed(o) : { code: -2013, msg: 'Order does not exist.' }))(x.look({ cid: q.origClientOrderId }));
    if (path === '/fapi/v1/openOrders') return v.orders.filter((o) => !o.spot).map(this.listed);
    if (path === '/fapi/v1/openAlgoOrders') return v.algos.map((a) => this.stop(a));
    if (path === '/fapi/v1/allOrders') return x.all.filter((o) => !o.spot).slice(-100).map(this.listed);
    if (path === '/fapi/v1/income') return q.incomeType === 'COMMISSION' && v.fills.some((f) => !f.order.spot) ? [{ symbol: 'BTCUSDT' }] : [];
    if (path === '/fapi/v1/userTrades') return v.fills.filter((f) => !f.order.spot).slice(-100).map((f) => ({ symbol: 'BTCUSDT', id: `#${f.id}`, orderId: `#${f.order.id}`, side: f.order.buy ? 'BUY' : 'SELL', price: s(f.price), qty: s(f.qty), realizedPnl: s(f.pnl), commission: '0', commissionAsset: 'USDT', time: f.at, maker: f.maker, positionSide: this.ps(f.order.side) }));
    throw new Error(`Binance was asked ${method} ${path}`);
  }

  private ps = (side: Side) => (this.x.nature.hedge ? side.toUpperCase() : 'BOTH');
  private state = (o: Ord) => (o.state === 'open' ? (o.filled ? 'PARTIALLY_FILLED' : 'NEW') : o.state === 'filled' ? 'FILLED' : o.why === 'user' || o.why === 'moved' ? 'CANCELED' : 'EXPIRED');
  private type = (o: Ord) => (o.from && o.tif === 'Ioc' ? 'MARKET' : o.spot && o.tif === 'Alo' ? 'LIMIT_MAKER' : 'LIMIT');
  private cid = (o: Ord) => o.cid || `algo_${o.id}`;
  private gt = (o: Ord) => (o.tif === 'Ioc' ? 'IOC' : o.tif === 'Alo' && !o.spot ? 'GTX' : 'GTC');
  private listed = (o: Ord): Row => ({ symbol: 'BTCUSDT', orderId: `#${o.id}`, clientOrderId: this.cid(o), side: o.buy ? 'BUY' : 'SELL', positionSide: this.ps(o.side), type: this.type(o), timeInForce: this.gt(o), origQty: s(o.size), executedQty: s(o.filled), price: s(o.price), stopPrice: '0', reduceOnly: o.reduce && !this.x.nature.hedge, status: this.state(o), time: o.at, updateTime: o.upd });
  private kind = (a: Algo, which: 'tp' | 'sl', leg: Leg) => `${which === 'tp' ? 'TAKE_PROFIT' : 'STOP'}${leg.price ? '' : '_MARKET'}`;
  private stop(a: Algo): Row {
    const [which, leg] = this.legOf(a);
    return { symbol: 'BTCUSDT', algoId: `#${a.id}`, clientAlgoId: a.cid, side: a.buy ? 'BUY' : 'SELL', positionSide: this.ps(a.side), orderType: this.kind(a, which, leg), quantity: s(leg.size), price: s(leg.price), triggerPrice: s(leg.trigger), closePosition: isWhole(a), reduceOnly: a.reduce && !this.x.nature.hedge, algoStatus: 'NEW', updateTime: a.at, createTime: a.at };
  }
  private balances(v: View | Exchange) {
    const free = this.x.free(v);
    return (['BTC', 'USDT'] as const).map((a) => ({ a, f: s(free[a]), l: s(v.owned[a] - free[a]) }));
  }

  order(o: Ord, f?: Fill) {
    const st = this.state(o);
    const both = { s: 'BTCUSDT', S: o.buy ? 'BUY' : 'SELL', o: this.type(o), f: this.gt(o), q: s(o.size), p: s(o.price), x: f ? 'TRADE' : st, X: st, i: `#${o.id}`, l: s(f?.qty ?? 0), z: s(o.filled), L: s(f?.price ?? 0), n: '0', N: 'USDT', T: o.upd, t: f ? `#${f.id}` : -1, m: !!f?.maker };
    // On spot a cancel comes under an id of its own, the order's beside it.
    if (o.spot) return this.net.news('spot', { subscriptionId: 0, event: { e: 'executionReport', ...both, ...(st === 'CANCELED' ? { c: `cancel_${o.id}`, C: this.cid(o) } : { c: this.cid(o), C: '' }), P: '0', O: o.at, r: 'NONE' } });
    this.net.news('user', { stream: 'key', data: { e: 'ORDER_TRADE_UPDATE', T: o.upd, o: { ...both, c: this.cid(o), sp: '0', R: o.reduce && !this.x.nature.hedge, ps: this.ps(o.side), rp: s(f?.pnl ?? 0), er: { cross: '5', ioc: '2', reduce: '4', '': '0', user: '0', moved: '0' }[o.why] } } });
  }
  position(side: Side) {
    const p = this.x.pos[side];
    this.net.news('user', { stream: 'key', data: { e: 'ACCOUNT_UPDATE', T: this.net.clock.now, a: { m: 'ORDER', B: [], P: [{ s: 'BTCUSDT', pa: s(p.size * (side === 'long' ? 1 : -1)), ep: s(p.avg), up: '0', mt: 'cross', ps: this.ps(side) }] } } });
  }
  algo(a: Algo, how: 'on' | 'off' | 'fired') {
    const r = this.stop(a);
    this.net.news('user', { stream: 'key', data: { e: 'ALGO_UPDATE', T: this.net.clock.now, o: { caid: a.cid, aid: r.algoId, at: 'CONDITIONAL', o: r.orderType, s: 'BTCUSDT', S: r.side, ps: r.positionSide, f: 'GTC', q: r.quantity, X: { on: 'NEW', off: 'CANCELED', fired: 'TRIGGERED' }[how], tp: r.triggerPrice, p: r.price, cp: r.closePosition, R: r.reduceOnly } } });
  }
  wallet() {
    this.net.news('spot', { subscriptionId: 0, event: { e: 'outboundAccountPosition', B: this.balances(this.x) } });
  }
}

class Bingx extends Words implements Dialect {
  /** Orders go over REST alone. */
  readonly orders = /^\b$/;
  readonly keyed = 'user';
  protected override perps: [string, string] = ['BTC-USDT', 'BTC-USDC'];
  private codes: Record<Why, [number, string]> = { chance: [99_999, 'refused by chance'], gone: [109421, 'order not exist'], reduce: [101290, 'The Reduce Only order can only decrease the position'], past: [110412, 'The stop price must be on the other side of the current price'], taken: [110407, 'only one is allowed for a position'], cross: [101215, 'The Maker (Post Only) order would trade'], state: [0, 'order status not match'], mode: [109400, "In this mode, the 'PositionSide' field can not be this one: position mode"], poor: [100202, 'Insufficient balance'], position: [101205, 'No position to close'] };
  /** What each account's BingX does, one way or the other, as its pages and its users tell. */
  private does = { rests: this.x.random() < 0.5 ? 'PENDING' : 'NEW', signs: this.x.random() < 0.5, namesFills: this.x.random() < 0.5, nested: this.x.random() < 0.5 };

  line = (url: string) => (/ws\/trade\//.test(url) ? (/line=spot/.test(url) ? 'spot' : 'user') : !/listenKey/.test(url) ? '' : /swap/.test(url) ? 'user' : 'spot');

  heard(k: Sock, text: string) {
    if (text === 'Ping') return this.net.tell(k, 'Pong');
    const m = JSON.parse(text);
    if (m.ping) return this.net.tell(k, { pong: m.ping });
    if (m.reqType === 'sub') k.hears = true;
  }

  private tif = (p: any): Ord['tif'] => ({ GTC: 'Gtc', PostOnly: 'Alo', IOC: 'Ioc' } as const)[p.timeInForce as 'GTC'];
  private bad = (why: Why) => ({ code: this.codes[why][0], msg: this.codes[why][1] });
  private crossed = () => (this.x.random() < 0.5 ? ('refuse' as const) : ('cancel' as const));

  /** An order of either kind: its id, or why not. */
  private put(p: any): { no: Why } | { id: string } {
    const { x } = this;
    const buy = p.side === 'BUY';
    const hedged = p.positionSide !== 'BOTH';
    if (hedged !== x.nature.hedge) return { no: 'mode' };
    const reduce = hedged ? (p.positionSide === 'LONG') !== buy : s(p.reduceOnly) === 'true' || s(p.closePosition) === 'true';
    if (p.type === 'LIMIT') {
      const trigger = (leg: unknown) => (leg ? n((typeof leg === 'string' ? JSON.parse(leg) : leg).stopPrice) : 0);
      const r = x.place({ cid: p.clientOrderId, spot: false, buy, reduce, price: n(p.price), size: n(p.quantity), tif: this.tif(p), tp: trigger(p.takeProfit), sl: trigger(p.stopLoss), hedged }, this.crossed());
      return 'no' in r ? r : { id: r.o.id };
    }
    const at = n(p.stopPrice);
    const plain = /^TRIGGER/.test(p.type);
    if (plain === reduce) throw new Error(`BingX was sent a ${p.type} that ${reduce ? 'closes' : 'opens'}`);
    const which = plain ? (at >= x.mark !== buy ? 'tp' : 'sl') : /^TAKE_PROFIT/.test(p.type) ? 'tp' : 'sl';
    const r = x.algoOn({ cid: '', side: buy !== reduce ? 'long' : 'short', buy, reduce, tp: null, sl: null, [which]: { trigger: at, price: /_MARKET$/.test(p.type) ? 0 : n(p.price), size: s(p.closePosition) === 'true' ? 0 : n(p.quantity) } }, 'leg');
    return 'no' in r ? r : { id: r.a.id };
  }

  private off(by: { id?: string; cid?: string }): Why | null {
    return by.id && this.x.algos.has(by.id) ? this.x.algoCancel(by.id) : this.x.cancel(by);
  }

  /** One order in another's place. */
  private instead(p: any, spot: boolean): Row {
    const { x } = this;
    const by = p.cancelOrderId ? { id: s(p.cancelOrderId) } : { cid: p.cancelClientOrderId };
    const only = s(p.cancelRestrictions).replace(/^ONLY_/, '');
    const wrong = only !== 'PARTIALLY_FILLED' && only !== this.does.rests;
    const buy = p.side === 'BUY';
    const hedged = !spot && p.positionSide !== 'BOTH';
    const reduce = hedged ? (p.positionSide === 'LONG') !== buy : s(p.reduceOnly) === 'true';
    const had = x.find(by)?.filled ?? 0;
    const r = wrong ? { off: x.find(by) ? ('state' as Why) : ('gone' as Why), on: null } : x.replace(by, only === 'PARTIALLY_FILLED' ? 'partly' : 'new', { cid: spot ? p.newClientOrderId : p.clientOrderId, spot, buy, reduce, price: n(p.price), size: n(p.quantity), tif: this.tif(p), hedged }, this.crossed());
    const said = (why: Why | null) => (why ? this.bad(why) : { code: 0, msg: '' });
    const old = r.off ? null : { orderId: `#${x.all.find((o) => (by.id ? o.id === by.id : o.cid === by.cid))!.id}`, executedQty: s(had) };
    const next = 'o' in r && r.o ? { orderId: `#${r.o.id}`, clientOrderId: r.o.cid } : null;
    if (this.does.nested) return { code: 0, msg: '', data: { cancelResult: { ...said(r.off), result: !r.off }, openResult: { ...said(r.on), result: !r.off && !r.on }, orderCancelResponse: old, orderOpenResponse: next } };
    return { code: 0, msg: '', data: { cancelResult: s(!r.off), cancelMsg: said(r.off).msg, replaceResult: s(!r.off && !r.on), replaceMsg: said(r.on).msg, cancelResponse: old, newOrderResponse: next } };
  }

  attach(side: Side, tp: number, sl: number, size: number) {
    for (const [which, trigger] of [['tp', tp], ['sl', sl]] as const) if (trigger) this.x.algoOn({ cid: '', side, buy: side === 'short', reduce: true, tp: null, sl: null, [which]: { trigger, price: 0, size } });
  }

  rest(method: string, path: string, q: Record<string, string>): unknown {
    const { x } = this;
    const ok = (data: unknown) => ({ code: 0, msg: '', data });
    const by = (id: unknown, cid: unknown) => (id ? { id: s(id) } : { cid: s(cid) });
    const op = `${method} ${path.replace('/openApi/', '')}`;
    if (path.endsWith('/userDataStream')) return method === 'POST' ? { listenKey: 'key' } : '';
    if (/server\/time$/.test(path)) return ok({ serverTime: this.net.clock.now });
    if (op === 'POST swap/v2/trade/order') return ((r) => ('no' in r ? this.bad(r.no) : ok({ order: { orderId: `#${r.id}`, clientOrderId: q.clientOrderId ?? '' } })))(this.put(q));
    if (op === 'POST swap/v2/trade/batchOrders') return ok({ orders: (JSON.parse(q.batchOrders!) as any[]).map((p) => ((r) => ('no' in r ? { clientOrderId: p.clientOrderId, orderId: '', errorCode: this.bad(r.no).code, errorMsg: this.bad(r.no).msg } : { orderId: `#${r.id}`, clientOrderId: p.clientOrderId }))(this.put(p))) });
    if (op === 'DELETE swap/v2/trade/order' || op === 'POST spot/v1/trade/cancel') return ((no) => (no ? this.bad(no) : ok(/spot/.test(op) ? { executedQty: s(x.had(by(q.orderId, q.clientOrderId))) } : { order: { executedQty: s(x.had(by(q.orderId, q.clientOrderId))) } })))(this.off(by(q.orderId, q.clientOrderId)));
    if (op === 'DELETE swap/v2/trade/batchOrders') {
      const byId = !!q.orderIdList;
      const names: string[] = byId ? q.orderIdList!.slice(1, -1).split(',') : JSON.parse(q.clientOrderIdList!);
      const list = names.map((name) => ({ name: byId ? { orderId: `#${name}` } : { clientOrderId: name }, no: this.off(byId ? { id: name } : { cid: name }) }));
      return ok({ success: list.filter((r) => !r.no).map((r) => r.name), failed: list.some((r) => r.no) ? list.flatMap((r) => (r.no ? [{ ...r.name, errorCode: this.bad(r.no).code, errorMsg: this.bad(r.no).msg }] : [])) : null });
    }
    if (op === 'POST swap/v1/trade/cancelReplace' || op === 'POST spot/v1/trade/order/cancelReplace') return this.instead(q, path.includes('/spot/'));
    if (op === 'POST spot/v1/trade/order') return ((r) => ('no' in r ? this.bad(r.no) : ok({ orderId: `#${r.o.id}`, clientOrderID: r.o.cid })))(x.place({ cid: q.newClientOrderId!, spot: true, buy: q.side === 'BUY', reduce: false, price: n(q.price), size: n(q.quantity), tif: this.tif(q), hedged: false }, this.crossed()));
    if (method !== 'GET') return ok({});
    const v = x.view();
    if (op === 'GET swap/v2/quote/bookTicker') return ok({ book_ticker: { bid_price: s(x.bid), ask_price: s(x.ask) } });
    if (op === 'GET spot/v1/ticker/bookTicker') return ok([{ bidPrice: s(x.bid), askPrice: s(x.ask) }]);
    if (op === 'GET spot/v2/ticker/price') return ok([{ symbol: 'BTC-USDT', price: s(x.mark) }]);
    if (op === 'GET swap/v1/positionSide/dual') return ok({ dualSidePosition: s(x.nature.hedge) });
    if (op === 'GET swap/v3/user/balance') return ok(['USDT', 'USDC'].map((asset) => ({ asset, equity: '100000', usedMargin: '0', freezedMargin: '0', availableMargin: '100000' })));
    if (op === 'GET swap/v2/user/positions') return ok(SIDES.filter((k) => v.pos[k].size > 0).map((k) => ({ symbol: 'BTC-USDT', positionSide: x.nature.hedge ? k.toUpperCase() : 'BOTH', isolated: false, positionAmt: s(v.pos[k].size * (k === 'long' ? 1 : -1)), avgPrice: s(v.pos[k].avg), unrealizedProfit: '0', positionValue: s(v.pos[k].size * x.mark), leverage: 10, margin: '45', liquidationPrice: 0 })));
    if (op === 'GET swap/v2/trade/order') return ((o) => (o ? ok({ order: this.listed(o) }) : this.bad('gone')))(x.look(by(q.orderId, q.clientOrderId)));
    if (op === 'GET spot/v1/trade/query') return ((o) => (o ? ok(this.spotted(o)) : { code: 100400, msg: 'order not exist' }))(x.look(by(q.orderId, q.clientOrderId)));
    if (op === 'GET swap/v2/trade/openOrders') return ok({ orders: [...v.orders.filter((o) => !o.spot).map(this.listed), ...v.algos.map(this.stop)] });
    if (op === 'GET swap/v2/trade/allOrders') return ok({ orders: x.all.filter((o) => !o.spot).slice(-100).map(this.listed) });
    if (op === 'GET swap/v2/trade/fillHistory') {
      const all = v.fills.filter((f) => !f.order.spot && this.ours(q.currency || 'USDT') && f.at >= n(q.startTs) && f.at <= n(q.endTs));
      return ok({ total: all.length, fill_history_orders: all.slice((n(q.pageIndex) - 1) * n(q.pageSize), n(q.pageIndex) * n(q.pageSize)).map((f) => ({ symbol: 'BTC-USDT', qty: s(f.qty), price: s(f.price), role: f.maker ? 'maker' : 'taker', commission: '0', commissionAsset: 'USDT', orderId: `#${f.order.id}`, tradeId: s(f.id), filledTime: new Date(f.at + 28_800_000).toISOString().replace('Z', '+0800'), side: f.order.buy ? 'BUY' : 'SELL', positionSide: this.ps(f.order.side), realisedPNL: s(f.pnl), clientOrderID: f.order.cid })) });
    }
    if (op === 'GET swap/v2/user/income') return ok([]);
    if (op === 'GET swap/v2/trade/leverage') return ok({ longLeverage: 10, shortLeverage: 10, maxLongLeverage: 125, maxShortLeverage: 125 });
    if (op === 'GET swap/v2/trade/marginType') return ok({ marginType: 'CROSSED' });
    if (op === 'GET spot/v1/trade/openOrders') return ok({ orders: v.orders.filter((o) => o.spot).map(this.spotted) });
    if (op === 'GET spot/v1/trade/historyOrders') return ok({ orders: x.all.filter((o) => o.spot).slice(-50).map(this.spotted) });
    if (op === 'GET spot/v1/account/balance') return ok({ balances: (['BTC', 'USDT'] as const).map((asset) => ({ asset, free: s(x.free(v)[asset]), locked: s(v.owned[asset] - x.free(v)[asset]) })) });
    if (op === 'GET spot/v1/trade/myTrades') return ok({ fills: v.fills.filter((f) => f.order.spot).slice(-n(q.limit)).map((f) => ({ symbol: 'BTC-USDT', id: s(f.id), orderId: `#${f.order.id}`, price: s(f.price), qty: s(f.qty), commission: 0, commissionAsset: 'USDT', time: f.at, isBuyer: f.order.buy, isMaker: f.maker })) });
    throw new Error(`BingX was asked ${op}`);
  }

  private ps = (side: Side) => (this.x.nature.hedge ? side.toUpperCase() : 'BOTH');
  private state = (o: Ord) => (o.state === 'open' ? (o.filled ? 'PARTIALLY_FILLED' : this.does.rests) : o.state === 'filled' ? 'FILLED' : 'CANCELED');
  private kind = (which: 'tp' | 'sl', leg: Leg, reduce: boolean) => (reduce ? `${which === 'tp' ? 'TAKE_PROFIT' : 'STOP'}${leg.price ? '' : '_MARKET'}` : `TRIGGER_${leg.price ? 'LIMIT' : 'MARKET'}`);
  private type = (o: Ord) => (o.from && o.tif === 'Ioc' ? this.kind(o.from.which, o.from.a[o.from.which]!, o.reduce) : 'LIMIT');
  private listed = (o: Ord): Row => ({ symbol: 'BTC-USDT', orderId: `#${o.id}`, clientOrderId: o.cid, side: o.buy ? 'BUY' : 'SELL', positionSide: this.ps(o.side), type: this.type(o), origQty: s(o.size), executedQty: s(o.filled), price: s(o.price), stopPrice: '', reduceOnly: o.reduce && !this.x.nature.hedge, closePosition: 'false', postOnly: o.tif === 'Alo', status: this.state(o), time: o.at, updateTime: o.upd });
  private spotted = (o: Ord): Row => ({ symbol: 'BTC-USDT', orderId: `#${o.id}`, clientOrderID: o.cid, side: o.buy ? 'BUY' : 'SELL', type: 'LIMIT', origQty: s(o.size), executedQty: s(o.filled), price: s(o.price), stopPrice: '0', status: this.state(o), time: o.at, updateTime: o.upd });
  private stop = (a: Algo): Row => {
    const [which, leg] = this.legOf(a);
    return { symbol: 'BTC-USDT', orderId: `#${a.id}`, clientOrderId: '', side: a.buy ? 'BUY' : 'SELL', positionSide: this.ps(a.side), type: this.kind(which, leg, a.reduce), origQty: s(leg.size || this.x.pos[a.side].size), executedQty: '0', price: s(leg.price), stopPrice: s(leg.trigger), reduceOnly: a.reduce && !this.x.nature.hedge, closePosition: s(isWhole(a)), postOnly: false, status: 'NEW', time: a.at, updateTime: a.at };
  };

  order(o: Ord, f?: Fill) {
    const st = this.state(o);
    const both = { s: 'BTC-USDT', S: o.buy ? 'BUY' : 'SELL', o: this.type(o), q: s(o.size), p: s(o.price), x: f ? 'TRADE' : st === 'CANCELED' ? 'CANCELED' : 'NEW', X: st, i: `#${o.id}`, l: s(f?.qty ?? 0), z: s(o.filled), L: s(f?.price ?? 0), n: '0', N: 'USDT', T: o.upd };
    if (o.spot) return this.net.news('spot', { code: 0, dataType: 'spot.executionReport', data: { e: 'executionReport', E: o.upd, ...both, ...(st === 'CANCELED' ? { c: '', C: o.cid } : { c: o.cid, C: '' }), O: o.at, t: f ? n(f.id) : 0, m: !!f?.maker } });
    this.net.news('user', { e: 'ORDER_TRADE_UPDATE', E: o.upd, T: o.upd, o: { ...both, c: o.cid, sp: '0', ps: this.ps(o.side), rp: s(f?.pnl ?? 0), ...(f && this.does.namesFills ? { td: n(f.id) } : {}) } });
  }
  position(side: Side) {
    const p = this.x.pos[side];
    this.net.news('user', { e: 'ACCOUNT_UPDATE', E: this.net.clock.now, a: { m: 'ORDER', B: [], P: [{ s: 'BTC-USDT', pa: s(p.size * (side === 'long' || !this.does.signs ? 1 : -1)), ep: s(p.avg), up: '0', mt: 'cross', ps: this.ps(side) }] } });
  }
  algo(a: Algo, how: 'on' | 'off' | 'fired') {
    // Fired, it goes on as the order it is: that order tells the rest.
    if (how === 'fired') return;
    const [which, leg] = this.legOf(a);
    this.net.news('user', { e: 'ORDER_TRADE_UPDATE', E: this.net.clock.now, T: this.net.clock.now, o: { s: 'BTC-USDT', c: '', i: `#${a.id}`, S: a.buy ? 'BUY' : 'SELL', o: this.kind(which, leg, a.reduce), q: s(leg.size), p: s(leg.price), sp: s(leg.trigger), ap: '0', x: how === 'on' ? 'NEW' : 'CANCELED', X: how === 'on' ? 'NEW' : 'CANCELED', l: '0', z: '0', ps: this.ps(a.side) } });
  }
  wallet() {
    this.net.news('spot', { code: 0, dataType: 'ACCOUNT_UPDATE', data: { e: 'ACCOUNT_UPDATE', a: { m: 'ORDER' } } });
  }
}

class Bitunix extends Words implements Dialect {
  readonly orders = /^\b$/;
  private codes: Record<Why, [number, string]> = { chance: [99_999, 'refused by chance'], gone: [20007, 'Order not found'], reduce: [30018, 'Reduce-only order failed: no position'], past: [30020, 'Trigger price is past'], taken: [30036, 'There is a TP/SL of the position already'], cross: [30099, 'POST_ONLY order would trade'], state: [30098, 'state'], mode: [30097, 'position mode'], poor: [20003, 'Insufficient balance'], position: [30004, 'Position not exist'] };
  /** What its pages leave open: a move's size, and a leg left out of a change. */
  private does = { takesLeft: this.x.random() < 0.5, keepsLeg: this.x.random() < 0.5 };

  line = (url: string) => (/private|ws\/trade\//.test(url) ? 'user' : '');

  heard(k: Sock, text: string) {
    const m = JSON.parse(text);
    if (m.op === 'login') return this.net.tell(k, { op: 'login', data: { result: true } });
    if (m.op === 'ping') return this.net.tell(k, { op: 'ping', ping: m.ping, pong: this.net.clock.now });
    if (m.op === 'subscribe') k.hears = true;
  }

  private bad = (why: Why) => ({ code: this.codes[why][0], msg: this.codes[why][1], data: null });
  private sideOf = (pid: unknown): Side | undefined => SIDES.find((k) => this.x.pos[k].size > 0 && this.x.pos[k].id === pid);
  /** One leg as asked, with the size it says or none. */
  private leg = (b: any, k: 'tp' | 'sl'): Leg | null => (n(b[`${k}Price`]) > 0 ? { trigger: n(b[`${k}Price`]), price: b[`${k}OrderType`] === 'LIMIT' ? n(b[`${k}OrderPrice`]) : 0, size: n(b[`${k}Qty`] ?? 0) } : null);

  attach(side: Side, tp: number, sl: number, size: number) {
    const leg = (trigger: number) => (trigger ? { trigger, price: 0, size } : null);
    this.x.algoOn({ cid: '', side, buy: side === 'short', reduce: true, tp: leg(tp), sl: leg(sl), tied: true });
  }

  rest(method: string, path: string, q: Record<string, string>, b: any): unknown {
    const { x } = this;
    const ok = (data: unknown) => ({ code: 0, msg: 'Success', data });
    const done = (no: Why | null, data: unknown = {}) => (no ? this.bad(no) : ok(data));
    const op = path.replace('/api/v1/futures/', '');
    const { hedge } = x.nature;
    const page = (rows: any[]) => rows.slice(n(q.skip ?? 0), n(q.skip ?? 0) + n(q.limit ?? 100));
    if (method === 'POST') {
      const by = b.orderId ? { id: s(b.orderId) } : { cid: b.clientId };
      if (op === 'trade/place_order') {
        const reduce = hedge ? b.tradeSide === 'CLOSE' : !!b.reduceOnly;
        // Hedged, a long is closed with BUY and CLOSE.
        const buy = (b.side === 'BUY') !== (hedge && reduce);
        if (hedge && (!b.tradeSide || (reduce && this.sideOf(b.positionId) !== (buy ? 'short' : 'long')))) return this.bad('position');
        const r = x.place({ cid: b.clientId, spot: false, buy, reduce, price: n(b.price), size: n(b.qty), tif: ({ GTC: 'Gtc', POST_ONLY: 'Alo', IOC: 'Ioc' } as const)[b.effect as 'GTC'], tp: n(b.tpPrice ?? 0), sl: n(b.slPrice ?? 0), hedged: hedge }, x.random() < 0.5 ? 'refuse' : 'cancel');
        return 'no' in r ? this.bad(r.no) : ok({ orderId: r.o.id, clientId: r.o.cid });
      }
      if (op === 'trade/modify_order') {
        const o = x.find(by);
        // Bitunix's page does not say which: counted as what is left, what fills as it is on its way comes on top.
        if (this.does.takesLeft && o) o.unheard = Math.max(o.unheard ?? 0, q8(o.filled + n(b.qty) - o.first));
        const no = x.amend(by, n(b.price), this.does.takesLeft && o ? q8(o.filled + n(b.qty)) : n(b.qty), 'refuse');
        // What it carried and is not told again is gone.
        if (!no && o) (o.tp = n(b.tpPrice ?? 0)), (o.sl = n(b.slPrice ?? 0));
        return done(no, { orderId: o?.id });
      }
      if (op === 'trade/cancel_orders') {
        const list = (b.orderList as any[]).map((w) => ({ w, no: x.cancel(w.orderId ? { id: s(w.orderId) } : { cid: w.clientId }) }));
        return ok({ successList: list.filter((r) => !r.no).map((r) => r.w), failureList: list.flatMap((r) => (r.no ? [{ ...r.w, errorCode: this.bad(r.no).code, errorMsg: this.bad(r.no).msg }] : [])) });
      }
      if (/^tpsl\//.test(op)) {
        const [tp, sl] = [this.leg(b, 'tp'), this.leg(b, 'sl')];
        const legs = this.does.keepsLeg ? { ...(tp ? { tp } : {}), ...(sl ? { sl } : {}) } : { tp, sl };
        if (op === 'tpsl/cancel_order') return done(x.algoCancel(s(b.orderId)));
        if (op === 'tpsl/modify_order') return done(x.algoChange(s(b.orderId), legs));
        const side = this.sideOf(b.positionId);
        if (!side) return this.bad('position');
        if (op === 'tpsl/position/modify_order') {
          const row = [...x.algos.values()].find((a) => a.side === side && isWhole(a));
          return done(row ? x.algoChange(row.id, legs) : 'gone');
        }
        const r = x.algoOn({ cid: '', side, buy: side === 'short', reduce: true, tp, sl, tied: true }, op === 'tpsl/position/place_order' ? 'order' : undefined);
        return 'no' in r ? this.bad(r.no) : ok({ orderId: r.a.id });
      }
      return ok({});
    }
    const v = x.view();
    if (op === 'market/depth') return ok({ bids: [[s(x.bid), '1']], asks: [[s(x.ask), '1']] });
    if (op === 'account') return ok({ marginCoin: q.marginCoin, available: '100000', frozen: '0', margin: '0', transfer: '100000', bonus: '0', positionMode: hedge ? 'HEDGE' : 'ONE_WAY', crossUnrealizedPNL: '0', isolationUnrealizedPNL: '0' });
    if (op === 'account/trading_settings') return ok([{ symbol: 'BTCUSDT', leverage: 10, marginMode: 'CROSS' }]);
    if (op === 'position/get_position_tiers') return ok([{ symbol: 'BTCUSDT', level: 1, startValue: '0', endValue: '100000', leverage: 200, maintenanceMarginRate: '0.003' }]);
    if (op === 'position/get_pending_positions') return ok(SIDES.filter((k) => v.pos[k].size > 0).map((k) => ({ positionId: v.pos[k].id, symbol: 'BTCUSDT', side: k.toUpperCase(), qty: s(v.pos[k].size), avgOpenPrice: s(v.pos[k].avg), marginMode: 'CROSS', positionMode: hedge ? 'HEDGE' : 'ONE_WAY', leverage: 10, margin: '45', unrealizedPNL: '0', liqPrice: '0', funding: '0' })));
    if (op === 'trade/get_pending_orders') return ok({ orderList: page(v.orders.map(this.listed)) });
    if (op === 'trade/get_order_detail') return ok(((o) => (o ? this.listed(o) : null))(x.look(q.orderId ? { id: q.orderId } : { cid: q.clientId })));
    if (op === 'trade/get_history_orders') return ok({ orderList: x.all.filter((o) => o.state !== 'open' && (o.state === 'canceled') === (q.queryCanceled === 'true')).slice(-100).map(this.listed) });
    if (op === 'trade/get_history_trades') return ok({ tradeList: page(v.fills.filter((f) => f.at >= n(q.startTime)).reverse()).map((f) => ({ tradeId: f.id, orderId: f.order.id, symbol: 'BTCUSDT', side: f.order.buy ? 'BUY' : 'SELL', qty: s(f.qty), price: s(f.price), fee: '0', realizedPNL: s(f.pnl), reduceOnly: f.order.reduce, roleType: f.maker ? 'MAKER' : 'TAKER', ctime: f.at, clientId: f.order.cid })) });
    if (op === 'tpsl/get_pending_orders') return ok(page(v.algos.map((a) => ({ id: a.id, ...this.exit(a), ctime: s(a.at) }))));
    throw new Error(`Bitunix was asked ${method} ${op}`);
  }

  private state = (o: Ord) => (o.state === 'open' ? (o.filled ? 'PART_FILLED' : 'NEW') : o.state === 'filled' ? 'FILLED' : o.filled ? 'PART_FILLED_CANCELED' : 'CANCELED');
  private legs = (o: Ord): Row => Object.fromEntries((['tp', 'sl'] as const).flatMap((k) => (o[k] ? [[`${k}Price`, s(o[k])], [`${k}StopType`, 'MARK_PRICE'], [`${k}OrderType`, 'MARKET']] : [])));
  private listed = (o: Ord): Row => ({ orderId: o.id, clientId: o.cid, symbol: 'BTCUSDT', side: o.buy ? 'BUY' : 'SELL', orderType: o.from && o.tif === 'Ioc' ? 'MARKET' : 'LIMIT', effect: { Gtc: 'GTC', Alo: 'POST_ONLY', Ioc: 'IOC' }[o.tif], qty: s(o.size), tradeQty: s(o.filled), price: s(o.price), reduceOnly: o.reduce, status: this.state(o), ctime: o.at, mtime: o.upd, ...this.legs(o) });
  private stamp = (at: number) => new Date(at).toISOString().replace('Z', '123456Z');
  private exit = (a: Algo): Row => ({ positionId: this.pids.get(a.id) ?? (this.pids.set(a.id, this.x.pos[a.side].id), this.x.pos[a.side].id), symbol: 'BTCUSDT', side: a.buy ? 'BUY' : 'SELL', ...Object.fromEntries((['tp', 'sl'] as const).flatMap((k) => ((l) => (l ? [[`${k}Price`, s(l.trigger)], [`${k}StopType`, 'MARK_PRICE'], [`${k}OrderType`, l.price ? 'LIMIT' : 'MARKET'], [`${k}OrderPrice`, l.price ? s(l.price) : ''], [`${k}Qty`, l.size ? s(l.size) : '']] : []))(a[k]))) });
  private pids = new Map<string, string>();

  order(o: Ord) {
    const at = o.filled ? this.x.fills.filter((f) => f.order === o).reduce((sum, f) => sum + f.price * f.qty, 0) / o.filled : 0;
    this.news({ ch: 'order', ts: this.net.clock.now, data: { event: o.state === 'open' ? 'UPDATE' : 'CLOSE', orderId: o.id, clientId: o.cid, symbol: 'BTCUSDT', side: o.buy ? 'BUY' : 'SELL', type: o.from && o.tif === 'Ioc' ? 'MARKET' : 'LIMIT', effect: { Gtc: 'GTC', Alo: 'POST_ONLY', Ioc: 'IOC' }[o.tif], qty: s(o.size), price: s(o.price), dealAmount: s(o.filled), averagePrice: s(at), orderStatus: this.state(o), ctime: this.stamp(o.at), mtime: this.stamp(o.upd), ...this.legs(o) } });
  }
  private last: Record<Side, string> = { long: '', short: '' };
  position(side: Side) {
    const p = this.x.pos[side];
    if (p.size) this.last[side] = p.id;
    this.news({ ch: 'position', ts: this.net.clock.now, data: { event: p.size ? 'UPDATE' : 'CLOSE', positionId: this.last[side], symbol: 'BTCUSDT', side: side.toUpperCase(), qty: s(p.size), marginMode: 'CROSS', positionMode: this.x.nature.hedge ? 'HEDGE' : 'ONE_WAY', leverage: '10', margin: '45', unrealizedPNL: '0', funding: '0', ctime: this.stamp(this.net.clock.now) } });
  }
  algo(a: Algo, how: 'on' | 'off' | 'fired') {
    this.news({ ch: 'tpsl', ts: this.net.clock.now, data: { event: how === 'on' ? 'UPDATE' : 'CLOSE', status: { on: 'NEW', off: 'CANCELED', fired: 'FILLED' }[how], orderId: a.id, ...this.exit(a), ctime: this.stamp(a.at) } });
  }
  wallet() {}
}

export const DIALECTS = { binance: Binance, bybit: Bybit, okx: Okx, bingx: Bingx, bitunix: Bitunix };
