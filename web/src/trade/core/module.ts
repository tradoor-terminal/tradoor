/**
 * The order core (crates/order-wasm) as the trade worker holds it: one copy of
 * the module for an exchange on a network, text in and text out. It imports
 * nothing, so it can reach no network, storage or page; no key is ever handed
 * to it. What it wants done it says (`Act`), and `hub.ts` does it.
 */
interface Exports {
  memory: WebAssembly.Memory;
  or_room(len: number): number;
  or_out(): number;
  or_start(len: number, a: number, b: number): number;
  or_ask(now: number, len: number): void;
  or_look(now: number, len: number): number;
  or_feed(now: number, feed: number, len: number): void;
  or_line(now: number, account: number, line: number, len: number): void;
  or_reply(now: number, id: number, ok: number, status: number, len: number): void;
  or_turn(now: number): number;
  or_next(): number;
  /** In the tests' build alone. */
  or_check?(len: number): number;
}

/** What the core wants done (crates/order/src/run.rs). One with an `id` waits for `reply`. */
export type Act =
  | { do: 'say'; m: any }
  | { do: 'fresh'; account: string }
  | { do: 'unlock'; id: number; account: string }
  | { do: 'rest'; id: number; account: string; post: boolean; path: string; query: string; body: string; quiet: boolean }
  | { do: 'read'; id: number; path: string }
  | { do: 'afresh'; id: number }
  | { do: 'lines'; account: string; on: boolean }
  | { do: 'ready'; id: number; account: string; line: number }
  | { do: 'ask'; id: number; account: string; line: number; op: string; text: string }
  | { do: 'tell'; account: string; line: number; text: string }
  | { do: 'follow'; feed: number; topics: string[] }
  | { do: 'note'; n: number; account: string; what: string | null; state: 'sent' | 'ok' | 'refused'; detail: string; late: boolean }
  | { do: 'expires'; account: string; until: number }
  | { do: 'done'; id: number; answer: any };

/** Said of whatever was under way when the core stopped on a fault of its own. */
export const FELL = "tradoor's order core stopped on a fault of its own: check the order before sending it again";

const enc = new TextEncoder();
const dec = new TextDecoder();

/** The module, compiled once however many exchanges run on it. */
export const compiled = (url: string): Promise<WebAssembly.Module> => WebAssembly.compileStreaming(fetch(url)).catch(async () => WebAssembly.compile(await (await fetch(url)).arrayBuffer()));

export class Core {
  private readonly x: Exports;
  private asked = 0;
  private waiting = new Map<number, (answer: any) => void>();
  private todo: Act[] = [];
  private doing = false;
  private timer = 0;
  private due = -1;
  private over = false;
  /** Goes up with everything brought to it: what was looked at before is of before. */
  turns = 0;

  constructor(
    module: WebAssembly.Module,
    of: { exchange: string; network: string },
    private act: (a: Exclude<Act, { do: 'done' }>) => void,
    /** It stopped on a fault: this copy answers no more. */
    private fell: (why: string) => void,
  ) {
    this.x = new WebAssembly.Instance(module, {}).exports as unknown as Exports;
    const [a, b] = crypto.getRandomValues(new Uint32Array(2));
    if (!this.x.or_start(this.write(JSON.stringify(of)), a!, b!)) throw new Error(`The order core does not know ${of.exchange}`);
  }

  /** Written where the next call reads it; its length in bytes. */
  private write(text: string): number {
    // Short, it goes straight in, room made for its longest; long, its own bytes are counted first.
    if (text.length <= 65_536) return enc.encodeInto(text, this.room(text.length * 3)).written;
    const bytes = enc.encode(text);
    this.room(bytes.length).set(bytes);
    return bytes.length;
  }

  private room(bytes: number): Uint8Array {
    // Made before the memory is looked at: it may grow for it, and its old view is gone then.
    const at = this.x.or_room(bytes);
    return new Uint8Array(this.x.memory.buffer, at, bytes);
  }

