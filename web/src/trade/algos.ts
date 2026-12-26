/**
 * tradoor's own execution algorithms, run in the trade worker on any account,
 * on any venue: they place, change and cancel their orders through the
 * account's connection (by tradoor's own id for each), and read fills and the
 * best bid and ask from it and its hub.
 *
 * - Chase: a post-only order at the best price, moved as the price moves —
 *   joined, one tick inside the spread (aggressive), so many ticks back, or a
 *   distance away that it keeps (maintain) or only closes (trail). It stops at
 *   a limit away from where it began, or after a time, and is then cancelled,
 *   left resting, or finished at the market.
 * - TWAP: slices spread over a time, their times and sizes made uneven on
 *   request, each at the market or chased first; price bounds that pause it,
 *   stop it, finish it at once, or close the position.
 * - Scale: orders across a range, bunched towards one end on request, their
 *   sizes likewise.
 * - Swarm: one size as many market slices, sent together.
 *
 * On spot they trade what is owned: a buy the free USDT, a sell the free coin,
 * checked before anything is sent; there is no position to reduce or close.
 *
 * Each is held to the guards as one order: its whole size at most the limit.
 * They run while tradoor is open; a reload ends them, and their resting
 * orders stay on the exchange.
 */
import { inFull, six } from './price-text';
import { baseOf, isSpot, LEFT, SPOT_QUOTE, type AlgoSpec, type AlgoState, type Books, type Condition, type FromWorker, type Guards, type MarketInfo } from './protocol';
import { guard, SPOT_REDUCE, TF_MS, throttle, unanswered, type Candle, type Child, type ChildNow, type Conn } from './venues/common';

/** A size summed from fills, in words: 0.018, not 0.018000000000000002. */
const amt = (n: number): string => String(+n.toFixed(8));

/**
 * A size cut into parts by weight, each on the venue's size step, the parts adding up to the size: each
 * rounded down alone, ten parts of 20 SOL came to 19.94. The steps left over go to the parts cut most short.
 */
export function split(total: number, weights: number[], decimals: number): number[] {
  const unit = 10 ** decimals;
  const units = Math.floor(total * unit + 1e-9);
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!(sum > 0) || !weights.length) return weights.map(() => 0);
  const raw = weights.map((w) => (units * w) / sum);
  const out = raw.map((r) => Math.floor(r + 1e-9));
  let left = units - out.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - Math.floor(r + 1e-9), i] as const).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0 && k < order.length; k++, left--) out[order[k]![1]]!++;
  return out.map((u) => Number((u / unit).toFixed(decimals)));
}

export interface Place {
  conn(account: string): Conn | undefined;
  books(account: string): Books;
  market(account: string, coin: string): MarketInfo | undefined;
  /** Coins an algorithm watches, on the account's venue; an empty list lets go. */
  want(account: string, owner: string, coins: string[]): void;
  candles(account: string, coin: string, tf: string, count: number): Promise<Candle[]>;
  /** The best bid and ask now, asked of the exchange when the book has none yet. */
  best?(account: string, coin: string): Promise<{ bid: number; ask: number }>;
}

/** Why a spot account cannot pay for this: too little USDT free to buy with, or coin to sell. Not read yet, the exchange says. */
function spotShort(c: Conn, coin: string, buy: boolean, size: number, worth: number): string | null {
  const held = c.state.holdings;
  if (!held) return null;
  const asset = buy ? SPOT_QUOTE : baseOf(coin);
  const free = held.find((h) => h.asset === asset)?.available ?? 0;
  const need = buy ? worth : size;
  return need > free * (1 + 1e-9) ? `Takes ${amt(buy ? Math.ceil(need * 100) / 100 : need)} ${asset}${buy ? ', its slippage counted' : ''}: ${amt(buy ? Math.floor(free * 100) / 100 : free)} is free on spot` : null;
}

const MIN_MOVE_MS = 400;
/** How long an order just placed counts as resting while the exchange has not shown it. */
const PENDING_MS = 5_000;
/** One that was there and is not: how long its last fills may take, where the exchange cannot be asked how it ended. */
const FILLS_MS = 1_500;
/** How long the account's own stream has to say it, before the exchange is asked. */
const ASK_MS = 700;
/** How often what an algorithm left behind is cancelled again, and for how long. */
const AGAIN_MS = 2_000;
const SETTLE_MS = 10 * 60_000;

/** What an algorithm keeps of each order it placed, until it knows how that ended. */
interface Placed {
  at: number;
  size: number;
  /** Shown resting; and when it was shown no more. */
  seen: boolean;
  lost: number;
  /** The exchange asked what became of it: under way, when next, how often in vain, how often refused. */
  asking: boolean;
  next: number;
  tries: number;
  refused: number;
  /** The exchange never had it. */
  absent: boolean;
}

abstract class Algo {
  state: AlgoState;
  protected busy = false;
  protected children: Child[] = [];
  /** What finished children filled: their size, and size times price. */
  protected done = { size: 0, value: 0 };

