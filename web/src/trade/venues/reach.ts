/**
 * The way to an exchange that takes signed requests straight from a page
 * (Binance, Bybit, OKX): its market data, an account's requests and its
 * sockets all go from this browser to the exchange, never through tradoor.
 * Only where a network blocks the exchange's names does tradoor's server
 * stand in: the market relay for what is public, `/api/trade/{exchange}` and
 * a ticketed socket for an account's own (bins/server/src/trade_relay.rs),
 * signed here all the same.
 *
 * BingX and Bitunix answer no page's REST at all, only its sockets: theirs
 * goes through tradoor's server always (`relayed`), signed here too, and the
 * sockets straight to the exchange as the others' do.
 *
 * Beside it, what keeps a socket: `Feed`, a public one that follows topics,
 * and `Line`, an account's, whose requests find their answers.
 */
import { onWake } from '../../engine/reach';
import type { Link } from '../protocol';
import { WAKE_MS } from './alive';
import type { Env } from './common';
import { carry, exactly, type Carried } from './rest';

/** How long an exchange itself gets to answer before its network is taken for blocked: a blocked name fails at once or hangs. */
const DIRECT_MS = 4_000;
/** And its socket, where nothing but the socket says whether the name is blocked. */
const DIRECT_WS_MS = 8_000;
/** The relay's handshake crosses Cloudflare and the server: more time on a slow line. */
const RELAY_MS = 20_000;
const RELAY_REST_MS = 15_000;
/** How long an order waits for its answer, and for its socket before it goes over REST. */
const ANSWER_MS = 10_000;
export const SOCKET_WAIT_MS = 100;
/** How often a line whose time is shown is timed. */
const TIMED_MS = 5_000;

const wsOrigin = () => self.location.origin.replace(/^http/, 'ws');

/** A socket, open, or an error in the time given. */
function opened(url: string, ms: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => (ws.close(), reject(new Error('no answer'))), ms);
    ws.onopen = () => (clearTimeout(timer), (ws.onerror = ws.onclose = null), resolve(ws));
    ws.onerror = ws.onclose = () => (clearTimeout(timer), reject(new Error('closed')));
  });
}

/** A signed request, ready to go: its query and body as they were signed. */
export interface Signed {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  query?: string;
  body?: string;
  headers: Record<string, string>;
  /** tradoor's partner code, on what goes straight to the exchange: tradoor's server adds its own, and refuses one sent to it. */
  partner?: Record<string, string>;
}

/** An account's socket where the exchange is blocked: which of its streams, and Binance's listen key. */
export interface Relayed {
  env: Env;
  line?: string;
  key?: string;
}

export class Reach {
  /** The browser cannot reach the exchange here: found on the first read that fails, and kept while the page is open. */
  blocked = false;
  /** The exchange's clock less this device's, ms: a request is signed with its time, and one too far off is refused. */
  private skew = 0;

  constructor(
    readonly name: string,
    /** By the server's name for it. */
    readonly exchange: string,
    readonly demo: boolean,
    /** It answers no page: its REST goes through tradoor's server, and a socket that will not open does too. */
    readonly relayed = false,
  ) {}

  /** The time as the exchange has it. */
  now = (): number => Date.now() + this.skew;

  /** Reads the exchange's clock; a device within half a second of it is left alone. */
  async clock(url: string, read: (answer: any) => number): Promise<void> {
    // Timed from the request that was answered: a blocked name may hang for seconds before the way round is taken, and
    // counted in, they put every request's stamp seconds ahead, which Bybit and Binance refuse past one.
    const { res, sent } = await this.ask(url);
    const at = read(await res.json());
    this.set(at, sent);
  }

  /** The exchange's time, read at some moment between `from` and now by this device's clock. One that fits in there is not off. */
  set(at: number, from = Date.now()): void {
    const now = Date.now();
    const off = at - (from + now) / 2;
    if (Number.isFinite(off) && at > 0) this.skew = Math.abs(off) <= 500 || (at >= from && at <= now) ? 0 : Math.round(off);
  }

  /** A plain GET of public market data: the exchange's own, or through tradoor's relay where it is blocked. */
  get = (url: string): Promise<Response> => this.ask(url).then((a) => a.res);

