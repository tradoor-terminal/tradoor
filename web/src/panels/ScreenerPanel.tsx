/**
 * The screener: the 1500 busiest perpetuals on five exchanges, sorted and
 * filtered by the server (bins/server/src/screener.rs), which sends a page of
 * fifty at a time. Only the pages under the scrolled window are asked for,
 * and only the rows in view are drawn, so 1500 rows cost what thirty do.
 *
 * While the panel is on screen the pages in view are asked for again every
 * 15 s, the server's own pace. A page from an older read is kept aside, not
 * mixed into the newer order, and shown only where nothing newer is held yet:
 * a fast scroll shows last read's rows for a moment rather than blank ones.
 *
 * The prices of the rows in view follow the exchanges' own streams, as the
 * watchlist's do, once the scroll rests; the rest of a row is the server's.
 *
 * Off screen (another tab of its group, a tab of the browser behind, a window
 * put away) it does nothing at all: no refresh, no stream. On a busy hour the
 * chart and footprint beside it get the page to themselves.
 */
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from 'solid-js';
import { createStore, reconcile } from 'solid-js/store';
import { WatchlistToggle } from '../components/WatchlistToggle';
import { catalog, json, type Catalog } from '../lib/api';
import { ExchangeLogo, exchangeOfVenue } from '../lib/exchanges';
import { formatPct, formatPrice, formatTurnover, priceDecimals } from '../lib/format';
import { watchDay } from '../lib/day-feed';
import { tl } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { symbolOf, venueLabel } from '../lib/markets';
import { CATEGORIES } from '../lib/symbol-rank';
import { linePoints, PAGE, pagePath, pagesFor, readPage, SCREENER_VENUES, type ScreenerQuery, type ScreenerRow } from '../lib/screener';
import type { ScreenerPanelState, ScreenerSort } from '../workspace/model';
import { doc, patchPanel, setLinkMarket, setPanelMarket, targetChart } from '../workspace/store';
import './screener.css';

const ROW_H = 24;
/** Rows drawn above and below the window, so a short scroll shows no gap. */
const OVERSCAN = 8;
const REFRESH_MS = 15_000;
/** While scrolling, the pages under the window are asked for this often. */
const SCROLL_LOAD_MS = 60;
/** Streams follow the rows in view once the scroll has rested this long. */
const STREAM_REST_MS = 400;
/** Rows past each edge of the window whose pages are fetched ahead: a page, which a
 *  quick scroll (4000 px a second) takes 300 ms to reach, longer than a page takes to come. */
const AHEAD = PAGE;
/** How long a changed price stays lit before it fades back. */
const MOVE_MS = 700;
const LINE_W = 56;
const LINE_H = 14;

interface Column {
  sort: ScreenerSort;
  label: string;
  tip: string;
}

const COLUMNS: Column[] = [
  { sort: 'last', label: 'Price', tip: 'Last price' },
  { sort: 'c5', label: '5m', tip: 'Change over the last 5 minutes' },
  { sort: 'c60', label: '1h', tip: 'Change over the last hour' },
  { sort: 'c24', label: '24h', tip: 'Change over the last 24 hours' },
  { sort: 'vol', label: 'Vol 24h', tip: 'Turnover over the last 24 hours, in dollars' },
  { sort: 'oi', label: 'OI', tip: 'Open interest, in dollars' },
  { sort: 'oic', label: 'OI 1h', tip: 'Change in open interest over the last hour, in coins' },
  { sort: 'fund', label: 'Funding', tip: 'Funding rate of the period now running, per 8 hours' },
];

const PRESETS: { label: string; tip: string; sort: ScreenerSort; abs: boolean }[] = [
  { label: 'Volume', tip: 'The busiest by the day’s turnover', sort: 'vol', abs: false },
  { label: 'Movers', tip: 'The biggest moves over the last 5 minutes, up or down', sort: 'c5', abs: true },
  { label: 'OI spike', tip: 'The most open interest added over the hour', sort: 'oic', abs: false },
  { label: 'Funding', tip: 'The highest funding, paid either way', sort: 'fund', abs: true },
];

const usd = (v: number | null): string => (v === null ? '—' : `$${formatTurnover(v)}`);
const sign = (v: number | null) => ({ bull: (v ?? 0) > 0, bear: (v ?? 0) < 0, dim: v === null || v === 0 });

