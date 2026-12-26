/**
 * The perpetuals priced in USDC beside those in USDT, on the exchanges that
 * share `cex.ts`: a market of their own (`BTC-USDC`), counted as money, shown,
 * traded and closed. Bitget's are in `bitget.conn.test.ts`.
 */
import { assert, assertEquals, assertMatch } from 'jsr:@std/assert';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { readPerps } from './binance.ts';
import { readPerps as bingxPerps } from './bingx.ts';
import { readPairs } from './bitunix.ts';
import { readMarkets } from './bybit.ts';
import { onCore } from '../core/checks.ts';
import { rig, type Name, type Rig } from './cex.harness.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `usdc: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC-USDC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });

const bn = (quoteAsset: string) => ({ symbol: `BTC${quoteAsset}`, contractType: 'PERPETUAL', status: 'TRADING', baseAsset: 'BTC', quoteAsset, requiredMarginPercent: '5', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.10' }, { filterType: 'LOT_SIZE', minQty: '0.001', stepSize: '0.001' }, { filterType: 'MIN_NOTIONAL', notional: '50' }] });
const by = (quoteCoin: string) => ({ symbol: quoteCoin === 'USDC' ? 'BTCPERP' : 'BTCUSDT', contractType: 'LinearPerpetual', status: 'Trading', baseCoin: 'BTC', quoteCoin, leverageFilter: { maxLeverage: '100' }, priceFilter: { tickSize: '0.10' }, lotSizeFilter: { minOrderQty: '0.001', qtyStep: '0.001', minNotionalValue: '5' } });
const bx = (currency: string) => ({ symbol: `BTC-${currency}`, currency, status: 1, apiStateOpen: 'true', pricePrecision: 1, quantityPrecision: 4, tradeMinQuantity: 0.0001, tradeMinUSDT: 2 });
const bu = (quote: string) => ({ symbol: `BTC${quote}`, base: 'BTC', quote, minTradeVolume: '0.001', basePrecision: 3, quotePrecision: 1, maxLeverage: 125, priceProtectScope: '0.05', symbolStatus: 'OPEN', isApiSupported: true });
const both = <T>(of: (quote: string) => T): T[] => [of('USDC'), of('USDT')];
const MARKETS: Record<string, () => any[]> = {
  binance: () => readPerps(both(bn)),
  bybit: () => readMarkets(both(by), false),
  bingx: () => bingxPerps(both(bx)),
  bitunix: () => readPairs(both(bu), both((q) => ({ symbol: `BTC${q}`, lastPrice: '45000' }))),
};
const VENUES = Object.keys(MARKETS) as Name[];
const SYMBOL: Record<string, string> = { binance: 'BTCUSDC', bybit: 'BTCPERP', bingx: 'BTC-USDC', bitunix: 'BTCUSDC' };

/** An account on an exchange with both markets, and answers to the reads that matter: by what is asked, and with what. */
function with2(name: Name, answer: (path: string, q: Record<string, string>) => unknown): Rig {
  const r = rig(name);
  if (onCore(name)) r.hub.listed(both(by), false);
  else r.hub.list(MARKETS[name]!(), r.hub.bySymbol);
  r.hub.books = { ...r.hub.books, 'BTC-USDC': { bid: 45_000, ask: 45_000.1 } };
  r.hub.marks = { ...r.hub.marks, 'BTC-USDC': 45_000 };
  const signed = r.hub.reach.signed;
  r.hub.reach.signed = async (...a: any[]) => {
    const said = await signed(...a);
    const x = a[2].method === 'GET' ? answer(a[2].path, Object.fromEntries(new URLSearchParams(a[2].query ?? ''))) : undefined;
    if (x === undefined) return said;
    const refused = (x as any)?.no as number | undefined;
    const json = name === 'binance' ? x : name === 'bybit' ? (refused ? { retCode: refused, retMsg: 'no', result: {} } : { retCode: 0, retMsg: 'OK', result: { list: x } }) : { code: refused ?? 0, msg: refused ? 'no' : '', data: refused ? null : x };
    return { json, status: 200, refused: null };
  };
  return r;
}
/** What was asked of a path, by one of its parameters: sorted, as requests on their way together are signed in any order. */
const asks = (r: Rig, path: string, key: string) => r.sent.filter((s) => s.op === `GET ${path}`).map((s) => s.rows[0][key]).sort();
const usdOf = (r: Rig) => [r.state().value, r.state().marginUsed, r.state().withdrawable, r.state().usdcFree];

/** An account with 300 USDT free and 700 USDC, 500 of it free, and a long of 0.02 priced in USDC, as each exchange says it. */
const HELD: Record<string, (path: string, q: Record<string, string>) => unknown> = {
  binance: (path) =>
    path.endsWith('/accountConfig') ? { dualSidePosition: false, multiAssetsMargin: false }
    : path.endsWith('/v3/account') ? { totalMarginBalance: '300', totalInitialMargin: '0', availableBalance: '300', assets: [{ asset: 'USDT', marginBalance: '300', initialMargin: '0', availableBalance: '300' }, { asset: 'USDC', marginBalance: '700', initialMargin: '200', availableBalance: '500' }] }
    : path.endsWith('/positionRisk') ? [{ symbol: 'BTCUSDC', positionSide: 'BOTH', positionAmt: '0.02', entryPrice: '45000', markPrice: '45000', notional: '900', unRealizedProfit: '0', positionInitialMargin: '200', liquidationPrice: '0' }]
    : undefined,
  bybit: (path, q) =>
    path.endsWith('/account/info') ? undefined
    : path.endsWith('/wallet-balance') ? [{ totalEquity: '1000', totalInitialMargin: '200', totalAvailableBalance: '800', coin: [{ coin: 'USDC', walletBalance: '700', totalPositionIM: '200', totalOrderIM: '0', usdValue: '700' }, { coin: 'USDT', walletBalance: '300', usdValue: '300' }] }]
    : path.endsWith('/position/list') ? (q.settleCoin === 'USDC' ? [{ symbol: 'BTCPERP', positionIdx: 0, side: 'Buy', size: '0.02', avgPrice: '45000', markPrice: '45000', positionIM: '200', leverage: '5', unrealisedPnl: '0' }] : [])
    : undefined,
  bingx: (path) =>
    path.endsWith('/user/balance') ? [{ asset: 'USDC', equity: '700', availableMargin: '500', usedMargin: '200', frozenMargin: '0' }, { asset: 'USDT', equity: '300', availableMargin: '300', usedMargin: '0', frozenMargin: '0' }]
    : path.endsWith('/user/positions') ? [{ symbol: 'BTC-USDC', positionSide: 'BOTH', positionAmt: '0.02', avgPrice: '45000', unrealizedProfit: '0', positionValue: '900', leverage: 5, margin: '200' }]
    : undefined,
  bitunix: (path, q) =>
    path.endsWith('/futures/account') ? [q.marginCoin === 'USDC' ? { marginCoin: 'USDC', available: '500', frozen: '0', margin: '200', positionMode: 'ONE_WAY', crossUnrealizedPNL: '0', isolationUnrealizedPNL: '0', transfer: '500', bonus: '0' } : { marginCoin: 'USDT', available: '300', frozen: '0', margin: '0', positionMode: 'ONE_WAY', crossUnrealizedPNL: '0', isolationUnrealizedPNL: '0', transfer: '300', bonus: '0' }]
    : path.endsWith('/get_pending_positions') ? [{ positionId: 'p9', symbol: 'BTCUSDC', side: 'LONG', qty: '0.02', leverage: '5', marginMode: 'CROSS', margin: '200', unrealizedPNL: '0', funding: '0', avgOpenPrice: '45000', liqPrice: '0' }]
    : undefined,
};

for (const name of VENUES) {
  test(`${name}: a coin's two perpetuals are two markets, and USDT's keeps the coin's own name`, () => {
    assertEquals(MARKETS[name]!().map((m) => [m.coin, m.symbol]), [['BTC-USDC', SYMBOL[name]], ['BTC', name === 'bingx' ? 'BTC-USDT' : 'BTCUSDT']]);
  });

  test(`${name}: USDC is money: in the equity, free for what it can open, and the size follows it`, async () => {
    const r = with2(name, HELD[name]!);
    assert(await r.c.readAll());
    // Bybit counts all of a wallet towards one margin; the others keep the two dollars apart.
    assertEquals(usdOf(r), name === 'bybit' ? [1000, 200, 800, undefined] : [1000, 200, 300, 500]);
    const { assetData } = r.state();
    assertEquals(Math.round(assetData['BTC-USDC']!.maxBuy * 45_000), (name === 'bybit' ? 800 : 500) * 5);
    assertEquals(Math.round(assetData.BTC!.maxBuy * 45_000) % (name === 'bybit' ? 800 : 300), 0);
  });

  test(`${name}: a position priced in USDC is shown, and the kill switch closes it in its own market`, async () => {
    const r = with2(name, HELD[name]!);
    await r.c.readAll();
    assertEquals(r.state().positions.map((p) => [p.coin, p.size, p.leverage]), [['BTC-USDC', 0.02, 5]]);
    // Its spot orders, read apart, are not what this is about.
    r.c.spotKnown = true;
    const said = await r.c.flatten(null, DEFAULT_GUARDS);
    // The pretend account never lets go of it: that is said, and nothing else is wrong.
    assertMatch(said!, /^Still open: 0\.02 BTC-USDC long$/);
    const o = r.asked()[0]!.rows[0];
    assertEquals([o.symbol, String(o.side ?? '').toUpperCase(), Number(o.quantity ?? o.qty)], [SYMBOL[name], 'SELL', 0.02]);
  });

  test(`${name}: an order priced in USDC goes to its own market, one in USDT to the other`, async () => {
    const r = with2(name, () => undefined);
    assertEquals(await r.c.place(req({})), null);
    assertEquals(await r.c.place(req({ coin: 'BTC' })), null);
    assertEquals(r.asked().map((s) => s.rows[0].symbol), [SYMBOL[name], name === 'bingx' ? 'BTC-USDT' : 'BTCUSDT']);
  });
}

test('binance: with every asset in one margin, its totals have USDC in them already, and one figure is free for both', async () => {
  const r = with2('binance', (path, q) => (path.endsWith('/accountConfig') ? { dualSidePosition: false, multiAssetsMargin: true } : path.endsWith('/v3/account') ? { ...(HELD.binance!(path, q) as object), totalMarginBalance: '1000', totalInitialMargin: '200', availableBalance: '790' } : HELD.binance!(path, q)));
  await r.c.readAll();
  assertEquals(usdOf(r), [1000, 200, 790, undefined]);
  // Switched on Binance meanwhile.
  r.c.hear({ e: 'ACCOUNT_CONFIG_UPDATE', ai: { j: false } });
  await r.c.readAccount();
  assertEquals(usdOf(r), [1700, 400, 790, 500]);
});

test('bybit: each whole read asks for both dollars, one between for USDC only where there is any', async () => {
  const none = with2('bybit', (path) => (path.endsWith('/wallet-balance') ? [{ totalEquity: '300', totalAvailableBalance: '300', coin: [{ coin: 'USDT', walletBalance: '300' }] }] : undefined));
  await none.c.readAll();
  await none.c.readAccount();
  assertEquals(asks(none, '/v5/position/list', 'settleCoin').filter(Boolean), ['USDC', 'USDT', 'USDT']);
  assertEquals(asks(none, '/v5/order/realtime', 'settleCoin').filter(Boolean), ['USDC', 'USDT']);
  const some = with2('bybit', HELD.bybit!);
  await some.c.readAll();
  await some.c.readAccount();
  assertEquals(asks(some, '/v5/position/list', 'settleCoin').filter(Boolean), ['USDC', 'USDC', 'USDT', 'USDT']);
});

test('bybit: a key let nothing in USDC trades USDT as before; only what is held there is said not to be seen', async () => {
  let refused = true;
  let held = false;
  const r = with2('bybit', (path, q) => (q.settleCoin === 'USDC' && refused ? { no: 10005 } : held ? HELD.bybit!(path, q) : path.endsWith('/wallet-balance') ? [{ totalEquity: '300', totalAvailableBalance: '300', coin: [{ coin: 'USDT', walletBalance: '300' }] }] : undefined));
  assert(await r.c.readAll());
  assertEquals(await r.c.flatten(null, DEFAULT_GUARDS), null);
  held = true;
  assert(await r.c.readAll());
  assertMatch((await r.c.flatten(null, DEFAULT_GUARDS))!, /priced in USDC are not read/);
  // Seen once, it stays through a read that fails.
  refused = false;
  await r.c.readAll();
  assertEquals(r.state().positions.length, 1);
  refused = true;
  await r.c.readAll();
  assertEquals(r.state().positions.map((p) => p.coin), ['BTC-USDC']);
  r.refuse(/order\.create/, 10005);
  assertMatch((await r.c.place(req({})))!, /give it USDC contracts too/);
});

test('bybit: each dollar has a position mode of its own', async () => {
  const r = with2('bybit', (path, q) => (path.endsWith('/position/list') && q.settleCoin === 'USDC' ? [{ symbol: 'BTCPERP', positionIdx: 1, side: 'Buy', size: '0.02', avgPrice: '45000', markPrice: '45000', leverage: '5' }] : HELD.bybit!(path, q)));
  await r.c.readAll();
  await r.c.place(req({}));
  await r.c.place(req({ coin: 'BTC' }));
  assertEquals(r.asked().map((s) => s.rows[0].positionIdx), [1, 0]);
  // Refused for it, only that dollar's is taken for the other.
  r.refuse(/order\.create/, 10001, 'position idx not match position mode', 1);
  assertEquals(await r.c.place(req({})), null);
  await r.c.place(req({ coin: 'BTC' }));
  assertEquals(r.asked().slice(2).map((s) => [s.rows[0].symbol, s.rows[0].positionIdx]), [['BTCPERP', 1], ['BTCPERP', 0], ['BTCUSDT', 0]]);
});

test('bybit: all of one dollar’s orders are cancelled at once, the other’s apart', async () => {
  const r = with2('bybit', () => undefined);
  const row = (symbol: string, i: number) => ({ category: 'linear', symbol, orderId: `${symbol}${i}`, side: 'Buy', orderType: 'Limit', price: '44000', qty: '0.01', cumExecQty: '0', orderStatus: 'New', timeInForce: 'GTC', createdTime: '1', updatedTime: '1' });
  r.c.hear({ topic: 'order', data: ['BTCPERP', 'BTCUSDT'].flatMap((s) => Array.from({ length: 11 }, (_, i) => row(s, i))) });
  await r.c.flatten(null, DEFAULT_GUARDS);
  assertEquals(r.sent.filter((s) => /cancel-all$/.test(s.op)).slice(0, 2).map((s) => s.rows[0].settleCoin), ['USDT', 'USDC']);
});

test('bingx: one request says both dollars; the fills are asked for one at a time, USDC’s where there is any', async () => {
  const r = with2('bingx', HELD.bingx!);
  await r.c.readAll();
  await r.c.readFills();
  for (const path of ['v3/user/balance', 'v2/user/positions', 'v2/trade/openOrders']) assertEquals(new Set(asks(r, `/openApi/swap/${path}`, 'currency')), new Set([undefined]), path);
  assertEquals(new Set(asks(r, '/openApi/swap/v2/trade/fillHistory', 'currency')), new Set(['USDT', 'USDC']));
  const none = with2('bingx', (path) => (path.endsWith('/user/balance') ? [{ asset: 'USDT', equity: '300', availableMargin: '300' }] : path.endsWith('/user/positions') ? [] : undefined));
  await none.c.readAll();
  await none.c.readFills();
  assertEquals([new Set(asks(none, '/openApi/swap/v2/trade/fillHistory', 'currency')), none.state().usdcFree], [new Set(['USDT']), 0]);
});

test('bitunix: what is set on a market names the dollar it is margined in; no USDC wallet is no money, not a fault', async () => {
  const r = with2('bitunix', (path, q) => (q.marginCoin === 'USDC' ? { no: 2 } : HELD.bitunix!(path, q)));
  assert(await r.c.readAll());
  assertEquals(usdOf(r), [300, 0, 300, 0]);
  assertEquals(await r.c.leverage('BTC-USDC', 7, true), null);
  assertEquals(await r.c.leverage('BTC', 7, true), null);
  assertEquals(r.asked().filter((s) => /leverage/.test(s.op)).map((s) => [s.rows[0].symbol, s.rows[0].marginCoin]), [['BTCUSDC', 'USDC'], ['BTCUSDT', 'USDT']]);
});
