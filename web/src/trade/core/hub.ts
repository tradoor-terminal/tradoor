/**
 * An exchange whose accounts the order core runs: the hub and the connection
 * the trade worker knows (`venues/common.ts`), each a thin shell. The core
 * decides; here is only what it cannot do itself — sockets, requests, the
 * clock, the keys — and here every request is signed.
 *
 * The core names what to ask, and that is all it can do: a path or an order
 * that is not on its exchange's list (`Exchange.may`) is not signed, whatever
 * asks for it. No list has a transfer or a withdrawal on it.
 */
import { VENUE_INFO, type AccountRef, type AccountState, type Books, type FundingPay, type Guards, type Link, type MarketInfo, type Network, type OpenOrder, type OrderRequest, type PastOrder, type Venue } from '../protocol';
import { clientId, emptyState, type Candle, type Child, type ChildNow, type Conn, type Env, type Hub, type Look } from '../venues/common';
import { Reach, words, type Feed, type Line, type Signed } from '../venues/reach';
import { asItCame, credsOf, type Creds } from '../venues/rest';
import { Core, FELL, type Act } from './module';

/** What of an exchange is not in the core: where it is, how a request is signed, and which ones may be. */
export interface Exchange {
  venue: Venue;
  /** Its REST address. */
  host(network: Network): string;
  /** All the core may have signed: what is read, what is sent, and what goes over a line. */
  may: { get: readonly string[]; post: readonly string[]; ask: readonly string[] };
  clock(hub: CoreHub): Promise<void>;
  /** Its public sockets, the perpetuals' first: that one's line is the hub's. */
  feeds(hub: CoreHub): Feed[];
  /** An account's own sockets, by the core's numbers for them. */
  lines(conn: CoreConn): Line[];
  sign(c: Creds, now: number, req: { method: 'GET' | 'POST'; path: string; query: string; body: string }): Promise<Pick<Signed, 'headers' | 'partner'>>;
  /** A request as it goes over a line, under the name its answer comes back with. */
  frame(id: string, op: string, params: string, now: number): string;
}

/** Said of whatever was under way as the exchange was let go of. */
const LEFT = 'The account was disconnected: check the order before sending it again';

type With<K extends Act['do']> = Extract<Act, { do: K }>;

export class CoreHub implements Hub {
  markets = new Map<string, MarketInfo & { tick: number }>();
  link: Link = 'closed';
  readonly venue: Venue;
  readonly name: string;
  readonly host: string;
  readonly reach: Reach;
  core!: Core;
  private module!: WebAssembly.Module;
  private feeds: Feed[];
  protected conns = new Map<string, CoreConn>();
  private notes = new Map<number, ReturnType<Env['activity']>>();
  /** Accounts are numbered for the core: what their lines say comes under it. */
  private count = 0;
  private started = false;
  private closed = false;
  private falls = 0;
  private leave = () => {};
  /** What is followed, to follow again. */
  private follows: { do: string; [k: string]: unknown }[] = [];
  private wants = new Map<string, string[]>();
  /** The best prices as last looked at, and when that was. */
  private seen: { at: number; books: Books } = { at: -1, books: {} };

  constructor(
    readonly own: Exchange,
    readonly network: Network,
    readonly env: Env,
    private load?: () => Promise<WebAssembly.Module>,
  ) {
    this.venue = own.venue;
    this.name = VENUE_INFO[own.venue].name;
    this.host = own.host(network);
    this.reach = new Reach(this.name, own.venue, network === 'testnet', !VENUE_INFO[own.venue].direct);
    this.feeds = own.feeds(this);
  }

  /** The core opened: with nothing on it yet. */
  open(module: WebAssembly.Module): void {
    this.module = module;
    this.core = new Core(module, { exchange: this.venue, network: this.network }, (a) => this.act(a), (why) => this.fell(why));
  }

  async start(): Promise<void> {
    const clock = this.setClock().catch(() => {});
    this.open(await this.load!());
    await Promise.all([this.begin(), clock]);
    this.started = true;
    // Only one that started is kept: another would ask after its exchange for nobody.
    this.leave = this.reach.route.start();
    this.feeds[0]!.start();
  }

  private async begin(): Promise<void> {
    const no = await this.core.ask({ do: 'start' });
    if (no) throw new Error(no.fell ?? no);
  }

