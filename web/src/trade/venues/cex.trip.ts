/** An account of `cex.ts` on a pretend exchange (`cex.world.ts`), read once and followed: what the random tests set out from. */
import type { AccountRef } from '../protocol.ts';
import { unanswered } from './common.ts';
import { onCore } from '../core/checks.ts';
import { venue, type Name } from './cex.harness.ts';
import { BitgetConn, BitgetHub } from './bitget.ts';
import { DIALECTS } from './cex.dialects.ts';
import { GateConn, GateHub } from './gate.ts';
import { Bitget, Gate, Q } from './own.dialects.ts';
import { Clock, Exchange, Luck, Net, put, q8, SIDES, type Nature, type Side } from './cex.world.ts';

/** Those of `cex.ts`, and the two with a connection of their own. */
export type Any = Name | 'bitget' | 'gate';

/** What is each exchange's own. */
export const OWN: Record<Any, Partial<Nature>> = {
  bitget: { lag: 600 },
  gate: { lag: 600 },
  // Nothing says which of the two it does.
  binance: { stays: true },
  bybit: { keepsId: true },
  okx: {},
  bingx: { keepsId: true },
  bitunix: { lag: 1500 },
};
export const CALM: Nature = { hedge: false, tidy: true, stays: false, keepsId: false, lag: 0, latency: [5, 40], refuse: 0, lose: 0, miss: 0, hang: 0, thin: 0.25 };
/** A line that loses requests and answers, and takes up to a second each way. */
export const ROUGH: Partial<Nature> = { latency: [10, 900], lose: 0.04, miss: 0.04, hang: 0.01, thin: 0.5, refuse: 0.03 };

/** Those with a coin's perpetual in USDC beside the one in USDT. */
export const IN_USDC: Any[] = ['binance', 'bybit', 'bingx', 'bitunix', 'bitget'];

/** Bitget's or Gate's hub with its markets listed, nothing opened, and an account on it. */
function own(name: 'bitget' | 'gate', env: any): { hub: any; conn: () => any } {
  const hub: any = name === 'bitget' ? new BitgetHub('mainnet', env) : new GateHub('mainnet', env);
  const both = { pxDecimals: 1, tick: 0.1, maxLeverage: 100 };
  const [perp, spot] = [{ ...both, coin: 'BTC', szDecimals: name === 'gate' ? 4 : 3, minUsd: 5, step: 0.001, minQty: 0.001, symbol: 'BTCUSDT', contract: 'BTC_USDT', q: Q, minContracts: 1 }, { ...both, coin: 'BTC/USDT', szDecimals: 5, minUsd: 1, step: 0.00001, minQty: 0.00001, symbol: 'BTCUSDT', pair: 'BTC_USDT' }];
  hub.byCoin.set('BTC', perp);
  const usdc = { ...perp, coin: 'BTC-USDC', symbol: 'BTCPERP' };
  if (name === 'bitget') hub.bySymbol.set('BTCUSDT', perp).set('BTCPERP', usdc), hub.byCoin.set('BTC-USDC', usdc), hub.markets.set('BTC-USDC', usdc), (hub.usdc = 'there'), hub.byCoin.set('BTC/USDT', spot), hub.spotBySymbol.set('BTCUSDT', spot);
  else hub.byContract.set('BTC_USDT', perp), hub.spot.byCoin.set('BTC/USDT', spot), hub.spot.byPair.set('BTC_USDT', spot);
  hub.markets.set('BTC', perp).set('BTC/USDT', spot);
  const ref = { id: 'acct', venue: name, network: 'mainnet', owner: 'key', label: `${name} 1`, mode: 'trade', agent: 'key', validUntil: 0, created: 0 } as AccountRef;
  return { hub, conn: () => (name === 'bitget' ? new BitgetConn(ref, hub) : new GateConn(ref, hub)) };
}

