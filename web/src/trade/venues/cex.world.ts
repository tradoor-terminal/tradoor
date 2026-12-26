/**
 * A pretend exchange and the line to it, for the stress runs (`cex.stress.test.ts`).
 *
 * The connections run whole as they are in the browser; only what is under
 * them is made up: the clock, `fetch`, `WebSocket` and the signing. So a
 * request takes its time each way, an answer may never come, a socket may
 * close with messages on it, and a run of a minute takes a moment.
 *
 * `Exchange` keeps one account in one market and its spot pair: positions,
 * resting orders, stops and TP / SL, filled as the price moves, whole or in
 * part. How each exchange words that is in `cex.dialects.ts`.
 */
import { wake } from '../../engine/reach.ts';
/** A seeded random: the same run every time, and its seed said when one fails. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Everything that waits for nothing done: promises' own turns, however many. */
const { setImmediate } = globalThis as unknown as { setImmediate: (run: () => void) => void };
const quiet = () => new Promise<void>((r) => setImmediate(r));

/**
 * Chance apart for each thing it is drawn for (`of`), so that of two requests in one moment each fares the same
 * whichever came first: two versions of tradoor can be held against each other.
 */
export class Luck {
  of = '';
  private each = new Map<string, () => number>();
  constructor(private seed: number) {}
  from(of: string): () => number {
    let r = this.each.get(of);
    if (!r) this.each.set(of, (r = rng([...of].reduce((h, c) => Math.imul(h ^ c.charCodeAt(0), 16_777_619), this.seed ^ 0x811c9dc5))));
    return r;
  }
  draw = (): number => this.from(this.of)();
  /** A request read, and all that comes of it at once, with chance of its own. */
  during<T>(of: string, what: () => T): T {
    this.of = of;
    try {
      return what();
    } finally {
      this.of = '';
    }
  }
}

/** Time that goes only when told to. */
export class Clock {
  now = 1_766_534_400_000;
  private n = 0;
  private timers = new Map<number, { at: number; run: () => void; every: number }>();

  // In whole milliseconds, as a browser's clock and timers go.
  set = (run: () => void, ms = 0, every = 0): number => {
    this.timers.set(++this.n, { at: this.now + Math.max(0, Math.round(ms || 0)), run, every });
    return this.n;
  };
  clear = (id: number): void => void this.timers.delete(id);

  /** So many ms on, everything due in them run in its order. */
  async advance(ms: number): Promise<void> {
    const end = this.now + Math.round(ms);
    for (;;) {
      await quiet();
      let next: [number, { at: number; run: () => void; every: number }] | null = null;
      for (const t of this.timers) if (t[1].at <= end && (!next || t[1].at < next[1].at)) next = t;
      if (!next) break;
      const [id, t] = next;
      this.now = Math.max(this.now, t.at);
      if (t.every) t.at = this.now + Math.max(1, t.every);
      else this.timers.delete(id);
      t.run();
    }
    this.now = end;
  }
}

export type Side = 'long' | 'short';
export type Tif = 'Gtc' | 'Alo' | 'Ioc';
/** Why the exchange says no; each words it its own way. */
export type Why = 'chance' | 'gone' | 'reduce' | 'past' | 'taken' | 'cross' | 'mode' | 'poor' | 'state' | 'position';

export interface Ord {
  id: string;
  cid: string;
  spot: boolean;
  buy: boolean;
  /** The side of the position it is for: opens, or with `reduce` closes. */
  side: Side;
  reduce: boolean;
  price: number;
  size: number;
  /** As it was asked for. */
  first: number;
  filled: number;
  tif: Tif;
  tp: number;
  sl: number;
  at: number;
  upd: number;
  state: 'open' | 'filled' | 'canceled';
  /** Why it ended, where the exchange ended it. */
  why: '' | 'cross' | 'ioc' | 'reduce' | 'moved' | 'user';
  /** Moved to a size counted as what is left, with this much filled meanwhile that the asker had not heard of. */
  unheard?: number;
  /** The first of the orders it took the place of: together they may fill no more than that one was for. */
  root: Ord | null;
  /** The stop it came from, once that fired. */
  from?: { a: Algo; which: 'tp' | 'sl' };
}

export interface Leg {
  trigger: number;
  /** Its limit once it fires; 0: at the market. */
  price: number;
  /** 0: all of the position. */
  size: number;
}
/** A stop or a TP / SL: one leg, or both where the exchange keeps the two as one order. */
export interface Algo {
  id: string;
  cid: string;
  side: Side;
  buy: boolean;
  /** It closes; else it is an entry's stop. */
  reduce: boolean;
  tp: Leg | null;
  sl: Leg | null;
  at: number;
  /** It goes with its position, whatever its size. */
  tied?: boolean;
}
export const isWhole = (a: Algo): boolean => (a.tp ?? a.sl)!.size === 0;

