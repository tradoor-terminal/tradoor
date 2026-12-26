/** The price alerts on a chart as the engine takes them (`set_alerts`): each its id, price, colour, dash and width, one after the other. */
import type { AlertStyle } from './api';

const DASHES: Record<string, number> = { solid: 1, dashed: 2, dotted: 3 };
/** `0xRRGGBBAA`; 0 for none, the theme's own. */
const rgba = (color: string | undefined): number => {
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color ?? '');
  return hex ? parseInt(hex[1]! + (hex[2] ?? 'ff'), 16) : 0;
};

export const alertLines = (list: readonly { id: number; price: number; style?: AlertStyle }[]): Float64Array =>
  Float64Array.from(list.flatMap((a) => [a.id, a.price, rgba(a.style?.color), DASHES[a.style?.dash ?? ''] ?? 0, a.style?.width ?? 0]));
