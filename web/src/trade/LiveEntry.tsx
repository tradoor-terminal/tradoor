/**
 * An order system line under the pointer. On a position's entry line, just
 * right of its box at the left: TP and SL to drag out (the take profit on the
 * side its price goes, above a long's entry, below a short's) and ✕ to close it
 * at the market. On every line, a grip in the middle of its span: round, of the
 * line's colour, three bars, saying it drags; on an order's (a TP, an SL, a
 * limit, a stop), ✕ beside the grip cancels it. A press on the grip goes through
 * to the chart, which drags the line. Loaded with the first line hovered.
 */
import { createSignal, onCleanup, Show } from 'solid-js';
import { doc } from '../workspace/store';
import type { DrawingShape } from '../engine/protocol';
import { toast } from '../lib/toasts';
import { tl, tlf } from '../lib/i18n';
import { cancel, closePrefs, flatten, trade } from './client';
import { press } from './press';
import { LEFT } from './protocol';

type Shape = Pick<DrawingShape, 'points' | 'label' | 'style'>;

/** The position's tag as the engine draws it (crates/render drawings, `compact`): monospace at the chart's text size,
 *  0.6 of it a character, 7 px either side (5 for a TP's or SL's lighter tag), and a point half its height long. */
export const tagWidth = (text: string, faint = false, size?: unknown): number => {
  // A phone's tags are set smaller (chart-live's `fit`): drawn a point over it, as the chart's own size is over theirs.
  const font = size === undefined ? Number(doc.theme.fontPx ?? 11) : Number(size) + 1;
  return text.length * font * 0.6 + (faint ? 10 : 14) + (font + (faint ? 5 : 8)) / 2;
};

/** Two strokes, not a ✕ glyph: a font puts its glyph where it likes, this sits in the box's exact middle. */
export const Cross = () => (
  <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true"><path d="M1 1l6 6M7 1L1 7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" /></svg>
);

/** An order's name at the right end of its line, by the price axis (`labelRight`): its words at the chart's text size less one, and 6 px either side. */
const nameWidth = (text: string): number => text.length * (Number(doc.theme.fontPx ?? 11) - 1) * 0.6 + 12;

/** The TP, SL and close buttons' width, about; an order's ✕ alone. */
const HANDLES = 90;
const CROSS = 24;

