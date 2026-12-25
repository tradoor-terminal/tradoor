/**
 * A finger on a chart, kept from picking text.
 *
 * An iPhone takes a tap and then a hold for its magnifier, and picks the text nearest the finger however far
 * off it is. `user-select: none` does not stop that (WebKit bug 296492): only a touch the page has cancelled
 * does. A cancelled touch still sends its pointer events, but no click and no double click, and it leaves a
 * field being typed in as it is. A chart needs the last two, so they are made up for here.
 */

/** A second touch this soon after the first lifted may be the magnifier's, ms. */
const AGAIN_MS = 500;
/** A finger that moved no further, for no longer, was a tap. */
const TAP_SLOP = 10;
const TAP_MS = 400;
/** A tap that comes this soon after the last was lifted, this near it, makes a double click. */
const TWICE_MS = 350;
const TWICE_SLOP = 24;

interface Tap {
  x: number;
  y: number;
  at: number;
}

/** Whether a touch is the chart's own: its canvases and its read-out's words, but no button or menu laid over them. */
function own(el: HTMLElement, target: Element): boolean {
  return target === el || target.tagName === 'CANVAS' || (!!target.closest('.legend') && !target.closest('button'));
}

/** What a tap does to a field being typed in, and to a text picked before it. */
function tapAway(): void {
  const at = document.activeElement as HTMLElement | null;
  if (at && at !== document.body) at.blur?.();
  getSelection()?.removeAllRanges();
}

/** Cancels the touches on `el`'s chart. One the page `scrolls` under loses only a touch right after another, or it would not scroll. */
export function keepTouch(el: HTMLElement, scrolls = false): void {
  let lifted = -Infinity;
  /** The finger down, while it can still be a tap, and the tap before it. */
  let from: (Tap & { again: boolean }) | null = null;
  let last: Tap | null = null;
  el.addEventListener('touchstart', (e) => {
    from = null;
    if (!e.cancelable || !own(el, e.target as Element) || (scrolls && e.timeStamp - lifted > AGAIN_MS)) return;
    e.preventDefault();
    const t = e.touches[0];
    if (!t || e.touches.length > 1) return;
    const again = !!last && e.timeStamp - last.at <= TWICE_MS && Math.hypot(t.clientX - last.x, t.clientY - last.y) <= TWICE_SLOP;
    from = { x: t.clientX, y: t.clientY, at: e.timeStamp, again };
  }, { passive: false });
  el.addEventListener('touchend', (e) => {
    lifted = e.timeStamp;
    const t = e.changedTouches[0];
    const down = from;
    from = last = null;
    if (!down || !t || e.timeStamp - down.at >= TAP_MS || Math.hypot(t.clientX - down.x, t.clientY - down.y) > TAP_SLOP) return;
    tapAway();
    if (!down.again) last = { x: t.clientX, y: t.clientY, at: e.timeStamp };
    else e.target?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: t.clientX, clientY: t.clientY }));
  }, { passive: true });
}
