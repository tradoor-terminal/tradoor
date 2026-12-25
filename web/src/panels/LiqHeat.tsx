/**
 * The liquidation map over time: price up the side, time along the bottom, and
 * in each cell what the levels there held as that candle closed, coloured from
 * the page's background through the theme's accent. A level runs on to the
 * right until price trades through it, and ends there. The last candle is the
 * map as the bars draw it (LiqMapPanel); bins/server/src/liq_map.rs works out both.
 */
import { createEffect, createMemo, createSignal, onCleanup, onMount, Show, untrack } from 'solid-js';
import { formatPrice, formatTurnover } from '../lib/format';
import { keepTouch } from '../lib/glass';
import { cellUsd, focused, HEAT_FOCUS, HEAT_TOP, ramp, readHeat, timeTicks, unpack, type LiqHeat as Heat, type Rgb } from '../lib/liq-heat';
import { markAt, priceTicks } from '../lib/liq-map';
import { formatDateTime, formatHm, offsetMinutes, timeZone } from '../lib/timezone';
import type { LiqMapPanelState } from '../workspace/model';
import { doc } from '../workspace/store';
import { palette, stepDecimals, useCanvas, type Palette } from './flow-canvas';
import { tl } from '../lib/i18n';
import { ChartMark } from '../components/ChartMark';

const POLL_MS = 60_000;
const PAD = { left: 70, right: 64, top: 12, bottom: 22 };
/** The key of colours, in the left margin. */
const KEY = { x: 49, w: 10 };

const usd = (v: number): string => `$${formatTurnover(v)}`;

/** The sliders' shares, whatever was saved. */
const within = (v: number | undefined, s: { min: number; max: number; start: number }): number => typeof v === 'number' ? Math.min(s.max, Math.max(s.min, v)) : s.start;
export const topOf = (p: LiqMapPanelState): number => within(p.top, HEAT_TOP);
export const focusOf = (p: LiqMapPanelState): number => within(p.focus, HEAT_FOCUS);

/** A CSS colour as the screen shows it, however the theme writes it. */
function readRgb(css: string): Rgb {
  const one = document.createElement('canvas');
  one.width = one.height = 1;
  const ctx = one.getContext('2d')!;
  ctx.fillStyle = css;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!];
}

/** What a view gives for its picture: its size on screen and how to draw it, without the pointer. */
export interface View {
  host: HTMLElement;
  paint: (ctx: CanvasRenderingContext2D, width: number, height: number) => void;
  mark: () => { x: number; y: number } | undefined;
}