  constructor(
    readonly id: string,
    readonly spec: AlgoSpec,
    protected place: Place,
    protected guards: Guards,
    protected onChange: () => void,
  ) {
    this.state = { id, spec, status: 'running', started: Date.now(), ended: 0, filled: 0, avg: 0, lotsDone: 0, lotsTotal: 1, detail: '' };
  }

  protected get conn() {
    return this.place.conn(this.spec.account);
  }

  protected book() {
    return this.place.books(this.spec.account)[this.spec.coin];
  }

  protected market() {
    return this.place.market(this.spec.account, this.spec.coin);
  }

  protected tick(price: number) {
    return this.conn?.tick(this.spec.coin, price) ?? 0;
  }

  /** A price on the venue's grid: down for a buy, up for a sell, so it never pays more than meant. */
  protected onGrid(price: number, buy = this.spec.buy) {
    const t = this.tick(price);
    if (!(t > 0)) return price;
    const n = buy ? Math.floor(price / t + 1e-9) : Math.ceil(price / t - 1e-9);
    return Number((n * t).toPrecision(12));
  }

  private placed = new Map<string, Placed>();

  /**
   * A child as the exchange has it. One whose end is not known counts as resting, `unsure`, until it is: read as
   * gone, what it filled unheard of was bought again. An exchange that can be asked is (its line may have been down
   * as the order filled); another is waited for: Lighter's update comes a few hundred ms after it took the order, and
   * a chase placed it again each step (2026-11-15: 118 orders on testnet).
   */
  protected stateOf(ch: Child): (ChildNow & { unsure?: boolean }) | undefined {
    const c = this.conn;
    const st = c?.childState(ch);
    if (!c || !st) return undefined;
    const now = Date.now();
    let p = this.placed.get(ch.id);
    if (!p) this.placed.set(ch.id, (p = { at: now, size: ch.size, seen: false, lost: 0, asking: false, next: 0, tries: 0, refused: 0, absent: false }));
    if (st.open) return (p.seen = true), (p.lost = 0), (p.absent = false), st;
    if ((st.sure ?? st.known) || p.absent) return st;
    p.lost ||= now;
    const waits = { ...st, open: true, remaining: Math.max(0, p.size - st.filled) };
    if (!c.childLook) return now < (p.seen ? p.lost + FILLS_MS : p.at + PENDING_MS) ? waits : st;
    if (!p.asking && now >= p.next && now - (p.seen ? p.lost : p.at) >= ASK_MS) void this.ask(c, ch, p);
    return { ...waits, unsure: true };
  }

  private async ask(c: Conn, ch: Child, p: Placed) {
    p.asking = true;
    const from = p.seen ? p.lost : p.at;
    const said = await c.childLook!(ch).catch(() => 'unanswered' as const);
    p.asking = false;
    // Too soon after it was sent, not there may be not there yet; and shown resting since it was asked about, it was
    // there: believed all the same, what it filled after was bought again.
    if (said === 'absent' && from === (p.seen ? p.lost : p.at) && Date.now() - from >= PENDING_MS) p.absent = true;
    else if (said === 'refused') p.refused++;
    p.next = Date.now() + Math.min(5_000, 500 * 2 ** p.tries++);
  }

  /** An order the exchange will not say the end of: nothing is sent after it, as it may have filled. */
  lost(): boolean {
    return this.children.some((ch) => (this.placed.get(ch.id)?.refused ?? 0) > 5);
  }

  /** Children that are done are counted and let go; what open ones filled is counted as it goes. */
  protected account() {
    let openFilled = 0;
    let openValue = 0;
    this.children = this.children.filter((ch) => {
      const st = this.stateOf(ch);
      if (!st) return true;
      if (st.open) {
        openFilled += st.filled;
        openValue += st.filled * (st.avg || ch.price);
        return true;
      }
      this.done.size += st.filled;
      this.done.value += st.filled * (st.avg || ch.price);
      return false;
    });
    const filled = this.done.size + openFilled;
    this.state.filled = filled;
    this.state.avg = filled > 0 ? (this.done.value + openValue) / filled : 0;
    return filled;
  }

  protected remaining() {
    return Math.max(0, this.spec.size - this.state.filled);
  }

  protected small(size: number, price: number) {
    const m = this.market();
    return !m || size * price < m.minUsd * 0.999 || size < 10 ** -m.szDecimals;
  }

  /** The smallest order at a price, USD: the venue's least worth, or one lot (0.001 BTC is $47), the larger. */
  protected least(price: number) {
    const m = this.market();
    return Math.max(m?.minUsd ?? 10, m ? 10 ** -m.szDecimals * price : 0);
  }

  /** The smallest order in words: "$5", or "$46.68 (0.001 BTC)" where one lot is worth more. */
  protected leastText(price: number) {
    const m = this.market();
    const lot = m ? 10 ** -m.szDecimals : 0;
    return lot * price > (m?.minUsd ?? 10) ? `$${(lot * price).toFixed(2)} (${lot} ${baseOf(this.spec.coin)})` : `$${m?.minUsd ?? 10}`;
  }

  protected finish(status: AlgoState['status'], detail: string) {
    if (this.state.status !== 'running' && this.state.status !== 'paused') return;
    this.state.status = status;
    this.state.detail = detail;
    this.state.ended = Date.now();
    this.onChange();
  }

