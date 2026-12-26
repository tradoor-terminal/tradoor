/**
 * Connect with Bitget, in the page: Bitget's consent page in a window of its
 * own, as Connect with Bybit has. Bitget hands no code back: it posts the key
 * it makes, encrypted, to tradoor's server (bins/server/src/bitget_oauth.rs),
 * and the window comes back to `/bitget-oauth.html` (web/public), which tells
 * the server so. The trade worker waits there for the key with the try's
 * serial number; the key never comes to this page.
 */
import { authHeaders } from '../lib/owner';

/** Whether this server offers it to this account. */
export async function bitgetOauthOpen(): Promise<boolean> {
  const res = await fetch('/api/oauth/bitget', { headers: authHeaders() }).catch(() => null);
  return !!res?.ok;
}

/**
 * Opens Bitget's consent page and resolves with the try's serial number, or rejects with why not. Call it from the
 * press itself: a window opened later is blocked. The link is made at the press too, as Bitget takes it for five minutes.
 */
export async function bitgetConsent(): Promise<string> {
  const win = window.open('about:blank', 'bitget-oauth', 'popup,width=520,height=780');
  if (!win) throw new Error('This browser blocked the window to Bitget: allow pop-ups for tradoor, then press again');
  const res = await fetch('/api/oauth/bitget', { method: 'POST', headers: authHeaders() }).catch(() => null);
  const j = await res?.json().catch(() => null);
  if (!res?.ok || typeof j?.url !== 'string' || typeof j?.serial !== 'string') {
    win.close();
    throw new Error(j?.error ?? (res ? `tradoor's server answered ${res.status}` : "tradoor's server could not be reached"));
  }
  win.location.replace(j.url);
  return j.serial;
}
