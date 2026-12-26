/**
 * Every venue the trade worker can trade on, by name: how its hub (one per
 * network) and an account's connection on it are made. The worker knows no
 * venue but through this table, so adding an exchange is a module beside the
 * others, a line here and a line in `VENUE_INFO`.
 *
 * Each module is loaded the first time an account of its venue attaches:
 * training opens with the paper venue alone, none of the exchanges' code.
 */
import type { AccountRef, Network, Venue } from '../protocol';
import type { Signer } from '../signer';
import type { Conn, Env, Hub } from './common';

/** What some venues need from the worker: the signers, loaded once. */
export interface VenueDeps {
  hlSigner: () => Promise<Signer>;
  lighterSignerUrl: () => string;
}

export interface VenueModule {
  hub(network: Network, env: Env, deps: VenueDeps): Hub;
  conn(ref: AccountRef, hub: Hub): Conn;
}

const LOADERS: Record<Venue, () => Promise<VenueModule>> = {
  hyperliquid: async () => {
    const { HlConn, HlHub } = await import('./hl');
    return { hub: (n, env, d) => new HlHub(n, env, d.hlSigner), conn: (ref, hub) => new HlConn(ref, hub as InstanceType<typeof HlHub>) };
  },
  lighter: async () => {
    const { LighterConn, LighterHub } = await import('./lighter');
    return { hub: (n, env, d) => new LighterHub(n, env, d.lighterSignerUrl), conn: (ref, hub) => new LighterConn(ref, hub as InstanceType<typeof LighterHub>) };
  },
  bitget: async () => {
    const { BitgetConn, BitgetHub } = await import('./bitget');
    return { hub: (n, env) => new BitgetHub(n, env), conn: (ref, hub) => new BitgetConn(ref, hub as InstanceType<typeof BitgetHub>) };
  },
  gate: async () => {
    const { GateConn, GateHub } = await import('./gate');
    return { hub: (n, env) => new GateHub(n, env), conn: (ref, hub) => new GateConn(ref, hub as InstanceType<typeof GateHub>) };
  },
  binance: async () => {
    const { BinanceConn, BinanceHub } = await import('./binance');
    return { hub: (n, env) => new BinanceHub(n, env), conn: (ref, hub) => new BinanceConn(ref, hub as InstanceType<typeof BinanceHub>) };
  },
  bybit: async () => {
    const { BybitConn, BybitHub } = await import('./bybit');
    return { hub: (n, env) => new BybitHub(n, env), conn: (ref, hub) => new BybitConn(ref, hub as InstanceType<typeof BybitHub>) };
  },
  okx: async () => {
    const { OkxConn, OkxHub } = await import('./okx');
    return { hub: (n, env) => new OkxHub(n, env), conn: (ref, hub) => new OkxConn(ref, hub as InstanceType<typeof OkxHub>) };
  },
  bingx: async () => {
    const { BingxConn, BingxHub } = await import('./bingx');
    return { hub: (n, env) => new BingxHub(n, env), conn: (ref, hub) => new BingxConn(ref, hub as InstanceType<typeof BingxHub>) };
  },
  bitunix: async () => {
    const { BitunixConn, BitunixHub } = await import('./bitunix');
    return { hub: (n, env) => new BitunixHub(n, env), conn: (ref, hub) => new BitunixConn(ref, hub as InstanceType<typeof BitunixHub>) };
  },
  paper: async () => {
    const { PaperConn, PaperHub } = await import('./paper');
    return { hub: (n, env) => new PaperHub(n, env), conn: (ref, hub) => new PaperConn(ref, hub as InstanceType<typeof PaperHub>) };
  },
};

/** Those the order core in Rust runs too (`../core`), for a browser that has it on. */
const ON_CORE: Partial<Record<Venue, () => Promise<VenueModule>>> = {
  bybit: async () => (await import('../core/index')).ON_CORE.bybit,
};

const loaded = new Map<Venue, Promise<VenueModule>>();

/** A venue's module, loaded once: `core` says which of its two, the same all session. */
export function moduleOf(venue: Venue, core: boolean): Promise<VenueModule> {
  let m = loaded.get(venue);
  if (!m) {
    m = ((core && ON_CORE[venue]) || LOADERS[venue])();
    loaded.set(venue, m);
    // A failed load (a deploy in between) is tried again next time.
    m.catch(() => loaded.delete(venue));
  }
  return m;
}
