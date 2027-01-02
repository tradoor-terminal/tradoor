// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * One drawing's settings, in tabs: style, coordinates, visibility. Every change
 * shows on the chart at once; Ok saves it, Cancel puts the drawing back.
 */
import { DrawingPresets } from './PresetMenu';
import { pointerDrag } from '../lib/drag';
import { createEffect, createSignal, For, type JSX, on, onCleanup, onMount, Show } from 'solid-js';
import type { DrawingPoint } from '../engine/protocol';
import type { Drawing } from '../lib/api';
import {
  fibSlots,
  isPosition,
  KIND_NAMES,
  parseLevels,
  recolored,
  parseProfileLine,
  rememberSize,
  resetDefaultStyle,
  saveDefaultStyle,
  serializeLevels,
  serializeProfileLine,
  settingsOf,
  VISIBILITY_UNITS,
  everywhere,
  onlyOn,
  withHidden,
  withRange,
  type Dash,
  type Level,
  type ProfileLine,
  LINE_KINDS,
  MARK_KINDS,
  PROFILE_KINDS,
  SHAPE_KINDS,
  STUDY_KINDS,
  WORD_KINDS,
} from '../lib/drawing-options';
import { ACROSS, downOf, spotOf } from '../lib/drawing-text';
import { defaultStyle, factoryStyle, hiddenUnits, rangeOf, UNIT_MAX, type Style } from '../lib/drawing-style';
import { useDismiss } from '../lib/dismiss';
import { ColorField, joinColor, splitColor } from './ColorField';
import { FaceButtons, SizeSelect } from './drawing-fields';
import { PositionTicket } from './PositionTicket';
import { tableFit, TableGrid } from './TableGrid';
import { tl, tlf } from '../lib/i18n';
import { Check, SettingRow, Tabs } from './controls';

export interface DrawingPatch {
  style: Style;
  label: string | null;
  points: DrawingPoint[];
}

type Tab = 'inputs' | 'style' | 'text' | 'coordinates' | 'visibility';

