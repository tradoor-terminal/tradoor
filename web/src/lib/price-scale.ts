/** What a chart's price scale reads as and how it is fitted: the panel's fields, and the flags the engine takes them as (`set_scale`). */
import type { ChartPanelState } from '../workspace/model';

/** One of these at a time. */
export const SCALES = [
  { id: 'regular', label: 'Regular' },
  { id: 'log', label: 'Logarithmic' },
  { id: 'percent', label: 'Percent' },
  { id: 'indexed', label: 'Indexed to 100' },
] as const;
export type Scale = (typeof SCALES)[number]['id'];

type Fields = Pick<ChartPanelState, 'log' | 'scaleAs' | 'invert' | 'axisLeft' | 'barsOnly' | 'ratioLock'>;

export const scaleOf = (p: Fields): Scale => (p.log ? 'log' : (p.scaleAs ?? 'regular'));
/** The patch that makes a chart's scale `s`. */
export const scaleAs = (s: Scale): Pick<ChartPanelState, 'log' | 'scaleAs'> => ({ log: s === 'log', scaleAs: s === 'percent' || s === 'indexed' ? s : undefined });

export const scaleFlags = (p: Fields): number =>
  [p.log, p.invert, p.axisLeft, scaleOf(p) === 'percent', scaleOf(p) === 'indexed', p.barsOnly, p.ratioLock].reduce((bits, on, i) => bits | (on ? 1 << i : 0), 0);
