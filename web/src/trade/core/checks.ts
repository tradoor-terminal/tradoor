/**
 * The order core in the tests' hands: a hub and an account as `../venues/cex.harness.ts`
 * drives the TypeScript ones, on the build with the tests' ways into it
 * (crates/order, `checks`). So the same tests hold for both. Never in the app.
 */
import type { AccountRef, Network } from '../protocol.ts';
import { BYBIT } from './bybit.ts';
import { CoreConn, CoreHub, type Exchange } from './hub.ts';
import type { Act } from './module.ts';

// Deno's own, which the page's type check knows nothing of.
const { args, readFileSync } = (globalThis as any).Deno;

/** The exchanges the core runs, and whether the tests at hand are to run on it: `deno test … -- core=rust`. */
export const OWN: Record<string, Exchange> = { bybit: BYBIT };
let asked = args.includes('core=rust');
export const onCore = (name: string): boolean => asked && name in OWN;
/** Run on the core, or on the TypeScript, whatever was asked for. */
export async function run<T>(rust: boolean, what: () => Promise<T>): Promise<T> {
  const was = asked;
  asked = rust;
  return await what().finally(() => (asked = was));
}

let module: WebAssembly.Module | undefined;
export const compiled = () => (module ??= new WebAssembly.Module(readFileSync(new URL('../../wasm/order/checks.wasm', import.meta.url))));

/** What the core says of each order it sent: its id, and the refusal or null. */
type Sent = (id: string, no: string | null) => void;

class Hub extends CoreHub {
  onSent: Sent = () => {};
  poke = (what: string, v: unknown, spot = false) => this.core.tell({ do: 'poke', what, v, spot });

  protected override act(a: Exclude<Act, { do: 'done' }>): void {
    const { do: what, id, no } = a as unknown as { do: string; id: string; no: string | null };
    if (what === 'sent') this.onSent(id, no);
    else super.act(a);
  }
  /** Markets as the exchange lists them. */
  listed(rows: unknown[], spot: boolean): void {
    this.poke('markets', JSON.stringify({ retCode: 0, result: { list: rows } }), spot);
  }
  override get books(): any {
    const books = super.books as Record<string, unknown>;
    // One set by itself goes to the core too.
    return new Proxy(books, { set: (_, coin, b) => (this.poke('books', { [String(coin)]: b }), true) });
  }
  override set books(books: any) {
    this.poke('books', books);
  }
  set marks(marks: Record<string, number>) {
    this.poke('marks', marks);
  }
  get marks(): Record<string, number> {
    return {};
  }
  set followed(coins: Set<string>) {
    this.poke('followed', [...coins]);
  }
  get byCoin() {
    return this.markets;
  }
  get bySymbol() {
    return new Map([...this.markets].filter(([c]) => !c.includes('/')));
  }
  get spotBySymbol() {
    return new Map([...this.markets].filter(([c]) => c.includes('/')));
  }
  quote = (m: { coin: string }, bid: number, ask: number) => this.poke('quote', [m.coin, bid, ask]);
  mark = (m: { coin: string }, price: number) => this.poke('mark', [m.coin, price]);
}

class Conn extends CoreConn {
  private poke = (what: string, v: unknown) => this.core.tell({ do: 'poke', account: this.ref.id, what, v });
  private inner = () => this.core.look({ of: 'inner', account: this.ref.id }) ?? {};
  private do = (what: string) => this.core.ask({ do: what, account: this.ref.id });

  get loaded(): boolean {
    return this.inner().loaded;
  }
  set loaded(v: boolean) {
    this.poke('loaded', v);
  }
  get unreadUntil(): number {
    return this.inner().unreadUntil;
  }
  get reading(): boolean {
    return this.inner().reading;
  }
  set spotKnown(v: boolean) {
    this.poke('spotKnown', v);
  }
  set isolated(v: boolean) {
    this.poke('isolated', v);
  }
  set lag(v: number) {
    this.poke('lag', v);
  }
  get orders(): any {
    return this.lines[0];
  }
  get user(): any {
    return this.lines[1];
  }
  hear = (m: unknown) => this.line(1).hear(JSON.stringify(m));
  setHedge = (on: boolean) => this.poke('hedge', on);
  balance = (...v: number[]) => this.poke('balance', v);
  complain = (...v: unknown[]) => this.poke('complain', v);
  readAll = () => this.do('readAll');
  readAccount = () => this.do('readAccount');
  snapshot = () => this.do('snapshot');

  /** On these lines, up as they are, with no socket opened. */
  rigged(line: () => any): void {
    this.lines = [line(), line()];
    this.hub.add(this);
    this.poke('live', [true, true]);
    this.loaded = true;
  }
}

/** An exchange's hub on the core with its markets listed, nothing opened, and an account on it. */
export function coreVenue(name: string, network: Network, env: any, perps: unknown[], spots: unknown[], ref: AccountRef): { hub: any; conn: () => any } {
  const hub = new Hub(OWN[name]!, network, env);
  hub.open(compiled());
  hub.listed(perps, false);
  hub.listed(spots, true);
  return { hub, conn: () => new Conn(ref, hub) };
}