  get live() {
    return this.state.status === 'running' || this.state.status === 'paused';
  }

  /** Its own open orders cancelled. What is not known of them yet is settled after. */
  async stop(detail = 'Stopped') {
    this.finish('stopped', detail);
    await this.off();
    this.account();
    this.onChange();
  }

  private lastOff = 0;
  /** Its orders that may rest cancelled. */
  protected async off() {
    const open = this.children.filter((ch) => ch.tif !== 'Ioc' && this.stateOf(ch)?.open);
    if (!open.length) return;
    this.lastOff = Date.now();
    await this.conn?.childCancel(open, null);
  }

  /** Over, with an order of its own that is not: its cancel was lost, what it filled is not known, or it is only now on its way. */
  get settling(): boolean {
    return !this.live && (this.busy || (this.children.length > 0 && Date.now() - this.state.ended < SETTLE_MS));
  }

  /** Cancelled until it is off, and what it filled counted. */
  async settle() {
    if (this.busy) return;
    this.busy = true;
    const was = this.state.filled;
    try {
      this.account();
      if (this.children.length && Date.now() - this.lastOff >= AGAIN_MS) await this.off();
      this.account();
      if (!this.children.length) this.settled();
    } catch {
      // Asked again on the next round.
    } finally {
      this.busy = false;
      if (this.state.filled !== was || !this.children.length) this.onChange();
    }
  }
  protected settled() {}

  async step() {
    if (this.busy || !this.live) return;
    this.busy = true;
    try {
      if (this.lost()) this.finish('failed', 'The exchange does not say what became of an order of it: check it there');
      else await this.run();
    } catch (e) {
      this.state.detail = e instanceof Error ? e.message : String(e);
    } finally {
      this.busy = false;
      this.onChange();
    }
  }

  protected abstract run(): Promise<void>;
}

/** The best price on the order's side, and on the other. */
const sides = (b: Books[string] | undefined, buy: boolean) => (b && b.bid > 0 && b.ask > 0 ? { near: buy ? b.bid : b.ask, far: buy ? b.ask : b.bid } : null);

class Chase extends Algo {
  private start = 0;
  private trailed = 0;
  private lastMove = 0;
  private retry = 0;
  private atLimit = false;

  constructor(...args: ConstructorParameters<typeof Algo>) {
    super(...args);
    this.state.detail = 'Starting';
  }

  private get s() {
    return this.spec as Extract<AlgoSpec, { kind: 'chase' }>;
  }

  /** Where the order should be now. */
  private target(near: number, far: number) {
    const s = this.s;
    const buy = s.buy;
    const t = this.tick(near);
    let p: number;
    if (s.stalk) {
      const away = buy ? near * (1 - s.stalk.distance) : near * (1 + s.stalk.distance);
      // Trail only ever closes the distance; maintain keeps it both ways.
      if (s.stalk.mode === 'trail' && this.trailed) p = buy ? Math.max(this.trailed, away) : Math.min(this.trailed, away);
      else p = away;
      this.trailed = p;
    } else if (s.aggressive) {
      // One tick inside the spread, or the best price if the spread is a tick.
      p = buy ? Math.max(near, far - t) : Math.min(near, far + t);
    } else p = buy ? near - s.offset * t : near + s.offset * t;
    // As far as it may go from where it began.
    this.atLimit = false;
    if (s.chaseTo > 0 && this.start > 0) {
      const limit = buy ? this.start * (1 + s.chaseTo) : this.start * (1 - s.chaseTo);
      if ((buy && p > limit) || (!buy && p < limit)) {
        p = limit;
        this.atLimit = true;
      }
    }
    return this.onGrid(p);
  }

  protected async run() {
    const s = this.s;
    const c = this.conn;
    if (!c) return this.finish('failed', 'The account is gone');
    const bs = sides(this.book(), s.buy);
    this.account();
    if (this.ending) return this.wind(this.ending);
    const left = this.remaining();
    const open = this.children[0];
    if (!bs) return void (this.state.detail = 'Waiting for a price');
    if (!this.start) this.start = bs.near;
    if (this.small(left, bs.near) && !open) return this.finish('done', `Filled ${amt(this.state.filled)} at ${six(this.state.avg)}`);
    // Out of time: as asked.
    if (s.minutes > 0 && Date.now() - this.state.started > s.minutes * 60_000) return this.wind('Its time ran out');
    const price = this.target(bs.near, bs.far);
    if (this.atLimit && open && Math.abs(open.price - price) < this.tick(price) / 2 && (s.buy ? bs.near > price : bs.near < price)) return this.wind('The price went past its limit');
    if (!open) {
      if (Date.now() < this.retry) return;
      const child: Child = { id: c.childId(s.coin), coin: s.coin, buy: s.buy, size: left, price, tif: 'Alo', reduceOnly: s.reduceOnly };
      const no = await c.childPlace([child], null);
      if (no && !unanswered(no)) {
        // A post-only order that would have taken, most often: try again at the next price.
        this.state.detail = no;
        this.retry = Date.now() + 300;
        return;
      }
      this.children.push(child);
      // Stopped while it was on its way: what stopping cancelled did not have it yet.
      if (!this.live) return this.off();
      this.lastMove = Date.now();
      this.state.detail = `Resting at ${inFull(price)}`;
      return;
    }
    const st = this.stateOf(open)!;
    if (st.unsure) return void (this.state.detail = 'Asking the exchange what became of its order');
    const t = this.tick(price);
    if (Math.abs(open.price - price) >= t * 0.999 && Date.now() - this.lastMove >= MIN_MOVE_MS) {
      if (c.childAnew) {
        this.lastMove = Date.now();
        this.state.detail = `Following at ${inFull(price)}`;
        return this.off();
      }
      const moved: Child = { ...open, price, size: st.remaining || open.size };
      const no = await c.childMove(moved, null);
      this.lastMove = Date.now();
      if (no) {
        // Gone in the meantime, or would cross: let it be found again.
        this.state.detail = no;
        return;
      }
      Object.assign(open, moved);
      this.state.detail = `Following at ${inFull(price)}`;
    }
  }

