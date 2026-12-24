/**
 * The tree before a chart's first bar: an egg in a nest on its branch, where the market's history
 * starts. Painted once for a screen's density and a theme's ink, then stamped as one small picture
 * on the text canvas of the frames it is in view: its shapes are never drawn with the bars. Nothing
 * is painted inside its lines, so any background shows through, and it goes under the chart's own labels.
 */
import type { Legend } from './protocol';

interface Place {
  x: number;
  y: number;
  alpha: number;
}

/** Its drawing's corner and size in its own units, and its height on the chart in CSS pixels. */
const [LEFT, TOP, WIDE, HIGH] = [-7, -4, 119, 97];
const TALL = 64;
const K = TALL / HIGH;
export const ACROSS = WIDE * K;
/** Kept from the first bar, and from the pane's left edge: the owl perches there. It fades in over `FADE`. */
const GAP = 20;
const OWL = 46;
const FADE = 24;
/** The owl's place in the pane (chart.rs, `mark_at`): this far in, and its foot this far over the pane's. */
const MARK_X = 12;
const MARK_FOOT = 34 + 12;
/** The time axis's height under the panes (chart.rs). */
const AXIS = 22;

const TRUNK =
  'M21 94C29 90 33 83.5 33 75C33 64 27 54 16 44L27 44C31.5 48 34.5 52 36.6 57C38.2 52 38.6 48 38 43L49 43C47.4 50 46.8 55 47.8 59.5C49 64 55 64.6 62 63.8C76 62.6 90 60 101 55.4Q104.2 54 105 56.6Q105.4 58.8 102.4 60.4C91 66 77 68.8 63 70C53 71 47.5 72 47.3 77.5C47 84.5 50 90.5 57 94';
const BARK = 'M40.4 65C41 72 40.6 78 38.8 83';
/** Each at x, y, turned by degrees, at a scale. */
const LEAF = 'M0 0C1.5-5.5 7-7.5 13-5.5C11 .5 6 3 0 0Z';
const LEAVES = [[63, 69.5, 68, 1], [74, 68, 40, 0.8], [102.5, 55.5, -28, 0.8]] as const;
const CROWN =
  'M33.4 29.3A8.1 8.1 0 0 1 19.8 24.2A5.1 5.1 0 0 1 16.1 15.9A5 5 0 0 1 21.4 8.6A7.4 7.4 0 0 1 34.1 4.6A7.6 7.6 0 0 1 47.5 6.2A6.1 6.1 0 0 1 56.5 12.3A4.5 4.5 0 0 1 57.3 20.2A6.1 6.1 0 0 1 49 27.2A8.9 8.9 0 0 1 33.4 29.3Z' +
  'M16 40.3A6.2 6.2 0 0 1 5.2 38.4A5.3 5.3 0 0 1 -.8 31A5 5 0 0 1 1.6 22.4A5.9 5.9 0 0 1 11 17.7A6.8 6.8 0 0 1 22.8 20.2A5.7 5.7 0 0 1 28 29A4.6 4.6 0 0 1 24.6 36.4A5.3 5.3 0 0 1 16 40.3Z' +
  'M56.5 38.3A5.3 5.3 0 0 1 47.9 34.4A5.1 5.1 0 0 1 44.6 26A5.8 5.8 0 0 1 50.7 17.6A6.8 6.8 0 0 1 62.8 15.9A5.2 5.2 0 0 1 70.9 20.4A4.8 4.8 0 0 1 73.4 28.6A5.5 5.5 0 0 1 67.3 36.4A6.2 6.2 0 0 1 56.5 38.3Z' +
  'M55.3 37.8A5 5 0 0 1 48 43A6.9 6.9 0 0 1 35.8 45A6.6 6.6 0 0 1 24.2 42.7A4.8 4.8 0 0 1 17.5 37.4A5.6 5.6 0 0 1 20.1 27.7A9.5 9.5 0 0 1 36.5 23A9.5 9.5 0 0 1 52.9 27.7A5.8 5.8 0 0 1 55.3 37.8Z';
const CLUMPS =
  'M5.5 31A4.5 4.5 0 0 1 11 25.5A4.4 4.4 0 0 1 18.5 26A4.1 4.1 0 0 1 23.5 31M23 19.5A4.9 4.9 0 0 1 29 13.5A4.9 4.9 0 0 1 37.5 13A4.6 4.6 0 0 1 44 17.5M28 35.5A4.7 4.7 0 0 1 34 30A4.6 4.6 0 0 1 42 30.5A4.1 4.1 0 0 1 47 35.5M50.5 26A4.3 4.3 0 0 1 56.5 21.5A4.5 4.5 0 0 1 64 23.5M56 36A3.5 3.5 0 0 1 60.5 32A3.5 3.5 0 0 1 66.5 33M13 39A3.3 3.3 0 0 1 17.5 35.5A3.3 3.3 0 0 1 23 37';