  /** The same, with when the request that was answered was sent. */
  private async ask(url: string): Promise<{ res: Response; sent: number }> {
    let sent = Date.now();
    const found = !this.blocked;
    if (!this.blocked && !this.relayed) {
      // The wait is for an answer to begin: a long list may take longer to arrive on a slow line, and that is no block.
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), DIRECT_MS);
      try {
        return { res: await fetch(url, { signal: abort.signal }), sent };
      } catch {
        // An answer a page may not read is an answer: the exchange itself turns this network away (a country it does
        // not serve), and tradoor is no way around that.
        if (await fetch(url, { mode: 'no-cors', signal: AbortSignal.timeout(DIRECT_MS) }).then(() => true, () => false)) throw new Error(`${this.name} does not serve this network`);
        this.blocked = true;
      } finally {
        clearTimeout(timer);
      }
    }
    // tradoor's own server gives the exchange ten seconds: one that says nothing for longer never will.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), RELAY_REST_MS);
    sent = Date.now();
    try {
      return { res: await fetch(`/api/relay/rest?url=${encodeURIComponent(url)}`, { signal: abort.signal }), sent };
    } catch (e) {
      // Neither way: no network at all, which says nothing of the exchange's name. The short way is tried again.
      if (found) this.blocked = false;
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  /** One signed request to the private REST API: its answer, or why none came. Never sent twice. With `through`, a key bound to tradoor's server: always through it. */
  async signed(env: Env, host: string, { partner, ...req }: Signed, through = false): Promise<Carried> {
    if (this.blocked || this.relayed || through) return carry(env, this.exchange, this.demo, req, exactly);
    const none = (refused: string): Carried => ({ json: null, status: 0, refused });
    const check = req.method === 'GET' ? '' : ': check the order before sending it again';
    const abort = new AbortController();
    let late = false;
    const timer = setTimeout(() => ((late = true), abort.abort()), ANSWER_MS);
    try {
      const res = await fetch(`${host}${req.path}${req.query ? `?${req.query}` : ''}`, {
        method: req.method,
        headers: { ...req.headers, ...partner, ...(req.body ? { 'content-type': 'application/json' } : {}) },
        ...(req.body ? { body: req.body } : {}),
        signal: abort.signal,
      });
      const json = await res.text().then(exactly).catch(() => null);
      return json === null ? { json, status: res.status, refused: `${this.name} answered ${res.status}${res.status >= 500 ? check : ''}` } : { json, status: res.status, refused: null };
    } catch {
      return none(late ? `${this.name} did not answer in 10 s${check}` : `${this.name} could not be reached${check}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A public socket: the exchange's, or tradoor's market relay by the stream's name there (none for a demo's). */
  async stream(direct: string, relay: string): Promise<WebSocket> {
    const round = () => opened(`${wsOrigin()}/api/relay/ws?venue=${relay}`, RELAY_MS);
    if (this.demo) return opened(direct, RELAY_MS);
    return this.blocked ? round() : this.relayed ? this.orRound(direct, round) : opened(direct, RELAY_MS);
  }

  /** Straight to the exchange; or, where that fails and the way round works, the way round from now on. */
  private async orRound(direct: string, round: () => Promise<WebSocket>): Promise<WebSocket> {
    try {
      return await opened(direct, DIRECT_WS_MS);
    } catch {
      const ws = await round();
      this.blocked = true;
      return ws;
    }
  }

  /** An account's socket: the exchange's own, or through tradoor's server with a ticket asked for with the session (a socket carries no header). */
  async socket(direct: string, relayed: Relayed, through = false): Promise<WebSocket> {
    if (this.blocked || through) return this.ticketed(relayed);
    if (this.relayed) return this.orRound(direct, () => this.ticketed(relayed));
    return opened(direct, RELAY_MS).catch((e) => Promise.reject(new Error(`${this.name} could not be reached: ${words(e)}`)));
  }

  private async ticketed(relayed: Relayed): Promise<WebSocket> {
    const res = await fetch(`/api/trade/${this.exchange}/ticket`, { method: 'POST', headers: relayed.env.auth() });
    const j = await res.json().catch(() => null);
    if (typeof j?.ticket !== 'string') throw new Error(j?.error ?? `tradoor's server answered ${res.status}`);
    const q = [`ticket=${j.ticket}`, ...(relayed.line ? [`line=${relayed.line}`] : []), ...(relayed.key ? [`key=${relayed.key}`] : []), ...(this.demo ? ['demo=true'] : [])];
    return opened(`${wsOrigin()}/api/relay/ws/trade/${this.exchange}?${q.join('&')}`, RELAY_MS).catch(() => Promise.reject(new Error(`${this.name} could not be reached, nor through tradoor`)));
  }
}

export const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const parse = (d: unknown): any => {
  try {
    return exactly(String(d));
  } catch {
    return null;
  }
};

/** A gzipped frame's text. */
const unpacked = (data: Blob): Promise<string> => new Response(data.stream().pipeThrough(new DecompressionStream('gzip'))).text();

interface WireOptions {
  open: () => Promise<WebSocket>;
  /** Sent every so often: it keeps the socket, times the line, and shows one that died without a word. */
  ping: { every: number; text: string; pong: (raw: string, m: any) => boolean };
  /** What answers the exchange's own ping, where this frame is one. */
  pong?: (raw: string, m: any) => unknown;
  /** Everything that is neither a pong nor an answer. */
  hear: (m: any) => void;
  link?: (l: Link) => void;
  /** The line's round trip, ms. */
  rtt?: (ms: number) => void;
}

/** A socket kept open: opened again when it closes or falls silent. */
abstract class Wire<O extends WireOptions> {
  protected ws: WebSocket | null = null;
  protected on = false;
  private tries = 0;
  private timer = 0;
  private pinger = 0;
  private pingAt = 0;
  /** Pinged and answered since it opened or woke. The first answer waits for the server's own line, or the phone's radio: another is timed. */
  private warm = false;
  private heard = 0;
  /** Waiting for the answer to the ping sent as the page woke. */
  private proof = 0;
  private unwake = () => {};
  /** Counts the openings, so one stopped or replaced while it opened is let go. */
  private turn = 0;
  /** The waits before another try, ms. */
  protected abstract readonly waits: number[];

  constructor(protected o: O) {}

  get live(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (this.on) return;
    this.on = true;
    this.unwake = onWake(() => this.wake());
    void this.connect();
  }

  stop(): void {
    this.on = false;
    this.unwake();
    this.turn++;
    clearTimeout(this.timer);
    this.letGo();
  }

  /** Closed and opened afresh, now. */
  restart(): void {
    if (!this.on) return;
    this.turn++;
    clearTimeout(this.timer);
    this.letGo();
    void this.connect();
  }

  /** The page is back in view or on another network: a try that waits its turn goes now, and an open socket answers a ping, or is replaced. */
  private wake(): void {
    if (!this.ws) return void (this.timer && this.connect());
    if (this.proof) return;
    this.warm = false;
    this.pingAt = performance.now();
    this.send(this.o.ping.text);
    this.proof = setTimeout(() => this.restart(), WAKE_MS) as unknown as number;
  }

  protected send(m: unknown): void {
    if (this.live) this.ws!.send(typeof m === 'string' ? m : JSON.stringify(m));
  }

  private async connect() {
    const turn = ++this.turn;
    clearTimeout(this.timer);
    this.timer = 0;
    this.o.link?.('connecting');
    let ws: WebSocket;
    try {
      ws = await this.o.open();
    } catch (e) {
      if (turn !== this.turn) return;
      this.o.link?.('closed');
      this.failed(words(e), this.tries === 0);
      // Locked keys ask nothing of the exchange: looked at again soon, for as long as they stay so.
      return this.again(/locked/.test(words(e)) ? 5_000 : this.waits[Math.min(this.tries++, this.waits.length - 1)]!);
    }
    if (turn !== this.turn) return ws.close();
    this.ws = ws;
    this.tries = 0;
    this.pingAt = 0;
    this.warm = false;
    this.heard = Date.now();
    let last: Promise<unknown> = Promise.resolve();
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      if (!(e.data instanceof Blob)) return this.read(e.data);
      const text = Promise.all([unpacked(e.data), last]);
      last = text.then(([t]) => this.ws === ws && this.read(t)).catch((e) => console.error(e));
    };
    ws.onerror = null;
    ws.onclose = () => this.ws === ws && this.dropped();
    this.pinger = setInterval(() => this.beat(), this.o.rtt ? Math.min(TIMED_MS, this.o.ping.every) : this.o.ping.every) as unknown as number;
    this.o.link?.('open');
    this.opened();
    this.beat();
  }

  private beat() {
    // Nothing heard over two pings, the laptop asleep among other reasons: the line is dead, whatever the socket says.
    if (Date.now() - this.heard > this.o.ping.every * 2.5) return this.dropped();
    this.time();
  }

  private time() {
    this.pingAt ||= performance.now();
    this.send(this.o.ping.text);
  }

  private read(raw: unknown) {
    this.heard = Date.now();
    const m = parse(raw);
    const back = this.o.pong?.(String(raw), m);
    if (back !== undefined) this.send(back);
    else if (this.o.ping.pong(String(raw), m)) {
      if (this.pingAt && this.warm) this.o.rtt?.(Math.round(performance.now() - this.pingAt));
      this.pingAt = 0;
      clearTimeout(this.proof);
      this.proof = 0;
      if (!this.warm && this.o.rtt) this.time();
      this.warm = true;
    } else if (m) this.told(m);
  }

  private dropped() {
    this.letGo();
    if (this.on) this.again(1000);
  }

  private again(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.on && void this.connect(), ms) as unknown as number;
  }

  private letGo() {
    clearInterval(this.pinger);
    clearTimeout(this.proof);
    this.proof = 0;
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    ws.onclose = ws.onmessage = null;
    ws.close();
    this.o.link?.('closed');
    this.lost();
  }

  protected told(m: any): void {
    this.o.hear(m);
  }
  protected abstract opened(): void;
  protected failed(_why: string, _first: boolean): void {}
  protected lost(): void {}
}

