/** Small readout for the Volume + Delta row beneath the pointer. */
import { digitsFor } from '../lib/alerts';
import { formatPrice, formatTurnover } from '../lib/format';
import { tl } from '../lib/i18n';

export interface ProfileCell {
  priceLow: number;
  priceHigh: number;
  buy: number;
  sell: number;
  showDelta: boolean;
  coverage: string;
  x: number;
  y: number;
}

export function ProfileLens(props: { cell: ProfileCell; box: HTMLDivElement; market: string }) {
  const c = () => props.cell;
  const delta = () => c().buy - c().sell;
  const digits = () => digitsFor(props.market, c().priceLow);
  return (
    <div class="heat-lens fp-lens" style={{ left: `${Math.min(c().x + 16, props.box.clientWidth - 196)}px`, top: `${Math.max(4, Math.min(c().y + 12, props.box.clientHeight - 130))}px` }}>
      <div class="heat-lens-head">
        <b>{tl('Volume + Delta')}</b>
        <span class="dim">{formatPrice(c().priceLow, digits())} – {formatPrice(c().priceHigh, digits())}</span>
      </div>
      <div class="fp-split">
        <i class="up" style={{ flex: c().buy }} />
        <i class="down" style={{ flex: c().sell }} />
      </div>
      <div class="heat-lens-foot">
        <span class="dim">{tl('Volume')}</span>
        <b>{formatTurnover(c().buy + c().sell)}</b>
        <span class="dim">{tl('Delta')}</span>
        <b classList={{ up: delta() > 0, down: delta() < 0 }}>{c().showDelta ? `${delta() >= 0 ? '+' : '-'}${formatTurnover(Math.abs(delta()))}` : '—'}</b>
        <span class="dim">{tl(c().coverage)}</span>
      </div>
    </div>
  );
}
