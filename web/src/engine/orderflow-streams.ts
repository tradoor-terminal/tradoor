/**
 * Every trade with the side that took it, and the order book, for the DOM and
 * tape panels and footprints recorded in the browser: sockets of their own, so
 * the charts' sockets carry none of it. Sizes are as
 * the exchange sends them; a swap's on OKX, Gate, HTX or BloFin are contracts, turned
 * into coins by the reader (lib/orderflow).
 */
import type { Venue } from '../lib/markets';
import { book } from '../venues/kit-frames';
import * as binance from '../venues/binance/flow';
import * as bybit from '../venues/bybit/flow';
import * as okx from '../venues/okx/flow';
import * as bitget from '../venues/bitget/flow';
import * as hyperliquid from '../venues/hyperliquid/flow';
import * as kraken from '../venues/kraken/flow';
import * as lighter from '../venues/lighter/flow';
import { Connection, type Json, type Protocol, type StreamListener, type StreamMsg } from './streams';

export { book };

export type FlowKind = 'prints' | 'book';










/** Sockets by name; the relay's names where it has the same socket. */
const SOCKETS: Record<string, () => Protocol> = Object.assign({}, binance.FLOW, bybit.FLOW, okx.FLOW, bitget.FLOW, hyperliquid.FLOW, kraken.FLOW, lighter.FLOW);

export function socketFor(venue: Venue, kind: FlowKind): string {
  if (venue === 'binance-perp' && kind === 'book') return 'binance-perp-book';
  if (venue.startsWith('okx')) return 'okx-public';
  if (venue.startsWith('bitget')) return 'bitget';
  if (venue === 'hyperliquid-perp') return 'hyperliquid';
  if (venue === 'lighter-perp') return 'lighter';
  return venue;
}

/** Whether a venue's book arrives as changes only, to be laid over a REST snapshot. */
export const bookFromRest = (venue: Venue): boolean => venue.startsWith('binance') || venue.startsWith('aster');

/** Whether every message is the whole book, so what changed has to be worked out. */
export const wholeBook = (venue: Venue): boolean => venue === 'hyperliquid-perp' || /^(gate|htx|bitstamp|bingx|bitunix)-/.test(venue);

/** Where a venue whose book comes from REST keeps it. */
export function depthUrl(venue: Venue, native: string): string {
  const host = venue === 'binance-perp' ? 'https://fapi.binance.com/fapi/v1' : venue === 'aster-perp' ? 'https://fapi.asterdex.com/fapi/v1' : venue === 'aster-spot' ? 'https://sapi.asterdex.com/api/v1' : 'https://api.binance.com/api/v3';
  return `${host}/depth?symbol=${native}&limit=1000`;
}

/**
 * The newer exchanges' sockets are in a file of their own, fetched with the first
 * DOM, tape or footprint on one: a chart loads this file, so they would otherwise
 * be in every visitor's first download.
 */
let more: Promise<void> | null = null;
export function loadMoreSockets(): Promise<void> {
  more ??= import('./orderflow-venues').then(
    (m) => void Object.assign(SOCKETS, m.SOCKETS),
    (e) => {
      more = null;
      throw e;
    },
  );
  return more;
}

export class OrderFlowHub {
  private readonly connections = new Map<string, Connection>();

  /** `symbol` is the exchange's own name (lib/native). Nothing for an index. */
  subscribe(venue: Venue, kind: FlowKind, symbol: string, listener: StreamListener): () => void {
    const socket = socketFor(venue, kind);
    const make = SOCKETS[socket];
    if (!make) return this.later(socket, listener, () => this.subscribe(venue, kind, symbol, listener));
    let conn = this.connections.get(socket);
    if (!conn) {
      conn = new Connection(make());
      this.connections.set(socket, conn);
    }
    const topic = conn.topic({ kind, symbol }, venue);
    // This exchange does not stream it, a book mostly: asked for, it would take the trades down with it.
    if (topic === '') {
      listener.state('stalled', false);
      return () => {};
    }
    // Quiet: a market nobody trades pushes nothing for minutes, and any frame
    // at all — the answer to a subscription, a pong — shows the socket is up.
    return conn.add(topic, listener, true);
  }

  /** `go` once the sockets are here, and again a few seconds on if they could not be fetched. */
  private later(socket: string, listener: StreamListener, go: () => () => void): () => void {
    let off: (() => void) | null = null;
    let dropped = false;
    listener.state('connecting', false);
    const fetchThem = (): void => {
      loadMoreSockets().then(
        () => {
          if (dropped) return;
          if (SOCKETS[socket]) off = go();
          else listener.state('stalled', false);
        },
        () => {
          if (!dropped) setTimeout(fetchThem, 5_000);
        },
      );
    };
    fetchThem();
    return () => {
      dropped = true;
      off?.();
    };
  }
}

/** For tests: one frame read by a socket's protocol. */
export function readFrame(socket: string, frame: Json): [string, StreamMsg][] {
  return readFrames(socket, [frame]);
}

/** For tests: frames read in turn by one socket's protocol, for those that keep track. */
export function readFrames(socket: string, frames: unknown[]): [string, StreamMsg][] {
  const out: [string, StreamMsg][] = [];
  const proto = SOCKETS[socket]!();
  for (const frame of frames) proto.read(frame as Json, (topic, msg) => out.push([topic, msg]));
  return out;
}

/** For tests: the topic and subscribe frames a spec makes. */
export function subscribeFrames(venue: Venue, kind: FlowKind, symbol: string): { topic: string; frames: unknown[] } {
  const proto = SOCKETS[socketFor(venue, kind)]!();
  const topic = proto.topic({ kind, symbol }, venue);
  return { topic, frames: proto.frames('subscribe', [topic]) };
}