  /** Why it ends, once it does; and that the rest went to the market. */
  private ending = '';
  private last = false;

  /**
   * Its end, as asked. A step at a time: its order off, and only once that is over and what it filled is known, the
   * rest at the market; and done only once that is known as well. Counted sooner, what filled last was bought again.
   */
  private async wind(why: string) {
    const s = this.s;
    const c = this.conn!;
    this.ending = why;
    if (s.onEnd === 'keep') {
      const at = this.children[0]?.price;
      this.children = [];
      return this.finish('done', `${why}: left resting at ${at ?? '—'}`);
    }
    if (this.children.length && !this.last && Date.now() - this.offAt >= AGAIN_MS) {
      this.offAt = Date.now();
      await this.off();
      this.account();
    }
    if (this.children.length) return void (this.state.detail = `${why}: ${this.last ? 'the rest is at the market' : 'cancelling its order'}`);
    const left = this.remaining();
    if (s.onEnd === 'market' && left > 0 && !this.last) {
      const bs = sides(this.book(), s.buy);
      if (bs && !this.small(left, bs.far)) {
        const px = this.onGrid(s.buy ? bs.far * (1 + this.guards.slippage) : bs.far * (1 - this.guards.slippage));
        const child: Child = { id: c.childId(s.coin, true), coin: s.coin, buy: s.buy, size: left, price: px, tif: 'Ioc', reduceOnly: s.reduceOnly };
        const no = await c.childPlace([child], null);
        if (no && !unanswered(no)) return this.finish('failed', `${why}, and the rest was refused at the market: ${no}`);
        this.children.push(child);
        this.last = true;
        this.account();
        if (this.children.length) return;
      }
    }
    this.finish('done', this.last ? `${why}: the rest at the market` : `${why}: ${this.state.filled > 0 ? `${amt(this.state.filled)} filled, the rest cancelled` : 'cancelled'}`);
  }
  private offAt = 0;
}

class Twap extends Algo {
  private next = 0;
  private lot = 0;
  /** Tries of the slice now due that were refused or went unanswered. */
  private misses = 0;
  private chase: Chase | null = null;
  /** Time spent paused outside its bounds, which moves the slices after it on. */
  private shift = 0;
  private pausedAt = 0;

  constructor(...args: ConstructorParameters<typeof Algo>) {
    super(...args);
    this.state.lotsTotal = this.s.lots;
    this.next = Date.now();
    this.state.detail = `${this.s.lots} slices over ${this.s.minutes} min`;
  }

  private get s() {
    return this.spec as Extract<AlgoSpec, { kind: 'twap' }>;
  }

  private interval() {
    return (this.s.minutes * 60_000) / this.s.lots;
  }

  override async stop(detail = 'Stopped') {
    this.finish('stopped', detail);
    if (this.chase) await this.chase.stop();
    this.absorb();
    await super.stop(detail);
  }

  /** A slice chased, once it is over and what it filled is known: counted, and let go. */
  private absorb() {
    if (!this.chase || this.chase.live || this.chase.settling) return;
    this.done.size += this.chase.state.filled;
    this.done.value += this.chase.state.filled * this.chase.state.avg;
    this.chase = null;
  }

  /** With what the slice being chased has filled so far: one given up on may never be let go. */
  protected override account() {
    super.account();
    const { filled, avg } = this.chase?.state ?? { filled: 0, avg: 0 };
    if (!(filled > 0)) return this.state.filled;
    this.state.avg = (this.state.filled * this.state.avg + filled * avg) / (this.state.filled + filled);
    return (this.state.filled += filled);
  }

  override lost(): boolean {
    return super.lost() || !!this.chase?.lost();
  }
  override get settling(): boolean {
    return super.settling || (!this.live && !!this.chase);
  }
  override async settle() {
    // Given up on while a slice was chased: that ends as well, and what it filled counts.
    if (this.chase?.live) await this.chase.stop();
    if (this.chase) await this.chase.settle(), this.absorb();
    await super.settle();
  }