  setClock(): Promise<void> {
    return this.own.clock(this);
  }

  /** The core stopped on a fault of its own. Whatever waited was told so; another is opened, and reads the accounts afresh. */
  private async fell(why: string): Promise<void> {
    console.error(`${this.name}: ${why}`);
    if (this.closed || !this.started) return;
    for (const c of this.conns.values()) c.close();
    this.env.say({ t: 'error', message: `${this.name}: tradoor's order core stopped on a fault of its own and is starting again. Check your orders` });
    this.notes.clear();
    // Again at once, and ever later where it does not stay up.
    await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 2 ** this.falls++)));
    if (this.closed) return;
    this.open(this.module);
    for (const f of this.follows) this.core.tell(f);
    for (const [owner, coins] of this.wants) this.core.tell({ do: 'want', owner, coins });
    for (let n = 1; ; n++) {
      const no = await this.begin().then(() => null, words);
      if (no === null || this.closed) break;
      // Stopped once more: the next one is on its way already.
      if (no === FELL) return;
      await new Promise((r) => setTimeout(r, Math.min(60_000, 5_000 * n)));
    }
    if (!this.closed) for (const c of this.conns.values()) c.join();
  }

  add(conn: Conn): void {
    const c = conn as CoreConn;
    this.conns.set(c.ref.id, c);
    c.join();
  }

  remove(id: string): void {
    this.core.tell({ do: 'remove', account: id });
    this.conns.get(id)?.close();
    this.conns.delete(id);
  }

  close(): void {
    this.closed = true;
    this.leave();
    for (const f of this.feeds) f.stop();
    this.core?.tell({ do: 'close' });
    for (const c of this.conns.values()) c.close();
    this.core?.close(LEFT);
  }

  number = (): number => ++this.count;

  // ---- what the core wants done ----

  protected act(a: Exclude<Act, { do: 'done' }>): void {
    switch (a.do) {
      case 'say':
        return this.say(a.m);
      case 'read':
        return void this.answer(a.id, this.read(`${this.host}${a.path}`));
      case 'afresh':
        return void this.answer(a.id, this.setClock().then(() => ''));
      case 'follow':
        return this.feeds[a.feed]!.follow(new Set(a.topics));
      case 'note':
        return this.note(a);
      case 'expires':
        return this.env.expires?.(a.account, a.until);
    }
    const c = this.conns.get(a.account);
    if (c) c.act(a);
    else if ('id' in a) this.core.reply(a.id, false, 0, 'This account is not connected: nothing was sent');
  }

  /** Something the core waits for: its text, or in words why it did not come. */
  async answer(id: number, came: Promise<string>): Promise<void> {
    const said = await came.then((text) => [true, text] as const, (e) => [false, words(e)] as const);
    this.core.reply(id, said[0], 0, said[1]);
  }

  private say(m: any): void {
    if (m.t === 'markets') {
      this.markets = new Map((m.markets as (MarketInfo & { tick: number })[]).map((x) => [x.coin, x]));
      m = { ...m, markets: m.markets.map(({ tick: _, ...x }: { tick: number }) => x) };
    }
    this.env.say(m);
  }

  private note(a: With<'note'>): void {
    if (a.what !== null) this.notes.set(a.n, this.env.activity(a.account, a.what));
    const note = this.notes.get(a.n);
    if (a.state !== 'sent') this.notes.delete(a.n);
    if (a.late) note?.(a.state, a.detail, true);
    else note?.(a.state, a.detail);
  }

  /** Public REST; the exchange's refusal of this network thrown in words. */
  protected async read(url: string): Promise<string> {
    const res = await this.reach.get(url);
    // By tradoor's server it is the server that was refused, not the user's connection.
    if (res.status === 451 || res.status === 403) throw new Error(this.reach.blocked || this.reach.relayed ? `${this.name} refused tradoor's server (${res.status})` : `${this.name} does not serve this network (${res.status})`);
    const text = await res.text().catch(() => '');
    if (res.ok && text) return text;
    const said = await new Response(text).json().catch(() => null);
    throw new Error(said?.msg ?? said?.error ?? `${this.name} answered ${res.status}`);
  }

  setLink = (link: Link): void => {
    if (this.link === link) return;
    this.link = link;
    this.env.say({ t: 'link', venue: this.venue, network: this.network, link });
  };
  sayRtt = (ms: number, relayed: boolean): void => this.env.say({ t: 'rtt', venue: this.venue, network: this.network, ms, relayed });

  // ---- what is followed, and prices ----

  follow(coins: string[], tickets: { account: string; coin: string }[], ladders: string[] = []): void {
    this.follows = [{ do: 'follow', coins: [...coins, ...tickets.map((t) => t.coin)], ladders }];
    this.core.tell(this.follows[0]!);
  }

  want(owner: string, coins: string[]): void {
    if (coins.length) this.wants.set(owner, coins);
    else this.wants.delete(owner);
    this.core.tell({ do: 'want', owner, coins });
  }

  /** The best prices as they are this moment. */
  get books(): Books {
    if (this.seen.at !== this.core.turns) this.seen = { at: this.core.turns, books: this.core.look({ of: 'books' }) ?? {} };
    return this.seen.books;
  }

  candles(coin: string, tf: string, count: number): Promise<Candle[]> {
    return this.core.ask({ do: 'candles', coin, tf, count }).then(thrown);
  }

  best(coin: string): Promise<{ bid: number; ask: number }> {
    return this.core.ask({ do: 'best', coin }).then(thrown);
  }
}