export interface Fill {
  id: string;
  order: Ord;
  qty: number;
  price: number;
  at: number;
  maker: boolean;
  pnl: number;
}
export interface Pos {
  size: number;
  avg: number;
  id: string;
}
/** The account as it stood: what a list answers with. */
export interface View {
  at: number;
  pos: Record<Side, Pos>;
  orders: Ord[];
  algos: Algo[];
  fills: Fill[];
  owned: { BTC: number; USDT: number };
}

export const r1 = (v: number): number => Math.round(v * 10) / 10;
export const q8 = (v: number): number => Math.round(v * 1e8) / 1e8;
export const SIDES: Side[] = ['long', 'short'];

/** How its account and its line behave in one run. */
export interface Nature {
  hedge: boolean;
  /** Of an exchange that does it one way or the other: sized TP / SL and resting closes go with their position. */
  tidy: boolean;
  /** A whole position's TP / SL stays when the position is closed by something else. */
  stays: boolean;
  /** A stop that fires goes on as an order of the same id; else as a new one. */
  keepsId: boolean;
  /** How long its lists are behind what it pushes, at most, ms. */
  lag: number;
  /** One way, ms, from and to. */
  latency: [number, number];
  /** Shares of requests: refused, taken with the answer lost, never got there, taken and never answered. */
  refuse: number;
  lose: number;
  miss: number;
  hang: number;
  /** The chance an order fills in part. */
  thin: number;
  /** The perpetual traded is the coin's one priced in USDC, not USDT. */
  usdc?: boolean;
  /** How often, at a step, the phone comes onto a network that blocks the exchange, for a while. */
  block?: number;
}

/** What an exchange's wording says of the account as it changes. */
export interface Teller {
  order(o: Ord, f?: Fill): void;
  position(side: Side): void;
  algo(a: Algo, how: 'on' | 'off' | 'fired', leg?: 'tp' | 'sl'): void;
  wallet(): void;
}

export class Exchange {
  mark = 45_000;
  pos: Record<Side, Pos> = { long: { size: 0, avg: 0, id: '' }, short: { size: 0, avg: 0, id: '' } };
  orders = new Map<string, Ord>();
  algos = new Map<string, Algo>();
  /** Every order it ever took. */
  all: Ord[] = [];
  fills: Fill[] = [];
  owned = { BTC: 1, USDT: 100_000 };
  log: string[] = [];
  say!: Teller & Pick<Dialect, 'attach'>;
  /** Every stop it ever took, and each size a side's position has had. */
  stops: Algo[] = [];
  sizes: Record<Side, number[]> = { long: [0], short: [0] };
  private n = 0;
  private views: View[] = [];

  constructor(
    readonly clock: Clock,
    readonly nature: Nature,
    readonly luck: Luck,
  ) {
    this.keep();
  }

  random = (): number => this.luck.draw();
  /** Nineteen digits: past what a number holds exactly. */
  id = (): string => `70000000${String(++this.n).padStart(11, '0')}`;
  note = (what: string) => void (this.log.push(`${((this.clock.now - 1_766_534_400_000) / 1000).toFixed(2)} ${what}`), this.log.length > 400 && this.log.shift());

  /** The account as it is now, kept for the lists that come later. */
  private keep() {
    const v: View = { at: this.clock.now, pos: { long: { ...this.pos.long }, short: { ...this.pos.short } }, orders: [...this.orders.values()].map((o) => ({ ...o })), algos: [...this.algos.values()].map((a) => structuredClone(a)), fills: this.fills.slice(), owned: { ...this.owned } };
    if (this.views[this.views.length - 1]?.at === v.at) this.views.pop();
    this.views.push(v);
    if (this.views.length > 400) this.views.splice(0, 200);
  }
  /** As its lists have it: a moment behind, on some. */
  view(): View {
    const at = this.clock.now - this.random() * this.nature.lag;
    for (let i = this.views.length - 1; i >= 0; i--) if (this.views[i]!.at <= at) return this.views[i]!;
    return this.views[0]!;
  }

  get bid(): number {
    return this.mark;
  }
  get ask(): number {
    return r1(this.mark + 0.1);
  }

  // ---- the account moving ----

