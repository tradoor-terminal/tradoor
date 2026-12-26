/// <reference lib="deno.ns" />
/**
 * Upbit and Bithumb through the hubs the chart and the DOM use, with frames as
 * both sent them on 2026-12-26: every one binary, the answer to a ping too.
 */
import { assertEquals } from 'jsr:@std/assert@1';
import { OrderFlowHub } from '../../engine/orderflow-streams.ts';
import { PROTOCOLS } from '../../engine/streams-more.ts';
import { StreamHub, type StreamMsg } from '../../engine/streams.ts';
import * as pack from '../../engine/venue-pack.ts';
import type { Venue } from '../../lib/markets.ts';
import { FLOW as bithumb } from '../bithumb/flow.ts';
import { FLOW as cryptocom } from '../cryptocom/flow.ts';
import { FLOW as hashkey } from '../hashkey/flow.ts';
import type { Protocol } from '../kit.ts';
import { FLOW as kucoin } from '../kucoin/flow.ts';
import { FLOW as mexc } from '../mexc/flow.ts';
import { FLOW as nado } from '../nado/flow.ts';
import { FLOW as poloniex } from '../poloniex/flow.ts';
import { FLOW } from './flow.ts';

// Built apart and fetched by the page: here it is at hand.
Object.assign(PROTOCOLS, pack.PROTOCOLS);

const TRADE = { upbit: '{"ty":"trade","cd":"KRW-BTC","tms":1798263483913,"ttms":1798263483866,"tp":66215000.00000000,"tv":0.00202603,"ab":"BID","st":"SNAPSHOT"}', bithumb: '{"ty":"trade","cd":"KRW-BTC","tp":66196000,"tv":0.0565,"ab":"ASK","ttms":1798263498214,"tms":1798263498277,"st":"SNAPSHOT"}' };
const BOOK = { upbit: '{"ty":"orderbook","cd":"KRW-BTC","tms":1798263488762,"obu":[{"ap":66215000,"bp":66210000,"as":0.06351671,"bs":0.00018},{"ap":66222000,"bp":66196000,"as":0.02265109,"bs":0.0150991}]}', bithumb: '{"ty":"orderbook","cd":"KRW-BTC","obu":[{"ap":66212000,"bp":66196000,"as":0.0400,"bs":0.0000},{"ap":66213000,"bp":66185000,"as":0.0142,"bs":0.0163}]}' };
const READ = {
  upbit: {
    print: { kind: 'print', time: 1798263483866, price: 66215000, qty: 0.00202603, buy: true },
    book: { kind: 'book', reset: true, bids: [[66210000, 0.00018], [66196000, 0.0150991]], asks: [[66215000, 0.06351671], [66222000, 0.02265109]] },
  },
  bithumb: {
    print: { kind: 'print', time: 1798263498214, price: 66196000, qty: 0.0565, buy: false },
    book: { kind: 'book', reset: true, bids: [[66196000, 0], [66185000, 0.0163]], asks: [[66212000, 0.04], [66213000, 0.0142]] },
  },
};

/** Upbit's bars as it streams them: an hour's, and the day so far on its ticker. */
const HOUR = '{"ty":"candle.60m","cd":"KRW-BTC","cdttmu":"2026-12-26T05:00:00","cdttmk":"2026-12-26T14:00:00","op":66300000.00000000,"hp":66327000.00000000,"lp":66081000.00000000,"tp":66198000.00000000,"catv":35.65002580,"catp":2360069972.29423000,"tms":1798263866626,"st":"SNAPSHOT"}';
const TODAY = '{"ty":"ticker","cd":"KRW-BTC","op":67273000,"hp":67659000,"lp":65800000,"tp":66209000,"atv":577.72559785,"ttms":1798263959984,"tms":1798263960000}';
/** A market nobody has traded since yesterday: its last day, with no volume. */
const QUIET = '{"ty":"ticker","cd":"USDT-CRV","op":0.24,"hp":0.24,"lp":0.24,"tp":0.24,"atv":0,"ttms":1794438756120,"tms":1798263960000}';

const later = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

interface Opened {
  readyState: number;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  sent: string[];
}

/** `run` on sockets of our own, and what was asked for over REST meanwhile. */
async function onFakes(run: (open: Opened[]) => Promise<void>): Promise<string[]> {
  const [RealSocket, realFetch] = [globalThis.WebSocket, globalThis.fetch];
  const open: Opened[] = [];
  const fetched: string[] = [];
  globalThis.WebSocket = class implements Opened {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 0;
    sent: string[] = [];
    constructor() {
      open.push(this);
    }
    send(text: string) {
      this.sent.push(text);
    }
    close() {}
  } as unknown as typeof WebSocket;
  globalThis.fetch = (url) => {
    fetched.push(String(url));
    return Promise.resolve(new Response('[]'));
  };
  try {
    await run(open);
  } finally {
    globalThis.WebSocket = RealSocket;
    globalThis.fetch = realFetch;
  }
  return fetched;
}

/** The `i`th socket, once there is one, opened as a browser opens it. */
async function opened(open: Opened[], i: number): Promise<Opened> {
  // The exchange's module is fetched first; after a drop there is a wait.
  for (let n = 0; n < 300 && open.length <= i; n += 1) await later(10);
  open[i]!.readyState = 1;
  open[i]!.onopen?.();
  return open[i]!;
}

type Follow = (listener: { message: (m: StreamMsg) => void; state: () => void }) => () => void;

