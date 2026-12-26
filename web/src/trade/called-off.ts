/**
 * A drag called off: the right button pressed while the left one holds it, or Escape. Both are the drag's alone:
 * no menu opens, now or as that button lifts (Windows asks for it then), and Escape closes nothing else. A finger's
 * long press asks for that menu too, on some phones: it goes unopened, and the drag goes on. A Mac's Ctrl-click is
 * a left press that asks for the menu: it is no drag, and the menu opens.
 * `cancel` is told where the pointer is. Returns what ends the watch, for a drag let go as ever.
 */
export function calledOff(touch: boolean, cancel: (at?: MouseEvent) => void): () => void {
  let on = true;
  let last: PointerEvent | undefined;
  const end = () => {
    if (!on) return;
    on = false;
    removeEventListener('keydown', key, true);
    removeEventListener('pointermove', press, true);
    removeEventListener('contextmenu', menu, true);
  };
  const quiet = (e: Event) => (e.preventDefault(), e.stopImmediatePropagation());
  const off = () => {
    end();
    addEventListener('contextmenu', quiet, true);
    addEventListener('pointerdown', () => removeEventListener('contextmenu', quiet, true), { capture: true, once: true });
    cancel(last);
  };
  const key = (k: KeyboardEvent) => k.key === 'Escape' && (quiet(k), off());
  // A second button pressed is a move with both held: no press of its own comes.
  const press = (m: PointerEvent) => {
    if (touch) return;
    last = m;
    if (m.buttons & 2) off();
  };
  const menu = (m: MouseEvent) => {
    if (touch) return quiet(m);
    if (m.button === 2) return quiet(m), off();
    end();
    cancel(m);
  };
  addEventListener('keydown', key, true);
  addEventListener('pointermove', press, true);
  addEventListener('contextmenu', menu, true);
  return end;
}