  private trade(side: Side, d: number, price: number): number {
    const p = this.pos[side];
    const size = q8(p.size + d);
    const pnl = d < 0 ? (price - p.avg) * -d * (side === 'long' ? 1 : -1) : 0;
    if (d > 0) {
      if (!p.size) p.id = this.id();
      p.avg = (p.avg * p.size + price * d) / (p.size + d);
    }
    p.size = Math.max(0, size);
    this.sizes[side].push(p.size);
    this.say.position(side);
    if (p.size === 0) {
      p.avg = 0;
      for (const a of [...this.algos.values()]) if (a.reduce && a.side === side && (isWhole(a) ? !this.nature.stays : a.tied || this.nature.tidy)) this.algoOff(a);
      if (this.nature.tidy) for (const o of [...this.orders.values()]) if (!o.spot && o.reduce && o.side === side) this.end(o, 'reduce');
    }
    return pnl;
  }

  end(o: Ord, why: Ord['why']) {
    o.state = 'canceled';
    o.why = why;
    o.upd = this.clock.now;
    this.orders.delete(o.id);
    this.say.order(o);
    if (o.spot) this.say.wallet();
    else if (o.filled) this.attach(o);
  }

  algoOff(a: Algo) {
    this.algos.delete(a.id);
    this.say.algo(a, 'off');
  }

  /** So much of an order filled; false where it had nothing to reduce and went. */
  private exec(o: Ord, qty: number, price: number, maker: boolean): boolean {
    if (!o.spot && o.reduce) {
      qty = Math.min(qty, this.pos[o.side].size);
      if (!(qty > 0)) return this.end(o, 'reduce'), false;
    }
    o.filled = q8(o.filled + qty);
    o.upd = this.clock.now;
    if (o.filled >= o.size - 1e-9) {
      o.state = 'filled';
      this.orders.delete(o.id);
    }
    const f: Fill = { id: this.id().slice(-9).replace(/^0+/, ''), order: o, qty, price, at: this.clock.now, maker, pnl: 0 };
    this.fills.push(f);
    this.note(`fill ${o.buy ? 'buy' : 'sell'} ${qty} @${price}${o.spot ? ' spot' : ''}`);
    if (o.spot) {
      this.owned.BTC = q8(this.owned.BTC + (o.buy ? qty : -qty));
      this.owned.USDT += (o.buy ? -qty : qty) * price;
      this.say.order(o, f);
      this.say.wallet();
      return true;
    }
    const act = () => {
      if (this.nature.hedge) return this.trade(o.side, o.reduce ? -qty : qty, price);
      const held: Side = this.pos.long.size > 0 ? 'long' : 'short';
      const have = this.pos[held].size;
      if (!have || o.buy === (held === 'long')) return this.trade(o.buy ? 'long' : 'short', qty, price);
      const off = Math.min(have, qty);
      const pnl = this.trade(held, -off, price);
      if (qty > off + 1e-9) this.trade(o.buy ? 'long' : 'short', q8(qty - off), price);
      return pnl;
    };
    // Its word of the order and of the position come in either order. What the close made is known by both.
    if (this.random() < 0.5) f.pnl = act(), this.say.order(o, f);
    else {
      const held = this.pos[this.nature.hedge ? o.side : o.buy ? 'short' : 'long'];
      f.pnl = (this.nature.hedge ? o.reduce : held.size > 0) ? (price - held.avg) * Math.min(qty, held.size) * (o.buy ? -1 : 1) : 0;
      this.say.order(o, f);
      act();
    }
    if (o.state === 'filled') this.attach(o);
    return true;
  }

  /** An entry's own TP / SL, on once it has filled. */
  private attach(o: Ord) {
    if (!(o.tp || o.sl) || o.reduce) return;
    const side: Side = o.buy ? 'long' : 'short';
    if (!this.pos[side].size) return;
    const [tp, sl] = [o.tp, o.sl];
    o.tp = o.sl = 0;
    this.sure(() => this.say.attach(side, tp, sl, o.filled));
  }

  /** What the book takes of an order at once: none, part or all of it. */
  private cross(o: Ord) {
    const at = o.buy ? this.ask : this.bid;
    if (o.buy ? o.price < at : o.price > at) return;
    const left = q8(o.size - o.filled);
    const part = this.random() < this.nature.thin ? q8(Math.max(0.001, Math.floor(left * this.random() * 1000) / 1000)) : left;
    this.exec(o, Math.min(part, left), at, false);
  }