  protected async run() {
    const s = this.s;
    const c = this.conn;
    if (!c) return this.finish('failed', 'The account is gone');
    // A slice being chased: let it run, and count what it filled when it ends.
    if (this.chase) {
      if (this.chase.live) await this.chase.step();
      else await this.chase.settle();
      this.absorb();
      if (this.chase) return void this.account();
    }
    this.account();
    // A slice not yet answered for: what it fills is not counted yet, so the next would buy it again.
    if (this.children.length) return;
    const bs = sides(this.book(), s.buy);
    if (!bs) return void (this.state.detail = 'Waiting for a price');
    const left = this.remaining();
    if (this.lot >= s.lots || this.small(left, bs.near)) return this.finish('done', `Filled ${amt(this.state.filled)} at ${six(this.state.avg)}`);
    if (Date.now() < this.next) return;
    // Its bounds: the middle of the book within them, or as asked.
    if (s.bounds) {
      const mid = (bs.near + bs.far) / 2;
      if (mid < s.bounds.low || mid > s.bounds.high) {
        if (s.bounds.action === 'pause') {
          this.pausedAt ||= Date.now();
          this.state.status = 'paused';
          this.state.detail = `Paused: the price is outside ${s.bounds.low}–${s.bounds.high}`;
          this.next = Date.now() + 1000;
          return;
        }
        if (s.bounds.action === 'abort') return this.finish('stopped', 'The price left its bounds');
        if (s.bounds.action === 'close') {
          // Held both ways (hedge mode): the side it trades alone.
          const both = c.state.positions.filter((p) => p.coin === s.coin && p.size !== 0).length > 1;
          const no = await c.flatten(s.coin, this.guards, both ? s.buy !== s.reduceOnly : undefined);
          if (no?.startsWith(LEFT)) return this.finish('stopped', `The price left its bounds. ${no}`);
          return no ? this.finish('failed', `The price left its bounds, but the position was not closed: ${no}`) : this.finish('stopped', 'The price left its bounds: the position was closed');
        }
        // finish: what is left, all at once.
        await this.slice(left, 'market');
        this.lot = s.lots;
        return;
      }
      this.state.status = 'running';
      // Back in its bounds: the time paused added to the schedule, or every slice it missed went at once.
      if (this.pausedAt) {
        this.shift += Date.now() - this.pausedAt;
        this.pausedAt = 0;
        this.next = this.state.started + this.shift + this.lot * this.interval();
        if (Date.now() < this.next) return;
      }
    }
    const lotsLeft = s.lots - this.lot;
    const even = left / lotsLeft;
    const size = lotsLeft === 1 ? left : Math.min(left, even * (1 + s.irregular * (Math.random() * 2 - 1)));
    const no = await this.slice(size, s.slice);
    // A slice refused or unanswered is tried again, its size read afresh once what it may have filled is known,
    // twice before the schedule moves on: a last slice lost while the server restarted left a TWAP "done" short.
    if (no && ++this.misses < 3) {
      const wait = Math.min(2000 * this.misses, Math.max(this.interval(), 500));
      this.next = Date.now() + wait;
      this.state.detail = `${no}: trying again in ${Math.ceil(wait / 1000)} s`;
      return;
    }
    this.misses = 0;
    this.lot++;
    this.state.lotsDone = this.lot;
    const iv = this.interval();
    this.next = this.state.started + this.shift + this.lot * iv + s.jitter * iv * (Math.random() * 2 - 1);
    this.state.sliceAt = Date.now();
    this.state.nextAt = this.lot < s.lots ? Math.max(this.next, Date.now()) : undefined;
    this.state.detail = no
      ? `${no}: slice ${this.lot} skipped`
      : `Slice ${this.lot} of ${s.lots}${this.lot < s.lots ? `, next in ${Math.max(0, Math.round((this.next - Date.now()) / 1000))} s` : ''}`;
  }

  /** A refusal, or an answer that never came (the slice is kept and looked for then), or null. */
  private async slice(size: number, how: 'market' | 'chase'): Promise<string | null> {
    const s = this.s;
    const c = this.conn!;
    const bs = sides(this.book(), s.buy)!;
    if (this.small(size, bs.near)) return null;
    if (how === 'chase') {
      const minutes = (this.interval() * s.timeout) / 60_000;
      this.chase = new Chase(`${this.id}:${this.lot}`, { kind: 'chase', account: s.account, coin: s.coin, buy: s.buy, size, reduceOnly: s.reduceOnly, aggressive: false, offset: 0, stalk: null, chaseTo: 0, minutes, onEnd: s.onTimeout === 'market' ? 'market' : 'cancel' }, this.place, this.guards, () => {});
      await this.chase.step();
      return null;
    }
    const px = this.onGrid(s.buy ? bs.far * (1 + this.guards.slippage) : bs.far * (1 - this.guards.slippage));
    const child: Child = { id: c.childId(s.coin, true), coin: s.coin, buy: s.buy, size, price: px, tif: 'Ioc', reduceOnly: s.reduceOnly };
    const no = await c.childPlace([child], null);
    if (!no || unanswered(no)) this.children.push(child);
    return no;
  }
}

/** Orders across a range, or a size as market slices at once: placed in one go, then done — a swarm once its slices are answered for. */
class OneShot extends Algo {
  private sent = false;
  /** Why some of them were refused. */
  private no = '';