export function DrawingSettings(props: {
  drawing: Drawing;
  /** Where the chart has it now: dragged there while the dialog is open. */
  points(): DrawingPoint[] | undefined;
  /** The tab to open on, where its kind has it. */
  tab?: string;
  /** The instrument's price decimals: one tick is 10^-precision. */
  precision: number;
  /** Whether a long or short drawn here is a trade in the journal: not on a training chart, nor on a ratio's. */
  tradable?: boolean;
  /** The chart's timeframe now, for "Only on 1h". */
  timeframe?: string;
  onPreview(patch: DrawingPatch): void;
  /** Saves the drawing; resolves once the server has it. */
  onCommit(patch: DrawingPatch): Promise<void> | void;
  onCancel(): void;
}) {
  const kind = props.drawing.kind;
  const original: DrawingPatch = { style: { ...props.drawing.style }, label: props.drawing.label, points: props.drawing.points.map((p) => ({ ...p })) };
  const [style, setStyleState] = createSignal<Style>(settingsOf(kind, original.style));
  const [label, setLabelState] = createSignal<string | null>(original.label);
  const [points, setPointsState] = createSignal<DrawingPoint[]>(original.points);
  const tabs: Tab[] = isPosition(kind) ? ['inputs', 'style', 'visibility'] : STUDY_KINDS.has(kind) ? ['inputs', 'style', 'coordinates', 'visibility'] : WORD_KINDS.has(kind) ? ['style', 'coordinates', 'visibility'] : ['style', 'text', 'coordinates', 'visibility'];
  const [tab, setTab] = createSignal<Tab>(tabs.find((t) => t === props.tab) ?? tabs[0]!);
  const [templateMenu, setTemplateMenu] = createSignal<true | null>(null);
  useDismiss(templateMenu, () => setTemplateMenu(null));
  const [presetMenu, setPresetMenu] = createSignal<true | null>(null);
  useDismiss(presetMenu, () => setPresetMenu(null));

  const patch = (): DrawingPatch => ({ style: style(), label: label(), points: points() });
  const preview = () => props.onPreview(patch());
  const setStyle = (next: Style) => {
    setStyleState(next);
    preview();
  };
  const set = (key: string, value: string | number | boolean) => setStyle({ ...style(), [key]: value });
  /** What is this drawing's and no template's: the study pane it stands in, whether it is kept out of the journal, its picture and shape. */
  const own = (): Style => Object.fromEntries(Object.entries(style()).filter(([k, v]) => (k === 'journal' ? v === false : ['pane', 'image', 'ratio', 'alt'].includes(k) && v !== '') || (k === 'size' && (kind === 'table' || kind === 'image'))));
  const merge = (values: Style) => setStyle({ ...style(), ...values });
  const setLabel = (value: string) => {
    setLabelState(value.trim() === '' ? null : value);
    preview();
  };
  const setPrice = (i: number, price: number) => {
    if (!Number.isFinite(price)) return;
    setPointsState((list) => list.map((p, j) => (j === i ? { ...p, price } : p)));
    preview();
  };
  const setTime = (i: number, time: number) => {
    if (!Number.isFinite(time)) return;
    setPointsState((list) => list.map((p, j) => (j === i ? { ...p, time } : p)));
    preview();
  };
  const str = (key: string, fallback = ''): string => {
    const v = style()[key];
    return v === undefined ? fallback : String(v);
  };
  const num = (key: string, fallback: number): number => {
    const v = Number(style()[key]);
    return Number.isFinite(v) ? v : fallback;
  };
  const flag = (key: string, fallback = false): boolean => {
    const v = style()[key];
    return v === undefined ? fallback : v === true || v === 1 || v === '1' || v === 'true';
  };

  // Dragged on the chart meanwhile: a change of its own, saved at once, which Cancel leaves be. The
  // dialog takes the new prices, and the chart, handed back the saved drawing, keeps what the
  // dialog has changed so far.
  createEffect(
    on(
      () => props.points(),
      (now) => {
        if (!now || now === points()) return;
        if (JSON.stringify(now) !== JSON.stringify(points())) original.points = now.map((p) => ({ ...p }));
        setPointsState(now);
        preview();
      },
      { defer: true },
    ),
  );

  const cancel = () => {
    props.onPreview(original);
    props.onCancel();
  };
  // A position's journal side, saved once the drawing is: its trade follows the drawing.
  let saveJournal: (() => Promise<void>) | undefined;
  const ok = () => {
    if (isPosition(kind)) rememberSize(style());
    const after = saveJournal;
    void Promise.resolve(props.onCommit(patch()))
      .then(() => after?.())
      .catch(() => {});
  };

  // Drag the dialog by its header, kept inside the window.
  const [pos, setPos] = createSignal<{ x: number; y: number } | null>(null);
  let panel!: HTMLDivElement;
  const startDrag = (e: PointerEvent) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const r = panel.getBoundingClientRect();
    const parent = panel.offsetParent?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const dx = e.clientX - r.left;
    const dy = e.clientY - r.top;
    const move = (ev: PointerEvent) => setPos({ x: ev.clientX - dx - parent.left, y: Math.max(0, ev.clientY - dy - parent.top) });
    pointerDrag(move);
  };

  onMount(() => {
    // The dialog keeps the keyboard: a letter typed here must not open the symbol search.
    const onKey = (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Escape') cancel();
      else if (e.key === 'Enter' && !(e.target instanceof HTMLTextAreaElement)) {
        // A field's change lands as it loses focus: first, or Enter saves what was there before the typing.
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) e.target.blur();
        ok();
      }
    };
    panel.addEventListener('keydown', onKey);
    onCleanup(() => panel.removeEventListener('keydown', onKey));
    queueMicrotask(() => panel.focus());
  });

  return (
    <div
      ref={panel}
      classList={{ dsettings: true, wide: isPosition(kind) }}
      tabIndex={-1}
      style={pos() ? { left: `${pos()!.x}px`, top: `${pos()!.y}px`, right: 'auto' } : {}}
      onContextMenu={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <header onPointerDown={startDrag}>
        <span class="title">{tl(KIND_NAMES[kind] ?? kind)}</span>
        <span class="spacer" />
        <button class="x" data-tip="Cancel (esc)" onClick={cancel}>
          ✕
        </button>
      </header>
      <Tabs items={tabs.map((t) => ({ id: t, label: <span>{tl(t[0]!.toUpperCase() + t.slice(1))}</span> }))} value={tab()} onChange={setTab} />

      <div class="dbody">
        <Show when={tab() === 'inputs' && kind === 'avwap'}>
          <VwapInputs str={str} num={num} set={set} />
        </Show>
        <Show when={tab() === 'inputs' && PROFILE_KINDS.has(kind)}>
          <ProfileInputs kind={kind} str={str} num={num} flag={flag} set={set} />
        </Show>
        <Show when={tab() === 'inputs' && isPosition(kind)}>
          <PositionTicket
            drawingId={props.drawing.id}
            tradable={props.tradable === true && original.style.ofTrade === undefined}
            kind={kind}
            style={style()}
            points={points()}
            precision={props.precision}
            set={set}
            merge={merge}
            setPrice={setPrice}
            num={num}
            str={str}
            register={(save) => (saveJournal = save)}
          />
        </Show>

        <Show when={tab() === 'style'}>
          <Show when={isPosition(kind)}>
            <SettingRow label="Lines">
              <ColorField value={str('color', '#9598a1')} onChange={(v) => set('color', v)} />
            </SettingRow>
            <SettingRow label="Stop color">
              <ColorField value={str('stopLine', '#f2364566')} onChange={(v) => set('stopLine', v)} />
              <ColorField value={str('stopFill', '#f236451a')} onChange={(v) => set('stopFill', v)} title={tl('Stop background')} />
            </SettingRow>
            <SettingRow label="Target color">
              <ColorField value={str('profitLine', '#d1d4dc')} onChange={(v) => set('profitLine', v)} />
              <ColorField value={str('profitFill', '#d1d4dc1a')} onChange={(v) => set('profitFill', v)} title={tl('Target background')} />
            </SettingRow>
            <SettingRow label="Text">
              <ColorField value={str('textColor', '#ffffff')} onChange={(v) => set('textColor', v)} />
              <SizeSelect value={num('textSize', 11)} onChange={(v) => set('textSize', v)} />
            </SettingRow>
            <Check label="Compact stats mode" checked={flag('compact')} onChange={(v) => set('compact', v)} />
            <Check label="Always show stats" checked={flag('alwaysStats')} onChange={(v) => set('alwaysStats', v)} />
          </Show>

          <Show when={kind === 'table'}>
            {/* As its cells change it grows or shrinks by them: its words stay as large. */}
            <TableGrid
              label={label() ?? ''}
              onChange={(next) => {
                const fit = tableFit(next, { label: label(), size: num('size', 20) });
                setLabelState(next);
                merge(fit);
              }}
            />
            <SettingRow label="Lines">
              <LineField color={str('color', '#787b86')} width={num('width', 1)} dash="solid" set={set} plain />
            </SettingRow>
          </Show>
          <Show when={kind === 'emoji' || kind === 'image' || kind === 'note'}>
            <SettingRow label="Width, px">
              <NumberField value={Math.round(num('size', 20))} min={12} max={1600} onChange={(v) => set('size', v)} />
            </SettingRow>
          </Show>
          <Show when={kind === 'emoji' || kind === 'image'}>
            <SettingRow label="Opacity">
              <input class="fibfill" type="range" min="10" max="100" value={Math.round(num('opacity', 1) * 100)} onInput={(e) => set('opacity', Number(e.currentTarget.value) / 100)} />
            </SettingRow>
          </Show>
          <Show when={kind === 'callout' || kind === 'signpost' || kind === 'comment' || kind === 'note'}>
            <SettingRow label={kind === 'note' ? 'Color' : 'Box'}>
              <ColorField value={str('color', '#2962ff')} onChange={(v) => set('color', v)} />
            </SettingRow>
          </Show>
          <Show when={kind === 'note'}>
            <Check label="Always show its words" checked={flag('alwaysStats')} onChange={(v) => set('alwaysStats', v)} />
          </Show>
          <Show when={kind === 'text' || kind === 'callout' || kind === 'signpost' || kind === 'comment' || kind === 'note' || kind === 'table'}>
            <SettingRow label="Text">
              <ColorField value={str('textColor', kind === 'note' || kind === 'table' ? '#d1d4dc' : '#2962ff')} onChange={(v) => set('textColor', v)} />
              <Show when={kind !== 'table'}>
                <SizeSelect value={num('textSize', 14)} onChange={(v) => set('textSize', v)} />
              </Show>
              <FaceButtons value={num('textFace', 0)} onChange={(v) => set('textFace', v)} />
            </SettingRow>
            <Show when={kind !== 'table'}>
              <textarea class="dtext" rows={4} maxLength={5000} value={label() ?? ''} onInput={(e) => setLabel(e.currentTarget.value)} />
            </Show>
            <Show when={kind === 'text' || kind === 'callout'}>
              <SettingRow label="Text alignment">
                <AcrossSelect value={str('textH', 'left')} onChange={(v) => set('textH', v)} />
              </SettingRow>
            </Show>
            <SettingRow label="Background">
              <input type="checkbox" checked={str('textBg') !== ''} onChange={(e) => set('textBg', e.currentTarget.checked ? '#2962ff33' : '')} />
              <Show when={str('textBg') !== ''}>
                <ColorField value={str('textBg')} onChange={(v) => set('textBg', v)} />
              </Show>
            </SettingRow>
          </Show>

          <Show when={kind === 'fib' || kind === 'fibext'}>
            <FibStyle style={style()} str={str} num={num} flag={flag} set={set} merge={merge} />
          </Show>
          <Show when={kind === 'channel'}>
            <LevelsEditor
              kind={kind}
              raw={style().levels}
              mainColor={str('color', '#2962ff')}
              onMainColor={(c) => set('color', c)}
              onChange={(levels) => set('levels', serializeLevels(levels))}
            />
            <SettingRow label="Lines">
              <LineField color={str('color', '#2962ff')} width={num('width', 1)} dash={str('dash', 'solid') as Dash} set={set} />
            </SettingRow>
            <ExtendRow flag={flag} set={set} />
            <SettingRow label="Background">
              <input type="checkbox" checked={flag('fillOn', true)} onChange={(e) => set('fillOn', e.currentTarget.checked)} />
              <ColorField value={str('fill', '#2962ff1f')} onChange={(v) => set('fill', v)} />
            </SettingRow>
          </Show>

          <Show when={kind === 'rect'}>
            <SettingRow label="Border">
              <LineField color={str('color', '#9c27b0')} width={num('width', 1)} dash={str('dash', 'solid') as Dash} set={set} />
            </SettingRow>
            <SettingRow label="Background">
              <input type="checkbox" checked={flag('fillOn', true)} onChange={(e) => set('fillOn', e.currentTarget.checked)} />
              <ColorField value={str('fill', '#9c27b033')} onChange={(v) => set('fill', v)} />
            </SettingRow>
            <Check label="Middle line" checked={flag('middle')} onChange={(v) => set('middle', v)} />
            <ExtendRow flag={flag} set={set} />
          </Show>

          <Show when={kind === 'avwap'}>
            <SettingRow label="VWAP">
              <LineField color={str('color', '#ff9800')} width={num('width', 1.5)} dash={str('dash', 'solid') as Dash} set={set} />
            </SettingRow>
            <For each={parseLevels(style().bands, 'avwap')}>
              {(band, i) => (
                <SettingRow label={tlf('Bands #{0}', i() + 1)}>
                  <ColorField value={band.color} onChange={(c) => set('bands', serializeLevels(parseLevels(style().bands, 'avwap').map((b, j) => (j === i() ? { ...b, color: c } : b))))} />
                  <DashSelect value={band.dash} onChange={(d) => set('bands', serializeLevels(parseLevels(style().bands, 'avwap').map((b, j) => (j === i() ? { ...b, dash: d } : b))))} />
                </SettingRow>
              )}
            </For>
            <SettingRow label="Background">
              <input type="checkbox" checked={flag('fillOn', true)} onChange={(e) => set('fillOn', e.currentTarget.checked)} />
              <ColorField value={str('fill', '#4caf500f')} onChange={(v) => set('fill', v)} />
            </SettingRow>
          </Show>
          <Show when={PROFILE_KINDS.has(kind)}>
            <ProfileStyle kind={kind} str={str} num={num} flag={flag} set={set} />
          </Show>

          <Show when={MARK_KINDS.has(kind)}>
            <SettingRow label="Color">
              <ColorField value={str('color', kind === 'markup' ? '#26a69a' : kind === 'markdown' ? '#ef5350' : '#2962ff')} onChange={(v) => set('color', v)} />
            </SettingRow>
          </Show>
          <Show when={SHAPE_KINDS.has(kind)}>
            <SettingRow label="Border">
              <LineField color={str('color', '#9c27b0')} width={num('width', 1)} dash={str('dash', 'solid') as Dash} set={set} />
            </SettingRow>
            <SettingRow label="Background">
              <input type="checkbox" checked={flag('fillOn', true)} onChange={(e) => set('fillOn', e.currentTarget.checked)} />
              <ColorField value={str('fill', '#9c27b033')} onChange={(v) => set('fill', v)} />
            </SettingRow>
          </Show>

          <Show when={kind === 'measure'}>
            <SettingRow label="Color">
              <ColorField value={str('color', '#2962ff')} onChange={(v) => set('color', v)} />
              <ColorField value={str('fill', '#2962ff33')} onChange={(v) => set('fill', v)} title={tl('Background')} />
            </SettingRow>
          </Show>

          <Show when={LINE_KINDS.has(kind)}>
            <SettingRow label="Line">
              <LineField color={str('color', '#2962ff')} width={num('width', 1.5)} dash={str('dash', 'solid') as Dash} set={set} />
              <Show when={kind === 'trendline'}>
                <ArrowToggle title={tl('Left end')} on={flag('leftArrow')} left onChange={(v) => set('leftArrow', v)} />
              </Show>
              <Show when={kind === 'trendline' || kind === 'path'}>
                <ArrowToggle title={tl('Right end')} on={flag('rightArrow')} onChange={(v) => set('rightArrow', v)} />
              </Show>
            </SettingRow>
            <Show when={kind === 'trendline'}>
              <ExtendRow flag={flag} set={set} />
              <Check label="Middle point" checked={flag('middle')} onChange={(v) => set('middle', v)} />
            </Show>
            <Show when={kind === 'trendline' || kind === 'ray' || kind === 'horizontal' || kind === 'cross'}>
              <Check label="Price labels" checked={flag('priceLabels')} onChange={(v) => set('priceLabels', v)} />
            </Show>
            <Show when={kind === 'trendline'}>
              <div class="dsection">{tl('Info')}</div>
              <Check label="Stats — price change, percent and bars" checked={flag('stats')} onChange={(v) => set('stats', v)} />
              <Check label="Angle" checked={flag('angle')} onChange={(v) => set('angle', v)} />
            </Show>
          </Show>
        </Show>

        <Show when={tab() === 'text'}>
          <SettingRow label="Text">
            <ColorField value={str('textColor', str('color', '#2962ff'))} onChange={(v) => set('textColor', v)} />
            <SizeSelect value={num('textSize', 11)} onChange={(v) => set('textSize', v)} />
            <FaceButtons value={num('textFace', 0)} onChange={(v) => set('textFace', v)} />
          </SettingRow>
          <textarea class="dtext" rows={3} maxLength={5000} placeholder={tl('Add text')} value={label() ?? ''} onInput={(e) => setLabel(e.currentTarget.value)} />
          {/* These have their words in a box of their own, or beside their point. */}
          <Show when={!['callout', 'signpost', 'comment'].includes(kind)}>
            <SettingRow label="Text alignment">
              <select class="dinput narrow" value={str('textV', spotOf(kind)[1])} onChange={(e) => set('textV', e.currentTarget.value)}>
                <For each={downOf(kind)}>{([v, name]) => <option value={v}>{tl(name)}</option>}</For>
              </select>
              <AcrossSelect value={str('textH', spotOf(kind)[0])} onChange={(v) => set('textH', v)} />
            </SettingRow>
          </Show>
        </Show>

        <Show when={tab() === 'coordinates'}>
          <For each={points()}>
            {(p, i) => (
              <SettingRow label={`#${i() + 1}`}>
                <input class="dinput num" type="number" step="any" data-tip="Price" value={Number(p.price.toFixed(props.precision))} onChange={(e) => setPrice(i(), Number(e.currentTarget.value))} />
                <input
                  class="dinput"
                  type="datetime-local"
                  data-tip="Time, UTC"
                  value={new Date(p.time).toISOString().slice(0, 16)}
                  onChange={(e) => setTime(i(), Date.parse(`${e.currentTarget.value}:00Z`))}
                />
              </SettingRow>
            )}
          </For>
          <p class="dnote">{tl('Times are UTC.')}</p>
        </Show>

        <Show when={tab() === 'visibility'}>
          <p class="dnote">{tl('Show this drawing on timeframes in:')}</p>
          <For each={VISIBILITY_UNITS}>
            {(u) => {
              const on = () => !hiddenUnits(style()).includes(u.unit);
              const range = () => rangeOf(style(), u.unit);
              return (
                <div class="dvis">
                  <Check label={tl(u.label)} checked={on()} onChange={(v) => setStyle(withHidden(style(), u.unit, !v))} />
                  <Show when={on()}>
                    <NumberField value={range()[0]} min={1} max={UNIT_MAX[u.unit]!} onChange={(v) => setStyle(withRange(style(), u.unit, v, Math.max(v, range()[1])))} />
                    <span class="dnote">–</span>
                    <NumberField value={range()[1]} min={1} max={UNIT_MAX[u.unit]!} onChange={(v) => setStyle(withRange(style(), u.unit, Math.min(v, range()[0]), v))} />
                  </Show>
                </div>
              );
            }}
          </For>
          <div class="dvis-quick">
            <Show when={props.timeframe}>
              {(tf) => (
                <button class="dbtn" onClick={() => setStyle(onlyOn(style(), tf()))}>
                  {tlf('Only on {0}', tf())}
                </button>
              )}
            </Show>
            <button class="dbtn" onClick={() => setStyle(everywhere(style()))}>
              {tl('Every timeframe')}
            </button>
          </div>
        </Show>
      </div>

      <footer>
        <div class="dtemplate">
          <button class="dbtn" aria-expanded={!!presetMenu()} onClick={() => (setTemplateMenu(null), setPresetMenu((v) => (v ? null : true)))} onPointerDown={(e) => e.stopPropagation()}>
            {tl('Presets')} ▾
          </button>
          <Show when={presetMenu()}>
            <div class="menu up" onPointerDown={(e) => e.stopPropagation()}>
              <DrawingPresets kind={kind} style={style()} onApply={setStyle} onDone={() => setPresetMenu(null)} />
            </div>
          </Show>
        </div>
        <div class="dtemplate">
          <button class="dbtn" aria-haspopup="menu" aria-expanded={!!templateMenu()} onClick={() => (setPresetMenu(null), setTemplateMenu((v) => (v ? null : true)))} onPointerDown={(e) => e.stopPropagation()}>
            {tl('Defaults')} ▾
          </button>
          <Show when={templateMenu()}>
            <div class="menu up" onPointerDown={(e) => e.stopPropagation()}>
              <button
                onClick={() => {
                  const { pane: _, journal: __, image: ___, ratio: ____, alt: _____, ...kept } = style();
                  saveDefaultStyle(kind, kept);
                  setTemplateMenu(null);
                }}
              >
                {tl('Save as default')}
              </button>
              <button
                onClick={() => {
                  setStyle({ ...defaultStyle(kind), hideOn: style().hideOn ?? '', ...own() });
                  setTemplateMenu(null);
                }}
              >
                {tl('Apply default')}
              </button>
              <button
                onClick={() => {
                  resetDefaultStyle(kind);
                  setStyle({ ...factoryStyle(kind), ...own() });
                  setTemplateMenu(null);
                }}
              >
                {tl('Reset to factory')}
              </button>
            </div>
          </Show>
        </div>
        <div class="dend">
          <button class="dbtn" onClick={cancel}>
            {tl('Cancel')}
          </button>
          <button class="dbtn primary" onClick={ok}>
            {tl('Ok')}
          </button>
        </div>
      </footer>
    </div>
  );
}

