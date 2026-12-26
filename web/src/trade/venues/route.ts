/**
 * Whether an exchange's addresses answer this browser, or everything to it goes
 * through tradoor's relay. A network that blocks an exchange (a phone on an
 * Indonesian carrier) fails the same way as a line lost for a moment, so a
 * failure is not for good: while on the relay the exchange is tried again, soon
 * at first, and at once when the phone wakes or changes network. Once it
 * answers, each socket the relay carries is told, and moves back.
 */
import { onWake } from '../../engine/reach';

/** The waits between tries: a moment's loss is over soon, a real block is asked about rarely. */
const WAITS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
/** Waking tells of itself more than once (seen, then online): tries closer than this are one. */
const WAKE_GAP = 3_000;
/** One that answered this long before failing again is back to the short waits. */
const STEADY = 300_000;

export class Route {
  blocked = false;
  private tries = 0;
  private timer = 0;
  private trying = false;
  private triedAt = -Infinity;
  private backAt = -Infinity;
  private users = 0;
  private unwake = () => {};
  private listeners = new Set<() => void>();

  /** `answers`: a try of the exchange itself, false when it does not answer in time. */
  constructor(private answers: () => Promise<boolean>) {}

  /** In use, by a hub: tried again while blocked, until what this returns is called. A key looked at once needs no way back. */
  start(): () => void {
    if (!this.users++) {
      this.unwake = onWake(() => this.woken());
      if (this.blocked) this.later();
    }
    let on = true;
    return () => {
      if (!on) return;
      on = false;
      if (--this.users) return;
      this.unwake();
      clearTimeout(this.timer);
    };
  }

  /** Called each time the exchange answers again; returns what stops it. */
  onBack(f: () => void): () => void {
    this.listeners.add(f);
    return () => void this.listeners.delete(f);
  }

  /** It did not answer: the relay from here, until it does. */
  fail(): void {
    if (this.blocked) return;
    this.blocked = true;
    if (Date.now() - this.backAt > STEADY) this.tries = 0;
    this.later();
  }

  /** Straight to the exchange from here. */
  back(): void {
    if (!this.blocked) return;
    clearTimeout(this.timer);
    this.blocked = false;
    this.backAt = Date.now();
    for (const f of [...this.listeners]) f();
  }

  private later() {
    clearTimeout(this.timer);
    if (this.users) this.timer = setTimeout(() => void this.again(), WAITS[Math.min(this.tries++, WAITS.length - 1)]) as unknown as number;
  }

  private woken() {
    if (!this.blocked || Date.now() - this.triedAt < WAKE_GAP) return;
    this.tries = 0;
    void this.again();
  }

  private async again() {
    if (this.trying) return;
    this.trying = true;
    this.triedAt = Date.now();
    clearTimeout(this.timer);
    const ok = await this.answers().catch(() => false);
    this.trying = false;
    if (!this.blocked) return;
    if (ok) this.back();
    else this.later();
  }
}

/** The sockets the relay carries until their exchange answers again. One it always carries (a key bound to tradoor's server) is not among them. */
const RELAYED = new WeakMap<WebSocket, Route>();
export const byRelay = (ws: WebSocket, route: Route): WebSocket => (RELAYED.set(ws, route), ws);
export const routeOf = (ws: WebSocket | null): Route | undefined => (ws ? RELAYED.get(ws) : undefined);

/** The exchange was not reached at all: its network's doing, not its own refusal. */
export class Unreached extends Error {}

/** The waits before a line tries to move again where the exchange answers and would not have it: a login refused, keys locked. */
const MOVE_AGAIN = [60_000, 120_000, 300_000, 600_000];

/** How long a new line has to answer its first ping. */
const PROOF_MS = 4_000;

/** A new line's own ping answered in time, before anything is trusted to it: some networks let one open and pass nothing. */
export function proven(ws: WebSocket, ping: string, pong: (data: unknown) => boolean | Promise<boolean>): Promise<boolean> {
  return new Promise((resolve) => {
    const over = (yes: boolean) => {
      clearTimeout(timer);
      ws.onmessage = ws.onclose = null;
      resolve(yes);
    };
    const timer = setTimeout(() => over(false), PROOF_MS);
    ws.onmessage = async (e) => (await pong(e.data)) && over(true);
    ws.onclose = () => over(false);
    ws.send(ping);
  });
}

interface MoverOptions {
  /** Another line, as the first was opened: logged in, where it is an account's. */
  open: () => Promise<WebSocket>;
  ping: string;
  pong: (data: unknown) => boolean | Promise<boolean>;
  /** Nothing asked on the line in use waits for its answer. */
  idle?: () => boolean;
  /** The new line is the one in use from here on, and the old one let go. */
  take: (ws: WebSocket) => void;
}

/**
 * A line's way off tradoor's relay, once its exchange answers again. The new one is opened, logged in and proven while
 * the old one still carries, and takes over once no request waits on that: an answer comes on the line it was asked on.
 */
export class Mover {
  private line: WebSocket | null = null;
  private next: WebSocket | null = null;
  private moving = false;
  private tries = 0;
  private timer = 0;
  private off = () => {};

  constructor(private o: MoverOptions) {}

  /** The line in use from here on, or none. */
  use(ws: WebSocket | null): void {
    clearTimeout(this.timer);
    this.off();
    this.off = () => {};
    this.next?.close();
    this.next = null;
    this.line = ws;
    const route = routeOf(ws);
    if (!route) return void (ws && (this.tries = 0));
    this.off = route.onBack(() => void this.move());
    // It may have answered again while the relay was opening.
    void this.move();
  }

  private async move() {
    const old = this.line;
    const route = routeOf(old);
    if (!route || route.blocked || this.moving || this.next) return;
    this.moving = true;
    clearTimeout(this.timer);
    let ws: WebSocket | null = null;
    let reached = true;
    try {
      ws = await this.o.open();
      reached = !routeOf(ws) && (await proven(ws, this.o.ping, this.o.pong));
    } catch (e) {
      reached = !(e instanceof Unreached);
    }
    this.moving = false;
    // The old one closed meanwhile: what took its place may be the relay's too.
    if (this.line !== old) return ws?.close(), void this.move();
    if (ws && reached) return (this.next = ws), this.take();
    ws?.close();
    // Not reached after all: the relay goes on, and says when to try again. Turned away, or its keys locked: later, by itself.
    if (!reached) route.fail();
    else this.timer = setTimeout(() => void this.move(), MOVE_AGAIN[Math.min(this.tries++, MOVE_AGAIN.length - 1)]) as unknown as number;
  }

  /** The new line takes over if it is ready and nothing waits on the old: asked again as each request gets its answer. */
  take(): void {
    const ws = this.next;
    if (!ws || this.o.idle?.() === false) return;
    this.next = null;
    // Closed while it waited: another.
    if (ws.readyState !== WebSocket.OPEN) return void this.move();
    this.o.take(ws);
  }
}