  protected async run() {
    const s = this.spec;
    const c = this.conn;
    if (!c) return this.finish('failed', 'The account is gone');
    if (this.sent) {
      // The swarm's slices filled or not: done when none is left unanswered, with what they filled.
      this.account();
      const got = `${amt(this.state.filled)} filled${this.state.filled > 0 ? ` at ${six(this.state.avg)}` : ''}`;
      if (!this.children.length) this.no ? this.finish('failed', this.state.filled > 0 ? `${this.no}: ${got}` : this.no) : this.finish('done', `${this.state.lotsTotal} slices: ${got}`);
      return;
    }
    const bs = sides(this.book(), s.buy);
    if (!bs) return void (this.state.detail = 'Waiting for a price');
    const list = this.make(c, bs);
    if (typeof list === 'string') return this.finish('failed', list);
    const spot = isSpot(s.coin);
    const short = spot ? spotShort(c, s.coin, s.buy, s.size, list.reduce((t, o) => t + o.size * o.price, 0)) : null;
    if (short) return this.finish('failed', short);
    // Gate takes ten a second on spot: a stop pressed meanwhile is heard between tens.
    const at = spot ? 10 : 40;
    for (let i = 0; i < list.length; i += at) {
      if (!this.live) return this.off();
      const some = list.slice(i, i + at);
      const no = await c.childPlace(some, null);
      this.children.push(...some);
      if (no) {
        this.no = no;
        // The slices that were taken may have filled: over once each is answered for.
        if (s.kind !== 'scale') return (this.sent = true), void (this.state.detail = no);
        // All or none: a scale cut short by a refusal (the venue's most open orders, margin) took back what it
        // placed, where it had left 49 of 60 orders resting under a "failed" (2026-12-20).
        await this.off();
        return this.finish('failed', `${no}: none of its orders were left`);
      }
    }
    if (!this.live) return this.off();
    this.state.lotsDone = this.state.lotsTotal = list.length;
    if (s.kind === 'scale') {
      this.children = [];
      return this.finish('done', `${list.length} orders placed from ${inFull(list[0]!.price)} to ${inFull(list[list.length - 1]!.price)}`);
    }
    this.sent = true;
    this.state.detail = `${list.length} slices sent`;
  }

  protected override settled() {
    if (this.spec.kind === 'scale' && this.no && this.state.filled > 0) this.state.detail = `${this.no}: ${amt(this.state.filled)} filled before the rest was taken back`;
  }

  private make(c: Conn, bs: { near: number; far: number }): Child[] | string {
    const s = this.spec;
    if (s.kind === 'scale') {
      const n = Math.max(2, Math.min(100, Math.round(s.count)));
      // A skew bends even spacing towards one end: t^e with e = 3^skew.
      const bend = (t: number, skew: number) => t ** 3 ** skew;
      const at = Array.from({ length: n }, (_, i) => i / (n - 1));
      const prices = at.map((t) => this.onGrid(s.from + (s.to - s.from) * bend(t, -s.priceSkew)));
      const weights = at.map((t) => Math.exp(s.sizeSkew * 2 * (t - 0.5)));
      const sizes = split(s.size, weights, this.market()?.szDecimals ?? 8);
      const out = prices.map((price, i): Child => ({ id: c.childId(s.coin), coin: s.coin, buy: s.buy, size: sizes[i]!, price, tif: s.postOnly ? 'Alo' : 'Gtc', reduceOnly: s.reduceOnly }));
      const tiny = out.find((o) => this.small(o.size, o.price));
      if (tiny) return `The smallest of the ${n} orders comes to $${(tiny.size * tiny.price).toFixed(2)}, under the smallest order, ${this.leastText(tiny.price)}: fewer orders, or a larger size`;
      return out;
    }
    if (s.kind === 'swarm') {
      const n = Math.max(2, Math.min(50, Math.round(s.lots)));
      const min = this.least(bs.far);
      const avg = (s.size * bs.far) / n;
      if (avg < min * 1.01) return `${n} slices of $${avg.toFixed(2)} are under the smallest order, ${this.leastText(bs.far)}: fewer slices, or a larger size`;
      // Uneven, but never so uneven that a slice falls under the smallest order (which refused the lot, at random).
      const irregular = Math.min(s.irregular, (avg - min * 1.01) / (avg + min * 1.01));
      const w = Array.from({ length: n }, () => 1 + irregular * (Math.random() * 2 - 1));
      const sizes = split(s.size, w, this.market()?.szDecimals ?? 8);
      const px = this.onGrid(s.buy ? bs.far * (1 + this.guards.slippage) : bs.far * (1 - this.guards.slippage));
      const out = sizes.map((size): Child => ({ id: c.childId(s.coin, true), coin: s.coin, buy: s.buy, size, price: px, tif: 'Ioc', reduceOnly: s.reduceOnly }));
      if (out.some((o) => this.small(o.size, bs.far))) return `${n} slices are under the smallest order, ${this.leastText(bs.far)}: fewer slices, or a larger size`;
      return out;
    }
    return 'Not a one-shot algorithm';
  }
}

