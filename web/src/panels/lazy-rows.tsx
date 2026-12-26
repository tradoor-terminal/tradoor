/**
 * A long table's rows, drawn as they are scrolled to: the first screenful or two at once, the rest
 * a stretch at a time before the reader gets there. Five hundred rows drawn on a click held the
 * page for a second and more.
 */
import { createSignal, For, type JSX, onCleanup, Show } from 'solid-js';

/** Rows drawn at first, and added each time the end comes near. */
const STEP = 60;

export function LazyRows<T>(props: { list: readonly T[]; /** A row that must be drawn, by its place: one to be scrolled to. */ reach?: number; children: (row: T) => JSX.Element }) {
  const [drawn, setDrawn] = createSignal(STEP);
  const upTo = () => Math.max(drawn(), (props.reach ?? -1) + 1);
  /** Under the last row drawn: within a stretch of the view, more are. */
  const watch = (el: HTMLTableRowElement) =>
    queueMicrotask(() => {
      const near = new IntersectionObserver(
        (seen) => {
          if (!seen.some((s) => s.isIntersecting)) return;
          setDrawn(upTo() + STEP);
          // Still near after those: told again only when watched anew.
          near.unobserve(el);
          if (el.isConnected) near.observe(el);
        },
        { root: el.closest('.om-table'), rootMargin: '800px 0px' },
      );
      near.observe(el);
      watching = near;
    });
  let watching: IntersectionObserver | undefined;
  onCleanup(() => watching?.disconnect());
  return (
    <>
      <For each={props.list.slice(0, upTo())}>{props.children}</For>
      <Show when={props.list.length > upTo()}>
        <tr class="om-more-rows" aria-hidden="true" ref={watch}>
          <td colspan="99" />
        </tr>
      </Show>
    </>
  );
}
