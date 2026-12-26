/// <reference lib="deno.ns" />
/**
 * The margin ratio (trade/mmr) from each exchange's own answers: the same position on every one, so the same ratio.
 * 0.02 BTC long at 45,000: worth 900, 4.50 its maintenance, 80 behind it, liquidated at 41,206.03. So 80 / 4.5.
 */
import { assert, assertAlmostEquals, assertEquals } from 'jsr:@std/assert@1';
import type { AccountRef, AccountState } from '../protocol.ts';
import { mmrOf } from '../mmr.ts';
import { rig, type Name, type Rig } from './cex.harness.ts';
import { HlConn } from './hl.ts';
import { LighterConn } from './lighter.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name: `mmr: ${name}`, fn, sanitizeOps: false, sanitizeResources: false });
const RATIO = 80 / 4.5;
const LIQ = (45_000 + (4.5 - 80) / (0.02 - 0.02 * 0.005)).toFixed(4);
const none = () => 0;

/** The account and the position as each lists them; `cross` or alone, with 80 behind it either way. */
const SAID: Record<Name, (path: string, cross: boolean) => unknown> = {
  binance: (path, cross) =>
    path.endsWith('/v3/account') ? { totalMarginBalance: '80', totalInitialMargin: '45', availableBalance: '35', assets: [] }
    : path.endsWith('/positionRisk') ? [{ symbol: 'BTCUSDT', positionSide: 'BOTH', positionAmt: '0.02', entryPrice: '45000', markPrice: '45000', notional: '900', unRealizedProfit: '0', positionInitialMargin: '45', maintMargin: '4.5', isolatedMargin: cross ? '0' : '80', liquidationPrice: LIQ }]
    : undefined,
  bybit: (path) =>
    path.endsWith('/wallet-balance') ? { list: [{ totalEquity: '400', totalMarginBalance: '80', totalInitialMargin: '45', totalAvailableBalance: '35', coin: [{ coin: 'USDT', walletBalance: '80', usdValue: '80' }] }] }
    : path.endsWith('/position/list') ? { list: [{ symbol: 'BTCUSDT', positionIdx: 0, side: 'Buy', size: '0.02', avgPrice: '45000', markPrice: '45000', positionValue: '900', positionIM: '45', positionMM: '4.5', leverage: '20', unrealisedPnl: '0', liqPrice: LIQ }] }
    : undefined,
  okx: (path, cross) =>
    path.endsWith('account/balance') ? [{ totalEq: '80', imr: '45', availEq: '35', details: [{ ccy: 'USDT', eq: '80', cashBal: '80', availBal: '35', eqUsd: '80' }] }]
    : path.endsWith('account/positions') ? [{ instId: 'BTC-USDT-SWAP', posId: 'p1', posSide: 'net', mgnMode: cross ? 'cross' : 'isolated', pos: '2', avgPx: '45000', markPx: '45000', notionalUsd: '900', upl: '0', imr: '45', margin: cross ? '' : '80', mmr: '4.2', mgnRatio: String(RATIO), lever: '20', liqPx: LIQ, fundingFee: '0' }]
    : undefined,
  bingx: (path, cross) =>
    path.endsWith('/user/balance') ? [{ asset: 'USDT', equity: '80', availableMargin: '35', usedMargin: '45', frozenMargin: '0' }]
    : path.endsWith('/user/positions') ? [{ symbol: 'BTC-USDT', positionSide: 'BOTH', positionAmt: '0.02', isolated: !cross, avgPrice: '45000', unrealizedProfit: '0', positionValue: '900', leverage: 20, initialMargin: '45', margin: cross ? '45' : '80', riskRate: String(1 / RATIO), liquidationPrice: LIQ }]
    : undefined,
  bitunix: (path, cross) =>
    path.endsWith('/futures/account') ? { marginCoin: 'USDT', available: '35', frozen: '0', margin: '45', positionMode: 'ONE_WAY', crossUnrealizedPNL: '0', isolationUnrealizedPNL: '0', transfer: '35', bonus: '0' }
    : path.endsWith('/get_pending_positions') ? [{ positionId: 'p9', symbol: 'BTCUSDT', side: 'LONG', qty: '0.02', leverage: '20', marginMode: cross ? 'CROSS' : 'ISOLATION', margin: cross ? '45' : '80', unrealizedPNL: '0', funding: '0', avgOpenPrice: '45000', liqPrice: LIQ }]
    : undefined,
};

