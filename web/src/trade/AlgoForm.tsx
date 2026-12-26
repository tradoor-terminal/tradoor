/**
 * The ticket's algorithms: chase (and stalk), TWAP, scale (and scale near the
 * price), swarm — their settings, the buy and sell that start them, and the
 * ones running on the account's coin with how far they have got.
 */
import { createEffect, createSignal, For, onCleanup, Show, type Accessor } from 'solid-js';
import { setDraft } from './chart-live';
import { toast } from '../lib/toasts';
import { runAlgo, stopAlgo, trade } from './client';
import { coins, price } from './format';
import { inFull } from './price-text';
import { baseOf, isSpot, type AlgoSpec, type AlgoState, type BoundsAction } from './protocol';
import { tl, tlf } from '../lib/i18n';
import { Owner } from './owner';
import { Slider } from './Slider';

export type AlgoKind = 'chase' | 'twap' | 'scale' | 'swarm';
export const ALGO_KINDS: { id: AlgoKind; label: string; tip: string }[] = [
  { id: 'chase', label: 'Chase', tip: 'A post-only order that follows the best price until it fills: maker fees, no chasing by hand' },
  { id: 'twap', label: 'TWAP', tip: 'A size in slices over a time, at the market or each chased first' },
  { id: 'scale', label: 'Scale', tip: 'Orders across a price range, bunched towards one end on request' },
  { id: 'swarm', label: 'Swarm', tip: 'A market order as many slices sent together' },
];

type ChaseMode = 'join' | 'aggressive' | 'back' | 'maintain' | 'trail';

const num = (s: string, d = 0) => (Number.isFinite(Number(s)) && s.trim() !== '' ? Number(s) : d);

/** A slider's range: whole steps of `step` from `min` to `max`, on a log scale for a wide one (minutes). */
type Slide = { min: number; max: number; step: number; log?: boolean };

function Field(props: { label: string; tip?: string; value: string; set: (v: string) => void; unit?: string; placeholder?: string; slide?: Slide }) {
  const value = () => num(props.value);
  const fit = (v: number, r: Slide) => Math.min(r.max, Math.max(r.min, Math.round(v / r.step) * r.step));
  const toPos = (v: number, r: Slide) => Math.min(1, Math.max(0, r.log ? Math.log(Math.max(v, r.min) / r.min) / Math.log(r.max / r.min) : (v - r.min) / (r.max - r.min)));
  const fromPos = (f: number, r: Slide) => fit(r.log ? r.min * (r.max / r.min) ** f : r.min + (r.max - r.min) * f, r);
  const say = (v: number) => inFull(Number(v.toFixed(6)));
  return (
    <label class="om-field" classList={{ slid: !!props.slide }} data-tip={props.tip}>
      <span>{tl(props.label)}</span>
      <Show
        when={props.slide}
        fallback={
          <>
            <input class="om-input num" inputmode="decimal" placeholder={tl(props.placeholder)} value={props.value} onInput={(e) => props.set(e.currentTarget.value)} />
            <Show when={props.unit}>
              <span class="dim">{tl(props.unit)}</span>
            </Show>
          </>
        }
      >
        {/* With a slider: a labelled box as the Scale tab's, its unit inside it, the slider under it. */}
        <span class="om-in">
          <input class="om-input num" inputmode="decimal" placeholder={tl(props.placeholder)} value={props.value} onInput={(e) => props.set(e.currentTarget.value)} />
          <Show when={props.unit}>
            <i>{tl(props.unit)}</i>
          </Show>
        </span>
      </Show>
      <Show when={props.slide}>
        {(r) => (
          <Slider
            value={toPos(value(), r())}
            set={(f) => props.set(say(fromPos(f, r())))}
            text={`${props.value || '0'}${props.unit === '%' ? '%' : props.unit ? ` ${tl(props.unit)}` : ''}`}
            step={(dir, big) => props.set(say(fit(value() + dir * r().step * (big ? 10 : 1), r())))}
            tip={props.tip ? `${tl(props.tip)} · ${tl('drag, or the mouse wheel')}` : tl('drag, or the mouse wheel')}
          />
        )}
      </Show>
    </label>
  );
}