/** What a subscription heard once its socket brought these frames, what the socket was asked for, and REST. */
async function hear(follow: Follow, frames: string[]): Promise<{ heard: unknown[]; sent: string[]; fetched: string[] }> {
  const heard: unknown[] = [];
  let sent: string[] = [];
  const fetched = await onFakes(async (open) => {
    const off = follow({ message: (m) => void heard.push(m), state: () => {} });
    const ws = await opened(open, 0);
    for (const text of frames) ws.onmessage?.({ data: new Blob([text]) });
    await later(20);
    sent = ws.sent;
    off();
  });
  return { heard, sent, fetched };
}

const chart = (name: string, interval: string): Follow => (l) => new StreamHub().subscribe(`${name}-spot` as Venue, { kind: 'kline', symbol: 'KRW-BTC', interval }, l);

for (const name of ['upbit', 'bithumb'] as const) {
  const frames = [TRADE[name], '{"status":"UP"}', BOOK[name]];
  const { time, price, qty } = READ[name].print;

  Deno.test(`${name}: binary frames reach the tape, the DOM and the chart`, async () => {
    const prints = await hear((l) => new OrderFlowHub().subscribe(`${name}-spot`, 'prints', 'KRW-BTC', l), frames);
    assertEquals(prints.heard, [READ[name].print]);
    assertEquals(prints.sent, ['[{"ticket":"tradoor"},{"type":"trade","codes":["KRW-BTC"],"isOnlyRealtime":true},{"format":"SIMPLE"}]']);
    const book = await hear((l) => new OrderFlowHub().subscribe(`${name}-spot`, 'book', 'KRW-BTC', l), frames);
    assertEquals(book.heard, [READ[name].book]);
    assertEquals((await hear(chart(name, '1h'), frames)).heard, [{ kind: 'trade', time, price, qty, lastTradeId: 1 }]);
  });
}

Deno.test('upbit: a chart takes its bars from the socket, a day from the ticker, and asks nothing over REST', async () => {
  const hour = await hear(chart('upbit', '1h'), [HOUR, TODAY]);
  assertEquals(hour.heard, [{ kind: 'kline', openTime: Date.UTC(2026, 11, 26, 5), open: 66300000, high: 66327000, low: 66081000, close: 66198000, volume: 35.6500258, lastTradeId: 0, closed: false }]);
  assertEquals(hour.sent, ['[{"ticket":"tradoor"},{"type":"trade","codes":["KRW-BTC"],"isOnlyRealtime":true},{"type":"candle.60m","codes":["KRW-BTC"]},{"format":"SIMPLE"}]']);
  const day = await hear(chart('upbit', '1d'), [TRADE.upbit, HOUR, TODAY]);
  assertEquals(day.heard, [{ kind: 'kline', openTime: Date.UTC(2026, 11, 26), open: 67273000, high: 67659000, low: 65800000, close: 66209000, volume: 577.72559785, lastTradeId: 0, closed: false }]);
  assertEquals(day.sent, ['[{"ticket":"tradoor"},{"type":"ticker","codes":["KRW-BTC"]},{"format":"SIMPLE"}]']);
  assertEquals([...hour.fetched, ...day.fetched], []);
  const heard: unknown[] = [];
  pack.PROTOCOLS['upbit-spot']!().read(JSON.parse(QUIET), (_topic, m) => heard.push(m));
  assertEquals(heard, [], 'a day long over is not drawn again without its volume');
});

Deno.test('upbit: every market it follows in one request, whatever is added or dropped', () => {
  for (const [proto, a, b] of [[pack.PROTOCOLS['upbit-spot']!(), 'KRW-BTC|5m', 'KRW-ETH|1d'], [FLOW['upbit-spot']!(), 'trades|KRW-BTC', 'book|KRW-ETH']] as const) {
    assertEquals(proto.frames('subscribe', [a, b]).length, 1);
    const left = JSON.stringify(proto.frames('unsubscribe', [a]));
    assertEquals([left.includes('KRW-BTC'), left.includes('KRW-ETH')], [false, true]);
    assertEquals(proto.frames('unsubscribe', [b]), []);
  }
});

Deno.test('a dropped line is asked for everything again, on every exchange that shares this', async () => {
  // Through the hub, a line cut once it has spoken.
  await onFakes(async (open) => {
    const off = new OrderFlowHub().subscribe('bithumb-spot', 'prints', 'KRW-BTC', { message: () => {}, state: () => {} });
    const first = await opened(open, 0);
    first.onmessage?.({ data: new Blob([TRADE.bithumb]) });
    await later(20);
    first.onclose?.();
    const second = await opened(open, 1);
    assertEquals(second.sent, first.sent);
    assertEquals(second.sent.length, 1);
    off();
  });
  // As the hub asks each: `open`, then everything wanted.
  const flows = { ...FLOW, ...bithumb, ...cryptocom, ...hashkey, ...kucoin, ...mexc, ...nado, ...poloniex };
  const ask = (proto: Protocol, topic: string) => [...(proto.open ?? []), ...proto.frames('subscribe', [topic])];
  for (const [name, make] of Object.entries(flows)) {
    const [tape, bars] = [make(), pack.PROTOCOLS[name]!()];
    for (const [proto, topic] of [[tape, 'trades|1'], [bars, '1|1h']] as const) {
      const first = ask(proto, topic);
      assertEquals(first.length > 0, true, name);
      const strip = (frames: unknown[]) => JSON.stringify(frames).replace(/"id":\d+/g, '');
      assertEquals(strip(ask(proto, topic)), strip(first), name);
    }
  }
});
