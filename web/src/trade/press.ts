/**
 * A small button over the chart, pressed. A finger's press counts as the finger lifts, on the button or a
 * finger's width about it: a phone may give no click at all where what lay under the finger was drawn again
 * meanwhile, as the chart's lines are. A mouse's is its click. Neither goes on to the chart.
 */
const NEAR = 14;

export const press = (run: () => void) => {
  let touched = 0;
  return {
    down: (e: Event) => e.stopPropagation(),
    up: (e: PointerEvent & { currentTarget: HTMLElement }) => {
      e.stopPropagation();
      if (e.pointerType !== 'touch') return;
      const r = e.currentTarget.getBoundingClientRect();
      if (e.clientX < r.left - NEAR || e.clientX > r.right + NEAR || e.clientY < r.top - NEAR || e.clientY > r.bottom + NEAR) return;
      touched = Date.now();
      run();
    },
    // The click a finger's press gives too is the same press.
    click: () => void (Date.now() - touched > 700 && run()),
  };
};
