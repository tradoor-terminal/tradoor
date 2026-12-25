/** Settings, Scales and lines: what every chart writes on its scales and draws around its bars. The price scale's right-click menu has the same switches; a phone has them here. */
import { For } from 'solid-js';
import { CROSS_BUTTONS, crossButton, flipSwitch, isShown, LABEL_GROUPS, LINES, setCrossButton, type LabelSwitch } from '../lib/chart-labels';
import { tl } from '../lib/i18n';
import { Segmented } from './controls';

function Card(props: { name: string; switches: readonly LabelSwitch[] }) {
  return (
    <>
      <h3 class="set-sub">{tl(props.name)}</h3>
      <div class="set-card">
        <For each={props.switches}>
          {(s) => (
            <div class="set-row short">
              <span class="label" data-tip={s.tip}>
                {tl(s.label)}
              </span>
              <div class="grow">
                <label class="set-check">
                  <input type="checkbox" aria-label={tl(s.label)} checked={isShown(s)} onChange={() => flipSwitch(s)} />
                  <span>{isShown(s) ? tl('On') : tl('Off')}</span>
                </label>
              </div>
            </div>
          )}
        </For>
      </div>
    </>
  );
}

export default function ScalesSection() {
  return (
    <>
      <h2>{tl('Scales and lines')}</h2>
      <p class="lead">{tl('What every chart writes on its price and time scales, and the lines it draws. On a computer, a right-click on the price scale has the same switches.')}</p>
      <For each={LABEL_GROUPS}>{(g) => <Card name={g.name} switches={g.switches} />}</For>
      <Card name="Lines" switches={LINES} />
      <h3 class="set-sub">{tl('Crosshair button')}</h3>
      <div class="set-card">
        <div class="set-row short">
          <span class="label" data-tip="The round button by the price scale, at the crosshair's price">
            {tl('Beside the price')}
          </span>
          <div class="grow">
            <Segmented label={tl('Crosshair button')} value={crossButton()} items={CROSS_BUTTONS.map((b) => ({ id: b.value as string, label: <span>{tl(b.short)}</span>, tip: b.label }))} onChange={setCrossButton} />
          </div>
        </div>
      </div>
    </>
  );
}
