/**
 * A position, or a trade closed, as a picture to share: the coin, which way and how levered, its
 * return in large figures, the money (or not), its entry and mark (or exit), the exchange with its
 * mark, and the day — 1200 × 630, the size a post shows whole. Copied to the clipboard or saved as a
 * PNG (lib/save-picture), made in this browser.
 */
import { createEffect, createSignal, onMount } from 'solid-js';
import { readJson, writePref } from '../lib/prefs';
import { savePicture } from '../lib/save-picture';
import { toast } from '../lib/toasts';
import { price } from './format';
import { isUsdc, VENUE_NAME, type Venue } from './protocol';
import type { ExchangeMark } from '../lib/exchange-marks';
import { tl } from '../lib/i18n';

/** What the card shows: a position held, or a trade closed. */
export interface Shot {
  coin: string;
  long: boolean;
  /** Unknown for a trade closed whose leverage the account no longer says: then left off. */
  leverage: number | null;
  /** Its return as a fraction: on the margin where the leverage is known, else the price's move. */
  pct: number;
  pnl: number;
  entry: number;
  last: number | null;
  /** Mark for a position held, Exit for a trade closed. */
  closed: boolean;
  venue: Venue;
  /** When it closed; now for a position held. */
  at?: number;
}

const W = 1200;
const H = 630;
/** The two ticks as last left, in this browser. */
const TICKS = 'pnlCard';

function css(name: string, fallback: string) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** The exchange's own mark, its paths filled in a square of `size` at x, y. */
function drawMark(ctx: CanvasRenderingContext2D, m: ExchangeMark, x: number, y: number, size: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(size / m.box, size / m.box);
  for (const p of m.paths) {
    ctx.save();
    if (p.t) (ctx.translate(p.t[0], p.t[1]), ctx.scale(p.t[2], p.t[2]));
    ctx.fillStyle = p.fill;
    ctx.fill(new Path2D(p.d));
    ctx.restore();
  }
  ctx.restore();
}

