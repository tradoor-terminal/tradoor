/** Bybit on the order core: where it is, its sockets, its signature, and what may be signed. How it words things is in `crates/order/src/exchanges/bybit`. */
import { PARTNER } from '../partner';
import { num } from '../venues/common';
import { HOSTS, login, ping, signedHeaders } from '../venues/bybit-api';
import { Feed, Line, loggedIn } from '../venues/reach';
import type { Exchange } from './hub';

/** News of a topic goes to the core as it came; an answer to a ping, a login or a subscription is read here. */
const news = (to: (raw: string) => void) => (raw: string) => raw.includes('"topic"') && (to(raw), true);

export const BYBIT: Exchange = {
  venue: 'bybit',
  host: (network) => HOSTS[network].rest,
  may: {
    get: ['/v5/account/info', '/v5/account/transaction-log', '/v5/account/wallet-balance', '/v5/execution/list', '/v5/order/history', '/v5/order/realtime', '/v5/position/list', '/v5/user/query-api'],
    post: ['/v5/order/amend', '/v5/order/cancel', '/v5/order/cancel-all', '/v5/order/cancel-batch', '/v5/order/create', '/v5/order/create-batch', '/v5/position/add-margin', '/v5/position/set-leverage', '/v5/position/trading-stop'],
    ask: ['order.amend', 'order.cancel', 'order.cancel-batch', 'order.create', 'order.create-batch'],
  },
  // Any answer of Bybit's has the time on it.
  clock: ({ reach, host }) => reach.clock(`${host}/v5/market/tickers?category=linear&symbol=BTCUSDT`, (a) => num(a.time)),

  feeds(hub) {
    const { ws } = HOSTS[hub.network];
    const feed = (i: number, kind: 'linear' | 'spot', relay: string) => ({
      open: () => hub.reach.stream(`${ws}/v5/public/${kind}`, relay),
      ping,
      // Ten topics a request: what Bybit takes for spot.
      ask: (on: boolean, args: string[]) => ({ op: on ? 'subscribe' : 'unsubscribe', args }),
      most: 10,
      take: news((raw) => hub.core.feed(i, raw)),
      hear: () => {},
    });
    const gone = (line: number) => hub.core.tell({ do: 'feedGone', line });
    return [
      new Feed({ ...feed(0, 'linear', 'bybit-perp'), always: true, link: (l) => (l === 'closed' && gone(0), hub.setLink(l)), rtt: hub.sayRtt }),
      new Feed({ ...feed(1, 'spot', 'bybit-spot'), link: (l) => l === 'closed' && gone(1) }),
    ];
  },

  lines(conn) {
    const { hub } = conn;
    const open = async (path: string, line: string) => {
      const ws = await hub.reach.socket(`${HOSTS[hub.network].ws}${path}`, { env: hub.env, line }, !!conn.ref.bound);
      try {
        return await loggedIn(ws, 'Bybit', await login(await conn.creds(true), hub.reach.now()), (m) => (m.op !== 'auth' ? undefined : (m.success ?? m.retCode === 0) ? null : hub.core.look({ of: 'words', code: m.retCode, text: m.retMsg ?? m.ret_msg ?? '' })));
      } catch (e) {
        ws.close();
        throw e;
      }
    };
    const [orders, user] = [conn.line(0), conn.line(1)];
    return [
      new Line({ name: 'Bybit', open: () => open('/v5/trade', 'orders'), ping, id: (m) => m.reqId || undefined, hear: () => {}, link: orders.link, up: orders.up, down: orders.down }),
      new Line({ name: 'Bybit', open: () => open('/v5/private', ''), ping, id: () => undefined, take: news(user.hear), hear: () => {}, link: user.link, up: user.up, down: user.down }),
    ];
  },

  sign: async (c, now, { method, query, body }) => ({ headers: await signedHeaders(c, now, query || body), ...(PARTNER.bybit && method === 'POST' ? { partner: { 'X-Referer': PARTNER.bybit } } : {}) }),

  frame: (id, op, params, now) => `{"reqId":${JSON.stringify(id)},"header":${JSON.stringify({ 'X-BAPI-TIMESTAMP': String(now), 'X-BAPI-RECV-WINDOW': '5000', ...(PARTNER.bybit ? { Referer: PARTNER.bybit } : {}) })},"op":${JSON.stringify(op)},"args":[${params}]}`,
};