  /** The price goes to `to`: resting orders it reaches fill, stops it crosses fire. */
  move(to: number) {
    this.mark = r1(to);
    this.note(`price ${this.mark}`);
    for (const o of [...this.orders.values()]) {
      if (o.state !== 'open' || (o.buy ? this.ask > o.price : this.bid < o.price)) continue;
      const left = q8(o.size - o.filled);
      const part = this.random() < this.nature.thin ? q8(Math.max(0.001, Math.floor(left * this.random() * 1000) / 1000)) : left;
      this.exec(o, Math.min(part, left), o.price, true);
    }
    for (const a of [...this.algos.values()]) {
      if (!this.algos.has(a.id)) continue;
      for (const which of ['tp', 'sl'] as const) {
        const leg = a[which];
        if (!leg || !this.algos.has(a.id)) continue;
        const rises = (which === 'tp') !== a.buy;
        if (rises ? this.mark < leg.trigger : this.mark > leg.trigger) continue;
        this.fire(a, which, leg);
      }
    }
    this.keep();
  }

  private fire(a: Algo, which: 'tp' | 'sl', leg: Leg) {
    this.algos.delete(a.id);
    this.note(`${which} fires at ${leg.trigger}`);
    const have = this.pos[a.side].size;
    if (a.reduce && !have) return this.say.algo(a, 'off');
    this.say.algo(a, 'fired', which);
    const size = a.reduce ? Math.min(leg.size || have, have) : leg.size;
    const o = this.make({ ...(this.nature.keepsId ? { id: a.id, cid: a.cid } : { cid: '' }), spot: false, buy: a.buy, side: a.side, reduce: a.reduce, price: leg.price || (a.buy ? r1(this.mark * 1.1) : r1(this.mark * 0.9)), size, tif: leg.price ? 'Gtc' : 'Ioc', tp: 0, sl: 0, from: { a, which } });
    this.rest(o, true);
  }

  private make(o: Omit<Ord, 'id' | 'first' | 'filled' | 'at' | 'upd' | 'state' | 'why' | 'root'> & { id?: string }): Ord {
    const made: Ord = { root: null, ...o, first: o.size, id: o.id ?? this.id(), filled: 0, at: this.clock.now, upd: this.clock.now, state: 'open', why: '' };
    this.all.push(made);
    return made;
  }

  /** On the book, and what of it fills at once. */
  private rest(o: Ord, whole = false) {
    this.orders.set(o.id, o);
    this.say.order(o);
    const thin = this.nature.thin;
    if (whole) this.nature.thin = 0;
    this.cross(o);
    this.nature.thin = thin;
    if (o.tif === 'Ioc' && o.state === 'open') this.end(o, 'ioc');
  }

  // ---- what it is asked ----

  /** Refused by chance, this one. */
  no = (): boolean => this.nature.refuse > 0 && this.random() < this.nature.refuse;
  /** Parts of one request that was let through: none is refused by itself. */
  sure<T>(run: () => T): T {
    const was = this.nature.refuse;
    this.nature.refuse = 0;
    try {
      return run();
    } finally {
      this.nature.refuse = was;
    }
  }

  /** An order in, or why not. `crossed`: post only that would trade is refused, or taken and cancelled. */
  place(o: { cid: string; spot: boolean; buy: boolean; reduce: boolean; price: number; size: number; tif: Tif; tp?: number; sl?: number; hedged: boolean }, crossed: 'refuse' | 'cancel'): { no: Why } | { o: Ord } {
    if (!o.spot && o.hedged !== this.nature.hedge) return { no: 'mode' };
    if (this.no()) return { no: 'chance' };
    if (this.all.some((x) => x.cid === o.cid)) throw new Error(`the id ${o.cid} was sent twice`);
    const side: Side = o.buy !== o.reduce ? 'long' : 'short';
    if (o.reduce && !this.pos[side].size) return { no: 'reduce' };
    if (o.spot && (o.buy ? this.free().USDT < o.price * o.size : this.free().BTC < o.size - 1e-9)) return { no: 'poor' };
    const trades = o.buy ? o.price >= this.ask : o.price <= this.bid;
    if (o.tif === 'Alo' && trades && crossed === 'refuse') return { no: 'cross' };
    const made = this.make({ cid: o.cid, spot: o.spot, buy: o.buy, side, reduce: o.reduce, price: o.price, size: o.size, tif: o.tif, tp: o.tp ?? 0, sl: o.sl ?? 0 });
    this.note(`place ${o.buy ? 'buy' : 'sell'} ${o.size} @${o.price} ${o.tif}${o.reduce ? ' reduce' : ''}${o.spot ? ' spot' : ''}${o.tp || o.sl ? ` tp ${o.tp} sl ${o.sl}` : ''}`);
    if (o.tif === 'Alo' && trades) {
      this.orders.set(made.id, made);
      this.say.order(made);
      this.end(made, 'cross');
    } else this.rest(made);
    if (o.spot) this.say.wallet();
    this.keep();
    return { o: made };
  }

