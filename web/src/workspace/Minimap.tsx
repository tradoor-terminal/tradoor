/**
 * The minimap: the history of the chart in use along the foot of the
 * workspace, with the stretch the chart shows lit on it. A press beside that
 * window takes the chart there, a drag moves it, its edges widen or narrow it.
 * It stands beside a dock at the bottom, else in a row of its own, or under
 * each chart given one, as tall as its top edge is dragged.
 *
 * It goes back as far as the chart can be taken at its timeframe, and opens on
 * the 1,440 bars about its window. The line is the market's days, read whole
 * (forty kilobytes for seven years), not the bars the chart holds: with those
 * alone it would show no more than the chart does. The engine tells it what
 * the chart shows after each frame, on a port of its own (`MiniView`), and is
 * sent back where it is moved to.
 */
import { createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack } from 'solid-js';
import { call, chartSlot, lastPrice, send } from '../engine/client';
import url from '../engine/mini.ts?worker&url';
import type { MiniView } from '../engine/protocol';
import { useDismiss } from '../lib/dismiss';
import { pointerDrag } from '../lib/drag';
import { marketPrice, roughDecimals } from '../lib/format';
import { tl } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { parseMarket, symbolOf } from '../lib/markets';
import { beyond, DAY, dateMarks, detailFor, dragged, firstFrom, followed, gripAt, HEIGHT, heightOf, heights, HOUR, leastFor, MIN_BARS, opensAt, readAll, readFor, SPANS, spanWord, timeAt, timeframeFor, viewAt, windowBox, withDetail, xOf, zoomed, type Grip, type Line, type Span } from '../lib/minimap';
import { numberIn, SPACING } from '../lib/theme';
import { isTradeBars, tfLabel, tfMs } from '../lib/timeframes';
import { formatDateTime, offsetMinutes, timeZone } from '../lib/timezone';
import { watchPixels } from '../lib/pixel-size';
import { readJson, readPref, writePref } from '../lib/prefs';
import { palette, type Palette } from '../panels/flow-canvas';
import { dockRail } from './dock';
import { tabsOf, type ChartPanelState } from './model';
import { behindMaximized, doc, dockOpen, FOOT, marketOf, minimapCharts, onShow, setPanelTimeframe, setThemeValue, showMinimap, targetChart, timeframeOf } from './store';
import './minimap.css';

/** Fewer days than this are read again as hours. */
const YOUNG_DAYS = 90;
/** A view is read in finer bars once it has stood this long. */
const DETAIL_MS = 400;

const lineOf = (b: { time: ArrayLike<number>; close: ArrayLike<number> }): Line => ({ time: Float64Array.from(b.time), close: Float64Array.from(b.close) });

/** Finer bars as they were last read, by market and length: for another strip of the same market, and for one shown again. */
const finer = new Map<string, { span: Span; at: number; line: Promise<Line | null> }>();
const covers = (a: Span, b: Span): boolean => a.from <= b.from && a.to >= b.to;
/** What was read that is still of use for a view: for one that comes to now, read no longer ago than `old`. */
const serves = (read: { span: Span; at: number }, view: Span, old: number): boolean => covers(read.span, { from: view.from, to: Math.min(view.to, read.at) }) && Math.min(view.to, Date.now()) - read.at < old;
const keptFor = (key: string, view: Span) => {
  const kept = finer.get(key);
  return kept && serves(kept, view, (view.to - view.from) / 40) ? kept : undefined;
};
function readFiner(market: string, bars: string, span: Span) {
  const key = `${market} ${bars}`;
  const ask = (of: Span) => call('lowerBars', { market, interval: bars, barMs: Math.ceil(of.to - of.from), times: [Math.floor(of.from)] }).then(([got]) => (got?.time.length ? lineOf(got) : null));
  const line = readAll(ask, { from: span.from, to: Math.min(span.to, Date.now()) }, tfMs(bars)).catch(() => null);
  const read = { span, at: Date.now(), line };
  finer.delete(key);
  finer.set(key, read);
  if (finer.size > 8) finer.delete(finer.keys().next().value!);
  // Not answered: asked again the next time.
  void line.then((l) => !l && finer.get(key) === read && finer.delete(key));
  return read;
}