export function AlgoForm(props: { kind: AlgoKind; account: string; coin: string; size: Accessor<number>; reduce: Accessor<boolean>; book: Accessor<{ bid: number; ask: number } | undefined>; watching: boolean; locked: boolean; szDecimals: number; wrap?: (spec: AlgoSpec) => AlgoSpec | string | null }) {
  // Chase
  const [mode, setMode] = createSignal<ChaseMode>('join');
  const [back, setBack] = createSignal('1');
  const [distance, setDistance] = createSignal('0.5');
  const [chaseTo, setChaseTo] = createSignal('0.5');
  const [untilFilled, setUntilFilled] = createSignal(false);
  const [limitMin, setLimitMin] = createSignal('0');
  const [onEnd, setOnEnd] = createSignal<'cancel' | 'keep' | 'market'>('cancel');
  // TWAP
  const [minutes, setMinutes] = createSignal('30');
  const [lots, setLots] = createSignal('10');
  const [jitter, setJitter] = createSignal('20');
  const [irregular, setIrregular] = createSignal('0');
  const [sliceHow, setSliceHow] = createSignal<'market' | 'chase'>('market');
  const [timeout, setTimeout_] = createSignal('50');
  const [onTimeout, setOnTimeout] = createSignal<'market' | 'next'>('market');
  const [boundsOn, setBoundsOn] = createSignal(false);
  const [low, setLow] = createSignal('');
  const [high, setHigh] = createSignal('');
  const [boundsSet, setBoundsAction] = createSignal<BoundsAction>('pause');
  /** A coin owned on spot is no position to close: a TWAP left on that by a perpetual stops instead. */
  const boundsAction = () => (isSpot(props.coin) && boundsSet() === 'close' ? 'abort' : boundsSet());
  // Scale
  const [from, setFrom] = createSignal('');
  const [to, setTo] = createSignal('');
  const [count, setCount] = createSignal('10');
  const [priceSkew, setPriceSkew] = createSignal(0);
  const [sizeSkew, setSizeSkew] = createSignal(0);
  const [postOnly, setPostOnly] = createSignal(true);
  // Swarm
  const [swarmLots, setSwarmLots] = createSignal('5');
  const [swarmIrregular, setSwarmIrregular] = createSignal('30');
  const [busy, setBusy] = createSignal(false);
  const [last, setLast] = createSignal<{ ok: boolean; text: string } | null>(null);

  // A scale's orders previewed on the chart as it is set up, spread and sized as it will place them
  // (algos.ts `make`); its two ends drag to move the range.
  const draftKey = `scale:${props.account}:${props.coin}`;
  createEffect(() => {
    const a = trade.accounts().find((x) => x.id === props.account);
    const f = num(from());
    const t = num(to());
    if (props.kind !== 'scale' || !a || !(f > 0 && t > 0)) return setDraft(draftKey, null);
    const n = Math.max(2, Math.min(100, Math.round(num(count(), 10))));
    const bend = (x: number, skew: number) => x ** 3 ** skew;
    const at = Array.from({ length: n }, (_, i) => i / (n - 1));
    const weights = at.map((x) => Math.exp(sizeSkew() * 2 * (x - 0.5)));
    const total = weights.reduce((x, y) => x + y, 0);
    const lines = at.map((x, i) => {
      const px = f + (t - f) * bend(x, -priceSkew());
      const sz = (props.size() * weights[i]!) / total;
      const end = i === 0 ? 'from' : i === n - 1 ? 'to' : undefined;
      return { price: px, label: end || n <= 12 ? `Scale ${i + 1}/${n}${sz > 0 ? ` · ${coins(sz, props.szDecimals)}` : ''}` : '', tone: 'entry' as const, field: end };
    });
    setDraft(draftKey, { account: a, coin: props.coin, lines, move: (field, px) => (field === 'from' ? setFrom : setTo)(inFull(Number(px.toPrecision(6)))) });
  });
  onCleanup(() => setDraft(draftKey, null));

  /** A scale near the price: from just off the best, so far back. */
  const near = (offset: number, range: number, buy: boolean) => {
    const b = props.book();
    if (!b) return;
    const ref = buy ? b.bid : b.ask;
    const a = buy ? ref * (1 - offset) : ref * (1 + offset);
    const z = buy ? ref * (1 - offset - range) : ref * (1 + offset + range);
    setFrom(inFull(Number(a.toPrecision(6))));
    setTo(inFull(Number(z.toPrecision(6))));
  };

  const spec = (buy: boolean): AlgoSpec | string => {
    const base = { account: props.account, coin: props.coin, buy, size: props.size(), reduceOnly: props.reduce() };
    if (!(base.size > 0)) return 'Enter a size';
    if (props.kind === 'chase') {
      const m = mode();
      return { ...base, kind: 'chase', aggressive: m === 'aggressive', offset: m === 'back' ? Math.max(0, Math.round(num(back(), 1))) : 0, stalk: m === 'maintain' || m === 'trail' ? { mode: m, distance: num(distance(), 0.5) / 100 } : null, chaseTo: untilFilled() ? 0 : num(chaseTo(), 0.5) / 100, minutes: num(limitMin(), 0), onEnd: onEnd() };
    }
    if (props.kind === 'twap') {
      const bounds = boundsOn() && num(low()) > 0 && num(high()) > num(low()) ? { low: num(low()), high: num(high()), action: boundsAction() } : null;
      return { ...base, kind: 'twap', minutes: num(minutes(), 30), lots: Math.max(2, Math.round(num(lots(), 10))), jitter: Math.min(0.5, num(jitter(), 0) / 100), irregular: Math.min(0.9, num(irregular(), 0) / 100), bounds, slice: sliceHow(), timeout: Math.min(0.95, Math.max(0.05, num(timeout(), 50) / 100)), onTimeout: onTimeout() };
    }
    if (props.kind === 'scale') {
      if (!(num(from()) > 0 && num(to()) > 0)) return 'Enter both ends of the range';
      return { ...base, kind: 'scale', from: num(from()), to: num(to()), count: Math.round(num(count(), 10)), priceSkew: priceSkew(), sizeSkew: sizeSkew(), postOnly: postOnly() };
    }
    return { ...base, kind: 'swarm', lots: Math.round(num(swarmLots(), 5)), irregular: Math.min(0.9, num(swarmIrregular(), 0) / 100) };
  };

  const go = async (buy: boolean) => {
    const plain = spec(buy);
    if (typeof plain === 'string') return setLast({ ok: false, text: plain });
    // Held until the ticket's conditions are met, when it has any.
    const w = props.wrap?.(plain) ?? null;
    if (typeof w === 'string') return setLast({ ok: false, text: w });
    const s = w ?? plain;
    setBusy(true);
    const no = await runAlgo(s);
    setBusy(false);
    setLast(no ? { ok: false, text: no } : { ok: true, text: tlf('{0} started', tl(ALGO_KINDS.find((k) => k.id === props.kind)!.label)) });
    if (no) toast({ title: 'Not started', body: no, tone: 'warn' });
  };

  return (
    <>
      <Show when={props.kind === 'chase'}>
        <label class="om-field" data-tip="Where the order sits">
          <span>{tl('Follows')}</span>
          <select value={mode()} onChange={(e) => setMode(e.currentTarget.value as ChaseMode)}>
            <option value="join">{tl('The best price on its side')}</option>
            <option value="aggressive">{tl('One tick inside the spread (AGGR)')}</option>
            <option value="back">{tl('So many ticks back')}</option>
            <option value="maintain">{tl('Stalk: a distance off, both ways')}</option>
            <option value="trail">{tl('Stalk: a distance off, closing only')}</option>
          </select>
        </label>
        <Show when={mode() === 'back'}>
          <Field label="Ticks" value={back()} set={setBack} />
        </Show>
        <Show when={mode() === 'maintain' || mode() === 'trail'}>
          <Field label="Distance" tip="How far from the best price it waits: a wick through it fills it" value={distance()} set={setDistance} unit="%" />
        </Show>
        <div class="om-opts">
          <label class="om-check" data-tip="Follows the price however far it goes, until filled or stopped">
            <input type="checkbox" checked={untilFilled()} onChange={(e) => setUntilFilled(e.currentTarget.checked)} /> {tl('Until filled')}
          </label>
        </div>
        <Show when={!untilFilled()}>
          <Field label="Chase to" tip="How far it may follow the price away from where it began" value={chaseTo()} set={setChaseTo} unit="%" />
        </Show>
        <Field label="At most" tip="Minutes it may take; 0 for as long as it takes" value={limitMin()} set={setLimitMin} unit="min" />
        <label class="om-field" data-tip="At its limit or its time">
          <span>{tl('Then')}</span>
          <select value={onEnd()} onChange={(e) => setOnEnd(e.currentTarget.value as 'cancel')}>
            <option value="cancel">{tl('Cancel what is left')}</option>
            <option value="keep">{tl('Leave it resting as a limit')}</option>
            <option value="market">{tl('Take the rest at the market')}</option>
          </select>
        </label>
      </Show>
      <Show when={props.kind === 'twap'}>
        <div class="om-two">
          <Field label="Over" value={minutes()} set={setMinutes} unit="min" slide={{ min: 1, max: 240, step: 1, log: true }} />
          <Field label="Slices" value={lots()} set={setLots} slide={{ min: 2, max: 100, step: 1 }} />
        </div>
        <div class="om-two">
          <Field label="Jitter" tip="Each slice's time moved by up to this much of the interval, so it is not seen" value={jitter()} set={setJitter} unit="%" slide={{ min: 0, max: 50, step: 1 }} />
          <Field label="Uneven" tip="Each slice's size moved by up to this much, so it is not seen" value={irregular()} set={setIrregular} unit="%" slide={{ min: 0, max: 50, step: 1 }} />
        </div>
        <label class="om-field">
          <span>{tl('Slices')}</span>
          <select value={sliceHow()} onChange={(e) => setSliceHow(e.currentTarget.value as 'market')}>
            <option value="market">{tl('At the market')}</option>
            <option value="chase">{tl('Chased first: maker fees')}</option>
          </select>
        </label>
        <Show when={sliceHow() === 'chase'}>
          <div class="om-two">
            <Field label="For" tip="The part of each slice's interval it is chased for" value={timeout()} set={setTimeout_} unit="%" />
            <select value={onTimeout()} onChange={(e) => setOnTimeout(e.currentTarget.value as 'market')} data-tip="A slice not filled by then">
              <option value="market">{tl('then at the market')}</option>
              <option value="next">{tl('then into the next slice')}</option>
            </select>
          </div>
        </Show>
        <label class="om-check" data-tip="Only while the price is between two levels">
          <input type="checkbox" checked={boundsOn()} onChange={(e) => setBoundsOn(e.currentTarget.checked)} /> {tl('Price bounds')}
        </label>
        <Show when={boundsOn()}>
          <div class="om-two">
            <Field label="Low" value={low()} set={setLow} placeholder={price(props.book()?.bid)} />
            <Field label="High" value={high()} set={setHigh} placeholder={price(props.book()?.ask)} />
          </div>
          <label class="om-field">
            <span>{tl('Outside')}</span>
            <select value={boundsAction()} onChange={(e) => setBoundsAction(e.currentTarget.value as BoundsAction)}>
              <option value="pause">{tl('Pause until it is back')}</option>
              <option value="abort">{tl('Stop the TWAP')}</option>
              <option value="finish">{tl('Do the rest at once')}</option>
              <Show when={!isSpot(props.coin)}>
                <option value="close">{tl('Stop and close the position')}</option>
              </Show>
            </select>
          </label>
        </Show>
      </Show>
      <Show when={props.kind === 'scale'}>
        <div class="om-two">
          <Field label="From" value={from()} set={setFrom} placeholder={price(props.book()?.bid)} />
          <Field label="To" value={to()} set={setTo} />
        </div>
        <For each={[true, false]}>
          {(buy) => (
            <div class="om-shares" data-tip={buy ? 'From 0.1% under the best bid, so far down: for a buy' : 'From 0.1% over the best ask, so far up: for a sell'}>
              <span class="dim">{buy ? tl('Under the bid') : tl('Over the ask')}</span>
              <For each={[0.005, 0.01, 0.02, 0.05]}>
                {(r) => (
                  <button class="tb" onClick={() => near(0.001, r, buy)}>
                    {r * 100}%
                  </button>
                )}
              </For>
            </div>
          )}
        </For>
        <Field label="Orders" tip="2 to 100" value={count()} set={setCount} />
        <label class="om-field" data-tip="Bunches the orders towards the first price (left) or the second (right)">
          <span>{tl('Prices')}</span>
          <input type="range" min="-1" max="1" step="0.1" value={priceSkew()} onInput={(e) => setPriceSkew(Number(e.currentTarget.value))} />
          <span class="dim num">{priceSkew() === 0 ? tl('even') : priceSkew() < 0 ? tl('to From') : tl('to To')}</span>
        </label>
        <label class="om-field" data-tip="Bigger orders towards the first price (left) or the second (right)">
          <span>{tl('Sizes')}</span>
          <input type="range" min="-1" max="1" step="0.1" value={sizeSkew()} onInput={(e) => setSizeSkew(Number(e.currentTarget.value))} />
          <span class="dim num">{sizeSkew() === 0 ? tl('even') : sizeSkew() < 0 ? tl('to From') : tl('to To')}</span>
        </label>
        <label class="om-check">
          <input type="checkbox" checked={postOnly()} onChange={(e) => setPostOnly(e.currentTarget.checked)} /> {tl('Post only')}
        </label>
      </Show>
      <Show when={props.kind === 'swarm'}>
        <div class="om-two">
          <Field label="Slices" value={swarmLots()} set={setSwarmLots} slide={{ min: 2, max: 100, step: 1 }} />
          <Field label="Uneven" tip="Each slice's size moved by up to this much" value={swarmIrregular()} set={setSwarmIrregular} unit="%" slide={{ min: 0, max: 50, step: 1 }} />
        </div>
      </Show>
      <div class="om-sides">
        <button class="om-buy" disabled={busy() || props.watching || props.locked} onClick={() => void go(true)}>
          {tlf('{0} buy', tl(ALGO_KINDS.find((k) => k.id === props.kind)!.label))}
        </button>
        <button class="om-sell" disabled={busy() || props.watching || props.locked} onClick={() => void go(false)}>
          {tlf('{0} sell', tl(ALGO_KINDS.find((k) => k.id === props.kind)!.label))}
        </button>
      </div>
      <Show when={last()}>{(l) => <p class={`om-note ${l().ok ? 'dim' : 'warn'}`}>{l().ok ? '✓' : '▲'} {tl(l().text)}</p>}</Show>
      <AlgoList account={props.account} coin={props.coin} szDecimals={props.szDecimals} />
    </>
  );
}