export function LiqHeat(props: { panel: LiqMapPanelState; coin: string; decimals: number; paused: boolean; onHeat: (heat: Heat | null) => void; onView: (view: View) => void }) {
  const [heat, setHeat] = createSignal<Heat | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [hover, setHover] = createSignal<{ x: number; y: number; w: number; h: number; touch: boolean } | null>(null);
  const [size, setSize] = createSignal({ w: 0, h: 0 }, { equals: (a, b) => a.w === b.w && a.h === b.h });
  const mark = createMemo(() => markAt(size().w, size().h, PAD));
  let host!: HTMLDivElement;
  let canvas!: HTMLCanvasElement;

  createEffect(() => {
    const q = { coin: props.coin, window: props.panel.window, span: props.panel.span, lev: props.panel.lev, off: [...props.panel.off] };
    let current = true;
    const show = (h: Heat | null) => {
      setHeat(h);
      props.onHeat(h);
    };
    const load = async () => {
      try {
        const h = await readHeat(q);
        if (!current) return;
        show(h);
        setError(null);
      } catch (e) {
        if (current) setError(e instanceof Error ? e.message : String(e));
      }
    };
    // Another coin's map is not left up while this one's is worked out.
    if (untrack(heat)?.coin !== q.coin) show(null);
    setError(null);
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    onCleanup(() => {
      current = false;
      clearInterval(timer);
    });
  });

  const bytes = createMemo(() => unpack(heat()?.cells ?? ''));
  const shown = createMemo(() => {
    const h = heat();
    return h && focused(h, bytes(), focusOf(props.panel));
  });

  // The cells as a picture of a pixel each, coloured again only when they or the colours change, then stretched over the plot.
  const image = document.createElement('canvas');
  let colours: { p: Palette; ramp: Uint8ClampedArray } | null = null;
  let pictured: { cells: Float32Array; ramp: Uint8ClampedArray; most: number } | null = null;
  const picture = (h: Heat, cells: Float32Array, most: number, ramp: Uint8ClampedArray) => {
    if (pictured?.cells === cells && pictured.ramp === ramp && pictured.most === most) return;
    pictured = { cells, ramp, most };
    const cols = h.candles.length;
    image.width = cols;
    image.height = h.rows;
    const ctx = image.getContext('2d')!;
    const data = ctx.createImageData(cols, h.rows);
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < h.rows; r++) {
        const from = Math.min(255, Math.round((cells[c * h.rows + r]! / most) * 255)) * 4;
        const to = ((h.rows - 1 - r) * cols + c) * 4;
        for (let i = 0; i < 4; i++) data.data[to + i] = ramp[from + i]!;
      }
    }
    ctx.putImageData(data, 0, 0);
  };

  onMount(() => {
    keepTouch(host);
    const view = useCanvas(host, canvas, (ctx, w, h) => {
      setSize({ w, h });
      paint(ctx, w, h, hover());
    }, () => false);
    props.onView({ host, paint: (ctx, w, h) => paint(ctx, w, h, null), mark });
    createEffect(() => {
      void Object.values(doc.theme);
      colours = null;
      view.redraw();
    });
    createEffect(() => {
      void [shown(), topOf(props.panel), hover(), props.decimals, timeZone()];
      view.redraw();
    });
  });

  function paint(ctx: CanvasRenderingContext2D, width: number, height: number, at: { x: number; y: number } | null) {
    if (!colours) {
      const p = palette(host);
      colours = { p, ramp: ramp(readRgb(p.bg), readRgb(p.primary), readRgb(p.text)) };
    }
    const { p } = colours;
    ctx.globalAlpha = 1;
    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, width, height);
    const h = heat();
    const lit = shown();
    const plot = { x: PAD.left, y: PAD.top, w: width - PAD.left - PAD.right, h: height - PAD.top - PAD.bottom };
    if (!h || !lit || plot.w < 40 || plot.h < 40) return;
    const cols = h.candles.length;
    const cw = plot.w / cols;
    const high = h.low + h.step * h.rows;
    const y = (price: number) => plot.y + ((high - price) / (high - h.low)) * plot.h;
    // The dollars the last colour starts at; never nothing, which a coin with no levels would divide by.
    const most = Math.max(1, lit.max * topOf(props.panel));
    picture(h, lit.cells, most, colours.ramp);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(image, plot.x, plot.y, plot.w, plot.h);

    // The candles.
    const body = Math.max(1, cw * 0.7);
    h.candles.forEach((k, c) => {
      if (!k) return;
      const [open, top, bottom, close] = k;
      const x = plot.x + (c + 0.5) * cw;
      ctx.fillStyle = close >= open ? p.bull : p.bear;
      ctx.fillRect(x - 0.5, y(top), 1, Math.max(1, y(bottom) - y(top)));
      ctx.fillRect(x - body / 2, y(Math.max(open, close)), body, Math.max(1, Math.abs(y(open) - y(close))));
    });

    ctx.font = `10px ${p.font}`;
    ctx.fillStyle = p.text;
    // Prices up the right, one gap from the price now, whose own label stands there.
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const now = y(h.price);
    const ticks = priceTicks(h.low, high, Math.max(2, Math.floor(plot.h / 44)));
    const tickDecimals = ticks.length > 1 ? Math.min(props.decimals, stepDecimals(ticks[1]! - ticks[0]!)) : props.decimals;
    ctx.globalAlpha = 0.7;
    for (const v of ticks) if (Math.abs(y(v) - now) > 14) ctx.fillText(formatPrice(v, tickDecimals), plot.x + plot.w + 6, y(v));
    // Times along the bottom: the hour, or the day where one starts.
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const to = h.from + cols * h.every;
    const zone = timeZone();
    for (const t of timeTicks(h.from, to, Math.max(1, Math.floor(plot.w / 64)), offsetMinutes(zone, to))) {
      const x = plot.x + ((t - h.from) / (to - h.from)) * plot.w;
      if (x < plot.x + 14 || x > plot.x + plot.w - 14) continue;
      const hm = formatHm(t, zone);
      ctx.fillText(hm === '00:00' ? formatDateTime(t, zone).slice(5, 10) : hm, x, plot.y + plot.h + 7);
    }
    // The key: from nothing up to where the last colour starts.
    const ramped = colours.ramp;
    for (let i = 0; i < plot.h; i++) {
      const b = Math.round(255 * (1 - i / plot.h)) * 4;
      ctx.globalAlpha = 1;
      ctx.fillStyle = `rgb(${ramped[b]} ${ramped[b + 1]} ${ramped[b + 2]})`;
      // Reaching under the next: at a picture's scale, rows of one pixel leave seams.
      ctx.fillRect(KEY.x, plot.y + i, KEY.w, Math.min(2, plot.h - i));
    }
    ctx.strokeStyle = p.border;
    ctx.strokeRect(KEY.x - 0.5, plot.y - 0.5, KEY.w + 1, plot.h + 1);
    ctx.fillStyle = p.text;
    ctx.globalAlpha = 0.7;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    // With a focus, dollars more than around: `+$12M`.
    const more = focusOf(props.panel) > 0 ? '+' : '';
    for (const part of [0, 0.5, 1]) ctx.fillText((part > 0 ? more : '') + usd(most * part), KEY.x - 4, plot.y + plot.h * (1 - part));
    ctx.globalAlpha = 1;

    // The price now.
    ctx.strokeStyle = p.primary;
    ctx.setLineDash([4, 4]);
    line(ctx, plot.x, Math.round(now) + 0.5, plot.x + plot.w, Math.round(now) + 0.5);
    ctx.setLineDash([]);
    ctx.fillStyle = p.primary;
    ctx.font = `bold 10px ${p.font}`;
    ctx.textAlign = 'left';
    ctx.fillText(formatPrice(h.price, props.decimals), plot.x + plot.w + 6, now);

    if (at) {
      ctx.strokeStyle = p.text;
      ctx.globalAlpha = 0.45;
      line(ctx, plot.x, at.y, plot.x + plot.w, at.y);
      const x = plot.x + (Math.floor((at.x - plot.x) / cw) + 0.5) * cw;
      line(ctx, x, plot.y, x, plot.y + plot.h);
      ctx.globalAlpha = 1;
    }
  }

  // A finger reads as the mouse does, pressed and slid any way; what it read stays up once it lifts, until a tap elsewhere.
  const onMove = (e: PointerEvent) => {
    const r = host.getBoundingClientRect();
    const touch = e.pointerType === 'touch';
    let [x, y] = [e.clientX - r.left, e.clientY - r.top];
    // Slid past an edge, it holds the last cell there.
    if (touch && e.type === 'pointermove') {
      if (!hover()) return;
      x = Math.min(r.width - PAD.right - 1, Math.max(PAD.left, x));
      y = Math.min(r.height - PAD.bottom - 1, Math.max(PAD.top, y));
    }
    const inside = x >= PAD.left && x < r.width - PAD.right && y >= PAD.top && y < r.height - PAD.bottom;
    setHover(inside ? { x, y, w: r.width, h: r.height, touch } : null);
  };

  const away = (e: PointerEvent) => {
    if (hover()?.touch && !host.contains(e.target as Node)) setHover(null);
  };
  document.addEventListener('pointerdown', away);
  onCleanup(() => document.removeEventListener('pointerdown', away));

  /** Beside the mouse; above a finger, which would cover it, or below where there is no room above. */
  const tipAt = (at: { x: number; y: number; w: number; h: number; touch: boolean }) => {
    const left = at.touch ? Math.min(at.x - 95, at.w - 194) : at.x + 200 > at.w ? at.x - 190 : at.x + 14;
    const top = at.touch ? (at.y > 110 ? at.y - 106 : at.y + 44) : Math.min(at.y - 40, at.h - 72);
    return { left: `${Math.max(4, left)}px`, top: `${Math.max(4, top)}px` };
  };

  /** The cell under the pointer, spelled out. */
  const readout = createMemo(() => {
    const at = hover();
    const h = heat();
    if (!at || !h) return null;
    const col = Math.min(h.candles.length - 1, Math.floor(((at.x - PAD.left) / (at.w - PAD.left - PAD.right)) * h.candles.length));
    const row = Math.min(h.rows - 1, Math.max(0, Math.floor((1 - (at.y - PAD.top) / (at.h - PAD.top - PAD.bottom)) * h.rows)));
    const low = h.low + row * h.step;
    const close = h.candles[col]?.[3];
    return { at, time: h.from + col * h.every, low, high: low + h.step, usd: cellUsd(h, bytes(), col, row), below: close === undefined ? null : low + h.step / 2 < close };
  });

  return (
    <div class="liqmap-plot liqmap-heat" ref={host} onPointerDown={onMove} onPointerMove={onMove} onPointerLeave={(e) => e.pointerType !== 'touch' && setHover(null)}>
      <canvas ref={canvas} />
      <Show when={!heat()}>
        <div class="empty">{error() ? `▲ ${error()}` : tl('Working out the map…')}</div>
      </Show>
      <Show when={heat() && mark()}>{(m) => <ChartMark x={m().x} y={m().y} paused={props.paused} />}</Show>
      <Show when={readout()}>
        {(r) => (
          <div class="liqmap-tip" style={tipAt(r().at)}>
            <div class="dim num">{formatDateTime(r().time).slice(0, 16)}</div>
            <div class="num">
              {formatPrice(r().low, props.decimals)} – {formatPrice(r().high, props.decimals)}
            </div>
            <div class={r().below === null ? '' : r().below ? 'bear' : 'bull'}>
              {r().below === null ? tl('Liquidations') : r().below ? tl('Longs liquidated here') : tl('Shorts liquidated here')} <span class="num">{usd(r().usd)}</span>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}

function line(ctx: CanvasRenderingContext2D, x0: number, y0: number, x1: number, y1: number) {
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
}