/** How much of the history was last asked for by hand, by timeframe; kept by this browser. */
const chosen = (readJson('minimap-ranges') ?? {}) as Record<string, number>;
/** All there is, however long that grows. */
const ALL = 1e15;
/** The lengths a reader can ask for one of their own in. */
const UNITS = [
  { name: 'Hours', ms: HOUR },
  { name: 'Days', ms: DAY },
  { name: 'Weeks', ms: 7 * DAY },
  { name: 'Months', ms: 30 * DAY },
];

/** How tall they stand, all alike, by this browser: minimap.css has the workspace make room for it. */
let height = 0;
const stand = (px: number) => document.documentElement.style.setProperty('--mini', `${(height = heightOf(px))}px`);
stand(Number(readPref('minimap-height') ?? HEIGHT));
const keepHeight = () => writePref('minimap-height', String(height));

/** Each has a number, for the engine to tell them apart. */
let count = 0;

export function Minimap(props: { /** The one chart it is of; without, the chart in use. */ of?: string }) {
  let host!: HTMLDivElement;
  let canvas!: HTMLCanvasElement;

  // ------------------------------------------------------------ the chart it is of

  const seen = (p: ChartPanelState): boolean => !behindMaximized(p.id) && (onShow(p) || tabsOf(doc.root, p.id)?.id === dockOpen());
  /** Its own, else the chart in use, or the first on show while that one is not. */
  const chart = createMemo(() => {
    const own = props.of && doc.panels[props.of];
    if (own) return own.type === 'chart' && seen(own) ? own : null;
    const used = targetChart();
    return used && seen(used) ? used : (Object.values(doc.panels).find((p): p is ChartPanelState => p.type === 'chart' && seen(p)) ?? null);
  });
  const market = createMemo(() => (chart() ? marketOf(chart()!) : null));
  const timeframe = createMemo(() => (chart() ? timeframeOf(chart()!) : null));

  /** What the engine last said the chart shows. */
  const [shown, setShown] = createSignal<MiniView | null>(null);
  /** Where it was moved to, until the chart is there. */
  const [asked, setAsked] = createSignal<Span | null>(null);
  const window_ = createMemo((): Span | null => asked() ?? (shown() ? { from: shown()![0], to: shown()![1] } : null));
  const replay = () => shown()?.[3] || null;

  let slot: string | undefined;
  const strip = ++count;
  const channel = new MessageChannel();
  channel.port1.onmessage = (e: MessageEvent<MiniView>) => {
    const [was, now] = [untrack(shown), e.data];
    if (now[4] && !grip()) setAsked(null);
    // A last frame of the timeframe before says how far back that one went.
    if (now[5] !== untrack(timeframe)) return;
    if (!was || now.some((v, i) => i < 4 && v !== was[i])) setShown(now);
  };
  send({ t: 'mini', strip, id: null, url, port: channel.port2 }, [channel.port2]);
  /** A chart's engine slot comes and goes with its panel, unannounced: looked for ten times a second. */
  const follow = () => {
    const now = chart() ? chartSlot(chart()!.id) : undefined;
    if (now === slot) return;
    slot = now;
    setShown(null);
    setAsked(null);
    send({ t: 'mini', strip, id: now ?? null, url });
  };
  const seek = setInterval(follow, 100);
  onCleanup(() => {
    clearInterval(seek);
    send({ t: 'mini', strip, id: null, url, gone: true });
    channel.port1.close();
  });
  // Another market or timeframe on the same chart: its window is told anew once drawn. Where it was to go, it goes in another timeframe still.
  createEffect(
    on(
      [market, timeframe],
      ([m], was) => {
        if (m !== was?.[0]) setAsked(null);
        if (!grip()) setShown(null);
      },
      { defer: true },
    ),
  );

  // ------------------------------------------------------------ its history

  const [days, setDays] = createSignal<Line | null>(null);
  /** Read, and there was none. */
  const [bare, setBare] = createSignal(false);
  const [fine, setFine] = createSignal<(Line & { bars: string; span: Span; at: number }) | null>(null);
  /** The strip ends at the next five minutes. */
  const soon = () => Math.ceil(Date.now() / 300_000) * 300_000;
  const [end, setEnd] = createSignal(soon());
  const today = createMemo(() => Math.ceil(end() / DAY));
  /** The price each minute since what was read, in place of reading a short view again for them. */
  let trail: [number, number][] = [];
  const clock = setInterval(() => {
    const now = price();
    if (now) trail = [...trail.slice(-600), [Date.now(), now]];
    setEnd(soon());
  }, 60_000);
  onCleanup(() => clearInterval(clock));
  createEffect(
    on([market, today], ([m], was) => {
      let current = true;
      onCleanup(() => (current = false));
      if (was?.[0] !== m) {
        setDays(null);
        setBare(false);
        setFine(null);
        setSpan(null);
        trail = [];
      }
      if (!m) return;
      const read = async (bars: string) => lineOf(await call('marketBars', { market: m, timeframe: bars, bars: 600, all: true }));
      void (async () => {
        const all = await read('1d').catch(() => null);
        const hours = !all || all.time.length < YOUNG_DAYS ? await read('1h').catch(() => null) : null;
        if (!current) return;
        setDays(hours && hours.time.length > (all?.time.length ?? 0) ? hours : all);
        setBare(!days()?.time.length);
      })();
    }),
  );
  const line = createMemo((): Line | null => {
    const d = days();
    return d && withDetail(d, fine());
  });

  // ------------------------------------------------------------ what of it is on the strip

  const same = (a: Span | null, b: Span | null) => a?.from === b?.from && a?.to === b?.to;
  /** The history a press takes the chart through at its timeframe; what it was until a new one is told of. */
  const usual = createMemo(
    (was: Span | null): Span | null => {
      const [d, s] = [days(), shown()];
      if (!d?.time.length) return null;
      return s ? { from: Math.max(d.time[0]!, s[2]), to: end() } : was;
    },
    null,
    { equals: same },
  );
  /** The most of it the strip shows at once. */
  const full = () => (usual() ? usual()!.to - usual()!.from : 0);
  /** The oldest the chart has shown since it was given its market and timeframe. */
  let past = Number.POSITIVE_INFINITY;
  /** The history the strip can stand in: that, and more once the chart was scrolled on past it. */
  const whole = createMemo(
    (was: Span | null): Span | null => {
      const [u, w] = [usual(), window_()];
      if (!u || !shown() || !w) {
        past = Number.POSITIVE_INFINITY;
        return u && was;
      }
      past = Math.min(past, w.from);
      return beyond(u, days()!.time[0]!, past, w);
    },
    null,
    { equals: same },
  );
  /** The chart stands past what a press takes it through, or has; not known in the moment before it tells where it is, given another timeframe. */
  const farther = () => {
    const w = window_();
    return !!w && usual()!.from - whole()!.from > (w.to - w.from) / 2;
  };
  /** The part of it on the strip; null: all. */
  const [span, setSpan] = createSignal<Span | null>(null);
  const view = createMemo((): Span | null => span() ?? whole(), null, { equals: same });
  const put = (next: Span) => setSpan(next.to - next.from >= (farther() ? whole()!.to - whole()!.from : full()) ? null : next);
  /** Wider than asked for, as its chart's window came to need more. */
  let stretched = false;
  const choose = (next: Span, want?: number) => {
    const ms = next.to - next.from;
    stretched = !!want && want < ms;
    chosen[timeframe()!] = want ?? (ms < full() ? ms : ALL);
    put(next);
    writePref('minimap-ranges', JSON.stringify(chosen));
  };
  /** The strip takes the measure of its chart anew, once that is told of. */
  let fit = true;
  createEffect(on([() => chart()?.id, market, timeframe], () => (fit = true)));
  createEffect(() => {
    const [w, u, all] = [window_(), usual(), whole()];
    if (!w || !u || !all || grip()) return;
    const tf = untrack(timeframe);
    if (!tf) return;
    // All there is, until the chart is past it: then as much of it, moved along with the chart.
    const s = untrack(span) ?? (farther() ? u : null);
    const [want, least, middle] = [Math.min(chosen[tf] ?? opensAt(tfMs(tf)), u.to - u.from), leastFor(w), (w.from + w.to) / 2];
    if (fit && shown()) {
      fit = false;
      stretched = want < least;
      put(viewAt(all, Math.max(want, least), middle));
    } else if (s && s.to - s.from < w.to - w.from) {
      // The chart zoomed out past it: all lit, it would say nothing.
      stretched = true;
      put(viewAt(all, least, middle));
    } else if (stretched && want >= least) {
      stretched = false;
      put(viewAt(all, want, middle));
    } else if (s) {
      const next = followed(all, s, w);
      if (next !== untrack(span)) put(next);
    }
  });
  /** The button's word: the step the view stands at, or how much of the history it is. */
  const word = createMemo(() => {
    const [s, d] = [view(), days()];
    if (!s || !d) return '';
    // The line's first point is a day's start, the market's first bar some hours into it.
    if (!span() && s.from < d.time[0]! + DAY) return SPANS[0]!.label;
    return spanWord(s.to - s.from);
  });
  const [menu, setMenu] = createSignal(false);
  useDismiss(menu, () => setMenu(false));
  /** All of it was asked for, whether or not the chart is past that. */
  const isAll = () => !span() || chosen[timeframe()!] === ALL;
  const [many, setMany] = createSignal('');
  const [unit, setUnit] = createSignal(0);
  /** An index and a ratio have no finer bars to be read: days alone, of which a short view would show one or two. */
  const hasFiner = () => !!market() && !['index', undefined].includes(parseMarket(market()!)?.venue);
  const least = () => (window_() ? leastFor(window_()!) : 0);
  /** So much of it, about the chart's window and never less than that needs. */
  const pick = (ms: number) => {
    setMenu(false);
    const [all, w] = [whole(), window_()];
    if (all && ms > 0) choose(viewAt(all, Math.max(Math.min(ms, full()), least()), w ? (w.from + w.to) / 2 : all.to), Math.min(ms, ALL));
  };

  // Zoomed in, a day a point is coarse: the view is read again in hours, one request of the exchange.
  createEffect(() => {
    const [m, s] = [market(), view()];
    const bars = s && detailFor(s);
    if (!m || !s || !bars || (days()?.time.length ?? 0) < YOUNG_DAYS) return;
    const f = untrack(fine);
    // The minutes since are its own trail's.
    if (f?.bars === bars && serves(f, s, HOUR)) return;
    const kept = keptFor(`${m} ${bars}`, s);
    let current = true;
    const timer = setTimeout(
      async () => {
        const read = kept ?? keptFor(`${m} ${bars}`, s) ?? readFiner(m, bars, readFor(s, Date.now()));
        const line = await read.line;
        if (current && line) setFine({ ...line, bars, span: read.span, at: read.at });
      },
      kept ? 0 : DETAIL_MS,
    );
    onCleanup(() => {
      current = false;
      clearTimeout(timer);
    });
  });

  // ------------------------------------------------------------ taken hold of

  const [grip, setGrip] = createSignal<Grip | null>(null);
  const [at, setAt] = createSignal<number | null>(null);
  let width = 0;
  let due: Span | null = null;
  let sizing = false;
  let frame = 0;
  /** The chart sent after the pointer, once a frame at most. */
  const flush = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    if (!due || !slot) return;
    send({ t: 'go', id: slot, to: due.to, ...(sizing ? { from: due.from } : {}) });
    due = null;
  };
  const go = (to: Span, kind: Grip) => {
    sizing = kind !== 'move';
    setAsked((due = to));
    frame ||= requestAnimationFrame(flush);
  };
  const fewest = () => MIN_BARS * tfMs(timeframe() ?? '1m');

  const press = (e: PointerEvent) => {
    const [v, w] = [view(), window_()];
    if (e.button !== 0 || !v || !w || !shown() || replay()) return;
    e.preventDefault();
    host.focus({ preventScroll: true });
    const kind = gripAt(windowBox(v, width, w), e.offsetX);
    const bounds = whole()!;
    const [x0, per] = [e.clientX, (v.to - v.from) / width];
    // Beside the window: its middle comes under the pointer, and the drag goes on from there.
    const from = kind ? w : dragged('move', w, timeAt(v, width, e.offsetX) - (w.from + w.to) / 2, bounds, fewest());
    setAt(e.offsetX);
    setGrip(kind ?? 'move');
    if (!kind) go(from, 'move');
    stop = pointerDrag(
      (ev) => {
        setAt(ev.clientX - host.getBoundingClientRect().left);
        go(dragged(kind ?? 'move', from, (ev.clientX - x0) * per, bounds, fewest()), kind ?? 'move');
      },
      () => {
        // Asked for once more: held still before it was let go, the chart was there already and nothing
        // more would say so, and the strip would stay where it was put whatever the chart did next.
        due ??= asked();
        flush();
        setGrip(null);
        if (kind === 'from' || kind === 'to') refit();
      },
    );
  };
  let stop = () => {};
  /** Its top edge dragged. */
  const size = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const foot = e.clientY + host.parentElement!.offsetHeight;
    stop = pointerDrag((m) => stand(foot - m.clientY), keepHeight);
  };
  onCleanup(() => {
    stop();
    cancelAnimationFrame(frame);
  });
  /** Stretched past what its timeframe can show, the chart takes one that can. */
  const refit = () => {
    const [w, c, tf] = [asked(), chart(), timeframe()];
    const v = view();
    if (!w || !v || !c || !tf || isTradeBars(tf)) return;
    // Zoomed out as far as the reader has set, a chart as wide as this holds so many.
    const next = timeframeFor(w.to - w.from, tf, doc.timeframes, doc.theme[SPACING.name] ? width / Number(doc.theme[SPACING.name]) : undefined);
    if (next === tf) return;
    setPanelTimeframe(c.id, next);
    // The strip stays as it is under the hand while the window has room on it.
    if (w.to - w.from < (v.to - v.from) / 2) {
      fit = false;
      setSpan(v);
    }
    if (slot) send({ t: 'go', id: slot, to: w.to, from: w.from });
  };

  const wheel = (e: WheelEvent) => {
    const [all, v] = [whole(), view()];
    if (!all || !v || grip()) return;
    e.preventDefault();
    const d = e.deltaY || e.deltaX;
    if (d) choose(zoomed(all, v, timeAt(v, width, e.offsetX), Math.exp(-Math.max(-60, Math.min(60, e.deltaMode ? d * 20 : d)) / 200), least(), full()));
  };
  const key = (e: KeyboardEvent) => {
    const w = window_();
    const by = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!by || !w || !shown() || replay() || e.ctrlKey || e.metaKey || e.altKey) return;
    // Its own arrows, not the page's: those step the timeframe.
    e.preventDefault();
    e.stopPropagation();
    go(dragged('move', w, (by * (w.to - w.from)) / 2, whole()!, fewest()), 'move');
  };
  const cursor = createMemo(() => {
    const [x, v, w] = [at(), view(), window_()];
    if (grip()) return grip() === 'move' ? 'grabbing' : 'ew-resize';
    if (x === null || !v || !w || replay()) return 'default';
    const kind = gripAt(windowBox(v, width, w), x);
    return kind === 'move' ? 'grab' : kind ? 'ew-resize' : 'pointer';
  });

  /** Where the chart is, for a screen reader: a few times a second, for a date written into the page each frame of a scroll cost as much as the drawing. */
  const [said, setSaid] = createSignal<{ part: number; end: string } | null>(null);
  let saying: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    void [whole(), window_()];
    saying ??= setTimeout(() => {
      saying = undefined;
      const [all, w] = [whole(), window_()];
      setSaid(all && w && { part: Math.round(((w.to - all.from) / (all.to - all.from)) * 100), end: formatDateTime(w.to).slice(0, 16) });
    }, 200);
  });
  onCleanup(() => clearTimeout(saying));

  // ------------------------------------------------------------ drawn

  let colours: Palette | null = null;
  /** The history as it is and as it is lit, drawn once and copied from: a drag moves only what is lit. */
  const plain = document.createElement('canvas');
  const lit = document.createElement('canvas');
  let drawn: unknown[] = [];
  /** What stood over it, to the pixel: a chart scrolled moves its window by less than one a frame, and then nothing is drawn. */
  let over: unknown[] = [];
  onMount(() => {
    host.addEventListener('wheel', wheel, { passive: false });
    // In one frame when something on it has changed, and in none between: asked for sixty times a second,
    // as a panel of live trades does it (flow-canvas), frames alone cost more than all the strip draws.
    const ctx = canvas.getContext('2d', { alpha: false });
    let [size, next] = [{ width: 0, height: 0, dpr: 1 }, 0];
    const draw = () => {
      cancelAnimationFrame(next);
      next = 0;
      if (!ctx || !size.width || !size.height) return;
      ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
      paint(ctx, size.width, size.height);
    };
    const redraw = () => {
      next ||= requestAnimationFrame(draw);
    };
    const unwatch = watchPixels(host, (to) => {
      size = to;
      canvas.width = Math.max(1, Math.round(to.width * to.dpr));
      canvas.height = Math.max(1, Math.round(to.height * to.dpr));
      canvas.style.width = `${to.width}px`;
      canvas.style.height = `${to.height}px`;
      // At once: a canvas given a size is blank, and would be for a frame.
      drawn = [];
      draw();
    });
    onCleanup(() => {
      unwatch();
      cancelAnimationFrame(next);
    });
    // The dates are drawn once: again when their font is in.
    void document.fonts.ready.then(() => {
      drawn = [];
      redraw();
    });
    createEffect(() => {
      void Object.values(doc.theme);
      colours = null;
      redraw();
    });
    createEffect(() => {
      void [line(), view(), shown(), asked(), at(), price(), timeframe()];
      redraw();
    });
  });
  /** The price to a two-thousandth: finer than the strip shows. */
  const nearly = (v: number | null) => v && Math.round(Math.log(v) * 2000);
  const price = createMemo(() => (chart() && lastPrice(chart()!.id)?.market === market() ? lastPrice(chart()!.id)!.price : null), null, { equals: (a, b) => nearly(a) === nearly(b) });

  function paint(ctx: CanvasRenderingContext2D, w: number, h: number) {
    width = w;
    const p = (colours ??= palette(host));
    const clear = () => {
      ctx.globalAlpha = 1;
      ctx.fillStyle = p.surface;
      ctx.fillRect(0, 0, w, h);
    };
    const [v, l] = [view(), line()];
    if (!v || !l) {
      drawn = [];
      return clear();
    }
    const now = replay() || v.to < Date.now() ? null : price();
    const is = [w, h, canvas.width, canvas.height, p, l, v.from, v.to, replay(), nearly(now), trail];
    const anew = is.some((it, i) => it !== drawn[i]);
    const at_ = replay() ? null : window_();
    const box = at_ && windowBox(v, w, at_);
    const [a, b] = box ? [Math.max(0, Math.round(box.left)), Math.min(w, Math.round(box.right))] : [0, 0];
    const sight = [a, b, box?.handles, at()];
    if (!anew && sight.every((it, i) => it === over[i])) return;
    over = sight;
    clear();
    if (anew) {
      drawn = is;
      for (const c of [plain, lit]) [c.width, c.height] = [canvas.width, canvas.height];
      history(p, w, h, v, l, now);
    }
    ctx.drawImage(plain, 0, 0, w, h);
    if (box && b > a) {
      const per = canvas.width / w;
      ctx.drawImage(lit, a * per, 0, (b - a) * per, canvas.height, a, 0, b - a, h);
      ctx.fillStyle = p.primary;
      ctx.globalAlpha = 0.9;
      ctx.fillRect(a, 0, 1, h);
      ctx.fillRect(b - 1, 0, 1, h);
      ctx.globalAlpha = 1;
      const y = Math.round((h - 14) / 2);
      // Beside a window too narrow to hold them: without, one made so narrow could never be widened again.
      for (const e of box.handles ? [a - 2, b - 3] : [a - 7, b + 2]) {
        ctx.beginPath();
        ctx.roundRect(e, y, 5, 14, 2);
        ctx.fill();
      }
    }

    // Under the pointer: the date, and the price then or why the chart does not go there.
    const px = at();
    if (px === null || px < 0 || px > w) return;
    const t = timeAt(v, w, px);
    const i = firstFrom(l.time, t) - 1;
    const day = (ms: number) => formatDateTime(ms).slice(0, 10);
    const words = replay()
      ? tl('Not while a bar replay is on')
      : i >= 0
        ? `${detailFor(v) ? formatDateTime(t).slice(0, 16) : day(t)} · ${marketPrice(market() ?? '', l.close[i]!, roughDecimals(l.close[i]!))}`
        : day(t);
    ctx.globalAlpha = 0.45;
    ctx.fillStyle = p.text;
    ctx.fillRect(Math.round(px), 0, 1, h);
    ctx.font = `10px ${p.font}`;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    const wide = ctx.measureText(words).width + 10;
    const left = px + 6 + wide > w ? px - 6 - wide : px + 6;
    ctx.globalAlpha = 0.94;
    ctx.fillStyle = p.bg;
    ctx.fillRect(left, 2, wide, 14);
    ctx.globalAlpha = 1;
    ctx.fillStyle = p.text;
    // Digits stand 7 of the 10 px font's: 3.5 above and below in the 14 px box.
    ctx.fillText(words, left + 5, 12.5);
  }

  /** The dates and the closes in view, onto `plain`, and lit onto `lit`. */
  function history(p: Palette, w: number, h: number, v: Span, l: Line, now: number | null) {
    const ctx = plain.getContext('2d')!;
    const lamp = lit.getContext('2d')!;
    for (const c of [ctx, lamp]) c.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    const x = (t: number) => xOf(v, w, t);
    const stop = replay() ?? Number.POSITIVE_INFINITY;

    // The dates, along the foot.
    ctx.font = `9px ${p.font}`;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    for (const m of dateMarks(v, Math.max(1, Math.floor(w / 90)), offsetMinutes(timeZone(), v.to) * 60_000)) {
      const px = Math.round(x(m.time)) + 0.5;
      ctx.globalAlpha = 0.1;
      ctx.fillStyle = p.text;
      ctx.fillRect(px - 0.5, 0, 1, h);
      ctx.globalAlpha = 0.5;
      if (px + 4 + ctx.measureText(m.label).width < w) ctx.fillText(m.label, px + 4, h - 3);
    }

    // The closes in view, with one either side so the line runs off the strip, and the price now.
    const first = Math.max(0, firstFrom(l.time, v.from) - 1);
    const last = Math.min(l.time.length, firstFrom(l.time, Math.min(v.to, stop)) + (Number.isFinite(stop) ? 0 : 1));
    const pts: [number, number][] = [];
    for (let i = first; i < last; i++) if (Number.isFinite(l.close[i]!)) pts.push([l.time[i]!, l.close[i]!]);
    if (now) {
      const read = l.time.at(-1) ?? 0;
      pts.push(...trail.filter(([t]) => t > read), [Math.max(Date.now(), pts.at(-1)?.[0] ?? 0), now]);
    }
    if (pts.length < 2) return;
    let [lo, hi] = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const [, c] of pts) [lo, hi] = [Math.min(lo, c), Math.max(hi, c)];
    const up = heights(lo, hi);
    const [top, foot] = [4, h - 5];
    const path = new Path2D();
    for (const [i, [t, c]] of pts.entries()) path[i ? 'lineTo' : 'moveTo'](x(t), foot - up(c) * (foot - top));
    const area = new Path2D(path);
    area.lineTo(x(pts.at(-1)![0]), h);
    area.lineTo(x(pts[0]![0]), h);
    const stroke = (on: CanvasRenderingContext2D, colour: string, alpha: number, fill: number) => {
      on.fillStyle = on.strokeStyle = colour;
      on.globalAlpha = fill;
      on.fill(area);
      on.globalAlpha = alpha;
      on.lineWidth = 1;
      on.stroke(path);
    };
    stroke(ctx, p.text, 0.85, 0.09);
    lamp.fillStyle = p.primary;
    lamp.globalAlpha = 0.16;
    lamp.fillRect(0, 0, w, h);
    stroke(lamp, p.primary, 1, 0.12);
  }

  // Beside a dock at the bottom, it starts where that ends.
  const [room, setRoom] = createSignal(0);
  createEffect(() => {
    const rail = !props.of && dockRail();
    if (!rail) return void setRoom(0);
    const seen = new ResizeObserver(() => setRoom(rail.offsetWidth));
    seen.observe(rail);
    onCleanup(() => seen.disconnect());
  });

  return (
    <div class="mini" classList={{ under: !!props.of }} style={{ left: `${room()}px` }}>
      <div
        class="mini-size"
        aria-hidden="true"
        onPointerDown={size}
        onDblClick={() => {
          stand(HEIGHT);
          keepHeight();
        }}
      />
      <Show when={!props.of}>
        <span class="mini-name">
          <span>{chart() ? `${symbolOf(market()!)} ${tfLabel(timeframe()!)}` : tl('Minimap')}</span>
        </span>
      </Show>
      <button class="mini-span" disabled={!whole()} aria-expanded={menu()} onPointerDown={(e) => e.stopPropagation()} onClick={() => setMenu(!menu())} data-tip="How much of the history is on the minimap. Scroll over it to zoom">
        <span>{word() && tl(word())}</span>
      </button>
      <Show when={menu() && whole()}>
        <div class="menu mini-menu" onPointerDown={(e) => e.stopPropagation()}>
          <div class="mini-steps">
            <For each={SPANS.filter((o) => o.ms === Number.POSITIVE_INFINITY || (o.ms < full() && (o.ms >= 7 * DAY || hasFiner())))}>
              {(o) => {
                const small = () => o.ms < least();
                return (
                  <button class="num" classList={{ cur: isAll() ? o.ms === Number.POSITIVE_INFINITY : word() === o.label, off: small() }} aria-disabled={small()} data-tip={small() ? 'The chart shows more than this. Zoom in on it first' : undefined} onClick={() => !small() && pick(o.ms)}>
                    <span>{tl(o.label)}</span>
                  </button>
                );
              }}
            </For>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              pick(Number(many()) * UNITS[unit()]!.ms);
            }}
          >
            <label class="field num">
              <span>
                <input type="number" min="1" step="any" placeholder={tl('Custom')} aria-label={tl('How many')} value={many()} onInput={(e) => setMany(e.currentTarget.value)} />
              </span>
            </label>
            <label class="field unit">
              <span>
                <select aria-label={tl('Unit')} value={unit()} onChange={(e) => setUnit(Number(e.currentTarget.value))}>
                  <For each={UNITS}>{(u, i) => <option value={i()}>{tl(u.name)}</option>}</For>
                </select>
              </span>
            </label>
            <button type="submit" disabled={!(Number(many()) > 0)}>
              <span>{tl('Show')}</span>
            </button>
          </form>
          <label class="mini-row" data-tip={SPACING.tip}>
            <span>{tl('Minimum bar spacing')}</span>
            <span class="field num wide">
              <span>
                <input
                  type="number"
                  step={SPACING.step}
                  // From 0, the arrows land on 0.02 and 0.03; what is below the least is raised to it.
                  min={0}
                  max={SPACING.most}
                  placeholder={tl('Auto')}
                  value={doc.theme[SPACING.name] ?? ''}
                  onChange={(e) => {
                    setThemeValue(SPACING.name, numberIn(e.currentTarget.value, SPACING.least, SPACING.most));
                    e.currentTarget.value = doc.theme[SPACING.name] ?? '';
                  }}
                />
              </span>
            </span>
            <span>{tl('px')}</span>
          </label>
        </div>
      </Show>
      <div
        ref={host}
        class="mini-strip"
        role="slider"
        tabindex="0"
        aria-label={tl('Minimap: see where you are in the history and jump to a date')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={said()?.part ?? 100}
        aria-valuetext={said()?.end}
        style={{ cursor: cursor() }}
        onPointerDown={press}
        onPointerMove={(e) => !grip() && setAt(e.offsetX)}
        onPointerLeave={() => !grip() && setAt(null)}
        onKeyDown={key}
      >
        <canvas ref={canvas} />
        <Show when={!chart() || bare()}>
          <span class="mini-none">
            <span>{tl(chart() ? 'No history for this market' : 'No chart on show')}</span>
          </span>
        </Show>
      </div>
      {/* Of several, none is the one to follow the chart in use. */}
      <Show when={!props.of || minimapCharts().length < 2}>
        <button
          class="iconbtn"
          classList={{ on: !!props.of }}
          disabled={!chart()}
          aria-pressed={!!props.of}
          aria-label={tl('Keep the minimap under this chart alone')}
          data-tip={props.of ? 'Under this chart alone. Click to have it follow the chart in use' : 'Keep the minimap under this chart alone'}
          onClick={() => showMinimap(props.of ? FOOT : chart()!.id, true)}
        >
          <Icon name="tack" size={12} />
        </button>
      </Show>
      {/* Under a chart, the button it was put there with takes it away. */}
      <Show when={!props.of}>
        <button class="iconbtn" aria-label={tl('Hide the minimap')} data-tip="Hide the minimap" onClick={() => showMinimap(FOOT, false)}>
          <Icon name="close" size={11} />
        </button>
      </Show>
    </div>
  );
}