/** In words: what a condition waits for. */
export function conditionText(c: Condition): string {
  const op = 'above' in c ? (c.above ? 'over' : 'under') : '';
  switch (c.kind) {
    case 'price':
      return `${c.coin} ${op} ${c.value}`;
    case 'ratio':
      return `${c.coin}/${c.of} ${op} ${c.value}`;
    case 'close':
      return `a ${c.tf} ${c.coin} candle closes ${op} ${c.value}`;
    case 'volume':
      return `${c.tf} ${c.coin} volume ${op} $${c.value.toLocaleString('en-US')}`;
    case 'time':
      return `at ${new Date(c.at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
  }
}

/**
 * A conditional order: it waits until its conditions are met (all at once, or
 * any), then places its order or starts its algorithm, and is done. Candle
 * conditions are read from the exchange's candles just after each closes; a
 * volume over a level can be met while its candle forms, under one only once
 * it has closed.
 */
class When extends Algo {
  private met = new Map<number, boolean>();
  private checked = new Map<number, number>();
  private retry = new Map<number, number>();
  constructor(
    id: string,
    spec: AlgoSpec,
    place: Place,
    guards: Guards,
    onChange: () => void,
    private launch: (spec: AlgoSpec, g: Guards) => string | null,
  ) {
    super(id, spec, place, guards, onChange);
    const coins = this.s.conditions.flatMap((c) => (c.kind === 'ratio' ? [c.coin, c.of] : c.kind === 'time' ? [] : [c.coin]));
    place.want(spec.account, id, [...new Set([...coins, spec.coin])]);
    this.state.detail = `Waiting: ${this.s.conditions.map(conditionText).join(this.s.join === 'and' ? ' and ' : ' or ')}`;
  }

  private get s() {
    return this.spec as Extract<AlgoSpec, { kind: 'when' }>;
  }

  private mid(coin: string) {
    const b = this.place.books(this.spec.account)[coin];
    return b && b.bid > 0 && b.ask > 0 ? (b.bid + b.ask) / 2 : 0;
  }

  /** Whether one condition holds now; candles are read once a candle has closed (and, for a volume over a level, every few seconds). */
  private async holds(i: number, c: Condition): Promise<boolean> {
    const now = Date.now();
    switch (c.kind) {
      case 'time':
        return now >= c.at;
      case 'price': {
        const p = this.mid(c.coin);
        return p > 0 && (c.above ? p > c.value : p < c.value);
      }
      case 'ratio': {
        const a = this.mid(c.coin);
        const b = this.mid(c.of);
        return a > 0 && b > 0 && (c.above ? a / b > c.value : a / b < c.value);
      }
      case 'close':
      case 'volume': {
        const tf = TF_MS[c.tf] ?? 3_600_000;
        const closedAt = Math.floor(now / tf) * tf;
        const forming = c.kind === 'volume' && c.above;
        // Read after each close, a few seconds in; a volume over a level, every 5 s as well. Only a candle
        // that closes after the order was set counts: the one closed before it would fire it at once.
        const last = this.checked.get(i) ?? 0;
        const due = forming ? now - last > 5000 : last < closedAt && closedAt > this.state.started && now - closedAt > 3000 && now >= (this.retry.get(i) ?? 0);
        if (!due) return this.met.get(i) ?? false;
        const list = await this.place.candles(this.spec.account, c.coin, c.tf, 3);
        const done = list.filter((k) => k.t + tf <= now);
        const k = forming ? list.at(-1) : done.at(-1);
        // The exchange may not have the candle just closed yet: read again shortly, never the one before it.
        if (!forming && k?.t !== closedAt - tf) {
          this.retry.set(i, now + 2000);
          return this.met.get(i) ?? false;
        }
        this.checked.set(i, now);
        if (!k) return false;
        const v = c.kind === 'close' ? k.c : k.usd;
        const ok = c.above ? v > c.value : v < c.value;
        this.met.set(i, ok);
        return ok;
      }
    }
  }

  override async stop(detail = 'Stopped') {
    this.place.want(this.spec.account, this.id, []);
    this.finish('stopped', detail);
  }

  protected async run() {
    const s = this.s;
    const results: boolean[] = [];
    for (const [i, c] of s.conditions.entries()) results.push(await this.holds(i, c));
    const go = s.join === 'and' ? results.every(Boolean) : results.some(Boolean);
    if (!go) {
      const n = results.filter(Boolean).length;
      this.state.detail = `Waiting: ${s.conditions.map((c, i) => `${results[i] ? '✓ ' : ''}${conditionText(c)}`).join(s.join === 'and' ? ' and ' : ' or ')}${s.join === 'and' && s.conditions.length > 1 ? ` (${n} of ${s.conditions.length})` : ''}`;
      return;
    }
    this.place.want(this.spec.account, this.id, []);
    if (s.then.kind === 'order') {
      const no = await this.conn?.place({ ...s.then.req, guards: this.guards });
      return no ? this.finish('failed', `Met, but the order was refused: ${no}`) : this.finish('done', 'Met: the order was sent');
    }
    const no = this.launch(s.then.spec, this.guards);
    this.finish(no ? 'failed' : 'done', no ? `Met, but the algorithm did not start: ${no}` : `Met: the ${s.then.spec.kind} started`);
  }
}

export class Runner {
  private algos = new Map<string, Algo>();
  /** Those whose coin's book is followed for them: the ticket may move on to another coin, and its last prices would stand still. */
  private following = new Set<Algo>();
  private timer = 0;
  private say = throttle(150, () => this.out({ t: 'algos', algos: [...this.algos.values()].map((a) => a.state) }));

  constructor(
    private place: Place,
    private out: (m: FromWorker) => void,
  ) {}

  /** Starts one; the reason it may not, or null. */
  /**
   * The books an algorithm starts from, asked for first where there are none: a coin on no chart or ticket (a
   * training coin opened only here, a basket's) had no price, and every TWAP, chase and swarm on it was refused.
   */
  async prime(spec: AlgoSpec): Promise<void> {
    const books = this.place.books(spec.account);
    const coins = new Set([spec.coin]);
    if (spec.kind === 'when') for (const c of spec.conditions) if (c.kind === 'price' || c.kind === 'ratio') coins.add(c.coin), c.kind === 'ratio' && coins.add(c.of);
    await Promise.all(
      [...coins].filter((c) => !(books[c] && books[c].bid > 0 && books[c].ask > 0)).map(async (c) => {
        const b = await this.place.best?.(spec.account, c).catch(() => null);
        if (b && b.bid > 0 && b.ask > 0 && !(books[c] && books[c].bid > 0)) books[c] = b;
      }),
    );
  }

  start(spec: AlgoSpec, g: Guards): string | null {
    const m = this.place.market(spec.account, spec.coin);
    const conn = this.place.conn(spec.account);
    if (!m || !conn) return `${spec.coin} is not traded on this account's exchange`;
    if (conn.ref.mode !== 'trade') return 'Watching only: this account has no key';
    const b = this.place.books(spec.account)[spec.coin];
    const spot = isSpot(spec.coin);
    if (spot && spec.reduceOnly) return SPOT_REDUCE;
    if (spot && spec.kind === 'when') return 'Orders held on a condition trade perpetuals only for now';
    if (spot && spec.kind === 'twap' && spec.bounds?.action === 'close') return 'A coin owned on spot is no position to close: pause, abort or finish outside the bounds';
    if (spec.kind === 'when') {
      if (!spec.conditions.length || spec.conditions.length > 5) return 'One to five conditions';
      // Its order or algorithm is held to the guards when it fires: the price may well be another by then.
      const id = crypto.randomUUID();
      this.algos.set(id, new When(id, spec, this.place, g, this.say, (s, gg) => this.start(s, gg)));
      this.run();
      this.say();
      return null;
    }
    const ref = spec.kind === 'scale' ? Math.max(spec.from, spec.to) : (b?.ask ?? 0) || (b?.bid ?? 0);
    if (spec.kind === 'scale' && !(spec.from > 0 && spec.to > 0)) return 'A scale needs both ends of its range';
    if (spec.kind === 'twap' && !(spec.minutes > 0 && spec.lots >= 2)) return 'A TWAP needs a time and two slices at least';
    // The guards, for the whole of it as one order; the price band only for what is placed near the book.
    const no = guard(m, spec.kind === 'scale' ? undefined : b, spec.buy, spec.size, ref, { ...g, band: spec.kind === 'chase' ? g.band : 0 }, spec.reduceOnly || spec.kind === 'scale');
    if (no) return no;
    // A chase rests at its price; a TWAP's last slice needs room for its slippage. A scale's and a swarm's are counted order by order.
    const short = spot && (spec.kind === 'chase' || spec.kind === 'twap') ? spotShort(conn, spec.coin, spec.buy, spec.size, spec.kind === 'chase' ? spec.size * (b?.bid || ref) : spec.size * ref * (1 + g.slippage / spec.lots)) : null;
    if (short) return short;
    const id = crypto.randomUUID();
    const algo = spec.kind === 'chase' ? new Chase(id, spec, this.place, g, this.say) : spec.kind === 'twap' ? new Twap(id, spec, this.place, g, this.say) : new OneShot(id, spec, this.place, g, this.say);
    this.algos.set(id, algo);
    this.following.add(algo);
    this.place.want(spec.account, id, [spec.coin]);
    this.run();
    this.say();
    return null;
  }

  async stop(id: string) {
    await this.algos.get(id)?.stop();
    this.say();
  }

  /** Every running algo of an account stopped: before its kill switch closes everything. */
  async stopAccount(account: string | null) {
    await Promise.all([...this.algos.values()].filter((a) => a.live && (account === null || a.spec.account === account)).map((a) => a.stop('Stopped by the kill switch')));
    this.say();
  }

  private run() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      const live = [...this.algos.values()].filter((a) => a.live || a.settling);
      for (const a of this.following) if (!a.live) this.following.delete(a), this.place.want(a.spec.account, a.id, []);
      if (!live.length) {
        clearInterval(this.timer);
        this.timer = 0;
        return;
      }
      for (const a of live) void (a.live ? a.step() : a.settle());
    }, 200) as unknown as number;
  }
}
