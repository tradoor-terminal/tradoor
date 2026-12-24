/**
 * A picture of a chart: copied, saved, opened in a tab of its own, or passed on
 * by a link the server keeps it under (components/SnapshotMenu, Alt+K).
 *
 * The engine draws the chart again into canvases of its own, so the picture is
 * as large as asked for however small the panel is — 4K across by default. The
 * clipboard item is made while the click is still in hand, because Safari only
 * allows a write that starts in the gesture, and it takes the promise of the
 * picture rather than the picture itself. Where a browser will not write an
 * image at all, the file is offered instead.
 */
import { setOverlay, setSettingsSection } from '../app/ui';
import { call } from '../engine/client';
import { errorText, isSignedOut } from './api';
import { tl } from './i18n';
import { authHeaders, session, SIGNED_OUT, startOver } from './owner';
import { savePicture } from './save-picture';
import { toast } from './toasts';
import { signsPictures, username } from './username';

/** Across, in pixels: 4K, the width of a screenshot worth keeping. */
export const CAPTURE_WIDE = 3840;

const canWrite = (): boolean => typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function';

/** What a picture says it is of, in a line over it: see capture-title. */
export interface CaptureTitle {
  symbol: string;
  /** Its timeframe and exchange, as the legend has them. */
  detail: string;
  /** The bar's prices and its change, as the legend shows them; empty for none. */
  ohlc: string;
  change: string;
  up: boolean;
  /** When the picture was taken, or the replay's time. */
  time: string;
  /** The username to sign it with, without its @; none to leave it off. */
  by?: string | null;
  /** Where the owl goes, as the live chart has it (CSS pixels); none where the pane is too small. */
  mark?: { x: number; y: number };
}

/** A picture and how many of its pixels stand for one of CSS. */
export interface Shot {
  picture: ImageBitmap;
  px: number;
}

/** No sharper than this, however small the panel: a phone's would be thousands of pixels tall. */
const MAX_PX = 6;

/** A panel the page draws itself (no engine), drawn again `wide` pixels across. */
export function shoot(wide: number, width: number, height: number, paint: (ctx: CanvasRenderingContext2D, width: number, height: number) => void): Promise<Shot> {
  const px = Math.min(MAX_PX, Math.max(devicePixelRatio || 1, wide / width));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * px);
  canvas.height = Math.round(height * px);
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('this browser will not draw the picture'));
  ctx.scale(px, px);
  paint(ctx, width, height);
  return createImageBitmap(canvas).then((picture) => ({ picture, px }));
}

/** What the camera's menu does with a picture. */
export type SnapAct = 'save' | 'copy' | 'link' | 'tab' | 'x';

/** A picture to be taken: how, what it is of, and what its file is called. */
export interface Snap {
  /** Drawn `wide` pixels across. */
  take(wide: number): Promise<Shot>;
  name: string;
  title: CaptureTitle;
  /** The chart it is of, which its link opens again; none for a panel. */
  chart?: { market: string; tf: string };
}

/** The chart in `slot`, drawn by the engine. */
export const chartShot = (slot: string) => (wide: number): Promise<Shot> => call('capture', { id: slot, wide });

/** Taken, titled and signed, as a file: a PNG, or past `most` bytes a JPEG that fits. */
function picture(snap: Snap, wide = CAPTURE_WIDE, most?: number): Promise<Blob> {
  const title = { ...snap.title, by: snap.title.by ?? (signsPictures() ? username() : null) };
  return Promise.all([snap.take(wide), import('./capture-title')]).then(([shot, { titled }]) => titled(shot, title, most));
}

const failed = (e: unknown): void => toast({ tone: 'warn', title: 'Picture not taken', body: errorText(e) });