export interface Trip {
  c: any;
  hub: any;
  /** The perpetual traded. */
  coin: string;
  x: Exchange;
  net: Net;
  clock: Clock;
  problems: string[];
  notes: string[];
  until: <T>(p: Promise<T>) => Promise<T>;
  price: (to: number) => void;
  /** The network lets the exchange through again: every line goes back to it by itself, and those that did not in twenty minutes. */
  home: () => Promise<string[]>;
}

/** An account on a pretend exchange, its lines up and read once. */
export async function open(name: Any, seed: number, nature: Nature): Promise<Trip & { close: () => void }> {
  const clock = new Clock();
  const x = new Exchange(clock, nature, new Luck(seed));
  const net = new Net(clock, x);
  net.dialect = new { ...DIALECTS, bitget: Bitget, gate: Gate }[name](x, net);
  const undo = put(clock, net);
  const problems: string[] = [];
  /** What the exchange undid after taking it, as the person is told. */
  const notes: string[] = [];
  const env = {
    say: (m: any) => (m.t === 'state' ? watch(m.state) : /error|unread/.test(m.t) && net.wrote.push(`${clock.now} told: ${m.message ?? m.why}`)),
    secret: async () => new TextEncoder().encode('{"k":"key","s":"secret","p":"pass"}'),
    activity: (_: string, what: string) => (state: string, detail: string, late?: boolean) => {
      net.wrote.push(`${clock.now} noted: ${what}: ${state} ${detail}${late ? ', late' : ''}`);
      if (late) notes.push(`${what}: ${detail}`);
    },
    auth: () => ({}),
  };
  const older = name === 'bitget' || name === 'gate';
  const { hub, conn } = older ? own(name, env) : venue(name, env, IN_USDC.includes(name));
  const coin = nature.usdc ? 'BTC-USDC' : 'BTC';
  const c = conn();

  // What is shown never goes back: an order gone stays gone, a position's sizes come in the order they were.
  const gone = new Map<number, string>();
  const risen = new Map<number, { at: number; as: string; what: string }>();
  // How long a list that was late on its way may be believed before another puts it right.
  // Gate's positions come by its list alone, read again while that is behind what it pushed.
  const soon = nature.lose ? 5_000 : nature.latency[1] + (name === 'gate' ? nature.lag + 1_000 : 0);
  const words = (o: any) => `${o.kind} ${o.trigger ?? o.price}`;
  let shown = new Map<number, string>();
  const at: Record<Side, number> = { long: 0, short: 0 };
  const watch = (st: any) => {
    const now = new Map<number, string>(st.orders.map((o: any) => [o.oid, words(o)]));
    for (const [id, what] of shown) if (!now.has(id)) gone.set(id, what), risen.delete(id);
    const held = (o: any) => [...x.algos.values()].some((a) => (a.tp ?? a.sl)!.trigger === o.trigger || a.sl?.trigger === o.trigger) || [...x.orders.values()].some((y) => o.trigger === null && y.price === o.price);
    for (const o of st.orders) if (gone.get(o.oid) === words(o) && !held(o)) risen.has(o.oid) || risen.set(o.oid, { at: clock.now, as: words(o), what: `${time()}: an order gone came back: ${words(o)}` });
    for (const [id, r] of risen) if (now.get(id) !== r.as) risen.delete(id);
    else if (clock.now - r.at > soon) problems.push(r.what), risen.delete(id), gone.delete(id);
    shown = now;
    for (const side of SIDES) {
      const size = q8(Math.abs(st.positions.find((p: any) => p.size > 0 === (side === 'long'))?.size ?? 0));
      const was = x.sizes[side];
      const i = was.findIndex((v, k) => k >= at[side] && v === size);
      if (i >= 0) {
        // A list may be ahead of a push still on its way: that push is of before, and the next puts it right.
        if (back[side] && clock.now - back[side]!.at > soon) problems.push(back[side]!.what);
        back[side] = null;
        at[side] = i;
      } else back[side] ??= { at: clock.now, what: `${time()}: the ${side} went back to ${size}, after ${was[at[side]]}` };
    }
  };
  const back: Record<Side, { at: number; what: string } | null> = { long: null, short: null };
  const time = () => `${((clock.now - 1_766_534_400_000) / 1000).toFixed(2)} s`;

  const quote = () => {
    if (older) {
      for (const k of [coin, 'BTC/USDT']) hub.books[k] = { bid: x.bid, ask: x.ask };
      hub.marks[coin] = x.mark;
      return c.priced();
    }
    for (const [k, by] of [[coin, hub.bySymbol], ['BTC/USDT', hub.spotBySymbol]] as const) {
      const m = hub.byCoin.get(k);
      if (m && by.size) hub.quote(m, x.bid, x.ask);
      if (m && k === coin) hub.mark(m, x.mark);
    }
  };
  const price = (to: number) => {
    x.move(to);
    clock.set(quote, net.delay());
  };
  const until = async <T>(p: Promise<T>): Promise<T> => {
    let over: { v: T } | { e: unknown } | null = null;
    p.then((v) => (over = { v }), (e) => (over = { e }));
    for (let i = 0; i < 4800 && !over; i++) await clock.advance(25);
    if (!over) throw new Error('never answered in two minutes');
    if ('e' in over) throw (over as { e: unknown }).e;
    return (over as { v: T }).v;
  };
  // Off tradoor's relay as a started hub does it.
  const route = hub.reach?.route ?? hub.route;
  if (nature.block) Object.assign(route, { blocked: false, tries: 0, backAt: -Infinity, triedAt: -Infinity });
  const leave = nature.block ? route.start() : () => {};
  if (nature.block) hub.setClock?.().catch(() => {});
  const home = async () => {
    net.blockedUntil = 0;
    const round = () => [...net.socks].filter((s) => s.round && s.readyState === 1).map((s) => s.url);
    for (let i = 0; i < 40 && (round().length || route.blocked); i++) await clock.advance(30_000);
    return [...round(), ...(route.blocked ? ['the route itself'] : [])];
  };
  hub.followed = new Set([coin, 'BTC/USDT']);
  hub.add(c);
  quote();
  const loaded = () => (name === 'bitget' ? c.ws && c.spotKnown && c.usdcKnown : name === 'gate' ? c.ws && c.spot.known && c.spot.up : c.loaded);
  for (let i = 0; i < 1800 && !loaded(); i++) await clock.advance(50);
  if (!loaded()) throw new Error(`${name} never read the account`);
  await clock.advance(1500);

  // Each order's own answer against what became of it: taken when it said so, not there when it said no.
  const send = c.send?.bind(c);
  if (older) {
    const place = c.childPlace.bind(c);
    c.childPlace = async (list: any[], what: string | null) => {
      const no: string | null = await place(list, what);
      for (const a of list) {
        const there = x.all.some((o) => o.cid === a.id);
        if (no === null && !there) problems.push(`${time()}: said to be taken, and the exchange never had it: ${a.buy ? 'buy' : 'sell'} ${a.size} @${a.price}`);
        if (no !== null && !unanswered(no) && there && list.length === 1) problems.push(`${time()}: refused ("${no}"), and the exchange has it: ${a.buy ? 'buy' : 'sell'} ${a.size} @${a.price}`);
      }
      return no;
    };
  } else {
    const told = (id: string, no: string | null, what: string) => {
      const there = x.all.find((o) => o.cid === id);
      const taken = no === null || /^The entry filled/.test(no);
      if (taken && !there) problems.push(`${time()}: said to be taken, and the exchange never had it: ${what}`);
      if (!taken && !unanswered(no!) && there && there.why !== 'cross') problems.push(`${time()}: refused ("${no}"), and the exchange has it: ${what}`);
    };
    if (onCore(name)) hub.onSent = (id: string, no: string | null) => told(id, no, id);
    else c.send = async (asks: any[]) => {
      const no: (string | null)[] = await send(asks);
      asks.forEach((a, i) => told(a.id, no[i]!, `${a.buy ? 'buy' : 'sell'} ${a.size} @${a.price}`));
      return no;
    };
  }
  return { c, hub, coin, x, net, clock, problems, notes, until, price, home, close: () => (c.unsubscribe(), leave(), nature.block && route.back(), undo()) };
}