function draw(c: HTMLCanvasElement, p: Shot, showMoney: boolean, showPrices: boolean, logo: HTMLImageElement | null, mark: ExchangeMark | null) {
  const ctx = c.getContext('2d')!;
  const font = getComputedStyle(document.body).fontFamily || 'monospace';
  const bull = css('--bull', '#aafd35');
  const bear = css('--bear', '#ff4d5f');
  const text = css('--text', '#e6e8e6');
  const muted = css('--muted', '#8a908a');
  const long = p.long;
  const gain = p.pnl >= 0;
  const tone = gain ? bull : bear;
  // The ground: dark, a faint grid, a glow of the result's colour.
  ctx.fillStyle = '#070907';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = 'rgba(255,255,255,0.035)';
  ctx.lineWidth = 1;
  for (let x = 0; x <= W; x += 40) (ctx.beginPath(), ctx.moveTo(x + 0.5, 0), ctx.lineTo(x + 0.5, H), ctx.stroke());
  for (let y = 0; y <= H; y += 40) (ctx.beginPath(), ctx.moveTo(0, y + 0.5), ctx.lineTo(W, y + 0.5), ctx.stroke());
  const glow = ctx.createRadialGradient(W * 0.78, H * 0.45, 20, W * 0.78, H * 0.45, 520);
  glow.addColorStop(0, `${tone}33`);
  glow.addColorStop(1, 'transparent');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = `${tone}88`;
  ctx.lineWidth = 3;
  ctx.strokeRect(1.5, 1.5, W - 3, H - 3);
  // The mark and the name.
  ctx.textBaseline = 'alphabetic';
  if (logo) ctx.drawImage(logo, 64, 56, 56, 56);
  ctx.fillStyle = bull;
  ctx.font = `700 34px ${font}`;
  ctx.fillText('tradoor', logo ? 134 : 64, 96);
  ctx.fillStyle = muted;
  ctx.font = `400 20px ${font}`;
  ctx.textAlign = 'right';
  if (p.venue === 'paper') {
    // Training's: a stamp that says so, its letters' capitals in the box's exact middle, and where its prices came from.
    ctx.font = `700 22px ${font}`;
    const word = 'TRAINING';
    const cap = ctx.measureText('H').actualBoundingBoxAscent;
    const tw = ctx.measureText(word).width;
    const bw = tw + 32;
    const bh = 44;
    const mid = 84;
    ctx.strokeStyle = bull;
    ctx.lineWidth = 2;
    ctx.strokeRect(W - 64 - bw + 1, mid - bh / 2, bw - 2, bh);
    ctx.fillStyle = bull;
    ctx.fillText(word, W - 64 - 16, mid + cap / 2);
    ctx.fillStyle = muted;
    ctx.font = `400 18px ${font}`;
    ctx.fillText("Paper trade at Binance's prices", W - 64, mid + bh / 2 + 30);
  } else {
    // The exchange by its name and its own mark, the mark to the name's left. Test or real money is not said.
    ctx.fillText(VENUE_NAME[p.venue], W - 64, 92);
    // The mark's middle on the name's capitals' middle, not on its line box.
    const cap = ctx.measureText('H').actualBoundingBoxAscent;
    if (mark) drawMark(ctx, mark, W - 64 - ctx.measureText(VENUE_NAME[p.venue]).width - 44, 92 - cap / 2 - 17, 34);
  }
  ctx.textAlign = 'left';
  // The coin, the side, the leverage.
  ctx.fillStyle = text;
  ctx.font = `700 64px ${font}`;
  const name = isUsdc(p.coin) ? p.coin : `${p.coin}-PERP`;
  ctx.fillText(name, 64, 230);
  const side = long ? 'LONG' : 'SHORT';
  ctx.font = `700 26px ${font}`;
  const sw = ctx.measureText(side).width + 36;
  ctx.font = `700 64px ${font}`;
  const x0 = 64 + ctx.measureText(name).width + 28;
  ctx.fillStyle = long ? bull : bear;
  ctx.fillRect(x0, 186, sw, 48);
  ctx.fillStyle = '#070907';
  ctx.font = `700 26px ${font}`;
  ctx.fillText(side, x0 + 18, 220);
  ctx.fillStyle = muted;
  if (p.leverage) ctx.fillText(`${p.leverage}×`, x0 + sw + 18, 220);
  // The result, large.
  ctx.fillStyle = tone;
  ctx.font = `700 132px ${font}`;
  const roe = `${p.pct >= 0 ? '+' : '−'}${Math.abs(p.pct * 100).toFixed(2)}%`;
  ctx.fillText(roe, 60, 390);
  if (showMoney) {
    ctx.font = `600 36px ${font}`;
    ctx.fillText(`${gain ? '+' : '−'}$${Math.abs(p.pnl).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, 64, 450);
  }
  // Entry and mark.
  if (showPrices) {
    ctx.font = `400 22px ${font}`;
    ctx.fillStyle = muted;
    ctx.fillText('Entry', 64, 528);
    ctx.fillText(p.closed ? 'Exit' : 'Mark', 344, 528);
    ctx.fillStyle = text;
    ctx.font = `600 30px ${font}`;
    ctx.fillText(price(p.entry), 64, 566);
    ctx.fillText(price(p.last), 344, 566);
  }
  ctx.textAlign = 'right';
  ctx.font = `400 20px ${font}`;
  ctx.fillStyle = muted;
  ctx.fillText(new Date(p.at ?? Date.now()).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }), W - 64, 566);
  ctx.fillText('tradoorterminal.com', W - 64, 536);
  ctx.textAlign = 'left';
}

export function PnlCard(props: { shot: Shot; onClose: () => void }) {
  let canvas!: HTMLCanvasElement;
  // The money is off until it is ticked; both ticks are kept as they change, picture saved or not.
  const kept = readJson(TICKS) as { money?: unknown; prices?: unknown } | null;
  const [money, setMoney] = createSignal(kept?.money === true);
  const [prices, setPrices] = createSignal(kept?.prices !== false);
  const keep = () => writePref(TICKS, JSON.stringify({ money: money(), prices: prices() }));
  const [logo, setLogo] = createSignal<HTMLImageElement | null>(null);
  const [mark, setMark] = createSignal<ExchangeMark | null>(null);
  onMount(() => {
    const img = new Image();
    img.onload = () => setLogo(img);
    img.src = '/logo.svg';
    // Trade venues are named as the exchanges are: hyperliquid, bybit, okx.
    void import('../lib/exchange-marks').then((m) => setMark((m.MARKS as Record<string, (typeof m.MARKS)[keyof typeof m.MARKS]>)[props.shot.venue] ?? null));
  });
  // Its file is made as it is drawn, so it is in hand at the press: a phone's share sheet and clipboard are only given then.
  let file!: Promise<Blob | null>;
  createEffect(() => {
    draw(canvas, props.shot, money(), prices(), logo(), mark());
    file = new Promise((r) => canvas.toBlob(r, 'image/png'));
  });
  const copy = async () => {
    try {
      const b = await file;
      if (!b) throw new Error('No picture');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })]);
      toast({ tone: 'info', title: 'Copied', body: 'The picture is on the clipboard' }, 4000);
    } catch {
      toast({ tone: 'warn', title: 'Not copied', body: 'This browser would not copy a picture: save it instead' });
    }
  };
  const save = async () => {
    const b = await file;
    if (b) savePicture(b, `tradoor ${props.shot.coin} ${props.shot.long ? 'long' : 'short'}.png`);
  };
  return (
    <div class="backdrop" onPointerDown={() => props.onClose()}>
      <div class="dialog om-card" onPointerDown={(e) => e.stopPropagation()} onKeyDown={(e) => e.key === 'Escape' && props.onClose()} tabIndex={-1}>
        <header>
          <span class="title caps">{props.shot.closed ? tl('Share the trade') : tl('Share the position')}</span>
          <span class="spacer" />
          <span class="dim">{tl('Your address is never on it')}</span>
          <button class="x" onClick={() => props.onClose()}>
            esc ✕
          </button>
        </header>
        <canvas ref={canvas} width={W} height={H} />
        <footer>
          <span class="om-card-opts">
            <label class="om-check">
              <input type="checkbox" checked={money()} onChange={(e) => (setMoney(e.currentTarget.checked), keep())} /> {tl('The money')}
            </label>
            <label class="om-check">
              <input type="checkbox" checked={prices()} onChange={(e) => (setPrices(e.currentTarget.checked), keep())} /> {props.shot.closed ? tl('Entry and exit') : tl('Entry and mark')}
            </label>
          </span>
          <span class="om-card-acts">
            <button class="dbtn" onClick={() => void copy()}>
              {tl('Copy')}
            </button>
            <button class="dbtn" onClick={() => void save()}>
              {tl('Save PNG')}
            </button>
          </span>
        </footer>
      </div>
    </div>
  );
}