  /** What is free on spot, its resting orders' share taken off. */
  free(v: View | Exchange = this): { BTC: number; USDT: number } {
    const open = [...(v.orders instanceof Map ? v.orders.values() : v.orders)].filter((o) => o.spot);
    return { BTC: q8(v.owned.BTC - open.reduce((s, o) => s + (o.buy ? 0 : o.size - o.filled), 0)), USDT: v.owned.USDT - open.reduce((s, o) => s + (o.buy ? (o.size - o.filled) * o.price : 0), 0) };
  }

  find = (by: { id?: string; cid?: string }): Ord | undefined => (by.id ? this.orders.get(by.id) : [...this.orders.values()].find((o) => o.cid === by.cid));

  /** One order asked for by its name, as late as a list: whatever its state, or none yet. */
  look(by: { id?: string; cid?: string }): Ord | undefined {
    const v = this.view();
    const is = (o: Ord) => (by.id ? o.id === by.id : o.cid === by.cid);
    return v.orders.find(is) ?? this.all.find((o) => is(o) && o.at <= v.at && o.state !== 'open');
  }

  /** What an order had filled, open or over. */
  had = (by: { id?: string; cid?: string }): number => this.all.find((o) => (by.id ? o.id === by.id : o.cid === by.cid))?.filled ?? 0;

  cancel(by: { id?: string; cid?: string }): Why | null {
    if (this.no()) return 'chance';
    const o = this.find(by);
    if (!o) return 'gone';
    this.note(`cancel ${o.buy ? 'buy' : 'sell'} ${o.size} @${o.price}`);
    this.end(o, 'user');
    this.keep();
    return null;
  }

  /** Another price, and size where it takes one: its whole size. */
  amend(by: { id?: string; cid?: string }, price: number, size?: number, crossed: 'refuse' | 'cancel' = 'refuse'): Why | null {
    if (this.no()) return 'chance';
    const o = this.find(by);
    if (!o) return 'gone';
    const trades = o.buy ? price >= this.ask : price <= this.bid;
    if (o.tif === 'Alo' && trades) {
      if (crossed === 'cancel') this.end(o, 'cross'), this.keep();
      return 'cross';
    }
    this.note(`move ${o.buy ? 'buy' : 'sell'} ${o.size} @${o.price} to ${price}${size !== undefined && size !== o.size ? ` size ${size}` : ''}`);
    o.price = price;
    if (size !== undefined) o.size = size;
    o.upd = this.clock.now;
    if (o.size <= o.filled + 1e-9) this.end(o, 'user');
    else {
      this.say.order(o);
      this.cross(o);
    }
    if (o.spot) this.say.wallet();
    this.keep();
    return null;
  }

  /** One taken off and another put on in one request, only from the state asked for. */
  replace(by: { id?: string; cid?: string }, from: 'new' | 'partly', next: Parameters<Exchange['place']>[0], crossed: 'refuse' | 'cancel'): { off: Why | null; on: Why | null; old?: Ord; o?: Ord } {
    if (this.no()) return { off: 'chance', on: 'chance' };
    const old = this.find(by);
    if (!old) return { off: 'gone', on: 'gone' };
    if ((old.filled > 0) !== (from === 'partly')) return { off: 'state', on: 'state' };
    this.end(old, 'moved');
    // The second half may be refused by itself: the first stays done.
    const r = this.place(next, crossed);
    if ('o' in r) r.o.root = old.root ?? old;
    this.keep();
    return 'no' in r ? { off: null, on: r.no, old } : { off: null, on: null, old, o: r.o };
  }

  /** Whether a trigger would fire at once. */
  past = (buy: boolean, which: 'tp' | 'sl', trigger: number): boolean => ((which === 'tp') !== buy ? this.mark >= trigger : this.mark <= trigger);

