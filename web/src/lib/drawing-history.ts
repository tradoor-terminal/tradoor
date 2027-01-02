// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * Undo and redo for one chart's drawings, and for the indicators taken off it. A step names its drawing through a
 * shared ref rather than an id: a drawing brought back by undo is saved again
 * and gets a new id from the server, and every step about it must follow.
 */
import type { DrawingPoint } from '../engine/protocol';
import type { Alert, Drawing } from './api';
import type { Style } from './drawing-style';
import type { Indicators } from './study-style';

export interface DrawingRef {
  id: number;
  /** The alerts that were on it as it was deleted: brought back, it has them again. */
  alerts?: Alert[];
}

export interface DrawingChange {
  points?: DrawingPoint[];
  label?: string | null;
  style?: Style;
}

export type Step =
  | { kind: 'create'; ref: DrawingRef; drawing: Drawing }
  | { kind: 'delete'; ref: DrawingRef; drawing: Drawing }
  | { kind: 'change'; ref: DrawingRef; before: DrawingChange; after: DrawingChange }
  | { kind: 'clear'; items: { ref: DrawingRef; drawing: Drawing }[] }
  /** `cleared`: taken off in one go with the drawings, the step before; the two are undone together. */
  | { kind: 'indicators'; before: Indicators; after: Indicators; cleared?: boolean };

const LIMIT = 100;
/** Changes of one setting this close together are one step: a slider pulled along, a word typed. */
const RUN_MS = 1_000;

/** What a change is of, where it is of the look or the words alone. */
const part = ({ before, after }: { before: DrawingChange; after: DrawingChange }): string | undefined =>
  after.points ? undefined : after.style && before.style && !('label' in after) ? Object.keys({ ...before.style, ...after.style }).filter((k) => before.style![k] !== after.style![k]).join() : after.style ? undefined : 'label';

export class DrawingHistory {
  private done: Step[] = [];
  private undone: Step[] = [];
  private refs = new Map<number, DrawingRef>();
  private at = 0;

  /** `changed`: told whenever what can be undone or redone may have changed, for the buttons. */
  constructor(private changed: () => void = () => {}) {}

  /** The one ref for a drawing id, made on first use. */
  ref(id: number): DrawingRef {
    let r = this.refs.get(id);
    if (!r) {
      r = { id };
      this.refs.set(id, r);
    }
    return r;
  }

  /** A drawing now answers to another id: saved, or saved again. */
  rekey(ref: DrawingRef, id: number): void {
    if (this.refs.get(ref.id) === ref) this.refs.delete(ref.id);
    ref.id = id;
    this.refs.set(id, ref);
  }

  /** A new action: it can be undone, and whatever was undone can no longer be redone. */
  record(step: Step, now = performance.now()): void {
    const last = this.done.at(-1);
    const run = step.kind === 'change' && last?.kind === 'change' && last.ref === step.ref && now - this.at < RUN_MS && part(step) !== undefined && part(step) === part(last);
    if (run) last.after = step.after;
    else this.done.push(step);
    this.at = now;
    if (this.done.length > LIMIT) this.done.shift();
    this.undone = [];
    this.changed();
  }

  /** Drop every step about a drawing that never made it to the server. */
  forget(ref: DrawingRef): void {
    const about = (s: Step) => (s.kind === 'indicators' ? false : s.kind === 'clear' ? s.items.some((i) => i.ref === ref) : s.ref === ref);
    this.done = this.done.filter((s) => !about(s));
    this.undone = this.undone.filter((s) => !about(s));
    this.changed();
  }

  /** The steps one undo takes back, newest first: one, or the two of a clear of both. */
  takeUndo(): Step[] {
    return this.take(this.done, this.undone, (step, next) => step.kind === 'indicators' && step.cleared === true && next.kind === 'clear');
  }

  takeRedo(): Step[] {
    return this.take(this.undone, this.done, (step, next) => step.kind === 'clear' && next.kind === 'indicators' && next.cleared === true);
  }

  private take(from: Step[], to: Step[], together: (step: Step, next: Step) => boolean): Step[] {
    const steps = from.splice(-1);
    const next = from.at(-1);
    if (steps[0] && next && together(steps[0], next)) steps.push(from.pop()!);
    to.push(...steps);
    this.changed();
    return steps;
  }

  get last(): Step | undefined {
    return this.done.at(-1);
  }

  get canUndo(): boolean {
    return this.done.length > 0;
  }

  get canRedo(): boolean {
    return this.undone.length > 0;
  }

  /** Another market's drawings: the steps about these go, those about the chart's indicators stay. */
  reset(): void {
    const stays = (s: Step) => s.kind === 'indicators';
    this.done = this.done.filter(stays);
    this.undone = this.undone.filter(stays);
    this.refs.clear();
    this.changed();
  }
}

/** What `change` will overwrite on `d`, so it can be put back. */
export function before(d: Drawing, change: DrawingChange): DrawingChange {
  const out: DrawingChange = {};
  if (change.points) out.points = d.points;
  if ('label' in change) out.label = d.label;
  if (change.style) out.style = d.style;
  return out;
}