// ---------------------------------------------------------------- anchored VWAP and volume profiles

type Read = { str(key: string, fallback?: string): string; num(key: string, fallback: number): number; set(key: string, v: string | number | boolean): void };
type ReadFlags = Read & { flag(key: string, fallback?: boolean): boolean };

/** What of each bar a VWAP averages, numbered as the engine and the VWAP study read it. */
const SOURCES = ['(H + L + C)/3', 'Open', 'High', 'Low', 'Close', '(H + L)/2', '(O + H + L + C)/4', '(H + L + C + C)/4'];

function VwapInputs(props: Read) {
  const bands = () => parseLevels(props.str('bands') || undefined, 'avwap');
  const update = (i: number, patch: Partial<Level>) => props.set('bands', serializeLevels(bands().map((b, j) => (j === i ? { ...b, ...patch } : b))));
  return (
    <>
      <div class="dsection">{tl('Bands settings')}</div>
      <SettingRow label="Bands calculation">
        <select class="dinput" value={props.str('bandMode', 'sd')} onChange={(e) => props.set('bandMode', e.currentTarget.value)}>
          <option value="sd">{tl('Standard deviation')}</option>
          <option value="pct">{tl('Percentage')}</option>
        </select>
      </SettingRow>
      <For each={bands()}>
        {(band, i) => (
          <div class="drow">
            <label class="dcheck dlabel">
              <input type="checkbox" checked={band.on} onChange={(e) => update(i(), { on: e.currentTarget.checked })} />
              {tl('Bands multiplier')} #{i() + 1}
            </label>
            <div class="dctl">
              <input
                class="dinput narrow"
                type="number"
                step="any"
                min="0"
                value={band.value}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  if (Number.isFinite(v) && v >= 0) update(i(), { value: v });
                }}
              />
            </div>
          </div>
        )}
      </For>
      <SettingRow label="Source">
        <select class="dinput" value={props.str('source', '0')} onChange={(e) => props.set('source', Number(e.currentTarget.value))}>
          <For each={SOURCES}>{(s, i) => <option value={i()}>{s}</option>}</For>
        </select>
      </SettingRow>
      <p class="dnote">{tl('Bands at standard deviations of price around the VWAP, or at a percent of it, as the VWAP indicator draws them.')}</p>
    </>
  );
}