  algoOn(a: Omit<Algo, 'id' | 'at'>, one?: 'leg' | 'order'): { no: Why } | { a: Algo } {
    if (this.no()) return { no: 'chance' };
    if (a.reduce && !this.pos[a.side].size) return { no: 'position' };
    for (const which of ['tp', 'sl'] as const) if (a[which] && this.past(a.buy, which, a[which]!.trigger)) return { no: 'past' };
    const whole = (a.tp ?? a.sl)!.size === 0;
    if (one && whole && [...this.algos.values()].some((x) => x.reduce && x.side === a.side && isWhole(x) && (one === 'order' || (x.tp && a.tp) || (x.sl && a.sl)))) return { no: 'taken' };
    const made: Algo = { ...a, id: this.id(), at: this.clock.now };
    this.algos.set(made.id, made);
    this.stops.push(made);
    this.note(`stop on ${a.buy ? 'buy' : 'sell'}${a.reduce ? '' : ' entry'} tp ${a.tp?.trigger ?? '-'} sl ${a.sl?.trigger ?? '-'}${whole ? '' : ` size ${(a.tp ?? a.sl)!.size}`}`);
    this.say.algo(made, 'on');
    this.keep();
    return { a: made };
  }

  algoCancel(id: string): Why | null {
    if (this.no()) return 'chance';
    const a = this.algos.get(id);
    if (!a) return 'gone';
    this.note(`stop off tp ${a.tp?.trigger ?? '-'} sl ${a.sl?.trigger ?? '-'}`);
    this.algoOff(a);
    this.keep();
    return null;
  }

  /** A stop changed where it is; with no leg left it goes. */
  algoChange(id: string, set: { tp?: Partial<Leg> | null; sl?: Partial<Leg> | null }): Why | null {
    if (this.no()) return 'chance';
    const a = this.algos.get(id);
    if (!a) return 'gone';
    const next = { tp: a.tp, sl: a.sl };
    for (const which of ['tp', 'sl'] as const) {
      const to = set[which];
      if (to === undefined) continue;
      next[which] = to === null ? null : { trigger: 0, price: 0, size: (a.tp ?? a.sl)!.size, ...a[which], ...to };
      if (next[which] && this.past(a.buy, which, next[which]!.trigger)) return 'past';
    }
    if (!next.tp && !next.sl) return this.algoCancel(id);
    Object.assign(a, next);
    this.note(`stop now tp ${a.tp?.trigger ?? '-'} sl ${a.sl?.trigger ?? '-'}`);
    this.say.algo(a, 'on');
    this.keep();
    return null;
  }
}

/** A socket as the page has it. */
export class Sock {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static net: Net;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** Which of the exchange's lines it is, once told; and whether the account's news go on it. */
  line = '';
  hears = false;
  /** Messages come in the order they were sent: the last one's time. */
  last = 0;
  /** Its other end is gone, and nothing here says so: what a phone's lines are after a sleep. */
  dead = false;
  private listeners: Record<string, ((e: any) => void)[]> = {};
  /** Through tradoor's server. */
  readonly round: boolean;
  constructor(readonly url: string) {
    this.round = url.includes('/api/relay/');
    Sock.net.opening(this);
  }
  addEventListener(type: string, fn: (e: any) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  said(type: 'message' | 'close', e: any = {}) {
    if (type === 'message') this.onmessage?.(e);
    else this.onclose?.();
    for (const fn of this.listeners[type] ?? []) fn(e);
  }
  send(text: string) {
    if (!this.dead) Sock.net.sent(this, text);
  }
  close() {
    this.readyState = 3;
    Sock.net.socks.delete(this);
  }
}

/** How an exchange is spoken to and answers. */
export interface Dialect extends Teller {
  /** A line by its address: '' for a public one. */
  line(url: string): string;
  /** What a socket's message that asks for an order looks like. */
  readonly orders: RegExp;
  /** The line whose address says whose it is: it hears the account from the start. */
  readonly keyed?: string;
  /** An entry's own TP / SL, once it filled so much. */
  attach(side: Side, tp: number, sl: number, size: number): void;
  /** What came over a socket: its answers go through `net.tell`. */
  heard(s: Sock, text: string): void;
  rest(method: string, path: string, query: Record<string, string>, body: any): unknown;
  /** The perpetual by its name there: written as USDT's, sent as the one traded; and whether a request is of the other. */
  named(where: string, text: string): string;
  astray(where: string, text: string): boolean;
}

const RAW = /"#(\d+)"/g;
/** JSON with the ids marked `#` as bare numbers, however long, as Binance and BingX send them. */
const wire = (m: unknown): string => (typeof m === 'string' ? m : JSON.stringify(m).replace(RAW, '$1'));

/** A request without what is new each time: its time, its signature, tradoor's own ids. */
const plain = (text: string): string => text.replace(/\btdx?[0-9a-z]{9,}|\b\d{13}\b|\b[0-9a-f]{64}\b/g, '');

export class Net {
  socks = new Set<Sock>();
  dialect!: Dialect;
  /** Every signed request and when it got there, for how often each kind is asked. */
  asked: { what: string; at: number }[] = [];
  /** Everything sent, and when, as it was written; and what the person was told. */
  wrote: string[] = [];
  /** No new socket opens until then. */
  downUntil = 0;
  /** Until then the network blocks the exchange's own addresses: only tradoor's server is reached. */
  blockedUntil = 0;
  /** Every address that opened, in order. */
  opened: string[] = [];