export function ScreenerPanel(props: { panel: ScreenerPanelState }) {
  const id = props.panel.id;
  const [q, setQ] = createSignal('');
  const [typed, setTyped] = createSignal('');
  const [total, setTotal] = createSignal(0);
  const [at, setAt] = createSignal(0);
  const [pages, setPages] = createSignal(new Map<number, ScreenerRow[]>());
  const [scroll, setScroll] = createSignal(0);
  const [height, setHeight] = createSignal(400);
  const [error, setError] = createSignal<string | null>(null);
  const [loaded, setLoaded] = createSignal(false);
  /** The classes the server's list holds: the choices besides All and Crypto. */
  const [classes, setClasses] = createSignal<string[]>([]);
  /** Pages of an older read: shown only where no page of the newest is held. */
  const [stale, setStale] = createSignal(new Map<number, ScreenerRow[]>());
  /** Prices streamed for the rows in view, by market. */
  const [live, setLive] = createStore<Record<string, number>>({});
  /** Prices that just moved: 1 up, -1 down, by market, each fading on its own timer. */
  const [moves, setMoves] = createStore<Record<string, 1 | -1 | undefined>>({});
  const fades = new Map<string, ReturnType<typeof setTimeout>>();
  const moved = (market: string, dir: 1 | -1) => {
    setMoves(market, dir);
    clearTimeout(fades.get(market));
    fades.set(market, setTimeout(() => setMoves(market, undefined), MOVE_MS));
  };
  onCleanup(() => {
    for (const t of fades.values()) clearTimeout(t);
  });
  /** The price shown: the stream's where one follows the row, else the server's. */
  const priceOf = (r: ScreenerRow) => live[r.market] ?? r.last;
  const [products, setProducts] = createSignal<Catalog | null>(null);
  catalog().then(setProducts, () => {});
  /** The market's own tick, where the catalogue has it. */
  const digits = (market: string, last: number) => products()?.byMarket.get(market)?.priceDecimals ?? priceDecimals(last);
  let body!: HTMLDivElement;

  const view = (): ScreenerQuery => ({ sort: props.panel.sort, asc: props.panel.asc, abs: props.panel.abs, off: props.panel.off, q: q(), cat: props.panel.cat });
  /** Rows in view, with the overscan. */
  const span = createMemo(() => {
    const first = Math.max(0, Math.floor(scroll() / ROW_H) - OVERSCAN);
    return { first, last: Math.ceil((scroll() + height()) / ROW_H) + OVERSCAN };
  });

  // Typing waits for a pause before it asks.
  let typing: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(typed, (t) => {
      clearTimeout(typing);
      typing = setTimeout(() => setQ(t), 250);
    }),
  );
  onCleanup(() => clearTimeout(typing));

  /** Moved on by a new sort, filter or search: answers asked for before it are dropped. */
  let generation = 0;
  /** Pages asked for and not answered yet: not asked again meanwhile. */
  const waiting = new Set<number>();
  /** The pages in view and just past them: those not held yet, or all of them again when `fresh`.
   *  `reordered`: a new sort, filter or search, whose prices are not moves. */
  async function load(fresh: boolean, reordered = false) {
    const v = view();
    const { first, last } = span();
    const want = total() || loaded() ? pagesFor(Math.max(0, first - AHEAD), last + AHEAD, Math.max(total(), PAGE)) : [0];
    const missing = fresh ? want : want.filter((p) => !pages().has(p) && !waiting.has(p));
    if (!missing.length) return;
    const gen = reordered ? ++generation : generation;
    for (const p of missing) waiting.add(p);
    try {
      const got = await Promise.all(missing.map(async (p) => [p, readPage(await json(pagePath(v, p)))] as const));
      if (gen !== generation) return;
      const newest = Math.max(...got.map(([, g]) => g.at));
      // An answer older than the rows shown adds nothing.
      if (newest < at() && !reordered) return;
      const held = pages();
      batch(() => {
        // Each price against the one shown before it, for a moment's colour; a stream's own moves light it as they come.
        if (!reordered) {
          const before = new Map<string, number>();
          for (const rows of held.values()) for (const r of rows) before.set(r.market, r.last);
          for (const [, g] of got) {
            if (g.at !== newest) continue;
            for (const r of g.rows) {
              const was = before.get(r.market);
              if (was !== undefined && was !== r.last && live[r.market] === undefined) moved(r.market, r.last > was ? 1 : -1);
            }
          }
        }
        // Pages of the same read join those held; a newer read sets the older aside.
        const same = newest === at() && !reordered;
        const keep = same ? new Map(held) : new Map<number, ScreenerRow[]>();
        if (!same) setStale(reordered ? new Map() : new Map([...stale(), ...held]));
        for (const [p, g] of got) if (g.at === newest) keep.set(p, g.rows);
        setPages(keep);
        setAt(newest);
        const newestPage = got.find(([, g]) => g.at === newest)![1];
        setTotal(newestPage.total);
        setClasses(newestPage.classes);
        setError(null);
        setLoaded(true);
      });
    } catch (e) {
      if (gen === generation) setError(e instanceof Error ? e.message : String(e));
    } finally {
      for (const p of missing) waiting.delete(p);
    }
  }

  // A new sort, filter or search starts from the top.
  createEffect(
    on(
      () => pagePath(view(), 0),
      () => {
        // The rows shown stay until the new order comes, then go in one step: no empty blink.
        if (body) body.scrollTop = 0;
        setScroll(0);
        void load(true, true);
      },
    ),
  );
  // Scrolled to rows not held: their pages, asked for while the scroll goes on, a few times a second.
  let scrolling: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(
      span,
      () => {
        scrolling ??= setTimeout(() => {
          scrolling = undefined;
          void load(false);
        }, SCROLL_LOAD_MS);
      },
      { defer: true },
    ),
  );
  onCleanup(() => clearTimeout(scrolling));

  // The rows in view follow their exchanges' streams, once the scroll rests: a fast
  // scroll opens and closes none. The page's shared sockets carry them, as the watchlist's.
  const streams = new Map<string, () => void>();
  const [resting, setResting] = createSignal<string[]>([]);
  let rest: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const held = pages();
    const inView: string[] = [];
    // The rows on screen alone, without the overscan.
    for (let i = Math.floor(scroll() / ROW_H), end = Math.ceil((scroll() + height()) / ROW_H); i < end; i++) {
      const r = held.get(Math.floor(i / PAGE))?.[i % PAGE];
      if (r) inView.push(r.market);
    }
    clearTimeout(rest);
    rest = setTimeout(() => setResting(inView), STREAM_REST_MS);
  });
  createEffect(() => {
    // Away, every stream closes; back, those in view open again.
    const want = new Set(onScreen() ? resting() : []);
    for (const [m, off] of streams) {
      if (want.has(m)) continue;
      off();
      streams.delete(m);
      setLive(m, undefined!);
    }
    for (const m of want) {
      if (streams.has(m)) continue;
      streams.set(
        m,
        watchDay(m, (day) => {
          const was = live[m];
          if (was !== undefined && day.close !== was) moved(m, day.close > was ? 1 : -1);
          setLive(m, day.close);
        }),
      );
    }
  });
  onCleanup(() => {
    clearTimeout(rest);
    for (const off of streams.values()) off();
    streams.clear();
    setLive(reconcile({}));
  });
  // On screen: the body in view, in a page that is in front.
  const [inView, setInView] = createSignal(true);
  const [front, setFront] = createSignal(!document.hidden);
  const onScreen = () => inView() && front();
  const seen = new IntersectionObserver((e) => setInView(e[e.length - 1]!.isIntersecting));
  onCleanup(() => seen.disconnect());
  const onVisibility = () => setFront(!document.hidden);
  document.addEventListener('visibilitychange', onVisibility);
  onCleanup(() => document.removeEventListener('visibilitychange', onVisibility));
  // Fresh rows every 15 s while on screen, and at once on coming back; nothing while away.
  let first = true;
  createEffect(
    on(onScreen, (shown) => {
      if (!shown) return;
      // The first rows are the new view's to ask for; a return asks at once.
      if (!first) void load(true);
      first = false;
      const timer = setInterval(() => void load(true), REFRESH_MS);
      onCleanup(() => clearInterval(timer));
    }),
  );

  const resize = new ResizeObserver(() => setHeight(body.clientHeight));
  onCleanup(() => resize.disconnect());

  /** The row at a place in the list: the newest read's, else an older one's while it comes. */
  const rowAt = (i: number): ScreenerRow | undefined => {
    const p = Math.floor(i / PAGE);
    return (pages().get(p) ?? stale().get(p))?.[i % PAGE];
  };
  /** The places drawn, as plain numbers: a scroll keeps the rows still in view as they are
   *  and builds only those coming in, where new objects each time rebuilt all of them. */
  const shown = createMemo(() => {
    const out: number[] = [];
    const { first, last } = span();
    for (let i = first; i <= Math.min(last, total() - 1); i++) out.push(i);
    return out;
  });

  const current = (): string | null => (props.panel.link ? doc.links[props.panel.link].market : null);
  const open = (market: string) => {
    if (props.panel.link) return setLinkMarket(props.panel.link, market);
    const chart = targetChart();
    if (chart) setPanelMarket(chart.id, market);
  };

  const sortBy = (sort: ScreenerSort) => {
    const p = props.panel;
    // The same column again turns it round; a new one starts highest first (symbols A to Z).
    if (p.sort === sort && !p.abs) patchPanel(id, { asc: !p.asc });
    else patchPanel(id, { sort, asc: sort === 'sym', abs: false });
  };
  const toggleVenue = (v: string) => {
    const off = props.panel.off;
    const next = off.includes(v) ? off.filter((o) => o !== v) : [...off, v];
    // Never all five off: a list of nothing helps no one.
    if (next.length < SCREENER_VENUES.length) patchPanel(id, { off: next });
  };
  const arrow = (sort: ScreenerSort) => (props.panel.sort === sort ? (props.panel.abs ? '±' : props.panel.asc ? '▲' : '▼') : '');

  const isPreset = (p: (typeof PRESETS)[number]) => props.panel.sort === p.sort && props.panel.abs === p.abs && !props.panel.asc;
  return (
    <div class="panelcol scr">
      <div class="toolbar scr-bar">
        <label class="scr-search">
          <Icon name="search" size={11} />
          <input placeholder={tl('Search')} value={typed()} onInput={(e) => setTyped(e.currentTarget.value)} spellcheck={false} />
        </label>
        {/* Coins, or what the rest follow: stocks, indices, commodities… as the symbol search groups them. */}
        <select class="scr-cat" data-tip="Coins, or stocks, indices, commodities and forex" onChange={(e) => patchPanel(id, { cat: e.currentTarget.value === 'all' ? undefined : e.currentTarget.value })}>
          <For each={CATEGORIES.filter((c) => c.id === 'all' || c.id === 'crypto' || classes().includes(c.id) || c.id === props.panel.cat)}>
            {(c) => (
              <option value={c.id} selected={(props.panel.cat ?? 'all') === c.id}>
                {tl(c.label)}
              </option>
            )}
          </For>
        </select>
        <div class="scr-venues">
          <For each={SCREENER_VENUES}>
            {(v) => (
              <button class="tb" classList={{ off: props.panel.off.includes(v) }} data-tip={props.panel.off.includes(v) ? `${tl('Show')} ${exchangeOfVenue(v).name}` : `${tl('Hide')} ${exchangeOfVenue(v).name}`} onClick={() => toggleVenue(v)}>
                <ExchangeLogo exchange={exchangeOfVenue(v)} size={13} />
              </button>
            )}
          </For>
        </div>
        <div class="scr-presets">
          <For each={PRESETS}>
            {(p) => (
              <button classList={{ on: isPreset(p) }} data-tip={tl(p.tip)} onClick={() => patchPanel(id, { sort: p.sort, abs: p.abs, asc: false })}>
                <span>{tl(p.label)}</span>
              </button>
            )}
          </For>
        </div>
        {/* Narrow, the presets are a dropdown: as buttons they ran past the edge. */}
        <select class="scr-presel" data-tip="Sort by one of the usual views" onChange={(e) => { const p = PRESETS[Number(e.currentTarget.value)]; if (p) patchPanel(id, { sort: p.sort, abs: p.abs, asc: false }); }}>
          <Show when={!PRESETS.some(isPreset)}>
            <option value="" selected>
              {tl('Sorted by a column')}
            </option>
          </Show>
          <For each={PRESETS}>
            {(p, i) => (
              <option value={i()} selected={isPreset(p)}>
                {tl(p.label)}
              </option>
            )}
          </For>
        </select>
        <span class="spacer" />
        <span class="scr-count dim">
          <span>{loaded() ? `${total()} ${tl('markets')}` : ''}</span>
        </span>
      </div>
      <div class="scr-table">
        <div class="scr-head">
          <button class="sym" onClick={() => sortBy('sym')} data-tip={tl('Market, by symbol')}>
            <span>{tl('Symbol')}</span>
            <i>{arrow('sym')}</i>
          </button>
          <span class="line">{tl('24h')}</span>
          <For each={COLUMNS}>
            {(c) => (
              <button class="r" classList={{ on: props.panel.sort === c.sort }} onClick={() => sortBy(c.sort)} data-tip={tl(c.tip)}>
                <i>{arrow(c.sort)}</i>
                <span>{tl(c.label)}</span>
              </button>
            )}
          </For>
        </div>
        <div
          class="scr-body"
          ref={(el) => {
            body = el;
            resize.observe(el);
            seen.observe(el);
          }}
          onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
        >
          <div class="scr-space" style={{ height: `${total() * ROW_H}px` }}>
            <For each={shown()}>
              {(i) => (
                <Show
                  when={rowAt(i)}
                  fallback={
                    <div class="scr-row wait" style={{ transform: `translateY(${i * ROW_H}px)` }}>
                      {/* On its way: grey bars where the row will be, not an empty list. */}
                      <span class="bar sym" />
                      <span />
                      <span class="bar" />
                      <span class="bar" />
                    </div>
                  }
                >
                  {(r) => {
                    const line = createMemo(() => linePoints(r().line, LINE_W, LINE_H));
                    return (
                      <div class="scr-row" classList={{ active: r().market === current() }} style={{ transform: `translateY(${i * ROW_H}px)` }} data-tip={`${symbolOf(r().market)} · ${venueLabel(r().market)}`} onClick={() => open(r().market)}>
                        <span class="sym">
                          {/* Into the watchlist without opening the chart; shown on hover, and kept lit once in. */}
                          <span class="star" onClick={(e) => e.stopPropagation()}>
                            <WatchlistToggle market={r().market} />
                          </span>
                          <ExchangeLogo exchange={exchangeOfVenue(r().market.split(':')[0]!)} size={13} />
                          <span class="name">{symbolOf(r().market)}</span>
                        </span>
                        <span class="line">
                          <Show when={line()} fallback={<span class="dim">—</span>}>
                            {(l) => (
                              <svg width={LINE_W} height={LINE_H} viewBox={`0 0 ${LINE_W} ${LINE_H}`}>
                                <polyline points={l().points} classList={{ up: l().up, down: !l().up }} />
                              </svg>
                            )}
                          </Show>
                        </span>
                        <span class="num r last" classList={{ up: moves[r().market] === 1, down: moves[r().market] === -1 }}>
                          {formatPrice(priceOf(r()), digits(r().market, priceOf(r())))}
                        </span>
                        <span class="num r" classList={sign(r().c5)}>{formatPct(r().c5)}</span>
                        <span class="num r" classList={sign(r().c60)}>{formatPct(r().c60)}</span>
                        <span class="num r" classList={sign(r().c24)}>{formatPct(r().c24)}</span>
                        <span class="num r muted">{usd(r().vol)}</span>
                        <span class="num r muted">{usd(r().oi)}</span>
                        <span class="num r" classList={sign(r().oic)}>{formatPct(r().oic)}</span>
                        <span class="num r" classList={sign(r().fund)}>{r().fund === null ? '—' : `${r().fund! > 0 ? '+' : ''}${r().fund!.toFixed(4)}%`}</span>
                      </div>
                    );
                  }}
                </Show>
              )}
            </For>
          </div>
          <Show when={error() && !total()}>
            <div class="empty">{error()}</div>
          </Show>
          <Show when={loaded() && !total() && !error()}>
            <div class="empty">{tl('No market matches.')}</div>
          </Show>
        </div>
      </div>
    </div>
  );
}