function AcrossSelect(props: { value: string; onChange(v: string): void }) {
  return (
    <select class="dinput narrow" value={props.value} onChange={(e) => props.onChange(e.currentTarget.value)}>
      <For each={ACROSS}>{(o) => <option value={o}>{tl(o[0]!.toUpperCase() + o.slice(1))}</option>}</For>
    </select>
  );
}

function NumberField(props: { value: number; min: number; max: number; step?: number; onChange(v: number): void }) {
  return (
    <input
      class="dinput narrow"
      type="number"
      min={props.min}
      max={props.max}
      step={props.step ?? 1}
      value={props.value}
      onChange={(e) => {
        const v = Number(e.currentTarget.value);
        if (Number.isFinite(v)) props.onChange(Math.min(props.max, Math.max(props.min, v)));
        e.currentTarget.value = String(Math.min(props.max, Math.max(props.min, Number.isFinite(v) ? v : props.value)));
      }}
    />
  );
}

function ProfileInputs(props: ReadFlags & { kind: string }) {
  return (
    <>
      <SettingRow label="Rows layout">
        <select class="dinput" value={props.str('rowsBy', 'rows')} onChange={(e) => props.set('rowsBy', e.currentTarget.value)}>
          <option value="rows">{tl('Number of rows')}</option>
          <option value="ticks">{tl('Ticks per row')}</option>
        </select>
      </SettingRow>
      <SettingRow label="Row size">
        <NumberField value={props.num('rows', 24)} min={1} max={1000} onChange={(v) => props.set('rows', Math.round(v))} />
      </SettingRow>
      <p class="dnote">{tl('More rows make thinner bars, so low volume nodes stand out. Up to 1000.')}</p>
      <SettingRow label="Volume">
        <select class="dinput" value={props.str('volume', 'updown')} onChange={(e) => props.set('volume', e.currentTarget.value)}>
          <option value="updown">{tl('Buy/Sell')}</option>
          <option value="total">{tl('Total')}</option>
          <option value="delta">{tl('Delta')}</option>
        </select>
      </SettingRow>
      <p class="dnote">{tl('Buying and selling from the exchange’s taker flow; where it gives none, from where each bar closed in its range. Delta is the buying less the selling.')}</p>
      <SettingRow label="Value area volume">
        <NumberField value={props.num('valueArea', 70)} min={1} max={100} onChange={(v) => props.set('valueArea', v)} />
      </SettingRow>
      <Check label="Extend right" checked={props.flag('extendRight')} onChange={(v) => props.set('extendRight', v)} />
    </>
  );
}

