/** What the plus button by the price scale opens: things to put on the chart at the crosshair's price. */
import { onMount } from 'solid-js';
import { tlf, tl } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { keyLabel } from '../lib/keys';
import './scale-menu.css';

export default function PlusMenu(props: { price: string; y: number; left?: number; right?: number; noDrawing: boolean; alert(): void; line(): void }) {
  let el!: HTMLDivElement;
  // Beside its button and whole on the chart; under or over it where a narrow chart has no room beside.
  onMount(() => {
    const chart = el.offsetParent as HTMLElement | null;
    if (!chart) return;
    const [w, h, width, height] = [el.offsetWidth, el.offsetHeight, chart.clientWidth, chart.clientHeight];
    const beside = props.left ?? width - props.right! - w;
    const x = Math.max(0, Math.min(beside, width - w));
    const y = x === beside ? props.y - 12 : props.y + 14 + h > height ? props.y - 14 - h : props.y + 14;
    el.classList.toggle('tight', w > width);
    Object.assign(el.style, { left: `${x}px`, right: 'auto', top: `${Math.max(0, Math.min(y, height - h))}px` });
  });
  return (
    <div
      ref={el}
      role="menu"
      class="menu plus-menu"
      style={{ left: '0' }}
      onPointerDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <button role="menuitem" onClick={() => props.alert()}>
        <Icon name="alarm" size={13} />
        <span>{tlf('Add alert at {0}', props.price)}</span>
      </button>
      <button role="menuitem" disabled={props.noDrawing} onClick={() => props.line()}>
        <Icon name="horizontal" size={13} />
        <span>{tlf('Draw horizontal line at {0}', props.price)}</span>
        <span class="dim">{keyLabel('horizontal')}</span>
      </button>
    </div>
  );
}