/** An answer, or its fault thrown. */
const thrown = (a: any): any => {
  const no = a?.error ?? a?.fell;
  if (no) throw new Error(no);
  return a;
};

export class CoreConn implements Conn {
  /** The account's sockets, by the core's numbers for them. */
  lines: Line[];
  private n = 0;
  private on = false;
  private at = -1;
  private last: AccountState = emptyState();
  private fillsAt = 0;

  constructor(
    private is: AccountRef,
    readonly hub: CoreHub,
  ) {
    this.lines = hub.own.lines(this);
  }

  get ref(): AccountRef {
    return this.is;
  }
  set ref(ref: AccountRef) {
    this.is = ref;
    this.core.tell({ do: 'is', ...this.known() });
  }
  private known = () => ({ account: this.is.id, label: this.is.label, trades: this.is.mode === 'trade', until: this.is.validUntil });

  protected get core(): Core {
    return this.hub.core;
  }

  /** The account as the core has it this moment; its fills, up to two thousand, only where they changed. */
  get state(): AccountState {
    if (this.at === this.core.turns) return this.last;
    this.at = this.core.turns;
    const s = this.core.look({ of: 'state', account: this.is.id, seen: this.fillsAt });
    if (s) {
      const { fillsAt, ...state } = s;
      this.fillsAt = fillsAt;
      this.last = { ...state, fills: state.fills ?? this.last.fills };
    }
    return this.last;
  }

  /** The core takes the account, and asks for its lines. */
  join(): void {
    this.n = this.hub.number();
    this.fillsAt = 0;
    this.last = { ...this.last, fills: [] };
    this.core.tell({ do: 'add', n: this.n, ...this.known() });
  }

  subscribe(): void {}
  unsubscribe(): void {
    this.hub.remove(this.is.id);
  }

  close(): void {
    this.on = false;
    for (const l of this.lines) l.stop();
  }

  // ---- its lines ----

  /** What a line tells the core: that it is open, or closed; up and logged in; that it would not; and what it hears. */
  line = (line: number) => ({
    link: (l: Link) => this.on && this.core.tell({ do: 'line', account: this.is.id, line, open: l === 'open' }),
    up: () => this.core.tell({ do: 'up', account: this.is.id, line }),
    down: (why: string, first: boolean) => this.core.tell({ do: 'down', account: this.is.id, line, why, first }),
    hear: (text: string) => this.core.line(this.n, line, text),
  });

  creds = (quiet = false): Promise<Creds> => credsOf(this.hub.env, this.is.id, quiet);

  act(a: With<'fresh' | 'lines' | 'unlock' | 'ready' | 'ask' | 'tell' | 'rest'>): void {
    switch (a.do) {
      case 'fresh':
        return this.hub.env.say({ t: 'state', account: this.is.id, state: this.state });
      case 'lines':
        this.on = a.on;
        for (const l of this.lines) a.on ? l.start() : l.stop();
        return;
      case 'unlock':
        return void this.hub.answer(a.id, this.creds().then(() => ''));
      case 'ready':
        return void this.lines[a.line]!.soon().then((ok) => this.core.reply(a.id, ok, 0, ''));
      case 'tell':
        return this.lines[a.line]!.tell(a.text);
      case 'ask':
        return void this.asked(a);
      case 'rest':
        return void this.rest(a);
    }
  }