/** A public socket, following the topics asked for; open while there are any, or always. */
export class Feed extends Wire<WireOptions & { ask: (on: boolean, topics: string[]) => unknown; most: number; hello?: unknown; always?: boolean; gap?: number }> {
  protected readonly waits = [1000, 2000, 5000, 10_000];
  private topics = new Set<string>();
  private followed = 0;
  private later = 0;

  /** These topics, no others: only what changes is asked for; no sooner than `gap` ms after the last, where the exchange closes a line that asks too often. */
  follow(next: Set<string>): void {
    clearTimeout(this.later);
    const early = this.followed + (this.o.gap ?? 0) - Date.now();
    if (early > 0) return void (this.later = setTimeout(() => this.follow(next), early) as unknown as number);
    this.followed = Date.now();
    const had = this.topics;
    this.topics = next;
    this.ask(false, [...had].filter((t) => !next.has(t)));
    this.ask(true, [...next].filter((t) => !had.has(t)));
    if (next.size || this.o.always) this.start();
    else this.stop();
  }

  private ask(on: boolean, topics: string[]) {
    for (let i = 0; i < topics.length; i += this.o.most) this.send(this.o.ask(on, topics.slice(i, i + this.o.most)));
  }

  protected opened() {
    if (this.o.hello) this.send(this.o.hello);
    this.ask(true, [...this.topics]);
  }
}