  constructor(
    readonly clock: Clock,
    readonly x: Exchange,
  ) {}

  delay = (of = ''): number => {
    const [a, b] = this.x.nature.latency;
    return a + this.x.luck.from(of)() * (b - a);
  };

  opening(s: Sock) {
    s.line = this.dialect.line(s.url);
    this.clock.set(() => {
      if (s.readyState !== 0) return;
      if (this.clock.now < this.downUntil || (this.blocked && !s.round)) return (s.readyState = 3), s.said('close');
      s.readyState = 1;
      this.opened.push(s.url);
      // One with its key in the address hears from the start.
      s.hears = s.line === this.dialect.keyed;
      this.socks.add(s);
      s.onopen?.();
    }, this.delay(s.line) * 2);
  }

  sent(s: Sock, text: string) {
    if (s.readyState !== 1) return;
    this.wrote.push(`${this.clock.now} ${s.url} ${text}`);
    const at = Math.max(s.last, this.clock.now + this.delay(s.line));
    s.last = at;
    this.clock.set(() => {
      if (!this.socks.has(s)) return;
      // An order on a socket is lost, or its answer is, only with the socket itself.
      const { nature } = this.x;
      const random = this.x.luck.from(`${s.line} lost`);
      const order = this.dialect.orders.test(text);
      if (order && random() < nature.miss) return this.close(s);
      if (order) this.asked.push({ what: s.line, at: this.clock.now });
      if (s.line) this.right(s.line, text);
      this.x.luck.during(plain(text), () => this.dialect.heard(s, text));
      if (order && random() < nature.lose) this.close(s);
    }, at - this.clock.now);
  }
  get blocked(): boolean {
    return this.clock.now < this.blockedUntil;
  }

  /** The phone is on a network that blocks the exchange, for so long: its own lines close, or only fall silent. */
  block(ms: number) {
    this.blockedUntil = this.clock.now + ms;
    const silent = this.x.random() < 0.5;
    for (const s of [...this.socks].filter((s) => !s.round)) {
      if (!silent) this.close(s);
      else (s.dead = true), this.socks.delete(s);
    }
    wake();
  }

  private close(s: Sock) {
    s.readyState = 3;
    this.socks.delete(s);
    s.said('close');
  }

  /** Nothing is asked of the coin's other perpetual. */
  private right(where: string, text: string) {
    if (this.dialect.astray(where, text)) throw new Error(`asked of the wrong market: ${text}`);
  }

  /** The exchange asked for the time alone: Bybit has it on any answer, and is asked for one coin's whatever is traded. */
  private timed({ pathname, search }: URL): unknown {
    const at = this.clock.now;
    if (pathname === '/fapi/v1/time') return { serverTime: at };
    if (pathname === '/api/v5/public/time') return { code: '0', data: [{ ts: String(at) }] };
    // Bitget is asked for a price when only its answering matters.
    if (pathname === '/api/v3/market/tickers') return { code: '00000', data: [] };
    if (pathname === '/openApi/swap/v2/server/time') return { code: 0, data: { serverTime: at } };
    return pathname === '/v5/market/tickers' && this.x.nature.usdc && search.endsWith('symbol=BTCUSDT') ? { retCode: 0, time: at, result: { list: [] } } : null;
  }

  private out = new Map<Sock, number>();
  tell(s: Sock, m: unknown) {
    const text = this.dialect.named(s.line, wire(m));
    const at = Math.max(this.out.get(s) ?? 0, this.clock.now + this.delay(`to ${s.line}`));
    this.out.set(s, at);
    this.clock.set(() => s.readyState === 1 && !s.dead && s.said('message', { data: text }), at - this.clock.now);
  }
  /** News of the account, on every line of a kind that listens. */
  news(line: string, m: unknown) {
    for (const s of this.socks) if (s.line === line && s.hears) this.tell(s, m);
  }

