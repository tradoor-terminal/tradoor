/**
 * A finger's ✕ beside the tag of each ladder a preview draws (the Scale tab's), on the line it starts from: it
 * takes that drawing off the chart, as a mouse's right-click does. Loaded with the first one drawn.
 */
import { createMemo, createSignal, Index, onCleanup, Show, untrack } from 'solid-js';
import type { DrawingShape } from '../engine/protocol';
import { tl } from '../lib/i18n';
import { dropDraft } from './chart-live';
import { scaleOf, type Scale } from './live-drag';
import { Cross, tagWidth } from './LiveEntry';
import { press } from './press';

/** The button's width, as styles.css has it. */
const WIDE = 24;

export default function DraftCross(props: { lines: Pick<DrawingShape, 'points' | 'label' | 'style'>[]; priceAt: (y: number) => Promise<number | null>; left: number; right: number; top: number; bottom: number }) {
  // The price scale is the engine's: read again each frame while something moves on the page, a few times a second
  // at rest. Between two reads the line's own price moves its ✕, so it goes with a line dragged.
  const [scale, setScale] = createSignal<Scale | null>(null);
  // The chart's own edges, read at rest: asked at every step of a drag, the page was laid out again at each.
  const edges = () => ({ left: props.left, right: props.right, top: props.top, bottom: props.bottom });
  const [edge, setEdge] = createSignal(untrack(edges), { equals: (a, b) => a.left === b.left && a.right === b.right && a.top === b.top && a.bottom === b.bottom });
  let alive = true;
  let stirred = performance.now();
  const stir = () => (stirred = performance.now());
  for (const kind of ['pointerdown', 'pointermove', 'wheel']) addEventListener(kind, stir, { capture: true, passive: true });
  onCleanup(() => {
    alive = false;
    for (const kind of ['pointerdown', 'pointermove', 'wheel']) removeEventListener(kind, stir, true);
  });
  const follow = async () => {
    while (alive) {
      const s = await scaleOf(props.priceAt).catch(() => null);
      if (alive && s) setScale(s);
      const still = performance.now() - stirred >= 1000;
      if (alive && still) setEdge(untrack(edges));
      await new Promise<unknown>((r) => (still ? setTimeout(r, 200) : requestAnimationFrame(r)));
    }
  };
  void follow();
  return (
    // By place, not by object: the lines are made anew with every price, and a button made anew under a finger is not pressed.
    <Index each={props.lines}>
      {(line) => {
        const st = () => line().style;
        const y = createMemo(() => scale()?.y(Number(line().points[0]?.price)) ?? NaN);
        const x = () => {
          const tag = 12 + tagWidth(line().label ?? '', false, st().textSize) + 6;
          return st().flip === true ? Math.max(edge().right - tag - WIDE, edge().left + 4) : Math.min(edge().left + tag, edge().right - WIDE - 4);
        };
        const cross = press(() => dropDraft(String(st().draft), String(st().side)));
        return (
          <Show when={y() > edge().top + 4 && y() < edge().bottom - 4}>
            <button class="live-x draft-x" style={{ left: `${x()}px`, top: `${y()}px`, color: String(st().color ?? 'currentColor') }} aria-label={`${tl('Clear')} ${st().drop}`} onPointerDown={cross.down} onPointerUp={cross.up} onClick={cross.click}>
              <Cross />
            </button>
          </Show>
        );
      }}
    </Index>
  );
}
