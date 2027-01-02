// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/** The bar over the chart while a drawing is selected: its border, its fill and
 *  its words' colour, how thick and of what dash its line is, its presets, an
 *  alert on it, its settings, its lock and delete, and under More what is asked
 *  for less. Each only where the kind has one. A locked one keeps the alert, the
 *  lock and delete: it is not moved or edited until unlocked. It is dragged by
 *  its grip to wherever it is out of the way, and is there on every chart after. */
import { createEffect, createSignal, For, type JSX, onCleanup, Show } from 'solid-js';
import { Portal } from 'solid-js/web';
import { alertState } from '../lib/alerts';
import type { Drawing } from '../lib/api';
import { useDismiss } from '../lib/dismiss';
import { pointerDrag } from '../lib/drag';
import { FILLED, KIND_NAMES, LINE_KINDS, MARK_KINDS, PROFILE_KINDS, recolored, SHAPE_KINDS, STUDY_KINDS, WORD_KINDS } from '../lib/drawing-options';
import type { OrderMove } from '../lib/drawing-order';
import { defaultStyle, type Style } from '../lib/drawing-style';
import { WATCHED } from '../lib/drawing-text';
import { tl } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { readJson, writePref } from '../lib/prefs';
import { ColorField } from './ColorField';
import { SizeSelect, FaceButtons } from './drawing-fields';
import { DrawingAlert } from './DrawingAlert';
import { OrderMenu } from './OrderMenu';
import { DrawingPresets } from './PresetMenu';

const BUCKET = 'M10.5 3.5l8.5 8.5-7.2 7.2a1.6 1.6 0 0 1-2.3 0L4 13.7a1.6 1.6 0 0 1 0-2.3L10.5 5zM4 12.6h14.6M20.5 15.5c1 1.5 1.5 2.4 1.5 3.2a1.5 1.5 0 0 1-3 0c0-.8.5-1.7 1.5-3.2z';
const LETTER = 'M5 7V4.5h14V7M12 4.5v15M9 19.5h6';
const ALARM_PLUS = 'M12 21a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM12 10v6M9 13h6M3.5 6.5l3-3M20.5 6.5l-3-3';
const WIDTHS = [1, 1.5, 2, 3, 4, 6, 8];
const DASHES = [
  ['solid', 'Solid line'],
  ['dashed', 'Dashed line'],
  ['dotted', 'Dotted line'],
] as const;

/** Kinds whose words stand on a background of their own. */
const BOXED = /^(text|callout|signpost|comment|note|table)$/;
/** A position's look is in its settings; a picture has none. */
const PLAIN = /^(long|short|emoji|image)$/;

// ---------------------------------------------------------------- where it stands

/** As shares of the room around it, so that it stands alike on a chart of any size: in the middle at the top until it is dragged. */
const TOP = { x: 0.5, y: 0 };
const savedAt = readJson('drawBarAt') as typeof TOP | null;
const [barAt, setBarAt] = createSignal(Number.isFinite(savedAt?.x) && Number.isFinite(savedAt?.y) ? savedAt! : TOP);
const keepAt = () => writePref('drawBarAt', JSON.stringify(barAt()));
/** Off the chart's edges by these, as `.dtoolbar` in styles.css has it. */
const [SIDE, EDGE] = [4, 6];

// ---------------------------------------------------------------- what a button opens

let closeOpen: (() => void) | undefined;

/** A button of the bar and what it opens: over everything, so that no chart is too small for it, under the button or over it where the window ends. */
function Pop(props: { tip: string; face: JSX.Element; wide: number; class?: string; on?: boolean; off?: boolean; /** Opened from elsewhere, once each time it turns true. */ asked?: boolean; children(close: () => void): JSX.Element }) {
  let button!: HTMLButtonElement;
  const [at, setAt] = createSignal<DOMRect | null>(null);
  const close = () => void setAt(null);
  const open = () => {
    closeOpen?.();
    closeOpen = close;
    setAt(button.getBoundingClientRect());
  };
  createEffect(() => props.asked && open());
  useDismiss(at, close);
  onCleanup(() => closeOpen === close && (closeOpen = undefined));
  return (
    <>
      <button ref={button} type="button" classList={{ on: !!at() || props.on }} data-tip={props.tip} aria-label={tl(props.tip)} aria-expanded={!!at()} disabled={props.off} onClick={() => (at() ? close() : open())}>
        {props.face}
      </button>
      <Show when={at()}>
        {(r) => (
          <Portal>
            <div class="dpop" style={{ left: `${r().left}px`, top: `${r().top}px`, height: `${r().height}px` }} onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
              <div class={`menu ${props.class ?? ''}`} style={{ width: `${props.wide}px`, left: `${Math.max(8 - r().left, Math.min(-2, innerWidth - 8 - props.wide - r().left))}px`, [r().top > innerHeight * 0.6 ? 'bottom' : 'top']: 'calc(100% + 5px)' }}>
                {props.children(close)}
              </div>
            </div>
          </Portal>
        )}
      </Show>
    </>
  );
}

