/** The price scale's own menu, on a right-click over it: reset, auto, upside down, which side, how it is fitted, what it reads as, and what is written and drawn beside the bars. */
import { createSignal, For, onMount, Show, type JSX } from 'solid-js';
import { setOverlay, setSettingsSection } from '../app/ui';
import { CROSS_BUTTONS, crossButton, flipSwitch, isShown, LABEL_GROUPS, LINES, setCrossButton, type LabelSwitch } from '../lib/chart-labels';
import { Icon } from '../lib/icons';
import { keyLabel } from '../lib/keys';
import { tl } from '../lib/i18n';
import { scaleAs, scaleOf, SCALES, type Scale } from '../lib/price-scale';
import type { ChartPanelState } from '../workspace/model';
import './scale-menu.css';

type Fold = 'labels' | 'lines' | 'button';
const TIPS: Partial<Record<Scale, string>> = {
  percent: 'The change since the first bar on screen, in place of prices',
  indexed: 'The first bar on screen at 100, so that charts of different coins compare',
};

/** One thing to tick: the menu stays, so that several can be. */
function Tick(props: { on: boolean; label: string; tip?: string; radio?: boolean; pick(): void }) {
  return (
    <button role={props.radio ? 'menuitemradio' : 'menuitemcheckbox'} aria-checked={props.on} data-tip={props.tip} onClick={() => props.pick()}>
      <Icon name="check" size={12} />
      <span>{tl(props.label)}</span>
    </button>
  );
}
const Switches = (props: { list: readonly LabelSwitch[] }) => <For each={props.list}>{(s) => <Tick on={isShown(s)} label={s.label} tip={s.tip} pick={() => flipSwitch(s)} />}</For>;

export default function ScaleMenu(props: { panel: ChartPanelState; auto: boolean; autoScale(on: boolean): void; refit(): void; pick(patch: Partial<ChartPanelState>): void; close(): void }) {
  const [open, setOpen] = createSignal<Fold | null>(null);
  /** Folded out under its row, where the chart has no room for it beside the menu: a phone, a small chart. */
  const [inline, setInline] = createSignal(false);
  let first!: HTMLButtonElement;
  const box = () => first.closest<HTMLElement>('.menu')!;
  /** Whole on the chart, however many rows it has. */
  const fit = () => {
    const [el, chart] = [box(), box().offsetParent as HTMLElement | null];
    if (!chart) return;
    el.style.top = `${Math.max(0, Math.min(el.offsetTop, chart.clientHeight - el.offsetHeight))}px`;
    el.style.left = `${Math.max(0, Math.min(el.offsetLeft, chart.clientWidth - el.offsetWidth))}px`;
  };
  onMount(() => {
    box().classList.add('scale-menu');
    fit();
  });
  const fold = (which: Fold) => {
    const [el, chart] = [box(), box().offsetParent as HTMLElement | null];
    const beside = props.panel.axisLeft ? (chart?.clientWidth ?? 0) - el.offsetLeft - el.offsetWidth : el.offsetLeft;
    setInline(beside < 240 || (chart?.clientHeight ?? 0) < 340);
    setOpen((was) => (was === which ? null : which));
    queueMicrotask(fit);
  };
  const Folded = (p: { of: Fold; label: string; children: JSX.Element }) => {
    let list: HTMLDivElement | undefined;
    // Beside its row, and no lower than the chart goes.
    const place = (el: HTMLDivElement) => {
      list = el;
      queueMicrotask(() => {
        const chart = box().offsetParent as HTMLElement | null;
        if (!chart || inline() || !list) return;
        const [c, r] = [chart.getBoundingClientRect(), list.getBoundingClientRect()];
        list.style.top = `${Math.max(c.top - r.top, Math.min(-3, c.bottom - r.bottom - 3))}px`;
      });
    };
    return (
      <div class="scale-fold" classList={{ right: !!props.panel.axisLeft }}>
        <button aria-haspopup="menu" aria-expanded={open() === p.of} classList={{ cur: open() === p.of }} onClick={() => fold(p.of)}>
          <span>{tl(p.label)}</span>
          <span class="dim">
            <Icon name="chevron" size={11} />
          </span>
        </button>
        <Show when={open() === p.of}>
          <div role="menu" class="scale-sub" classList={{ menu: !inline(), inline: inline(), right: !!props.panel.axisLeft }} ref={place}>
            {p.children}
          </div>
        </Show>
      </div>
    );
  };
  const pick = (patch: Partial<ChartPanelState>) => {
    props.pick(patch);
    props.close();
  };
  return (
    <>
      <button
        ref={first}
        onClick={() => {
          props.refit();
          props.close();
        }}
      >
        {tl('Reset price scale')}
        <span class="dim">{keyLabel('reset')}</span>
      </button>
      <hr />
      <button
        classList={{ cur: props.auto }}
        onClick={() => {
          props.autoScale(!props.auto);
          props.close();
        }}
      >
        {tl('Auto')}
        <span class="dim">{props.auto ? '✓' : tl('fits the bars')}</span>
      </button>
      <button classList={{ cur: !!props.panel.ratioLock }} data-tip="The bars keep their shape: prices zoom with time, and time with prices" onClick={() => pick({ ratioLock: !props.panel.ratioLock || undefined })}>
        {tl('Lock price to bar ratio')}
        <span class="dim">{props.panel.ratioLock ? '✓' : ''}</span>
      </button>
      <button classList={{ cur: !!props.panel.barsOnly }} data-tip="Auto fits the bars alone, so that an indicator far off does not squeeze them" onClick={() => pick({ barsOnly: !props.panel.barsOnly || undefined })}>
        {tl('Scale price chart only')}
        <span class="dim">{props.panel.barsOnly ? '✓' : ''}</span>
      </button>
      <button classList={{ cur: !!props.panel.invert }} onClick={() => pick({ invert: !props.panel.invert })}>
        {tl('Invert scale')}
        <span class="dim">{props.panel.invert ? '✓ ' : ''}{keyLabel('invert')}</span>
      </button>
      <hr />
      <For each={SCALES}>
        {(s) => (
          <button classList={{ cur: scaleOf(props.panel) === s.id }} data-tip={TIPS[s.id]} onClick={() => pick(scaleAs(s.id))}>
            {tl(s.label)}
            <span class="dim">{scaleOf(props.panel) === s.id ? '✓' : ''}</span>
          </button>
        )}
      </For>
      <hr />
      <button onClick={() => pick({ axisLeft: !props.panel.axisLeft || undefined })}>{props.panel.axisLeft ? tl('Move scale to right') : tl('Move scale to left')}</button>
      <hr />
      <Folded of="labels" label="Labels">
        <For each={LABEL_GROUPS}>
          {(g, i) => (
            <>
              <Show when={i() > 0}>
                <hr />
              </Show>
              <Switches list={g.switches} />
            </>
          )}
        </For>
      </Folded>
      <Folded of="lines" label="Lines">
        <Switches list={LINES} />
      </Folded>
      <Folded of="button" label="Crosshair button">
        <For each={CROSS_BUTTONS}>{(b) => <Tick radio on={crossButton() === b.value} label={b.label} pick={() => setCrossButton(b.value)} />}</For>
      </Folded>
      <hr />
      <button
        onClick={() => {
          props.close();
          setSettingsSection('scales');
          setOverlay({ kind: 'settings' });
        }}
      >
        {tl('More settings…')}
      </button>
    </>
  );
}