const KIND_NAME: Record<AlgoSpec['kind'], string> = { chase: 'Chase', twap: 'TWAP', scale: 'Scale', swarm: 'Swarm', when: 'When' };

/** Algorithms of an account (and a coin), running first: how far each has got, and a stop. */
export function AlgoList(props: { account?: string; coin?: string; szDecimals?: number; all?: boolean; /** Several accounts' together: each says whose it is. */ many?: boolean }) {
  const list = () => trade.algos().filter((a) => (!props.account || a.spec.account === props.account) && (!props.coin || a.spec.coin === props.coin) && (props.all || a.status === 'running' || a.status === 'paused' || Date.now() - a.ended < 60_000));
  return (
    <Show when={list().length}>
      <div class="om-algos">
        <For each={list()}>{(a) => <AlgoRow a={a} szDecimals={props.szDecimals ?? 4} many={props.many} />}</For>
      </div>
    </Show>
  );
}

/** `m:ss`, or `h:mm:ss` past an hour. */
const clock = (ms: number): string => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const mm = String(Math.floor(s / 60) % 60);
  const ss = String(s % 60).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
};

/**
 * A running (or ended) algorithm, as a small card: what and which way, how much is filled and at what
 * average, and for a TWAP its slices, the time to the next (a ring emptying, the seconds beside it) and to
 * its end. Its own words only where they say more than the card: waiting, paused, why it ended.
 */
