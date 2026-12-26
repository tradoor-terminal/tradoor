/**
 * Binance, Bybit, OKX, BingX and Bitunix as the tests drive them: each account's connection
 * whole, on lines that keep what tradoor sends and answer as the exchange
 * does, with the exchange's pushes made from one plain description. The
 * messages are in the fields of each exchange's own documentation.
 */
import type { AccountRef, AccountState, FromWorker } from '../protocol.ts';
import { BinanceConn, BinanceHub, readPerps, readSpots } from './binance.ts';
import { BingxConn, BingxHub, readPerps as bingxPerps, readSpots as bingxSpots } from './bingx.ts';
import { BitunixConn, BitunixHub, readPairs } from './bitunix.ts';
import { BybitConn, BybitHub, readMarkets as bybitMarkets } from './bybit.ts';
import { OkxConn, OkxHub, readMarkets as okxMarkets } from './okx.ts';
import { coreVenue, onCore } from '../core/checks.ts';

export const NAMES = ['binance', 'bybit', 'okx', 'bingx', 'bitunix'] as const;
export type Name = (typeof NAMES)[number];
/** These take orders over REST alone, through tradoor's server. */
export const BY_REST: Name[] = ['bingx', 'bitunix'];

export interface Sent {
  /** The socket's name for it, or `METHOD /path` over REST. */
  op: string;
  /** Each order of the request, as sent. */
  rows: any[];
  ws: boolean;
}

/** An order as a test describes it. */
export interface O {
  id: string;
  cid?: string;
  buy: boolean;
  price?: number;
  size: number;
  filled?: number;
  state: 'open' | 'filled' | 'canceled';
  tif?: 'Gtc' | 'Alo' | 'Ioc';
  reduce?: boolean;
  spot?: boolean;
  why?: 'post';
}

const BN_PERP = { symbol: 'BTCUSDT', contractType: 'PERPETUAL', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', requiredMarginPercent: '5.0000', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.10' }, { filterType: 'LOT_SIZE', minQty: '0.001', stepSize: '0.001' }, { filterType: 'MIN_NOTIONAL', notional: '50' }, { filterType: 'PERCENT_PRICE', multiplierUp: '1.0300', multiplierDown: '0.9700' }] };
const BN_SPOT = { symbol: 'BTCUSDT', status: 'TRADING', baseAsset: 'BTC', quoteAsset: 'USDT', isSpotTradingAllowed: true, filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.01000000' }, { filterType: 'LOT_SIZE', minQty: '0.00001000', stepSize: '0.00001000' }, { filterType: 'PERCENT_PRICE_BY_SIDE', bidMultiplierUp: '1.2', askMultiplierDown: '0.8' }, { filterType: 'NOTIONAL', minNotional: '5.00000000' }] };
const BY_PERP = { symbol: 'BTCUSDT', contractType: 'LinearPerpetual', status: 'Trading', baseCoin: 'BTC', quoteCoin: 'USDT', leverageFilter: { maxLeverage: '100.00' }, priceFilter: { tickSize: '0.10' }, lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '5' }, riskParameters: { priceLimitRatioX: '0.01' } };
const BY_SPOT = { symbol: 'BTCUSDT', status: 'Trading', baseCoin: 'BTC', quoteCoin: 'USDT', lotSizeFilter: { basePrecision: '0.000001', minOrderQty: '0.000001', minOrderAmt: '5' }, priceFilter: { tickSize: '0.1' }, riskParameters: { priceLimitRatioX: '0.005' } };
const OK_PERP = { instId: 'BTC-USDT-SWAP', instType: 'SWAP', instIdCode: 10459, state: 'live', settleCcy: 'USDT', ctType: 'linear', ctVal: '0.01', ctMult: '1', lotSz: '0.01', minSz: '0.01', tickSz: '0.1', lever: '100' };
const OK_SPOT = { instId: 'BTC-USDT', instType: 'SPOT', instIdCode: 3, state: 'live', baseCcy: 'BTC', quoteCcy: 'USDT', lotSz: '0.00000001', minSz: '0.00001', tickSz: '0.1' };
const BX_PERP = { symbol: 'BTC-USDT', currency: 'USDT', asset: 'BTC', status: 1, apiStateOpen: 'true', apiStateClose: 'true', pricePrecision: 1, quantityPrecision: 4, tradeMinQuantity: 0.0001, tradeMinUSDT: 2 };
const BX_SPOT = { symbol: 'BTC-USDT', status: 1, apiStateBuy: true, apiStateSell: true, tickSize: 0.01, stepSize: 0.000001, minQty: 0.000035, minNotional: 1 };
const BU_PERP = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT', minTradeVolume: '0.0001', basePrecision: 4, quotePrecision: 1, maxLeverage: 200, priceProtectScope: '0.01', symbolStatus: 'OPEN', isApiSupported: true };