export default function LiveEntry(props: {
  shape: Shape | undefined;
  market: string;
  y: number;
  /** The grip shown: not while the line is dragged. */
  grip: boolean;
  /** The line's span on the plot: the tag starts 12 px in from its left, or ends 12 px in from its right when flipped. */
  plotLeft: number;
  plotRight: number;
  onEnter: () => void;
  onLeave: () => void;
  onDrag: (e: PointerEvent, side: 'tp' | 'sl') => void;
}) {
  // The handles go just past the tag's point: after it, or before it when the tag is mirrored at the right.
  // Where the line leaves no room for them (a short span on a narrow chart), they go on the tag's other side.
  const before = (w = HANDLES) => {
    const room = props.plotRight - props.plotLeft - 12 - tagWidth(props.shape?.label ?? '', st()?.faint === true, st()?.textSize) - 6 >= w;
    return (props.shape?.style?.flip === true) === room;
  };
  const left = (w = HANDLES) => {
    const tag = 12 + tagWidth(props.shape?.label ?? '', st()?.faint === true, st()?.textSize) + 6;
    return props.shape?.style?.flip === true ? (before(w) ? props.plotRight - tag : props.plotRight - 6) : before(w) ? props.plotLeft + 6 : props.plotLeft + tag;
  };
  // An order's ✕ beside its name, as the position's buttons are beside its tag: after a TP's or SL's tag,
  // before the name an order has at the line's right end.
  // The grip in the middle of the line as drawn: a tagged line (a position's, a TP's) starts at its tag's point.
  const gripX = () => {
    const s = st();
    const tag = s?.compact === true && props.shape?.label ? 12 + tagWidth(props.shape.label, s.faint === true, s.textSize) : 0;
    return s?.flip === true ? (props.plotLeft + props.plotRight - tag) / 2 : (props.plotLeft + tag + props.plotRight) / 2;
  };
  const crossAt = () => (st()?.labelRight ? { x: props.plotRight - nameWidth(props.shape?.label ?? '') - 4, before: true } : { x: left(CROSS), before: before(CROSS) });
  const [asking, setAsking] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(timer));
  const close = async () => {
    const s = props.shape?.style;
    if (!s?.account || !s.coin) return;
    if (closePrefs().confirm && !asking()) {
      setAsking(true);
      timer = setTimeout(() => setAsking(false), 3000);
      return;
    }
    setAsking(false);
    const no = await flatten(String(s.account), String(s.coin), s.long === 1);
    toast(no ? { tone: 'warn', title: no.startsWith(LEFT) ? tlf('{0} closed', s.coin) : tlf('{0} not closed', s.coin), body: no } : { tone: 'info', title: tlf('{0} closed', s.coin), body: tl('At the market') });
  };
  const st = () => props.shape?.style;
  const name = () => String(st()?.name ?? '');
  // A line can be several orders at one price (a ladder's stops): they all go.
  const drop = async () => {
    const s = st();
    if (!s?.account || s.live !== 'order') return;
    const account = String(s.account);
    const ids = String(s.oid).split(',');
    const orders = trade.states()[account]?.orders.filter((o) => ids.includes(String(o.oid))) ?? [];
    const no = orders.length ? await cancel(account, orders.map((o) => ({ coin: o.coin, oid: o.oid }))) : 'That order is gone';
    toast(no ? { tone: 'warn', title: tlf('{0} not changed', s.coin), body: no } : { tone: 'info', title: tlf('{0} {1} cancelled', s.coin, tl(name() || 'order')), body: '' });
  };
  const cross = press(() => void drop());
  return (
    <>
      <Show when={props.grip}>
        <div class="live-grip" style={{ left: `${gripX()}px`, top: `${props.y}px`, color: String(st()?.color ?? 'currentColor') }}>
          <span class="grip" />
        </div>
      </Show>
      <Show when={st()?.live === 'order'}>
        <button class="live-x" style={{ left: `${crossAt().x}px`, top: `${props.y - 9}px`, color: String(st()?.color ?? 'currentColor'), transform: crossAt().before ? 'translateX(-100%)' : undefined }} data-tip={name() === 'TP' ? 'Cancel the take profit' : name() === 'SL' ? 'Cancel the stop' : 'Cancel the order'} onPointerEnter={props.onEnter} onPointerLeave={props.onLeave} onPointerDown={cross.down} onPointerUp={cross.up} onClick={cross.click}>
          <Cross />
        </button>
      </Show>
      <Show when={st()?.live === 'entry'}>
        <div class="live-entry" classList={{ short: props.shape?.style?.long === 0 }} style={{ left: `${left()}px`, top: `${props.y - 10}px`, transform: before() ? 'translateX(-100%)' : undefined }} onPointerEnter={props.onEnter} onPointerLeave={props.onLeave}>
          <button class="tp" data-tip="Drag up or down to where the take profit goes" onPointerDown={(e) => props.onDrag(e, 'tp')}>
            TP
          </button>
          <button class="sl" data-tip="Drag up or down to where the stop goes" onPointerDown={(e) => props.onDrag(e, 'sl')}>
            SL
          </button>
          <button class="close" classList={{ asking: asking() }} data-tip={asking() ? 'Click again to close the position at the market' : 'Close the position at the market'} onPointerDown={(e) => e.stopPropagation()} onClick={() => void close()}>
            {asking() ? tl('Close?') : '✕'}
          </button>
        </div>
      </Show>
    </>
  );
}