// ---------------------------------------------------------------- the bar

export interface BarActions {
  onRestyle(patch: Style): void;
  onPreset(style: Style): void;
  onSettings(): void;
  /** Its words: typed where they stand, or in its settings. */
  onType(): void;
  canMove(move: OrderMove): boolean;
  onMove(move: OrderMove): void;
  onClone(): void;
  onCopy(): void;
  onHide(): void;
  onDelete(): void;
}

export function DrawingToolbar(props: BarActions & { drawing: Drawing; /** Whether an alert can watch this chart's market, and how. */ alerts: { log: boolean; price?: number } | null; /** The alert's form is asked for. */ alerting: boolean; onAlerting(on: boolean): void }) {
  let bar!: HTMLDivElement;
  const d = () => props.drawing;
  const kind = () => d().kind;
  const locked = () => d().style.locked === true;
  /** Not saved yet: it can be restyled, and what needs its id waits the moment until it has one. */
  const draft = () => d().id < 0;
  const style = (key: string) => d().style[key] ?? defaultStyle(kind())[key];
  const color = () => String(style('color') ?? (kind() === 'markup' ? '#26a69a' : kind() === 'markdown' ? '#ef5350' : '#2962ff'));
  const width = () => Number(style('width') ?? 1.5);
  const dash = () => String(style('dash') ?? 'solid');
  const edits = () => !locked() && !PLAIN.test(kind());
  const lined = () => LINE_KINDS.has(kind()) || SHAPE_KINDS.has(kind()) || /^(rect|channel|avwap)$/.test(kind());
  const fillKey = () => (BOXED.test(kind()) ? 'textBg' : 'fill');
  const filled = () => (fillKey() === 'textBg' ? !!d().style.textBg : style('fillOn') !== false);
  const worded = () => !STUDY_KINDS.has(kind()) && kind() !== 'table';
  const watched = () => props.alerts !== null && WATCHED.test(kind()) && !d().style.pane;
  const ringing = () => alertState.alerts.some((a) => a.drawing === d().id && a.active);

  const grab = (e: PointerEvent) => {
    e.preventDefault();
    closeOpen?.();
    const [at, room] = [bar.getBoundingClientRect(), bar.offsetParent!.getBoundingClientRect()];
    const share = (v: number, of: number) => (of > 0 ? Math.min(1, Math.max(0, v / of)) : 0);
    const [dx, dy] = [e.clientX - at.left + room.left + SIDE, e.clientY - at.top + room.top + EDGE];
    onCleanup(pointerDrag((m) => setBarAt({ x: share(m.clientX - dx, room.width - 2 * SIDE - at.width), y: share(m.clientY - dy, room.height - 2 * EDGE - at.height) }), keepAt));
  };

  return (
    <div
      ref={bar}
      class="dtoolbar"
      role="toolbar"
      aria-label={tl(KIND_NAMES[kind()] ?? kind())}
      style={{ '--x': barAt().x, '--y': barAt().y }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (!(e.target as Element).closest('[aria-expanded=true]')) closeOpen?.();
      }}
      onDblClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => (e.preventDefault(), e.stopPropagation())}
    >
      <span class="grip" data-tip="Drag the bar · double-click puts it back at the top" onPointerDown={grab} onDblClick={() => (setBarAt(TOP), keepAt())} />
      <Show when={!locked()}>
        <Pop tip="Presets: put one on, or save these settings" off={draft()} face={<Icon name="layout" size={14} />} wide={232} class="tall">
          {(close) => <DrawingPresets kind={kind()} style={d().style} onApply={props.onPreset} onDone={close} />}
        </Pop>
      </Show>
      <Show when={edits()}>
        <Show when={!['text', 'table'].includes(kind())}>
          <ColorField icon={<Icon name="pencil" size={14} />} value={color()} onChange={(v) => props.onRestyle(recolored(kind(), d().style, v))} title={BOXED.test(kind()) ? 'Box colour' : 'Line colour'} />
        </Show>
        <Show when={FILLED.has(kind()) || BOXED.test(kind())}>
          <ColorField icon={<Icon d={BUCKET} size={14} />} value={String(style(fillKey()) ?? '#2962ff33')} off={!filled()} onChange={(v) => props.onRestyle(fillKey() === 'fill' ? { fill: v, fillOn: true } : { textBg: v })} onOff={() => props.onRestyle(fillKey() === 'fill' ? { fillOn: false } : { textBg: '' })} title="Background" />
        </Show>
        <Show when={worded()}>
          <Show
            when={d().label}
            fallback={
              <button data-tip="Add text" aria-label={tl('Add text')} onClick={() => props.onType()}>
                <Icon d={LETTER} size={14} />
              </button>
            }
          >
            <Pop tip="Text" face={<TextFace color={String(d().style.textColor ?? color())} />} wide={226} class="dwords">
              {(close) => (
                <>
                  <button onClick={() => (close(), props.onType())}>
                    <Icon name="pencil" size={14} />
                    <span>{tl('Edit text')}</span>
                  </button>
                  <div class="dwords-row">
                    <ColorField value={String(d().style.textColor ?? color())} onChange={(v) => props.onRestyle({ textColor: v })} title="Text colour" />
                    <SizeSelect value={Number(style('textSize') ?? 11)} onChange={(v) => props.onRestyle({ textSize: v })} />
                    <FaceButtons value={Number(d().style.textFace ?? 0)} onChange={(v) => props.onRestyle({ textFace: v })} />
                  </div>
                </>
              )}
            </Pop>
          </Show>
        </Show>
        <Show when={!MARK_KINDS.has(kind()) && !PROFILE_KINDS.has(kind()) && kind() !== 'measure' && (!BOXED.test(kind()) || kind() === 'table')}>
          <Pop
            tip="Thickness"
            wide={120}
            class="dlines"
            face={
              <span class="dwidth">
                <i style={{ 'border-top-width': `${Math.min(4, width())}px` }} />
                <span>{width()}px</span>
              </span>
            }
          >
            {(close) => (
              <For each={WIDTHS}>
                {(w) => (
                  <button classList={{ cur: w === width() }} onClick={() => (close(), props.onRestyle({ width: w }))}>
                    <i style={{ 'border-top-width': `${w}px` }} />
                    <span>{w}px</span>
                  </button>
                )}
              </For>
            )}
          </Pop>
        </Show>
        <Show when={lined()}>
          <Pop tip="Line style" wide={160} class="dlines" face={<i class="ddash" style={{ 'border-top-style': dash() as 'solid' }} />}>
            {(close) => (
              <For each={DASHES}>
                {([value, label]) => (
                  <button classList={{ cur: value === dash() }} onClick={() => (close(), props.onRestyle({ dash: value }))}>
                    <i style={{ 'border-top-style': value, 'border-top-width': '2px' }} />
                    <span>{tl(label)}</span>
                  </button>
                )}
              </For>
            )}
          </Pop>
        </Show>
      </Show>
      <Show when={!locked()}>
        <button data-tip="Settings (double-click the drawing)" aria-label={tl('Settings')} disabled={draft()} onClick={() => props.onSettings()}>
          <Icon name="settings" size={14} />
        </button>
      </Show>
      <Show when={watched()}>
        <Pop tip="Alert on this drawing" off={draft()} face={<Icon d={ALARM_PLUS} size={14} />} on={ringing()} wide={256} class="dalert-pop" asked={props.alerting}>
          {(close) => (
            onCleanup(() => props.onAlerting(false)), (<DrawingAlert drawing={d()} log={props.alerts!.log} atPrice={props.alerts!.price} onDone={close} />)
          )}
        </Pop>
      </Show>
      <button class="lock" classList={{ on: locked() }} aria-pressed={locked()} aria-label={tl(locked() ? 'Unlock' : 'Lock')} data-tip={locked() ? 'Unlock' : 'Lock'} disabled={draft()} onClick={() => props.onRestyle({ locked: !locked() })}>
        <Icon name={locked() ? 'lock' : 'unlock'} size={14} />
      </button>
      <button class="del" data-tip="Delete (Delete)" aria-label={tl('Delete')} onClick={() => props.onDelete()}>
        <Icon name="trash" size={14} />
      </button>
      <Show when={!locked()}>
        <Pop tip="More" off={draft()} face={<Icon name="more" size={14} stroke={3} />} wide={176} class="draw-menu">
          {(close) => {
            const act = (fn: () => void) => () => (close(), fn());
            return (
              <>
                <button onClick={act(props.onClone)}>
                  <Icon name="copy" size={14} />
                  <span>{tl('Clone')}</span>
                </button>
                <button onClick={act(props.onCopy)}>
                  <Icon name="clipboard" size={14} />
                  <span>{tl('Copy')}</span>
                </button>
                <button onClick={act(props.onHide)}>
                  <Icon name="eyeOff" size={14} />
                  <span>{tl('Hide')}</span>
                </button>
                <hr />
                <OrderMenu can={props.canMove} onMove={props.onMove} />
              </>
            );
          }}
        </Pop>
      </Show>
    </div>
  );
}

const TextFace = (props: { color: string }) => (
  <span class="dcoloured">
    <Icon d={LETTER} size={14} />
    <i style={{ background: props.color }} />
  </span>
);