export interface Rig {
  name: Name;
  c: any;
  hub: any;
  sent: Sent[];
  /** What went over as orders, cancels and changes: reads left out. */
  asked: () => Sent[];
  notes: { what: string; state: string; detail: string; late?: boolean }[];
  says: FromWorker[];
  /** The keys' last days told, each with its account. */
  dates: [string, number][];
  state: () => AccountState;
  order: (o: O) => void;
  /** A position of so many coins, or none; `side` where both are held. */
  position: (size: number, at?: { entry?: number; mark?: number; cross?: boolean; side?: 'long' | 'short' }) => void;
  /** The whole position's TP or SL, or a part of it. */
  exit: (id: string, tp: boolean, trigger: number, part?: { size: number; buy?: boolean }) => void;
  /** Spot: what is owned, and that its orders were read. */
  own: (btc: number, usdt: number) => void;
  /** Answers the next request that `match`es with a refusal. */
  refuse: (match: RegExp, code: string | number, msg?: string, times?: number) => void;
}

/** The perpetuals there, the coin's one in USDC after USDT's. */
const inUsdc = (row: any): any => JSON.parse(JSON.stringify(row).replaceAll(row.quoteCoin ? 'BTCUSDT' : 'USDT', row.quoteCoin ? 'BTCPERP' : 'USDC').replaceAll('"USDT"', '"USDC"').replaceAll('tradeMinUSDC', 'tradeMinUSDT'));

/** An exchange's hub with its two markets listed, or its perpetual in USDC as well, nothing opened, and an account on it. On the order core where the tests are run on it (`../core/checks.ts`). */
export function venue(name: Name, env: unknown, usdc = false): { hub: any; conn: () => any } {
  const ref = { id: 'acct', venue: name, network: 'mainnet', owner: 'key', label: `${name} 1`, mode: 'trade', agent: 'key', validUntil: 0, created: 0 } as AccountRef;
  const all = (row: any) => (usdc ? [row, inUsdc(row)] : [row]);
  if (onCore(name)) return coreVenue(name, 'mainnet', env, all(BY_PERP), [BY_SPOT], ref);
  const Hub = { binance: BinanceHub, bybit: BybitHub, okx: OkxHub, bingx: BingxHub, bitunix: BitunixHub }[name] as any;
  const Conn = { binance: BinanceConn, bybit: BybitConn, okx: OkxConn, bingx: BingxConn, bitunix: BitunixConn }[name] as any;
  const hub = new Hub('mainnet', env);
  const [perps, spots] = name === 'binance' ? [readPerps(all(BN_PERP)), readSpots([BN_SPOT])] : name === 'bybit' ? [bybitMarkets(all(BY_PERP), false), bybitMarkets([BY_SPOT], true)] : name === 'bingx' ? [bingxPerps(all(BX_PERP)), bingxSpots([BX_SPOT])] : name === 'bitunix' ? [readPairs(all(BU_PERP), all({ symbol: 'BTCUSDT', lastPrice: '45000' })), []] : [okxMarkets([OK_PERP], false), okxMarkets([OK_SPOT], true)];
  hub.list(perps, hub.bySymbol);
  hub.list(spots, hub.spotBySymbol);
  return { hub, conn: () => new Conn(ref, hub) };
}