  /** Not on the list of what may be signed: a fault of tradoor's own, and nothing goes. */
  private refused(id: number, what: string): void {
    console.error(`${this.hub.name}: the core asked for ${what}, which it may not`);
    this.core.reply(id, false, 0, `tradoor does not send ${what}: nothing was sent`);
  }

  private async asked(a: With<'ask'>): Promise<void> {
    const { own, reach } = this.hub;
    if (!own.may.ask.includes(a.op)) return this.refused(a.id, a.op);
    const id = clientId();
    const m = await this.lines[a.line]!.ask(id, own.frame(id, a.op, a.text, reach.now()));
    this.core.reply(a.id, m.lost === undefined, 0, m.lost ?? JSON.stringify(m));
  }

  /** One request, signed here with the account's key, which goes no further than this. */
  private async rest(a: With<'rest'>): Promise<void> {
    const { own, reach, env, host } = this.hub;
    const method = a.post ? 'POST' : 'GET';
    if (!own.may[a.post ? 'post' : 'get'].includes(a.path)) return this.refused(a.id, `${method} ${a.path}`);
    const req = { method, path: a.path, query: a.query, body: a.body } as const;
    try {
      const r = await reach.signed(env, host, { ...req, ...(await own.sign(await this.creds(a.quiet), reach.now(), req)) }, !!this.is.bound, asItCame);
      // Left as it came, for the core to read.
      const text = typeof r.json === 'string' ? r.json : JSON.stringify(r.json);
      this.core.reply(a.id, r.refused === null, r.status, r.refused ?? text);
    } catch (e) {
      this.core.reply(a.id, false, 0, words(e));
    }
  }

  // ---- what is asked of it ----

  /** Its refusal in words, or null. */
  private ask = (what: { do: string; [k: string]: unknown }): Promise<string | null> => this.core.ask({ ...what, account: this.is.id }).then((no) => no?.error ?? no?.fell ?? no);

  place = (req: OrderRequest) => this.ask({ do: 'place', req });
  cancel = (orders: { coin: string; oid: number }[]) => this.ask({ do: 'cancel', orders });
  move = ({ coin, oid, buy }: OpenOrder, price: number) => this.ask({ do: 'move', order: { coin, oid, buy }, price });
  leverage = (coin: string, leverage: number, cross: boolean) => this.ask({ do: 'leverage', coin, leverage, cross });
  margin = (coin: string, usd: number) => this.ask({ do: 'margin', coin, usd });
  exits = (coin: string, tp: number | null, sl: number | null, share = 1) => this.ask({ do: 'exits', coin, tp, sl, share });
  flatten = (coin: string | null, guards: Guards, long?: boolean) => this.ask({ do: 'flatten', coin, guards, long });
  childPlace = (children: Child[], what: string | null) => this.ask({ do: 'childPlace', children, what });
  childMove = (child: Child, what: string | null) => this.ask({ do: 'childMove', child, what });
  childCancel = (children: Child[], what: string | null) => this.ask({ do: 'childCancel', children, what });
  childLook = (child: Child): Promise<Look> => this.ask({ do: 'childLook', child }).then((l) => (l === FELL ? 'unanswered' : (l as Look)));
  childState = (child: Child): ChildNow => this.core.look({ of: 'child', account: this.is.id, id: child.id }) ?? { open: false, remaining: 0, filled: 0, avg: 0, known: false };
  // Never none: an algo keeps it, and may ask while the core starts again.
  childId = (_coin: string, market = false): string => this.core.look({ of: 'id', account: this.is.id, market }) ?? clientId('', market);
  tick = (coin: string): number => this.hub.markets.get(coin)?.tick ?? 0;
  history = (): Promise<PastOrder[]> => this.core.ask({ do: 'history', account: this.is.id }).then(thrown);
  fundingHistory = (since: number): Promise<FundingPay[]> => this.core.ask({ do: 'funding', account: this.is.id, since }).then(thrown).then((list: FundingPay[]) => list.map((p) => ({ ...p, rate: p.rate ?? NaN })));
}