function ProfileStyle(props: ReadFlags & { kind: string }) {
  const main = () => props.str('color', '#2962ff');
  const line = (key: string, fallback: ProfileLine) => parseProfileLine(props.str(key) || undefined, fallback);
  const lines: { key: string; label: string; fallback: () => ProfileLine }[] = [
    { key: 'vah', label: 'VAH', fallback: () => ({ on: false, color: main(), width: 1, dash: 'solid' }) },
    { key: 'val', label: 'VAL', fallback: () => ({ on: false, color: main(), width: 1, dash: 'solid' }) },
    { key: 'poc', label: 'POC', fallback: () => ({ on: true, color: main(), width: 1, dash: 'solid' }) },
    { key: 'devPoc', label: 'Developing POC', fallback: () => ({ on: false, color: main(), width: 1, dash: 'solid' }) },
    { key: 'devVa', label: 'Developing VA', fallback: () => ({ on: false, color: main(), width: 1, dash: 'solid' }) },
  ];
  const setLine = (key: string, fallback: ProfileLine, patch: Partial<ProfileLine>) => props.set(key, serializeProfileLine({ ...line(key, fallback), ...patch }));
  return (
    <>
      <Check label="Volume profile" checked={props.flag('profileOn', true)} onChange={(v) => props.set('profileOn', v)} />
      <SettingRow label="Values">
        <input type="checkbox" checked={props.flag('values')} onChange={(e) => props.set('values', e.currentTarget.checked)} />
        <ColorField value={props.str('valuesColor', '#9598a1')} onChange={(v) => props.set('valuesColor', v)} />
      </SettingRow>
      <SettingRow label="Width (% of the box)">
        <NumberField value={props.num('profileWidth', 30)} min={1} max={100} onChange={(v) => props.set('profileWidth', v)} />
      </SettingRow>
      <SettingRow label="Placement">
        <select class="dinput narrow" value={props.str('placement', props.kind === 'avprofile' ? 'right' : 'left')} onChange={(e) => props.set('placement', e.currentTarget.value)}>
          <option value="left">{tl('Left')}</option>
          <option value="right">{tl('Right')}</option>
        </select>
      </SettingRow>
      <SettingRow label="Buy volume">
        <ColorField value={props.str('upColor', '#a4c5885a')} onChange={(v) => props.set('upColor', v)} />
      </SettingRow>
      <SettingRow label="Sell volume">
        <ColorField value={props.str('downColor', '#d971615a')} onChange={(v) => props.set('downColor', v)} />
      </SettingRow>
      <SettingRow label="Value area buy">
        <ColorField value={props.str('vaUpColor', '#a4c588be')} onChange={(v) => props.set('vaUpColor', v)} />
      </SettingRow>
      <SettingRow label="Value area sell">
        <ColorField value={props.str('vaDownColor', '#d97161be')} onChange={(v) => props.set('vaDownColor', v)} />
      </SettingRow>
      <For each={lines}>
        {(l) => (
          <div class="drow">
            <label class="dcheck dlabel">
              <input type="checkbox" checked={line(l.key, l.fallback()).on} onChange={(e) => setLine(l.key, l.fallback(), { on: e.currentTarget.checked })} />
              {tl(l.label)}
            </label>
            <div class="dctl">
              <ColorField value={line(l.key, l.fallback()).color} onChange={(c) => setLine(l.key, l.fallback(), { color: c })} />
              <select class="dinput narrow" data-tip="Thickness" value={String(line(l.key, l.fallback()).width)} onChange={(e) => setLine(l.key, l.fallback(), { width: Number(e.currentTarget.value) })}>
                <For each={[1, 2, 3, 4]}>{(w) => <option value={w}>{w}{tl('px')}</option>}</For>
              </select>
              <DashSelect value={line(l.key, l.fallback()).dash} onChange={(d) => setLine(l.key, l.fallback(), { dash: d })} />
            </div>
          </div>
        )}
      </For>
      <SettingRow label="Histogram box">
        <ColorField value={props.str('boxColor', `${main().slice(0, 7)}0e`)} onChange={(v) => props.set('boxColor', v)} />
      </SettingRow>
      <Check label="Labels on price scale" checked={props.flag('scaleLabels', props.kind === 'avprofile')} onChange={(v) => props.set('scaleLabels', v)} />
    </>
  );
}