export function AlgoRow(props: { a: AlgoState; szDecimals: number; many?: boolean }) {
  const a = () => props.a;
  const live = () => a().status === 'running' || a().status === 'paused';
  const share = () => (a().spec.size > 0 ? Math.min(1, a().filled / a().spec.size) : 0);
  const twap = () => (a().spec.kind === 'twap' ? (a().spec as Extract<AlgoSpec, { kind: 'twap' }>) : null);
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), 500);
  onCleanup(() => clearInterval(timer));
  const ends = () => (twap() ? a().started + twap()!.minutes * 60_000 : 0);
  // A TWAP's routine words (its slice and the next) are on the card already.
  const said = () => (a().status !== 'running' ? `${tl(a().status)}: ${a().detail}` : twap() && /^(Slice \d|\d+ slices over)/.test(a().detail) ? '' : a().detail);
  return (
    <div class="om-algo" classList={{ live: live() }}>
      <div class="om-algo-head">
        <b classList={{ bull: a().spec.buy, bear: !a().spec.buy }}>
          {tl(KIND_NAME[a().spec.kind])} {tl(a().spec.buy ? 'buy' : 'sell')}
        </b>
        <span class="dim">{a().spec.coin}</span>
        <Show when={props.many && trade.accounts().find((x) => x.id === a().spec.account)}>{(x) => <Owner a={x()} />}</Show>
        <span class="spacer" />
        <Show when={live()}>
          <button class="tb" data-tip="Stop it: what is filled stays, nothing more is sent" onClick={() => stopAlgo(a().id)}>
            {tl('Stop')}
          </button>
        </Show>
      </div>
      <div class="om-algo-progress">
        <span class="om-bar">
          <span style={{ width: `${share() * 100}%` }} />
        </span>
        <span class="num">{Math.round(share() * 100)}%</span>
      </div>
      <dl class="om-algo-facts num">
        <dt>{tl('Filled')}</dt>
        <dd>
          {coins(a().filled, props.szDecimals)} / {coins(a().spec.size, props.szDecimals)} {baseOf(a().spec.coin)}
        </dd>
        <dt>{tl('Avg price')}</dt>
        <dd>{a().avg > 0 ? price(a().avg) : '—'}</dd>
        <Show when={twap()}>
          <dt>{tl('Slices')}</dt>
          <dd>{tlf('{0} of {1} sent', a().lotsDone, a().lotsTotal)}</dd>
          <Show when={a().status === 'running' && a().nextAt && a().sliceAt ? { from: a().sliceAt!, to: a().nextAt! } : null} keyed>
            {(t) => (
              <>
                <dt>{tl('Next slice')}</dt>
                <dd class="om-next">
                  <SliceRing from={t.from} to={t.to} />
                  {clock(t.to - now())}
                </dd>
              </>
            )}
          </Show>
          <Show when={live() && ends() > now()}>
            <dt>{tl('Ends in')}</dt>
            <dd>{clock(ends() - now())}</dd>
          </Show>
        </Show>
      </dl>
      <Show when={said()}>
        <p class="dim om-algo-detail">{said()}</p>
      </Show>
    </div>
  );
}

/**
 * The time to a TWAP's next slice: a ring that empties from its last slice to its next, as the sponsor
 * card's close button counts down. Made again with each slice.
 */
function SliceRing(props: { from: number; to: number }) {
  const span = Math.max(1, props.to - props.from);
  return (
    <svg class="om-slice-ring" viewBox="0 0 22 22" aria-hidden="true">
      <circle class="track" cx="11" cy="11" r="8.5" />
      <circle class="run" cx="11" cy="11" r="8.5" style={{ 'animation-duration': `${span}ms`, 'animation-delay': `${-Math.min(span, Date.now() - props.from)}ms` }} />
    </svg>
  );
}