/** One of the menu's acts, begun while the press is still in hand: a tab or the clipboard is only given then. */
export function snapshot(act: SnapAct, snap: Snap): void {
  if (act === 'link' || act === 'x') return share(act, snap);
  if (act === 'tab') {
    const tab = waitingTab();
    // Its address is kept for as long as this page: a tab reloads or saves its picture from it.
    picture(snap).then(
      (blob) => arrive(tab, URL.createObjectURL(blob)),
      (e) => (tab?.close(), failed(e)),
    );
    return;
  }
  const taken = picture(snap);
  if (act === 'save' || !canWrite()) {
    taken.then((blob) => savePicture(blob, snap.name), failed);
    return;
  }
  navigator.clipboard.write([new ClipboardItem({ 'image/png': taken })]).then(
    () => toast({ tone: 'info', title: 'Chart copied', body: 'Paste it anywhere; hold shift to save the file instead.' }, 4_000),
    // A browser that would not take it still gives the file.
    () => taken.then((blob) => savePicture(blob, snap.name), failed),
  );
}

/** A tab opened at the press, which a blocker lets through, for what is not ready yet. */
function waitingTab(): Window | null {
  const tab = open('about:blank', '_blank');
  if (!tab) return null;
  tab.document.title = 'Tradoor Terminal';
  tab.document.documentElement.style.colorScheme = 'dark';
  tab.document.body.textContent = tl('Taking the picture…');
  return tab;
}

/** Sent on to its address; where the browser gave no tab, a notice opens it. */
function arrive(tab: Window | null, url: string): void {
  if (tab) {
    tab.opener = null;
    tab.location.replace(url);
  } else toast({ tone: 'info', title: 'The picture is ready', body: 'Click here to open it.', action: () => open(url, '_blank', 'noopener') }, 30_000);
}

/** A picture passed on by link: as wide as a preview needs, and under the megabyte the server takes. */
const LINK_WIDE = 2400;
const LINK_MOST = 1_000_000;

/** What a picture is of, in the line its link goes by. */
export const lineOf = (title: Pick<CaptureTitle, 'symbol' | 'detail'>): string => [...`${title.symbol} ${title.detail}`].slice(0, 80).join('').trim();

/** Kept on the server under the reader's account, for anyone with its link; the link. */
async function linked(snap: Snap): Promise<string> {
  const blob = await picture(snap, LINK_WIDE, LINK_MOST);
  const q = new URLSearchParams({ name: lineOf(snap.title), ...snap.chart });
  const res = await fetch(`/api/snapshots?${q}`, { method: 'POST', headers: { ...authHeaders(), 'content-type': blob.type }, body: blob }).catch(() => null);
  const body = await res?.json().catch(() => null);
  if (res && isSignedOut(res.status, body)) startOver(SIGNED_OUT);
  if (res?.status === 413) throw new Error('the picture is too large to share by link');
  if (typeof body?.path !== 'string') throw new Error(typeof body?.error === 'string' ? body.error : 'the tradoor server is not reachable');
  return location.origin + body.path;
}

function share(act: 'link' | 'x', snap: Snap): void {
  // A picture on the server is always somebody's, who can take it down.
  if (!session()) {
    toast({
      tone: 'info',
      title: 'Sign in to share a picture by link',
      body: 'Its link is kept under your account, where you can take it down. Click here to sign in.',
      action: () => {
        setSettingsSection('account');
        setOverlay({ kind: 'settings' });
      },
    });
    return;
  }
  const notMade = (e: unknown) => toast({ tone: 'warn', title: 'Link not made', body: errorText(e) });
  if (act === 'x') {
    const tab = waitingTab();
    linked(snap).then(
      (url) => arrive(tab, `https://x.com/intent/post?text=${encodeURIComponent(lineOf(snap.title))}&url=${encodeURIComponent(url)}`),
      (e) => (tab?.close(), notMade(e)),
    );
    return;
  }
  const link = linked(snap);
  const copied = () => toast({ tone: 'info', title: 'Link copied', body: 'Anyone who has it sees this picture, for six months. Take it down in Settings, Account.' }, 6_000);
  const write = canWrite() ? navigator.clipboard.write([new ClipboardItem({ 'text/plain': link.then((url) => new Blob([url], { type: 'text/plain' })) })]) : Promise.reject();
  write.then(copied, () => link.then((url) => toast({ tone: 'info', title: 'The link is ready', body: url, action: () => open(url, '_blank', 'noopener') }, 30_000), notMade));
}