/** The exchange's pretend account, answering its reads with that position. */
function holding(name: Name, cross: boolean): Rig {
  const r = rig(name);
  const signed = r.hub.reach.signed;
  r.hub.reach.signed = async (...a: any[]) => {
    const said = await signed(...a);
    const x = a[2].method === 'GET' ? SAID[name](a[2].path, cross) : undefined;
    if (x === undefined) return said;
    return { json: name === 'binance' ? x : name === 'bybit' ? { retCode: 0, retMsg: 'OK', result: x } : { code: name === 'okx' ? '0' : 0, msg: '', data: x }, status: 200, refused: null };
  };
  r.hub.reach.get = async (url: string) => new Response(JSON.stringify(/get_position_tiers\?symbol=BTCUSDT$/.test(url) ? { code: 0, data: [{ startValue: '0', endValue: '800', maintenanceMarginRate: '0.003' }, { startValue: '800', endValue: '40000', maintenanceMarginRate: '0.005' }] } : { code: 0, data: [] }));
  return r;
}
const ratio = (s: AccountState) => mmrOf(s.positions[0]!, s, none);

for (const name of ['binance', 'bybit', 'okx', 'bingx', 'bitunix'] as const) {
  for (const cross of [true, false]) {
    test(`${name}: ${cross ? 'cross' : 'isolated'}, from what it lists`, async () => {
      const r = holding(name, cross);
      // Bybit's margin is one or the other for the whole account.
      if (name === 'bybit') r.c.isolated = !cross;
      await r.c.readAccount();
      // Bitunix's rates are its market's, read the first time one is held.
      if (name === 'bitunix') await new Promise((ok) => setTimeout(ok, 20)), await r.c.readAccount();
      const [p] = r.state().positions;
      assertEquals([p!.coin, p!.size, p!.cross], ['BTC', 0.02, cross]);
      const m = ratio(r.state());
      assertAlmostEquals(m!.at, RATIO, 0.001);
      assert(m!.sure);
    });
  }

  test(`${name}: a push that does not say the maintenance leaves the last one there`, async () => {
    const r = holding(name, true);
    await r.c.readAccount();
    if (name === 'bitunix') await new Promise((ok) => setTimeout(ok, 20)), await r.c.readAccount();
    const { maint } = r.state().positions[0]!;
    assert(maint! > 0);
    r.position(0.03);
    assertEquals([r.state().positions[0]!.size, r.state().positions[0]!.maint], [0.03, maint]);
  });
}

test('hyperliquid: half the initial margin at the most leverage', () => {
  const c = new HlConn({ id: 'h', venue: 'hyperliquid', network: 'mainnet', owner: '0xabc', label: 'H', mode: 'trade' } as unknown as AccountRef, { assets: new Map() } as never) as any;
  c.changed = () => {};
  const position = (type: string) => ({ position: { coin: 'BTC', szi: '0.02', entryPx: '45000', positionValue: '900', unrealizedPnl: '0', returnOnEquity: '0', liquidationPx: LIQ, leverage: { type, value: 20 }, maxLeverage: 100, marginUsed: '45', cumFunding: { sinceOpen: '0' } } });
  for (const type of ['cross', 'isolated']) {
    c.readClearinghouse({ marginSummary: { accountValue: '80', totalMarginUsed: '45', totalNtlPos: '900' }, withdrawable: '35', assetPositions: [position(type)] });
    const m = ratio(c.state);
    assertAlmostEquals(m!.at, RATIO, 0.001);
    assert(m!.sure);
  }
});

test('lighter: its market’s maintenance margin', () => {
  const c = new LighterConn({ id: 'l', venue: 'lighter', network: 'mainnet', owner: '0xabc', label: 'L', mode: 'trade', accountIndex: 7 } as unknown as AccountRef, { books: {}, byCoin: new Map([['BTC', { id: 1, coin: 'BTC', maint: 0.005 }]]), byId: new Map() } as never) as any;
  c.changed = () => {};
  c.readAll({ positions: { 1: { symbol: 'BTC', position: '0.02', sign: 1, avg_entry_price: '45000', position_value: '900', unrealized_pnl: '0', liquidation_price: LIQ, initial_margin_fraction: '5.00', margin_mode: 0, allocated_margin: '0', total_funding_paid_out: '0' } } }, true);
  const m = ratio(c.state);
  assertAlmostEquals(m!.at, RATIO, 0.001);
  assert(m!.sure);
});