// ---------------------------------------------------------------- fib

const DASHES: { value: Dash; label: string }[] = [
  { value: 'solid', label: 'Line' },
  { value: 'dashed', label: 'Dashed line' },
  { value: 'dotted', label: 'Dotted line' },
];
const DOWN = ['top', 'middle', 'bottom'] as const;

/** A fib's style: its trend line, levels line, extension, 24 levels in two
 *  columns, one colour for all, background, reverse, labels, text and log levels. */
function FibStyle(props: {
  style: Style;
  str(key: string, fallback?: string): string;
  num(key: string, fallback: number): number;
  flag(key: string, fallback?: boolean): boolean;
  set(key: string, v: string | number | boolean): void;
  merge(values: Style): void;
}) {
  const levels = () => fibSlots(parseLevels(props.style.levels, 'fib'));
  const setLevels = (list: Level[]) => props.set('levels', serializeLevels(list));
  const update = (i: number, patch: Partial<Level>) => setLevels(levels().map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const dash = (): Dash => levels().find((l) => l.on)?.dash ?? 'solid';
  const fill = () => splitColor(props.str('fill', '#2962ff14'));
  const half = () => Math.ceil(levels().length / 2);
  const where = (key: string, fallback: string, options: readonly string[]) => (
    <select class="dinput narrow" value={props.str(key, fallback)} onChange={(e) => props.set(key, e.currentTarget.value)}>
      <For each={options}>{(o) => <option value={o}>{tl(o[0]!.toUpperCase() + o.slice(1))}</option>}</For>
    </select>
  );
  return (
    <>
      <div class="drow">
        <Check label="Trend line" checked={props.flag('trendOn', true)} onChange={(v) => props.set('trendOn', v)} />
        <div class="dctl fibctl">
          <ColorField value={props.str('color', '#787b8670')} onChange={(v) => props.set('color', v)} />
        </div>
      </div>
      <SettingRow label="Levels line">
        <Picker
          tip="Thickness"
          options={[1, 2, 3, 4].map((w) => ({ value: String(w), body: <span class="lineart" style={{ 'border-top-width': `${w}px` }} /> }))}
          value={String(props.num('width', 1))}
          onChange={(v) => props.set('width', Number(v))}
        />
        <Picker
          tip="Line style"
          narrow
          options={DASHES.map((d) => ({ value: d.value, body: <span class="lineart" style={{ 'border-top-style': d.value }} />, label: d.label }))}
          value={dash()}
          onChange={(v) => setLevels(levels().map((l) => ({ ...l, dash: v as Dash })))}
        />
      </SettingRow>
      <ExtendChecks flag={props.flag} set={props.set} />
      <div class="fiblevels" style={{ 'grid-template-rows': `repeat(${half()}, auto)` }}>
        <For each={levels()}>
          {(l, i) => (
            <div class="dlevel" classList={{ off: !l.on }}>
              <input type="checkbox" checked={l.on} onChange={(e) => update(i(), { on: e.currentTarget.checked })} />
              <input
                class="dinput num"
                type="number"
                step="any"
                value={l.value}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  if (Number.isFinite(v)) update(i(), { value: v });
                }}
              />
              <ColorField value={l.color || props.str('color', '#787b86')} onChange={(c) => update(i(), { color: c })} />
            </div>
          )}
        </For>
      </div>
      <SettingRow label="Use one color">
        <span class="onecolor">
          <ColorField value={levels().find((l) => l.on)?.color || '#787b86'} title={tl('Use one color')} onChange={(c) => props.merge(recolored('fib', props.style, c))} />
        </span>
      </SettingRow>
      <div class="drow">
        <Check label="Background" checked={props.flag('fillOn', true)} onChange={(v) => props.set('fillOn', v)} />
        <div class="dctl fibctl">
          <input
            class="fibfill"
            type="range"
            min="0"
            max="100"
            data-tip="Background opacity"
            value={fill().opacity}
            disabled={!props.flag('fillOn', true)}
            onInput={(e) => props.set('fill', joinColor(fill().hex, Number(e.currentTarget.value)))}
          />
        </div>
      </div>
      <Check label="Reverse" checked={props.flag('reverse')} onChange={(v) => props.set('reverse', v)} />
      <Check label="Prices" checked={props.flag('showPrices', true)} onChange={(v) => props.merge({ showPrices: v, levelLabels: true })} />
      <div class="drow">
        <Check label="Levels" checked={props.flag('showLevels', true)} onChange={(v) => props.merge({ showLevels: v, levelLabels: true })} />
        <div class="dctl fibctl">
          <select class="dinput" value={props.str('levelsAs', 'values')} onChange={(e) => props.set('levelsAs', e.currentTarget.value)}>
            <option value="values">{tl('Values')}</option>
            <option value="percent">{tl('Percents')}</option>
          </select>
        </div>
      </div>
      <SettingRow label="Labels">
        {where('labelH', 'left', ACROSS)}
        {where('labelV', 'top', DOWN)}
      </SettingRow>
      <div class="drow">
        <Check label="Text" checked={props.flag('textOn', true)} onChange={(v) => props.set('textOn', v)} />
        <div class="dctl fibctl">
          {where('textH', 'center', ACROSS)}
          {where('textV', 'middle', DOWN)}
        </div>
      </div>
      <SettingRow label="Font size">
        <SizeSelect value={props.num('textSize', 11)} onChange={(v) => props.set('textSize', v)} />
      </SettingRow>
      <Check label="Fib levels based on log scale" checked={props.flag('logLevels')} onChange={(v) => props.set('logLevels', v)} />
    </>
  );
}