  private read(len: number): string {
    if (!len) return '';
    const at = this.x.or_out();
    return dec.decode(new Uint8Array(this.x.memory.buffer, at, len));
  }

  /** Something brought to it, and all that follows from it done. */
  private bring(call: () => void): void {
    if (this.over) return;
    try {
      this.turns++;
      call();
      this.go();
    } catch (e) {
      this.stop(e);
    }
  }

  private go(): void {
    const said = this.read(this.x.or_turn(Date.now()));
    if (said) this.todo.push(...(JSON.parse(said) as Act[]));
    const next = this.x.or_next();
    if (next !== this.due) {
      clearTimeout(this.timer);
      this.due = next;
      if (next >= 0) this.timer = setTimeout(() => ((this.due = -1), this.bring(() => {})), Math.max(0, Math.ceil(next - Date.now()))) as unknown as number;
    }
    // What is done may bring it something more: that waits its turn, so all goes in the order it was asked for.
    if (this.doing) return;
    this.doing = true;
    try {
      for (let a = this.todo.shift(); a; a = this.todo.shift()) this.one(a);
    } finally {
      this.doing = false;
    }
  }

  private one(a: Act): void {
    if (a.do === 'done') {
      const w = this.waiting.get(a.id);
      this.waiting.delete(a.id);
      return w?.(a.answer);
    }
    try {
      this.act(a);
    } catch (e) {
      // A fault in one of them keeps none of the others.
      console.error(e);
    }
  }

  /** A fault inside it, or no memory or stack left for it, told apart from one of the host's own by its kind. */
  private stop(e: unknown): void {
    if (!(e instanceof WebAssembly.RuntimeError || e instanceof RangeError)) throw e;
    this.close(FELL);
    this.fell(this.x.or_check ? this.why() : String(e.message));
  }

  /** What the tests' build says of its fault. */
  private why(): string {
    return dec.decode(new Uint8Array(this.x.memory.buffer, this.x.or_out(), 400)).replace(/\0.*$/s, '');
  }

  /** Nothing more goes in or out; whatever waits is told why. */
  close(why: string): void {
    this.over = true;
    clearTimeout(this.timer);
    this.todo = [];
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of waiting) w({ fell: why });
  }

  /** Told something, with nothing to answer. */
  tell(what: { do: string; [k: string]: unknown }): void {
    this.bring(() => this.x.or_ask(Date.now(), this.write(JSON.stringify(what))));
  }

  /** Asked something: its answer, `{error}` for a fault to throw, `{fell}` where the core stopped on the way. */
  ask(what: { do: string; [k: string]: unknown }): Promise<any> {
    if (this.over) return Promise.resolve({ fell: FELL });
    const id = ++this.asked;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.tell({ ...what, id });
    });
  }

  /** Something looked at as it is now; undefined where there is no such thing. */
  look(what: { of: string; [k: string]: unknown }): any {
    if (this.over) return undefined;
    try {
      const said = this.read(this.x.or_look(Date.now(), this.write(JSON.stringify(what))));
      return said ? JSON.parse(said) : undefined;
    } catch (e) {
      return void this.stop(e);
    }
  }

  /** A message of a public feed, as it came. */
  feed(feed: number, text: string): void {
    this.bring(() => this.x.or_feed(Date.now(), feed, this.write(text)));
  }

  /** A message on an account's line, as it came. */
  line(account: number, line: number, text: string): void {
    this.bring(() => this.x.or_line(Date.now(), account, line, this.write(text)));
  }

  reply(id: number, ok: boolean, status: number, text: string): void {
    this.bring(() => this.x.or_reply(Date.now(), id, ok ? 1 : 0, status, this.write(text)));
  }

  /** Answers to a list of questions, JSON both ways (crates/order/src/check.rs), for the tests; null for a list it cannot read. */
  check(questions: string): string | null {
    return this.read(this.x.or_check!(this.write(questions))) || null;
  }
}
