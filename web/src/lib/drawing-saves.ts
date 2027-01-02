// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * A chart's drawings on their way to the server. The page shows a change at
 * once; here it is sent: of one drawing a request at a time, what changes
 * meanwhile put together in the next, so the last word is always the one kept
 * and a slider pulled along is a request or two a second, not one a step. While
 * the server cannot be reached (it is away some seconds at each new version, a
 * phone in a lift longer) nothing is given up: it is tried again until it is in.
 */
import type { DrawingPoint } from '../engine/protocol';
import { ApiError, type Drawing } from './api';
import type { DrawingChange } from './drawing-history';

/** Changes of one drawing are sent at least this far apart. */
const GAP_MS = 400;
/** After a try that did not reach the server, the next; the last of them over and over. */
const AGAIN_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

/** Whether the server never got to say: no connection, the front of it answering while it starts, or asked too often. */
export const unreached = (e: unknown): boolean => e instanceof ApiError && (e.status === 0 || e.status === 429 || (e.status > 501 && e.status < 600));

/** Points as they are kept: a time to the millisecond, a price to nine figures, finer than any tick. A brush stroke takes two thirds of the room. */
export const trimmed = (points: readonly DrawingPoint[]): DrawingPoint[] => points.map((p) => ({ ...p, time: Math.round(p.time), price: Number(p.price.toPrecision(9)) }));

type Made = Pick<Drawing, 'kind' | 'points'> & { label?: string | null };
const print = (d: Made) => JSON.stringify([d.kind, d.label || null, d.points.map((p) => [p.time, p.price])]);

/** What a create that got no answer left on the server after all, in the list read since: none is sent again then. `known`: those that are another's. */
export const arrived = (list: readonly Drawing[], made: Made, known: ReadonlySet<number>): Drawing | undefined => list.find((d) => !known.has(d.id) && print(d) === print(made));

export interface SavesTo<About> {
  update(id: number, patch: DrawingChange): Promise<Drawing>;
  remove(id: number): Promise<unknown>;
  /** It is in, and nothing newer of it waits. */
  saved(drawing: Drawing, about: About): void;
  /** The server heard it and said no. */
  refused(error: unknown, about: About): void;
  /** True as the server is first not reached, false as it answers again. */
  away(is: boolean): void;
  sleep?(ms: number): Promise<void>;
}

/** One drawing's: what was last sent, until it is answered; what is next; and whether it is to go. */
interface Line {
  sent: DrawingChange;
  next: DrawingChange | null;
  gone: boolean;
  done?: Promise<void>;
}

/** `About`: what the page wants back with the answer, as whose chart it was. */
export class DrawingSaves<About> {
  private lines = new Map<number, Line>();
  private tries = 0;

  constructor(private to: SavesTo<About>) {}

  change(id: number, patch: DrawingChange, about: About): void {
    this.line(id, about, (line) => (line.next = { ...line.next, ...patch }));
  }

  remove(id: number, about: About): void {
    this.line(id, about, (line) => (line.gone = true));
  }

  /** Once the server has answered all there is of it. */
  settled(id: number): Promise<void> {
    return this.lines.get(id)?.done ?? Promise.resolve();
  }

  /** A drawing as the server had it, with what has yet to reach it: none when it is on its way out. */
  current(d: Drawing): Drawing[] {
    const line = this.lines.get(d.id);
    return !line ? [d] : line.gone ? [] : [{ ...d, ...line.sent, ...line.next }];
  }

  /** The server's answer, a refusal too, however long it takes to be reached. */
  async reach<T>(ask: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        const answer = await ask();
        this.back();
        return answer;
      } catch (e) {
        if (!unreached(e)) {
          this.back();
          throw e;
        }
        if (!this.tries) this.to.away(true);
        await this.sleep(AGAIN_MS[Math.min(this.tries++, AGAIN_MS.length - 1)]!);
      }
    }
  }

  private back(): void {
    if (this.tries) this.to.away(false);
    this.tries = 0;
  }

  private sleep(ms: number): Promise<void> {
    return this.to.sleep?.(ms) ?? new Promise((done) => setTimeout(done, ms));
  }

  private line(id: number, about: About, put: (line: Line) => void): void {
    const held = this.lines.get(id);
    const line: Line = held ?? { sent: {}, next: null, gone: false };
    put(line);
    if (held) return;
    this.lines.set(id, line);
    line.done = this.run(id, line, about)
      .catch((e) => this.to.refused(e, about))
      .finally(() => this.lines.delete(id));
  }

  private async run(id: number, line: Line, about: About): Promise<void> {
    while (!line.gone && line.next) {
      try {
        const saved = await this.reach(() => {
          // What came while the server was away goes with it.
          line.sent = { ...line.sent, ...line.next };
          line.next = null;
          return this.to.update(id, line.sent);
        });
        line.sent = {};
        if (!line.next && !line.gone) this.to.saved(saved, about);
      } catch (e) {
        if (!line.gone) throw e;
      }
      if (!line.gone) await this.sleep(GAP_MS);
    }
    // Gone already, from another device: as asked.
    if (line.gone) await this.reach(() => this.to.remove(id)).catch((e) => (e as ApiError).status === 404 || Promise.reject(e));
  }
}