/** What stands for an answer that never came. */
export interface Lost {
  lost: string;
}

interface LineOptions extends WireOptions {
  name: string;
  /** The request a message answers, by the id it was asked with. */
  id: (m: any) => string | undefined;
  /** Open, and logged in. */
  up?: () => void;
  /** It would not open: why, and whether that is the first try's word. */
  down?: (why: string, first: boolean) => void;
}

/** An account's socket: opened and logged in by `open`, its requests matched with their answers. */
export class Line extends Wire<LineOptions> {
  protected readonly waits = [5_000, 15_000, 30_000, 60_000];
  private waiting = new Map<string, (m: any) => void>();
  private ready!: Promise<void>;
  private readyNow!: () => void;

  constructor(o: LineOptions) {
    super(o);
    this.renew();
  }

  private renew() {
    this.ready = new Promise((r) => (this.readyNow = r));
  }

  /** Logged in, or it is within 100 ms. */
  async soon(): Promise<boolean> {
    if (this.live) return true;
    await Promise.race([this.ready, new Promise((r) => setTimeout(r, SOCKET_WAIT_MS))]);
    return this.live;
  }

  /** One request and its answer: a request that got none may have been taken all the same, so it is never sent again. */
  ask(id: string, m: unknown): Promise<any> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.waiting.delete(id) && resolve({ lost: `${this.o.name} did not answer in 10 s: check the order before sending it again` } satisfies Lost), ANSWER_MS);
      this.waiting.set(id, (answer) => (clearTimeout(timer), resolve(answer)));
      this.send(m);
    });
  }

  tell(m: unknown): void {
    this.send(m);
  }

  protected override told(m: any) {
    const id = this.o.id(m);
    const w = id === undefined ? undefined : this.waiting.get(id);
    if (!w) return this.o.hear(m);
    this.waiting.delete(id!);
    w(m);
  }

  protected opened() {
    this.readyNow();
    this.o.up?.();
  }

  protected override failed(why: string, first: boolean) {
    this.o.down?.(why, first);
  }

  protected override lost() {
    this.renew();
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of waiting) w({ lost: `The line to ${this.o.name} closed: check the order before sending it again` } satisfies Lost);
  }
}

/** A socket's first answer to a login: `read` says done (null), refused (in words) or not it (undefined). */
export function loggedIn(ws: WebSocket, name: string, login: unknown, read: (m: any) => string | null | undefined): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const over = (why: string | null) => {
      clearTimeout(timer);
      ws.onmessage = ws.onclose = null;
      if (why === null) return resolve(ws);
      ws.close();
      reject(new Error(why));
    };
    const timer = setTimeout(() => over(`${name} did not answer the login`), ANSWER_MS);
    ws.onmessage = (e) => {
      const m = parse(e.data);
      const why = m ? read(m) : undefined;
      if (why !== undefined) over(why);
    };
    ws.onclose = () => over(`${name} closed the line during the login`);
    ws.send(JSON.stringify(login));
  });
}