const EGG = 'M86 35.6C90.8 35.6 93.1 41.5 93.1 46.6C93.1 51.7 90.1 55 86 55C81.9 55 78.9 51.7 78.9 46.6C78.9 41.5 81.2 35.6 86 35.6Z';
const SPOTS = [[84, 41, 1.15], [88.3, 43.6, 1.35], [84.3, 46.6, 1.1]] as const;
const NEST = 'M71.5 48.5L75 50.6L78.4 49.1L82 51.2L86 50.2L90 51.4L93.8 49.2L97 50.8L100.5 48.2C100 56.5 94.5 61 86 61C77.5 61 72 56.5 71.5 48.5Z';
const TWIGS = 'M75 53L67.6 47.6M76 56.6L68 53.6M97 53L104 47M96 56.8L104.6 53.4';
const WEAVE = 'M74.4 52.8Q81 56.6 88.6 55.4M84.4 58.4Q92 57.2 97.8 52.8M77.4 57Q80 58.8 82.4 59M89.6 53.6Q92 54.2 94 53.2';

/** The theme's text colour, halfway to white on a dark ground and to black on a light one: the axis's own grey is too faint for thin lines. */
export function inkOf(text: string, ground: string): string {
  const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) || 0);
  const [r, g, b] = rgb(ground) as [number, number, number];
  const pole = 0.299 * r + 0.587 * g + 0.114 * b < 128 ? 255 : 0;
  return `#${rgb(text).map((v) => Math.round((v + pole) / 2).toString(16).padStart(2, '0')).join('')}`;
}

/** Where it stands, its foot on `foot`, the first bar starting `first` px into the pane; null where the owl's corner leaves it no room. */
export function placeOf(first: number, foot: number): Place | null {
  const x = first - GAP - ACROSS;
  return x > OWL ? { x, y: foot - TALL, alpha: Math.min(1, (x - OWL) / FADE) } : null;
}

/** The price pane's floor: the next pane's top, or the time axis's, in a chart `tall` px high. */
export function floorOf(panes: Legend['panes'], tall: number): number {
  const next = panes[panes.findIndex((p) => p.group === 'price') + 1];
  return next && !next.over ? next.top : tall - AXIS;
}

/** The picture, at `px` device pixels to a CSS one. */
function paint(px: number, ink: string): OffscreenCanvas {
  const canvas = new OffscreenCanvas(Math.ceil(ACROSS * px), Math.ceil(TALL * px));
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(K * px, 0, 0, K * px, -LEFT * K * px, -TOP * K * px);
  ctx.lineJoin = ctx.lineCap = 'round';
  ctx.strokeStyle = ctx.fillStyle = ink;
  const line = (d: string, width: number) => ((ctx.lineWidth = width), ctx.stroke(new Path2D(d)));
  line(TRUNK, 3);
  line(BARK, 2.3);
  const leaf = new Path2D(LEAF);
  for (const [x, y, turn, scale] of LEAVES) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate((turn * Math.PI) / 180);
    ctx.scale(scale, scale);
    ctx.fill(leaf);
    ctx.restore();
  }
  // The crown's clumps as one: outlined together, emptied of the boughs and each other's lines, then shaded.
  const crown = new Path2D(CROWN);
  line(CROWN, 6);
  ctx.globalCompositeOperation = 'destination-out';
  ctx.fill(crown);
  ctx.globalCompositeOperation = 'source-over';
  ctx.globalAlpha = 0.16;
  ctx.fill(crown);
  ctx.globalAlpha = 1;
  line(CLUMPS, 2.3);
  ctx.fillStyle = '#a6e22e';
  ctx.fill(new Path2D(EGG));
  line(EGG, 2.4);
  ctx.fillStyle = '#24301a';
  for (const [x, y, r] of SPOTS) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, 7);
    ctx.fill();
  }
  ctx.fillStyle = ink;
  ctx.fill(new Path2D(NEST));
  line(NEST, 1.4);
  line(TWIGS, 2);
  ctx.globalCompositeOperation = 'destination-out';
  line(WEAVE, 1.35);
  return canvas;
}

/** The last one painted, shared by every chart: a page has one theme and one density, and a picture's own is let go after it. */
let made: { key: string; picture: OffscreenCanvas } | undefined;

/**
 * Stamped on a chart's text canvas, `px` device pixels to a CSS one, where the first bar starts `first` px into its pane.
 * It stands level with the owl, on the footprint's table where there is one; `bare`: none of these bars has a footprint, so on the pane's floor.
 */
export function stamp(ctx: OffscreenCanvasRenderingContext2D, px: number, first: number, bare: boolean, { mark, axisX: wide, panes }: Legend, theme: ReadonlyMap<string, string>): void {
  if (!mark) return;
  const at = placeOf(first, bare ? floorOf(panes, ctx.canvas.height / px) : mark.y + MARK_FOOT);
  if (!at) return;
  const ink = inkOf(theme.get('text') ?? '#7c847d', theme.get('background') ?? '#0f0f0f');
  const key = `${px} ${ink}`;
  if (made?.key !== key) made = { key, picture: paint(px, ink) };
  // A price axis on the left moves the pane over.
  const left = mark.x - MARK_X;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.beginPath();
  ctx.rect(left * px, 0, wide * px, ctx.canvas.height);
  ctx.clip();
  ctx.globalAlpha = at.alpha;
  ctx.globalCompositeOperation = 'destination-over';
  // On whole device pixels, or its lines go soft.
  ctx.drawImage(made.picture, Math.round((left + at.x) * px), Math.round(at.y * px));
  ctx.restore();
}

// Bundled as a file of its own (worker.ts), which keeps no exports: the engine finds it here.
(self as unknown as { tradoorTree: typeof stamp }).tradoorTree = stamp;