export function rig(name: Name): Rig {
  const sent: Sent[] = [];
  const notes: Rig['notes'] = [];
  const says: FromWorker[] = [];
  const dates: [string, number][] = [];
  const refusals: { match: RegExp; code: string | number; msg: string; times: number }[] = [];
  const env = {
    say: (m: FromWorker) => says.push(m),
    secret: async () => new TextEncoder().encode('{"k":"key","s":"secret","p":"pass"}'),
    activity: (_: string, what: string) => (state: string, detail: string, late?: boolean) => notes.push({ what, state, detail, ...(late ? { late } : {}) }),
    expires: (account: string, until: number) => dates.push([account, until]),
    auth: () => ({}),
  };
  const { hub, conn } = venue(name, env);
  hub.books = { BTC: { bid: 45_000, ask: 45_000.1 }, 'BTC/USDT': { bid: 45_010, ask: 45_010.1 } };
  hub.marks = { BTC: 45_000 };

  const no = (op: string) => {
    const r = refusals.find((x) => x.times > 0 && x.match.test(op));
    if (r) r.times--;
    return r;
  };
  /** The exchange's answer to one request, in its own shape. */
  const answer = (op: string, rows: any[], ws: boolean): any => {
    const r = no(op);
    if (name === 'binance') {
      if (r) return ws ? { status: 400, error: { code: Number(r.code), msg: r.msg, ...(op === 'order.cancelReplace' ? { data: { cancelResult: 'SUCCESS', newOrderResult: 'FAILURE', newOrderResponse: { code: -2010, msg: r.msg } } } : {}) } } : { code: Number(r.code), msg: r.msg };
      const result = /order\.place|POST \/fapi\/v1\/order$/.test(op) ? { status: 'FILLED', executedQty: rows[0].quantity } : /openOrders\.status|ticker\.price|myTrades/.test(op) || (/^GET/.test(op) && !/accountConfig|v3\/account/.test(op)) ? [] : op === 'account.status' ? { balances: [] } : /v3\/account/.test(op) ? { totalMarginBalance: '1000', totalInitialMargin: '0', availableBalance: '1000' } : {};
      return ws ? { status: 200, result } : result;
    }
    if (name === 'bybit') {
      const batch = /batch/.test(op);
      return { retCode: r && !batch ? Number(r.code) : 0, retMsg: r?.msg ?? 'OK', data: {}, result: { list: [] }, ...(batch ? { retExtInfo: { list: rows.map(() => (r ? { code: Number(r.code), msg: r.msg } : { code: 0, msg: 'OK' })) } } : {}) };
    }
    if (name === 'bingx') {
      if (r) return { code: Number(r.code), msg: r.msg };
      const id = (o: any, i: number) => ({ orderId: `90${i}`, clientOrderId: o.clientOrderId ?? '', symbol: 'BTC-USDT' });
      const listed = (key: string) => JSON.parse(String(rows[0][key] ?? '[]').replace(/\b(\d+)\b/g, '"$1"').replace(/""/g, '"'));
      const data = /batchOrders/.test(op) ? (/^DELETE/.test(op) ? { success: [...listed('orderIdList').map((orderId: string) => ({ orderId })), ...listed('clientOrderIdList').map((clientOrderId: string) => ({ clientOrderId }))], failed: null } : { orders: rows.map(id) }) : /cancelReplace/.test(op) ? { cancelResult: 'true', replaceResult: 'true', cancelResponse: { orderId: '1' }, newOrderResponse: { orderId: '2' } } : /trade\/order$/.test(op) ? { order: id(rows[0], 0) } : /positions|income|balance/.test(op) ? [] : {};
      return { code: 0, msg: '', data };
    }
    if (name === 'bitunix') {
      if (r) return { code: Number(r.code), msg: r.msg, data: null };
      const data = /cancel_orders/.test(op) ? { successList: rows, failureList: [] } : /get_pending_orders|get_history/.test(op) ? (/tpsl/.test(op) ? [] : { orderList: [], tradeList: [] }) : /place|modify/.test(op) ? { orderId: '901', clientId: rows[0].clientId } : /positions|settings/.test(op) ? [] : {};
      return { code: 0, msg: 'Success', data };
    }
    if (/^GET/.test(op)) return { code: String(r?.code ?? 0), msg: r?.msg ?? '', data: [] };
    return { code: r ? '1' : '0', msg: '', data: rows.map(() => ({ sCode: r ? String(r.code) : '0', sMsg: r?.msg ?? '' })) };
  };
  hub.reach.signed = async (_: unknown, _host: string, req: any) => {
    const op = `${req.method} ${req.path}`;
    const q = Object.fromEntries(new URLSearchParams(req.query ?? ''));
    const body = req.body ? JSON.parse(req.body) : q;
    const rows = Array.isArray(body) ? body : (body.request ?? body.orderList ?? (body.batchOrders ? JSON.parse(body.batchOrders) : [body]));
    sent.push({ op, rows, ws: false });
    return { json: answer(op, rows, false), status: 200, refused: null };
  };
  const line = () => ({
    live: true,
    soon: async () => true,
    start() {},
    stop() {},
    restart() {},
    tell() {},
    ask: async (_id: string, said: any) => {
      const m = typeof said === 'string' ? JSON.parse(said) : said;
      const op = m.method ?? m.op;
      const rows = m.params ? [m.params] : (m.args[0]?.request ?? m.args);
      sent.push({ op, rows, ws: true });
      return answer(op, rows, true);
    },
  });
  const c = conn();
  // Followed as the hub would, with no socket opened.
  if (onCore(name)) c.rigged(line);
  else {
    hub.conns.set('acct', c);
    c.stopped = false;
    c.loaded = true;
    c.user = line();
    if (name === 'okx') (c.algos = line()), (c.level = '2');
    else if (!BY_REST.includes(name)) c.orders = line();
    if (name === 'bingx') (c.spot.line = line()), (c.spot.fillsRead = 'yes');
    if (name === 'binance') (c.spot.line = line()), (c.spot.fillsRead = 'yes'), (c.weekRead = c.leveragesAsked = true);
  }
  const now = 1_700_000_000_000;
  const f = (v: number | undefined) => String(v ?? 0);

  const order = (o: O) => {
    const filled = o.filled ?? (o.state === 'filled' ? o.size : 0);
    const tif = o.tif ?? 'Gtc';
    if (name === 'binance') {
      const st = o.why ? 'EXPIRED' : { open: filled ? 'PARTIALLY_FILLED' : 'NEW', filled: 'FILLED', canceled: 'CANCELED' }[o.state];
      const both = { s: 'BTCUSDT', c: o.cid ?? `web_${o.id}`, S: o.buy ? 'BUY' : 'SELL', o: 'LIMIT', q: f(o.size), p: f(o.price), x: 'NEW', X: st, i: o.id, z: f(filled), T: now };
      if (o.spot) c.spot.hear({ e: 'executionReport', ...both, f: tif === 'Ioc' ? 'IOC' : 'GTC', o: tif === 'Alo' ? 'LIMIT_MAKER' : 'LIMIT', C: '', P: '0', O: now });
      else c.hear({ e: 'ORDER_TRADE_UPDATE', o: { ...both, f: { Gtc: 'GTC', Alo: 'GTX', Ioc: 'IOC' }[tif], R: !!o.reduce, ps: 'BOTH', er: '0' } });
    } else if (name === 'bybit') {
      const st = o.why ? 'Cancelled' : { open: filled ? 'PartiallyFilled' : 'New', filled: 'Filled', canceled: 'Cancelled' }[o.state];
      c.hear({ topic: 'order', data: [{ category: o.spot ? 'spot' : 'linear', symbol: 'BTCUSDT', orderId: o.id, orderLinkId: o.cid ?? '', side: o.buy ? 'Buy' : 'Sell', orderType: 'Limit', price: f(o.price), qty: f(o.size), cumExecQty: f(filled), orderStatus: st, timeInForce: { Gtc: 'GTC', Alo: 'PostOnly', Ioc: 'IOC' }[tif], reduceOnly: !!o.reduce, stopOrderType: '', triggerPrice: '', triggerDirection: 0, cancelType: o.state === 'canceled' && !o.why ? 'CancelByUser' : 'UNKNOWN', rejectReason: o.why ? 'EC_PostOnlyWillTakeLiquidity' : 'EC_NoError', createdTime: f(now), updatedTime: f(now) }] });
    } else if (name === 'bingx') {
      const st = { open: filled ? 'PARTIALLY_FILLED' : 'NEW', filled: 'FILLED', canceled: 'CANCELED' }[o.state];
      // Under its latest name there; the stream says nothing of the rest of what was asked, which tradoor remembers.
      const by = o.spot ? c.spot : c;
      const cid = by.latest.get(o.cid) ?? o.cid ?? '';
      if (cid) by.sent.set(cid, { tif, reduceOnly: !!o.reduce, at: Date.now() });
      const both = { s: 'BTC-USDT', i: o.id, S: o.buy ? 'BUY' : 'SELL', o: 'LIMIT', q: f(o.size), p: f(o.price), x: 'NEW', X: st, z: f(filled), T: now };
      if (o.spot) c.hub.spotBySymbol.size && c.spot.hear({ e: 'executionReport', ...both, c: '', C: cid, l: 0, O: now });
      else c.hear({ e: 'TRADE_UPDATE', E: now, T: now, o: { ...both, c: cid, sp: '0', ps: c.hedge ? (o.buy === !o.reduce ? 'LONG' : 'SHORT') : 'BOTH', ro: !!o.reduce } });
    } else if (name === 'bitunix') {
      const st = { open: filled ? 'PART_FILLED' : 'NEW_', filled: 'FILLED', canceled: 'CANCELED' }[o.state];
      const both = { orderId: o.id, symbol: 'BTCUSDT', clientId: o.cid ?? '', side: o.buy ? 'BUY' : 'SELL', qty: f(o.size), price: f(o.price), effect: { Gtc: 'GTC', Alo: 'POST_ONLY', Ioc: 'IOC' }[tif], positionMode: c.hedge ? 'HEDGE' : 'ONE_WAY' };
      if (!o.cid) return c.tell([c.told({ ...both, orderType: 'LIMIT', status: st, tradeQty: f(filled), reduceOnly: !!o.reduce, ctime: now, mtime: now })]);
      c.sent.set(o.cid, { buy: o.buy, reduceOnly: !!o.reduce, at: Date.now() });
      c.hear({ ch: 'order', ts: now, data: { ...both, event: o.state === 'open' ? 'CREATE' : 'CLOSE', type: 'LIMIT', orderStatus: st, dealAmount: f(filled), averagePrice: '0', ctime: '2023-11-14T22:13:20.123456789Z', mtime: '2023-11-14T22:13:20.123456789Z' } });
    } else {
      const lot = o.spot ? 1 : 0.01;
      const st = { open: filled ? 'partially_filled' : 'live', filled: 'filled', canceled: 'canceled' }[o.state];
      c.hear({ arg: { channel: 'orders' }, data: [{ instId: o.spot ? 'BTC-USDT' : 'BTC-USDT-SWAP', ordId: o.id, clOrdId: o.cid ?? '', side: o.buy ? 'buy' : 'sell', posSide: 'net', ordType: { Gtc: 'limit', Alo: 'post_only', Ioc: 'ioc' }[tif], px: f(o.price), sz: f(o.size / lot), accFillSz: f(filled / lot), fillSz: '0', tradeId: '', state: st, reduceOnly: String(!!o.reduce), cancelSource: o.why ? '31' : o.state === 'canceled' ? '1' : '', cTime: f(now), uTime: f(now) }] });
    }
  };

  const position: Rig['position'] = (size, { entry = 45_000, mark = 45_000, cross = true, side } = {}) => {
    const pnl = size * (mark - entry);
    const at = side ?? (size < 0 ? 'short' : 'long');
    if (name === 'binance') return c.hear({ e: 'ACCOUNT_UPDATE', a: { P: [{ s: 'BTCUSDT', pa: f(size), ep: f(entry), up: f(pnl), mt: cross ? 'cross' : 'isolated', ps: side ? at.toUpperCase() : 'BOTH' }] } });
    if (name === 'bybit') {
      c.isolated = !cross;
      return c.hear({ topic: 'position', data: [{ category: 'linear', symbol: 'BTCUSDT', positionIdx: side ? (at === 'long' ? 1 : 2) : 0, side: size ? (at === 'long' ? 'Buy' : 'Sell') : '', size: f(Math.abs(size)), entryPrice: f(entry), markPrice: f(mark), unrealisedPnl: f(pnl), positionIM: '45', leverage: '10', liqPrice: '40000' }] });
    }
    if (name === 'bingx') {
      // One-way, its stream may leave out which way a position is: the list says.
      if (side || !size) return c.hear({ e: 'ACCOUNT_UPDATE', a: { P: [{ s: 'BTC-USDT', pa: f(Math.abs(size)), ep: f(entry), up: f(pnl), mt: cross ? 'cross' : 'isolated', ps: side ? at.toUpperCase() : 'BOTH' }] } });
      return c.hold(c.held({ symbol: 'BTC-USDT', positionSide: 'BOTH', isolated: !cross, positionAmt: f(size), avgPrice: f(entry), unrealizedProfit: f(pnl), positionValue: f(Math.abs(size * mark)), leverage: 10, margin: '45', liquidationPrice: 40000 }));
    }
    if (name === 'bitunix') {
      const row = { positionId: side ? `p${at}` : 'p1', symbol: 'BTCUSDT', side: at.toUpperCase(), qty: f(Math.abs(size)), leverage: '10', marginMode: cross ? 'CROSS' : 'ISOLATION', margin: '45', unrealizedPNL: f(pnl), funding: '-0.1' };
      if (!size) return c.hear({ ch: 'position', data: { ...row, event: 'CLOSE' } });
      return c.hold(c.held({ ...row, avgOpenPrice: f(entry), liqPrice: '40000' }));
    }
    return c.hear({ arg: { channel: 'positions' }, data: [{ instId: 'BTC-USDT-SWAP', posId: side ? `p-${at}` : 'p1', posSide: side ?? 'net', pos: f(side ? Math.abs(size) / 0.01 : size / 0.01), avgPx: f(entry), markPx: f(mark), upl: f(pnl), lever: '10', mgnMode: cross ? 'cross' : 'isolated', imr: '45', margin: '45', liqPx: '40000', fundingFee: '-0.1' }] });
  };

  const exit: Rig['exit'] = (id, tp, trigger, part) => {
    const buy = part?.buy ?? state().positions[0]!.size < 0;
    if (name === 'binance') return c.hear({ e: 'ALGO_UPDATE', T: now, o: { caid: `c${id}`, aid: id, o: tp ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET', s: 'BTCUSDT', S: buy ? 'BUY' : 'SELL', ps: 'BOTH', q: f(part?.size), X: 'NEW', tp: f(trigger), p: '0', cp: !part, R: true } });
    if (name === 'bybit')
      return c.hear({ topic: 'order', data: [{ category: 'linear', symbol: 'BTCUSDT', orderId: id, orderLinkId: '', side: buy ? 'Buy' : 'Sell', orderType: 'Market', price: '0', qty: f(part?.size ?? 0), cumExecQty: '0', orderStatus: 'Untriggered', timeInForce: 'IOC', reduceOnly: true, closeOnTrigger: true, stopOrderType: `${part ? 'Partial' : ''}${tp ? 'TakeProfit' : 'StopLoss'}`, tpslMode: part ? 'Partial' : 'Full', triggerPrice: f(trigger), triggerDirection: tp !== buy ? 1 : 2, createdTime: f(now), updatedTime: f(now) }] });
    if (name === 'bingx') return c.tell([c.told(c.rowOf({ symbol: 'BTC-USDT', orderId: id, side: buy ? 'BUY' : 'SELL', positionSide: 'BOTH', type: tp ? 'TAKE_PROFIT_MARKET' : 'STOP_MARKET', origQty: f(part?.size ?? Math.abs(state().positions[0]!.size)), executedQty: '0', price: '0', stopPrice: f(trigger), status: 'NEW', reduceOnly: true, closePosition: part ? 'false' : 'true', time: now, updateTime: now }))]);
    if (name === 'bitunix') return c.hear({ ch: 'tpsl', data: { event: 'CREATE', status: 'NEW', orderId: id, positionId: 'p1', symbol: 'BTCUSDT', side: buy ? 'BUY' : 'SELL', [tp ? 'tpPrice' : 'slPrice']: f(trigger), [tp ? 'tpStopType' : 'slStopType']: 'MARK_PRICE', [tp ? 'tpOrderType' : 'slOrderType']: 'MARKET', ...(part ? { [tp ? 'tpQty' : 'slQty']: f(part.size) } : {}) } });
    const leg = { [tp ? 'tpTriggerPx' : 'slTriggerPx']: f(trigger), [tp ? 'tpOrdPx' : 'slOrdPx']: '-1' };
    return c.hear({ arg: { channel: 'orders-algo' }, data: [{ instId: 'BTC-USDT-SWAP', algoId: id, algoClOrdId: '', ordType: 'conditional', side: buy ? 'buy' : 'sell', posSide: 'net', sz: part ? f(part.size / 0.01) : '', closeFraction: part ? '' : '1', reduceOnly: 'true', state: 'live', cTime: f(now), uTime: f(now), ...leg }] });
  };

  const own = (btc: number, usdt: number) => {
    if (name === 'binance') c.spot.hear({ e: 'outboundAccountPosition', B: [{ a: 'BTC', f: f(btc), l: '0' }, { a: 'USDT', f: f(usdt), l: '0' }] });
    else if (name === 'bybit') c.hear({ topic: 'wallet', data: [{ totalEquity: '1000', totalInitialMargin: '0', totalAvailableBalance: f(usdt), coin: [{ coin: 'BTC', walletBalance: f(btc), locked: '0', usdValue: f(btc * 45_000) }, { coin: 'USDT', walletBalance: f(usdt), locked: '0', usdValue: f(usdt) }] }] });
    else if (name === 'bingx') c.own([{ asset: 'BTC', amount: btc, available: btc, value: btc * 45_000 }, { asset: 'USDT', amount: usdt, available: usdt, value: usdt }]);
    else if (name !== 'bitunix') c.hear({ arg: { channel: 'account' }, data: [{ totalEq: '1000', details: [{ ccy: 'BTC', cashBal: f(btc), eq: f(btc), availBal: f(btc), eqUsd: f(btc * 45_000) }, { ccy: 'USDT', cashBal: f(usdt), eq: f(usdt), availBal: f(usdt), availEq: f(usdt), eqUsd: f(usdt) }] }] });
    c.spotKnown = true;
  };
  const state = () => c.state as AccountState;
  return { name, c, hub, sent, asked: () => sent.filter((s) => !/^GET|account\.status|openOrders\.status|ticker\.price|myTrades/.test(s.op)), notes, says, dates, state, order, position, exit, own, refuse: (match, code, msg = 'refused', times = 1) => refusals.push({ match, code, msg, times }) };
}

/** An order that was sent, whatever the exchange calls its parts. */
export function readOrder(r: Rig, s: Sent, i = 0): { buy: boolean; size: number; price: number; tif: string; reduce: boolean; id: string; spot: boolean } {
  const o = s.rows[i];
  if (r.name === 'binance') return { buy: o.side === 'BUY', size: Number(o.quantity), price: Number(o.price), tif: o.type === 'LIMIT_MAKER' ? 'Alo' : { GTC: 'Gtc', GTX: 'Alo', IOC: 'Ioc' }[o.timeInForce as string]!, reduce: o.reduceOnly === 'true', id: o.newClientOrderId, spot: 'type' in o && !('positionSide' in o) && Number(o.price) % 0.1 > 1e-9 };
  if (r.name === 'bybit') return { buy: o.side === 'Buy', size: Number(o.qty), price: Number(o.price), tif: { GTC: 'Gtc', PostOnly: 'Alo', IOC: 'Ioc' }[o.timeInForce as string]!, reduce: !!o.reduceOnly, id: o.orderLinkId, spot: o.isLeverage === 0 };
  if (r.name === 'bingx') return { buy: o.side === 'BUY', size: Number(o.quantity), price: Number(o.price), tif: { GTC: 'Gtc', PostOnly: 'Alo', IOC: 'Ioc' }[o.timeInForce as string]!, reduce: o.reduceOnly === 'true', id: o.clientOrderId ?? o.newClientOrderId, spot: /spot/.test(s.op) };
  // In hedge mode a close goes by its position's side.
  if (r.name === 'bitunix') return { buy: (o.side === 'BUY') !== (o.tradeSide === 'CLOSE'), size: Number(o.qty), price: Number(o.price), tif: { GTC: 'Gtc', POST_ONLY: 'Alo', IOC: 'Ioc' }[o.effect as string]!, reduce: !!o.reduceOnly, id: o.clientId, spot: false };
  const spot = o.instIdCode === 3;
  return { buy: o.side === 'buy', size: Number((Number(o.sz) * (spot ? 1 : 0.01)).toFixed(10)), price: Number(o.px), tif: { limit: 'Gtc', post_only: 'Alo', ioc: 'Ioc' }[o.ordType as string]!, reduce: !!o.reduceOnly, id: o.clOrdId, spot };
}