/** A button showing the chosen option, opening the list of them: lines of each width, or each dash. */
function Picker(props: { tip: string; narrow?: boolean; options: { value: string; body: JSX.Element; label?: string }[]; value: string; onChange(v: string): void }) {
  const [open, setOpen] = createSignal(false);
  useDismiss(open, () => setOpen(false));
  const current = () => props.options.find((o) => o.value === props.value) ?? props.options[0]!;
  return (
    <span class="picker" onPointerDown={(e) => e.stopPropagation()}>
      <button class="dinput pickbtn" classList={{ narrow: props.narrow }} data-tip={tl(props.tip)} onClick={() => setOpen(!open())}>
        {current().body}
      </button>
      <Show when={open()}>
        <div class="pickmenu">
          <For each={props.options}>
            {(o) => (
              <button
                classList={{ cur: o.value === props.value }}
                onClick={() => {
                  props.onChange(o.value);
                  setOpen(false);
                }}
              >
                {o.body}
                <Show when={o.label}>
                  <span>{tl(o.label!)}</span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
    </span>
  );
}

/** Extend: a list of two ticks, lines left and lines right. */
function ExtendChecks(props: { flag(key: string, fallback?: boolean): boolean; set(key: string, v: boolean): void }) {
  const [open, setOpen] = createSignal(false);
  useDismiss(open, () => setOpen(false));
  const left = () => props.flag('extendLeft');
  const right = () => props.flag('extendRight');
  const text = () => (left() ? (right() ? 'Extend both' : 'Extend left') : right() ? 'Extend right' : 'Don\'t extend');
  return (
    <SettingRow label="Extend">
      <span class="picker" onPointerDown={(e) => e.stopPropagation()}>
        <button class="dinput pickbtn wide" classList={{ open: open() }} onClick={() => setOpen(!open())}>
          <span>{tl(text())}</span>
          <span class="caret">{open() ? '▴' : '▾'}</span>
        </button>
        <Show when={open()}>
          <div class="pickmenu">
            <label class="dcheck">
              <input type="checkbox" checked={left()} onChange={(e) => props.set('extendLeft', e.currentTarget.checked)} />
              {tl('Extend lines left')}
            </label>
            <label class="dcheck">
              <input type="checkbox" checked={right()} onChange={(e) => props.set('extendRight', e.currentTarget.checked)} />
              {tl('Extend lines right')}
            </label>
          </div>
        </Show>
      </span>
    </SettingRow>
  );
}

// ---------------------------------------------------------------- pieces

function ExtendRow(props: { flag(key: string, fallback?: boolean): boolean; set(key: string, v: boolean): void }) {
  const value = () => (props.flag('extendLeft') ? (props.flag('extendRight') ? 'both' : 'left') : props.flag('extendRight') ? 'right' : 'none');
  return (
    <SettingRow label="Extend">
      <select
        class="dinput"
        value={value()}
        onChange={(e) => {
          const v = e.currentTarget.value;
          props.set('extendLeft', v === 'left' || v === 'both');
          props.set('extendRight', v === 'right' || v === 'both');
        }}
      >
        <option value="none">{tl('Don\'t extend')}</option>
        <option value="left">{tl('Extend left')}</option>
        <option value="right">{tl('Extend right')}</option>
        <option value="both">{tl('Extend both')}</option>
      </select>
    </SettingRow>
  );
}

function ArrowToggle(props: { title: string; on: boolean; left?: boolean; onChange(v: boolean): void }) {
  return (
    <button class="dbtn icon" classList={{ on: props.on }} data-tip={`${props.title}: ${tl(props.on ? 'arrow' : 'normal')}`} onClick={() => props.onChange(!props.on)}>
      {props.left ? (props.on ? '←—' : '○—') : props.on ? '—→' : '—○'}
    </button>
  );
}

/** `plain`: always solid, so no line style to choose. */
function LineField(props: { color: string; width: number; dash: Dash; plain?: boolean; set(key: string, v: string | number): void }) {
  return (
    <>
      <ColorField value={props.color} onChange={(v) => props.set('color', v)} />
      <select class="dinput narrow" data-tip="Thickness" value={String(props.width)} onChange={(e) => props.set('width', Number(e.currentTarget.value))}>
        <For each={[1, 1.5, 2, 3, 4, 6, 8]}>{(w) => <option value={w}>{w}{tl('px')}</option>}</For>
      </select>
      <Show when={!props.plain}>
        <DashSelect value={props.dash} onChange={(v) => props.set('dash', v)} />
      </Show>
    </>
  );
}

function DashSelect(props: { value: Dash; onChange(v: Dash): void }) {
  return (
    <select class="dinput narrow" data-tip="Line style" value={props.value} onChange={(e) => props.onChange(e.currentTarget.value as Dash)}>
      <option value="solid">───</option>
      <option value="dashed">- - -</option>
      <option value="dotted">·····</option>
    </select>
  );
}

function LevelsEditor(props: { kind: string; raw: unknown; mainColor: string; onMainColor(c: string): void; onChange(levels: Level[]): void }) {
  const levels = () => parseLevels(props.raw, props.kind);
  const update = (i: number, patch: Partial<Level>) => props.onChange(levels().map((l, j) => (j === i ? { ...l, ...patch } : l)));
  // A channel's own two lines are always drawn.
  const fixed = (l: Level) => props.kind === 'channel' && (l.value === 0 || l.value === 1);
  return (
    <div class="dlevels">
      <For each={levels()}>
        {(l, i) => (
          <div class="dlevel" classList={{ off: !l.on && !fixed(l) }}>
            <span class="cb">
              <Show when={!fixed(l)}>
                <input type="checkbox" checked={l.on} onChange={(e) => update(i(), { on: e.currentTarget.checked })} />
              </Show>
            </span>
            <input
              class="dinput num"
              type="number"
              step="any"
              value={l.value}
              disabled={fixed(l)}
              onChange={(e) => {
                const v = Number(e.currentTarget.value);
                if (Number.isFinite(v)) update(i(), { value: v });
              }}
            />
            {/* A channel's own lines take the drawing's colour. */}
            <ColorField value={fixed(l) ? props.mainColor : l.color || props.mainColor} onChange={(c) => (fixed(l) ? props.onMainColor(c) : update(i(), { color: c }))} />
            <DashSelect value={l.dash} onChange={(d) => update(i(), { dash: d })} />
          </div>
        )}
      </For>
    </div>
  );
}
