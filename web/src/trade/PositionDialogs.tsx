/**
 * A position's two dialogs, opened from its row (PositionsPanel): its take profit and stop, for the whole
 * of it or a part, by price or by ROI; and closing it, at the market or a limit, all or a share. Each says
 * in words what will happen and what it makes or loses, the closing fee in.
 */
import { createSignal, For, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import { pickPrice } from '../app/ui';
import { tl, tlf } from '../lib/i18n';
import { toast } from '../lib/toasts';
import { cancel, closePrefs, exits, flatten, order } from './client';
import { fromRight, litShare, shareOf } from './dialog-fit';
import { coins, pct, price, usd } from './format';
import { inFull, unread } from './price-text';
import { exitPnl, roiText, roiTyped } from './liq';
import { baseOf, isExit, LEFT, VENUE_INFO, type AccountRef, type OpenOrder, type Position } from './protocol';
import { Slider } from './Slider';

/** A closing order's fee, as a fraction of what it closes: Hyperliquid's base tier, taker or maker; Lighter's standard accounts pay none. */
const feeOf = (a: AccountRef, maker = false) => VENUE_INFO[a.venue].fee[maker ? 'maker' : 'taker'];

/** A number typed, or 0. */
const n = (s: string) => (Number.isFinite(Number(s)) ? Number(s) : 0);

/** Where a panel opens: beside the cell or button that opened it. */
export type Anchor = { top: number; bottom: number; left: number; right: number };

/**
 * What every panel here shares: its title and a close, beside what opened it rather than over the page:
 * nothing behind it is dimmed or blocked, so the chart stays clickable for a price. Under its opener where
 * it fits, else over it, its right edge on its opener's or as near it as the page has room; Esc, ✕ or Cancel close it.
 */
function Card(props: { title: string; at: Anchor; onClose: () => void; children: unknown }) {
  // A phone's keyboard up covers the lower half of the page, Set with it: the panel goes to the top of what is left.
  const vv = window.visualViewport;
  const seen = () => (vv && vv.scale < 1.05 && vv.height < innerHeight - 120 ? { top: vv.offsetTop, height: vv.height } : null);
  const [left, setLeft] = createSignal(seen());
  const measure = () => setLeft(seen());
  vv?.addEventListener('resize', measure);
  vv?.addEventListener('scroll', measure);
  onCleanup(() => (vv?.removeEventListener('resize', measure), vv?.removeEventListener('scroll', measure)));
  // The page's own size, asked again as it changes: a phone turned with the panel open keeps all of it in sight.
  const [page, setPage] = createSignal({ w: innerWidth, h: innerHeight });
  const turned = () => setPage({ w: innerWidth, h: innerHeight });
  addEventListener('resize', turned);
  onCleanup(() => removeEventListener('resize', turned));
  const below = () => page().h - props.at.bottom >= Math.min(560, page().h / 2);
  const over = () => Math.max(8, page().h - props.at.top + 4);
  const style = () => ({
    right: `${fromRight(props.at.right, page().w)}px`,
    ...(left() ? { top: `${left()!.top + 8}px`, 'max-height': `${left()!.height - 16}px` } : below() ? { top: `${props.at.bottom + 4}px`, 'max-height': `${page().h - props.at.bottom - 12}px` } : { bottom: `${over()}px`, 'max-height': `${page().h - over() - 8}px` }),
  });
  // Esc closes it wherever the focus is: on the chart picking a price, too.
  const esc = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
  addEventListener('keydown', esc);
  onCleanup(() => removeEventListener('keydown', esc));
  return (
    <Portal>
      <div class="om-dlg" style={style()} role="dialog" aria-label={props.title}>
        <div class="om-dlg-head">
          <b>{props.title}</b>
          <button class="tb" aria-label={tl('Close')} onClick={() => props.onClose()}>
            ✕
          </button>
        </div>
        {props.children as never}
      </div>
    </Portal>
  );
}

/** The position at a glance: how much, where it began, where it is, where it would be liquidated. */
function Facts(props: { p: Position; mark: number; liq: number | null; dec: number }) {
  const said = () => [`${props.p.size > 0 ? '' : '−'}${coins(props.p.size, props.dec)}`, price(props.p.entry), price(props.mark), props.liq ? price(props.liq) : '—'];
  return (
    // Four long ones (a coin of eleven decimals, held in billions) go two by two: in one row they left the panel.
    <div class="om-dlg-facts num" classList={{ two: said().join('').length > 38 }}>
      <span>
        <i>{tl('Size')}</i>
        <b classList={{ bull: props.p.size > 0, bear: props.p.size < 0 }}>{said()[0]}</b>
      </span>
      <span>
        <i>{tl('Entry')}</i>
        <b>{said()[1]}</b>
      </span>
      <span>
        <i>{tl('Mark')}</i>
        <b>{said()[2]}</b>
      </span>
      <span>
        <i>{tl('Liq.')}</i>
        <b class="warn">{said()[3]}</b>
      </span>
    </div>
  );
}

/** A part of the position: a size typed, or a share of it picked. */
function Part(props: { qty: string; set: (v: string) => void; size: number; dec: number; coin: string; shares: number[] }) {
  // Both dialogs open at half of it.
  const [picked, setPicked] = createSignal<number | null>(0.5);
  const lit = () => litShare(props.shares, props.size, props.dec, n(props.qty), picked());
  return (
    <div class="om-dlg-qty">
      <label class="om-dlg-box">
        <span>{tl('Quantity')}</span>
        <input class="num" inputmode="decimal" value={props.qty} onInput={(e) => props.set(e.currentTarget.value)} />
        <i>{props.coin}</i>
      </label>
      <div class="om-dlg-chips">
        <For each={props.shares}>
          {(f) => (
            <button classList={{ on: lit() === f }} disabled={!(shareOf(props.size, f, props.dec) > 0)} onClick={() => (setPicked(f), props.set(inFull(shareOf(props.size, f, props.dec))))}>
              {f * 100}%
            </button>
          )}
        </For>
      </div>
    </div>
  );
}

/**
 * A position's take profit and stop. The whole position's are its own (they follow it as it grows or
 * shrinks, and replace those it had); a part's are separate orders for that size, beside the others. Each
 * is set by its price or by its ROI on the margin, the two kept in step, or with a slider of ROI.
 */
export function TpslDialog(props: { a: AccountRef; p: Position; mark: number; liq: number | null; dec: number; orders: OpenOrder[]; at: Anchor; onClose: () => void }) {
  const p = () => props.p;
  const size = () => Math.abs(p().size);
  const own = (tp: boolean) => props.orders.find((o) => o.coin === p().coin && isExit(o) && /take profit/i.test(o.kind) === tp && (o.positionTpsl || Math.abs(o.size - size()) < 1e-9));
  const [part, setPart] = createSignal(false);
  const [qty, setQty] = createSignal(inFull(Number((size() / 2).toFixed(props.dec))));
  const shown = () => (part() ? Math.min(size(), n(qty())) : size());
  const signed = () => (p().size > 0 ? shown() : -shown());
  /** The margin behind what is closed: the position's, in proportion. */
  const margin = () => (size() > 0 ? (p().margin * shown()) / size() : 0);
  // ROI on the margin, before fees, and back: the price a ROI comes to.
  const roiAt = (px: number) => (margin() > 0 ? ((px - p().entry) * signed()) / margin() : 0);
  const priceAt = (roi: number) => (shown() > 0 ? p().entry + (roi * margin()) / signed() : 0);
  const [busy, setBusy] = createSignal(false);
  const [focus, setFocus] = createSignal<'tp' | 'sl' | null>(null);
  /** A side's orders for a part of the position, set before: listed under it, each with what it makes and a ✕. */
  const partials = (tp: boolean) => props.orders.filter((o) => o.coin === p().coin && isExit(o) && !o.positionTpsl && o.size < size() * 0.999 && /take profit/i.test(o.kind) === tp);
  /** Where closing makes nothing: the entry moved by the taker fee paid in and again out. */
  const breakEven = () => {
    const f = feeOf(props.a);
    return p().size > 0 ? (p().entry * (1 + f)) / (1 - f) : (p().entry * (1 - f)) / (1 + f);
  };
  const drop = (o: OpenOrder) => void cancel(props.a.id, [{ coin: o.coin, oid: o.oid }]).then((no) => no && toast({ tone: 'warn', title: tlf('{0} not changed', p().coin), body: no }, 10_000));

  /** One side's fields: its price and its ROI, kept in step, and a slider of ROI. */
  const side = (tp: boolean) => {
    const was = own(tp)?.trigger ?? null;
    const [px, setPx] = createSignal(was ? inFull(was) : '');
    const [roi, setRoi] = createSignal(was ? roiText(tp, roiAt(was)) : '');
    const fromPrice = (v: string) => (setPx(v), setRoi(n(v) > 0 ? roiText(tp, roiAt(n(v))) : ''));
    const fromRoi = (v: string) => {
      setRoi(v);
      const r = roiTyped(tp, v);
      const to = r === null ? 0 : priceAt(r);
      setPx(to > 0 ? inFull(Number(to.toPrecision(6))) : '');
    };
    /** How far along its slider it is, in percent: a TP's gain, a stop's loss; nothing on the other side of the entry. */
    const along = () => Math.max(0, (roiTyped(tp, roi()) ?? 0) * (tp ? 100 : -100));
    const slide = (v: number) => fromRoi(`${tp || !v ? '' : '-'}${v.toFixed(1)}`);
    const bubble = () => `${((roiTyped(tp, roi()) ?? 0) * 100).toFixed(1).replace(/^-/, '−').replace(/^(?=[1-9]|0\.[1-9])/, '+')}%`;
    return { tp, was, px, roi, fromPrice, fromRoi, along, slide, bubble, top: tp ? 150 : 75 };
  };
  const tp = side(true);
  const sl = side(false);
  /** Against the price now, as the exchange takes them: a long's TP over it and its stop under it, a short's the other way. */
  const wrong = (s: ReturnType<typeof side>) => n(s.px()) > 0 && props.mark > 0 && (s.tp === p().size > 0) === n(s.px()) < props.mark;
  /** Something is typed, but it comes to no price (a lone minus as a ROI, too): never saved as if the side were empty, which takes it off. */
  const noPrice = (s: ReturnType<typeof side>) => unread(s.px()) || (s.roi().trim() !== '' && !(n(s.px()) > 0));
  const say = (s: ReturnType<typeof side>) => {
    const at = n(s.px());
    if (noPrice(s)) return tl('Not a price: write it as 44500.5');
    if (!(at > 0)) return s.was && !part() ? tl('Taken off when you save') : s.tp ? tl('No take profit') : tl('No stop');
    if (wrong(s)) return tlf(s.tp ? "A {0}'s take profit goes {1} the price now ({2})" : "A {0}'s stop goes {1} the price now ({2})", tl(p().size > 0 ? 'long' : 'short'), tl(s.tp === p().size > 0 ? 'above' : 'below'), price(props.mark));
    const e = exitPnl({ entry: p().entry, size: signed(), margin: margin(), price: at, fee: feeOf(props.a) });
    // The numbers the sentence is for stand out: the price and the amount bold, the estimate bold in its colour.
    return (
      <>
        <span>
          <b class="hi">
            {coins(shown(), props.dec)} {baseOf(p().coin)}
          </b>{' '}
          {tl('at')} <b class="hi">{price(at)}</b>
        </span>
        <b classList={{ bull: e.pnl >= 0, bear: e.pnl < 0 }}>
          {usd(e.pnl, true)}
          {e.roe !== null ? ` (${pct(e.roe)})` : ''}
        </b>
      </>
    );
  };
  const bad = () => noPrice(tp) || noPrice(sl) || wrong(tp) || wrong(sl) || (part() && !(shown() > 0)) || (part() && !(n(tp.px()) > 0) && !(n(sl.px()) > 0));
  const save = async () => {
    setBusy(true);
    const t = n(tp.px()) > 0 ? n(tp.px()) : null;
    const s = n(sl.px()) > 0 ? n(sl.px()) : null;
    // A part goes as a share of the position, one side at a time (the worker sends a part's TP and stop apart).
    const share = Math.min(shown() / size(), 0.9999);
    let no = !part() ? (t !== null || s !== null ? await exits(props.a.id, p().coin, t, s) : null) : ((t !== null ? await exits(props.a.id, p().coin, t, null, share) : null) ?? (s !== null ? await exits(props.a.id, p().coin, null, s, share) : null));
    // The whole position's emptied: the one it had is taken off.
    if (!no && !part()) {
      const off = [tp, sl].filter((x) => x.was && !(n(x.px()) > 0)).map((x) => own(x.tp)!);
      if (off.length) no = await cancel(props.a.id, off.map((o) => ({ coin: o.coin, oid: o.oid })));
    }
    setBusy(false);
    if (no) return void toast({ tone: 'warn', title: tlf('{0} not changed', p().coin), body: no }, 10_000);
    props.onClose();
  };

  return (
    <Card title={tlf('{0} take profit and stop', p().coin)} at={props.at} onClose={props.onClose}>
      <Facts p={p()} mark={props.mark} liq={props.liq} dec={props.dec} />
      <div class="om-dlg-tabs">
        <button classList={{ on: !part() }} onClick={() => (setPart(false), tp.fromPrice(tp.was ? inFull(tp.was) : ''), sl.fromPrice(sl.was ? inFull(sl.was) : ''))} data-tip="The position's own: they close all of it, however it grows or shrinks, and replace those it had">
          {tl('Entire')}
        </button>
        {/* A part's are new orders beside the position's own: their boxes start empty. */}
        <button classList={{ on: part() }} onClick={() => (setPart(true), tp.fromPrice(''), sl.fromPrice(''))} data-tip="For a part of it: separate orders, beside those it has, so several can be set (half at one price, half at another)">
          {tl('Partial')}
        </button>
      </div>
      <Show when={part()}>
        <Part qty={qty()} set={setQty} size={size()} dec={props.dec} coin={baseOf(p().coin)} shares={[0.25, 0.5, 0.75, 1]} />
      </Show>
      <For each={[tp, sl]}>
        {(s) => (
          <section class="om-dlg-side" classList={{ tp: s.tp, sl: !s.tp, picking: focus() === (s.tp ? 'tp' : 'sl') }}>
            <div class="om-dlg-row">
              <h4>{tl(s.tp ? 'Take profit' : 'Stop loss')}</h4>
              {/* The stop moved to where the position came in: at the entry, or where closing makes nothing after fees. */}
              <Show when={!s.tp}>
                <button class="om-dlg-mini" data-tip="Stop at the entry price" onClick={() => s.fromPrice(inFull(p().entry))}>
                  {tl('Entry')}
                </button>
                <button class="om-dlg-mini" data-tip="Stop where closing makes nothing, after the fees in and out" onClick={() => s.fromPrice(inFull(Number(breakEven().toPrecision(6))))}>
                  B/E
                </button>
              </Show>
            </div>
            <div class="om-dlg-pair">
              <label class="om-dlg-box">
                <span>{tl('Price')}</span>
                <input
                  class="num"
                  inputmode="decimal"
                  value={s.px()}
                  onInput={(e) => s.fromPrice(e.currentTarget.value)}
                  {...pickPrice((v) => s.fromPrice(inFull(Number(v.toPrecision(6)))))}
                  onFocus={() => (setFocus(s.tp ? 'tp' : 'sl'), pickPrice((v) => s.fromPrice(inFull(Number(v.toPrecision(6))))).onFocus())}
                />
                <Show when={s.px()}>
                  <button class="tb" data-tip="Take it off" onClick={(e) => (e.preventDefault(), s.fromPrice(''))}>
                    ✕
                  </button>
                </Show>
              </label>
              <label class="om-dlg-box">
                <span>ROI</span>
                <input class="num" inputmode="decimal" placeholder="0" value={s.roi()} onFocus={() => setFocus(null)} onInput={(e) => s.fromRoi(e.currentTarget.value)} />
                <i>%</i>
              </label>
            </div>
            <Slider value={Math.min(1, s.along() / s.top)} set={(f) => s.slide(f * s.top)} text={s.bubble()} step={(dir, big) => s.slide(Math.max(0, s.along() + dir * (big ? 10 : 1)))} tip={s.tp ? 'ROI on the margin, 0 to 150%' : 'ROI on the margin, 0 to 75%'} />
            <p class="om-dlg-say" classList={{ bad: wrong(s) || noPrice(s), est: n(s.px()) > 0 && !wrong(s) }} data-tip={n(s.px()) > 0 && !wrong(s) ? 'When the price reaches it, a market order closes this much. The estimate counts the fee' : undefined}>
              <span>{say(s)}</span>
            </p>
            <For each={partials(s.tp)}>
              {(o) => {
                const e = () => exitPnl({ entry: p().entry, size: p().size > 0 ? o.size : -o.size, margin: (p().margin * o.size) / size(), price: o.trigger ?? 0, fee: feeOf(props.a) });
                return (
                  <span class="om-dlg-part num">
                    {tl('Partial')} {Math.round((o.size / size()) * 100)}% · {coins(o.size, props.dec)} {baseOf(p().coin)} · {price(o.trigger)}{' '}
                    <b classList={{ bull: e().pnl >= 0, bear: e().pnl < 0 }}>{usd(e().pnl, true)}</b>
                    <button class="tb" data-tip="Cancel it" onClick={() => drop(o)}>
                      ✕
                    </button>
                  </span>
                );
              }}
            </For>
          </section>
        )}
      </For>
      {/* Said only while a box waits for a click on the chart; its line is kept, so the panel does not jump as the focus moves. */}
      <p class="dim om-dlg-hint" style={{ visibility: focus() ? 'visible' : 'hidden' }}>
        {tl(focus() === 'sl' ? 'Click the chart to set the stop there' : 'Click the chart to set the take profit there')}
      </p>
      <div class="om-dlg-acts">
        <button class="tb" onClick={() => props.onClose()}>
          {tl('Cancel')}
        </button>
        <button class="om-dlg-go" disabled={busy() || bad()} onClick={() => void save()}>
          {part() ? tlf('Set for {0} {1}', coins(shown(), props.dec), baseOf(p().coin)) : tl('Set')}
        </button>
      </div>
    </Card>
  );
}

/** Closing a position, all or a share: at the market now, or at a limit price, with what it makes or loses. */
export function CloseDialog(props: { a: AccountRef; p: Position; mark: number; liq: number | null; dec: number; at: Anchor; onClose: () => void }) {
  const p = () => props.p;
  const size = () => Math.abs(p().size);
  const [limit, setLimit] = createSignal(false);
  const [px, setPx] = createSignal(props.mark ? inFull(props.mark) : '');
  const [qty, setQty] = createSignal(inFull(Number((size() / 2).toFixed(props.dec))));
  const [busy, setBusy] = createSignal(false);
  const shown = () => Math.min(size(), n(qty()));
  const at = () => (limit() ? n(px()) : props.mark);
  const e = () => exitPnl({ entry: p().entry, size: p().size > 0 ? shown() : -shown(), margin: size() > 0 ? (p().margin * shown()) / size() : 0, price: at(), fee: feeOf(props.a, limit()) });
  const all = () => shown() >= size() - 10 ** -props.dec / 2;
  const go = async () => {
    setBusy(true);
    const buy = p().size < 0;
    const no = !limit() && all() ? await flatten(props.a.id, p().coin, p().size > 0) : await order(props.a.id, { coin: p().coin, buy, size: shown(), kind: limit() ? 'limit' : 'market', ...(limit() ? { price: at(), tif: 'Gtc' as const } : {}), reduceOnly: true });
    setBusy(false);
    const left = !!no?.startsWith(LEFT);
    if (no) toast({ tone: 'warn', title: left ? tlf('{0} closed', p().coin) : tlf('{0} not closed', p().coin), body: no }, 10_000);
    if (!no || left) props.onClose();
  };
  return (
    <Card title={tlf('Close {0}', p().coin)} at={props.at} onClose={props.onClose}>
      <Facts p={p()} mark={props.mark} liq={props.liq} dec={props.dec} />
      <div class="om-dlg-tabs">
        <button classList={{ on: !limit() }} onClick={() => setLimit(false)} data-tip="Now, at the best prices in the book">
          {tl('Market')}
        </button>
        <button classList={{ on: limit() }} onClick={() => setLimit(true)} data-tip="When the price reaches yours: it rests in the book until then, and pays the lower fee">
          {tl('Limit')}
        </button>
      </div>
      <Show when={limit()}>
        <label class="om-dlg-box">
          <span>{tl('Limit price')}</span>
          <input class="num" inputmode="decimal" value={px()} onInput={(ev) => setPx(ev.currentTarget.value)} {...pickPrice((v) => setPx(inFull(Number(v.toPrecision(6)))))} />
        </label>
      </Show>
      <Part qty={qty()} set={setQty} size={size()} dec={props.dec} coin={baseOf(p().coin)} shares={[...closePrefs().parts.filter((x) => x > 0 && x < 100).map((x) => x / 100), 1]} />
      <p class="om-dlg-say">
        <Show when={shown() > 0 && at() > 0} fallback={tl('Choose how much to close')}>
          {tl(limit() ? 'At' : 'About')} <b class="hi">{price(at())}</b>
          {limit() ? ', ' : ` ${tl('now')}, `}
          <b class="hi">
            {coins(shown(), props.dec)} {baseOf(p().coin)}
          </b>{' '}
          {tl('closes.')} {tl(e().pnl >= 0 ? 'Expected profit' : 'Expected loss')}{' '}
          <b classList={{ bull: e().pnl >= 0, bear: e().pnl < 0 }}>
            {usd(e().pnl, true)}
            {e().roe !== null ? ` (${pct(e().roe!)})` : ''}
          </b>
          {', '}
          {tl('the closing fee in.')}
        </Show>
      </p>
      <div class="om-dlg-acts">
        <button class="tb" onClick={() => props.onClose()}>
          {tl('Cancel')}
        </button>
        <button class="om-dlg-go" classList={{ danger: true }} disabled={busy() || !(shown() > 0) || !(at() > 0)} onClick={() => void go()}>
          {all() ? tlf('Close all {0}', p().coin) : tlf('Close {0} {1}', coins(shown(), props.dec), baseOf(p().coin))}
        </button>
      </div>
    </Card>
  );
}