  /** A line closes, with what is on it. */
  drop(line: string | null) {
    for (const s of [...this.socks]) {
      if (line === null ? s.line === '' : s.line !== line) continue;
      this.close(s);
    }
  }

  /** The phone was locked and is open again: every line is dead, and only asking finds that out. */
  sleep() {
    for (const s of this.socks) s.dead = true;
    this.socks.clear();
    wake();
  }

  fetch = (input: unknown, init: { method?: string; body?: string; mode?: string; signal?: AbortSignal } = {}): Promise<unknown> => {
    let url = new URL(String(input), 'https://tradoor.test');
    let { method = 'GET', body } = init;
    this.wrote.push(`${this.clock.now} ${method} ${url} ${body ?? ''}`);
    const { nature } = this.x;
    const what = JSON.stringify([method, url.pathname, url.search, url.pathname.startsWith('/api/trade/') && body ? [JSON.parse(body).method, JSON.parse(body).path, JSON.parse(body).query] : '']);
    const [random, delay] = [this.x.luck.from(`${what} lost`), () => this.delay(what)];
    // A name the network blocks fails at once; one it does not says so to whoever asks, answer or not.
    if (!url.pathname.startsWith('/api/relay/') && !url.pathname.startsWith('/api/trade/') && (this.blocked || init.mode === 'no-cors')) {
      return new Promise((resolve, reject) => this.clock.set(() => (this.blocked ? reject(new TypeError('Failed to fetch')) : resolve({ ok: false, status: 0 })), delay()));
    }
    if (url.pathname.endsWith('/ticket')) return Promise.resolve({ ok: true, status: 200, text: async () => '{"ticket":"t"}', json: async () => ({ ticket: 't' }) });
    if (url.pathname.startsWith('/api/trade/')) {
      const q = JSON.parse(body!);
      url = new URL(`https://relayed.test${q.path}${q.query ? `?${q.query}` : ''}`);
      ({ method, body } = q);
    } else if (url.pathname === '/api/relay/rest') url = new URL(url.searchParams.get('url')!);
    return new Promise((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      const read = method === 'GET';
      if (!read && random() < nature.miss) return void this.clock.set(() => reject(new TypeError('Failed to fetch')), delay() * 2);
      this.clock.set(() => {
        this.asked.push({ what: `${method} ${url.pathname}`, at: this.clock.now });
        const time = this.timed(url);
        if (!time) this.right(url.pathname, `${url.search} ${body ?? ''}`);
        const answer = time ? wire(time) : this.dialect.named(url.pathname, wire(this.x.luck.during(plain(`${method} ${url} ${body ?? ''}`), () => this.dialect.rest(method, url.pathname, Object.fromEntries(url.searchParams), body ? JSON.parse(body) : null))));
        if (random() < nature.hang) return;
        if (!read && random() < nature.lose) return void this.clock.set(() => reject(new TypeError('Failed to fetch')), delay());
        this.clock.set(() => resolve({ ok: true, status: 200, text: async () => answer, json: async () => JSON.parse(answer) }), delay());
      }, delay());
    });
  };
}

const kept = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, now: Date.now, perf: performance.now, timeout: AbortSignal.timeout };

/** The page put on a made-up clock and line; gives back how to undo it. */
export function put(clock: Clock, net: Net): () => void {
  Sock.net = net;
  const g = globalThis as any;
  g.setTimeout = (run: () => void, ms?: number) => clock.set(run, ms);
  g.setInterval = (run: () => void, ms: number) => clock.set(run, ms, ms);
  g.clearTimeout = g.clearInterval = clock.clear;
  g.fetch = net.fetch;
  g.WebSocket = Sock;
  Object.defineProperty(g, 'location', { value: { origin: 'https://tradoor.test' }, configurable: true });
  Date.now = () => clock.now;
  performance.now = () => clock.now;
  AbortSignal.timeout = (ms) => {
    const abort = new AbortController();
    clock.set(() => abort.abort(), ms);
    return abort.signal;
  };
  // Signed for nobody: a signature takes real time, and nothing here reads one.
  for (const [k, v] of Object.entries({ sign: async () => new ArrayBuffer(32), importKey: async () => ({}), digest: async () => new ArrayBuffer(32) })) Object.defineProperty(crypto.subtle, k, { value: v, configurable: true });
  return () => {
    const { now, perf, timeout, ...rest } = kept;
    Object.assign(g, rest);
    Date.now = now;
    performance.now = perf;
    AbortSignal.timeout = timeout;
    for (const k of ['sign', 'importKey', 'digest']) delete (crypto.subtle as any)[k];
  };
}
