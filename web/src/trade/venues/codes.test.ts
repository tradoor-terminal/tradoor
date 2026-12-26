// With a code of tradoor's set for an exchange, every order that goes out there carries it: futures and spot each their own.
import { assert, assertEquals } from 'jsr:@std/assert';
import { PARTNER } from '../partner.ts';
import { DEFAULT_GUARDS, type OrderRequest } from '../protocol.ts';
import { rig, type Rig } from './cex.harness.ts';
import { Reach } from './reach.ts';

const req = (o: Partial<OrderRequest>): OrderRequest => ({ coin: 'BTC', buy: true, size: 0.01, kind: 'limit', price: 44_000, guards: DEFAULT_GUARDS, ...o });
const spot = { coin: 'BTC/USDT' };
const resting = (r: Rig, o: { spot?: boolean }) => r.order({ id: '1', cid: 'tdmine0001', buy: true, price: 44_000, size: 0.01, state: 'open', tif: 'Gtc', ...o });
const moved = async (r: Rig, o: { spot?: boolean }) => {
  r.own(1, 5000);
  resting(r, o);
  await new Promise((done) => setTimeout(done, 5));
  return r.c.move(r.state().orders[0]!, 44_100);
};
/** Each way an order is made, on futures and on spot. */
const PERP: ((r: Rig) => Promise<unknown>)[] = [
  (r) => r.c.place(req({})),
  (r) => r.c.place(req({ kind: 'market', price: undefined })),
  (r) => r.c.place(req({ kind: 'stop', trigger: 46_000, price: undefined })),
  (r) => (r.position(0.02), r.c.exits('BTC', 46_500, null)),
  (r) => (r.position(0.02), r.c.exits('BTC', 46_500, null, 0.5)),
  (r) => (r.position(0.02), r.c.flatten('BTC', DEFAULT_GUARDS)),
  (r) => r.c.childPlace([0, 1].map(() => ({ id: r.c.childId('BTC'), coin: 'BTC', buy: true, size: 0.01, price: 44_000, tif: 'Gtc', reduceOnly: false })), null),
];
const SPOT: ((r: Rig) => Promise<unknown>)[] = [
  (r) => (r.own(1, 5000), r.c.place(req(spot))),
  (r) => (r.own(1, 5000), r.c.childPlace([{ id: r.c.childId('BTC/USDT'), coin: 'BTC/USDT', buy: true, size: 0.01, price: 44_000, tif: 'Gtc', reduceOnly: false }], null)),
];

const test = (name: string, codes: Record<string, string>, run: () => Promise<void>) =>
  Deno.test({
    name,
    fn: async () => {
      const was = { ...PARTNER };
      Object.assign(PARTNER, codes);
      try {
        await run();
      } finally {
        Object.assign(PARTNER, was);
      }
    },
    sanitizeOps: false,
    sanitizeResources: false,
  });

test('Binance: in the order’s own id, 36 characters at most', { binance: 'FUTCODE12', binanceSpot: 'SPTCODE12' }, async () => {
  for (const [ways, code] of [[PERP, 'x-FUTCODE12'], [[...SPOT, (r: Rig) => moved(r, { spot: true })], 'x-SPTCODE12']] as const)
    for (const [i, way] of ways.entries()) {
      const r = rig('binance');
      await way(r);
      const ids = r.asked().flatMap((s) => s.rows.map((o) => o.newClientOrderId ?? o.clientAlgoId ?? ''));
      assert(ids.length > 0 && ids.every((id) => id.startsWith(code) && id.length <= 36), `${code} ${i}: ${ids}`);
    }
});

test('OKX: the order’s tag', { okx: 'CODE12' }, async () => {
  for (const [i, way] of [...PERP, ...SPOT].entries()) {
    const r = rig('okx');
    await way(r);
    const tags = r.asked().flatMap((s) => s.rows.map((o) => o.tag));
    assert(tags.length > 0 && tags.every((t) => t === 'CODE12'), `${i}: ${tags}`);
  }
});

test('Bybit: `Referer` in an order’s own header over its socket, `X-Referer` over REST, and left to tradoor’s server where that carries it', {}, async () => {
  assertEquals(PARTNER.bybit, 'Mm001358');
  const real = globalThis.fetch;
  const each = Array.from({ length: 10 }, () => ({ code: 0, msg: 'OK' }));
  try {
    for (const way of ['socket', 'rest', 'relay']) {
      let orders = 0;
      for (const [i, make] of [...PERP, ...SPOT].entries()) {
        const r = rig('bybit');
        r.hub.reach.signed = Reach.prototype.signed;
        if (way === 'relay') r.hub.reach.route.fail();
        const line = r.c.orders;
        const heads: any[] = [];
        r.c.orders = { ...line, soon: async () => way === 'socket', ask: (id: string, m: any) => (heads.push(m.header), line.ask(id, m)) };
        const sent: { url: string; method: string; headers: Record<string, string>; body: any }[] = [];
        globalThis.fetch = (async (url: string, init: any) => {
          sent.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
          return new Response(JSON.stringify({ retCode: 0, retMsg: 'OK', result: { list: [] }, retExtInfo: { list: each } }));
        }) as typeof fetch;
        await make(r);
        for (const h of heads) assertEquals([h.Referer, Object.keys(h)], ['Mm001358', ['X-BAPI-TIMESTAMP', 'X-BAPI-RECV-WINDOW', 'Referer']], `${way} ${i}`);
        const posts = sent.filter((s) => (way === 'relay' ? s.body?.method : s.method) === 'POST');
        for (const s of posts) {
          if (way === 'relay') assertEquals([s.url, Object.keys(s.body.headers).filter((k) => /referer/i.test(k)), 'partner' in s.body], ['/api/trade/bybit', [], false], `${way} ${i}`);
          else assertEquals([new URL(s.url).host, s.headers['X-Referer']], ['api.bybit.com', 'Mm001358'], `${way} ${i}`);
        }
        for (const s of sent.filter((s) => s.method === 'GET')) assertEquals(s.headers['X-Referer'], undefined, 'a reading carries none');
        assert(heads.length + posts.length > 0, `${way} ${i}: nothing was sent`);
        if (way !== 'socket') assertEquals(heads.length, 0);
        orders += heads.length + posts.length;
      }
      assert(orders >= PERP.length + SPOT.length);
    }
  } finally {
    globalThis.fetch = real;
  }
});
