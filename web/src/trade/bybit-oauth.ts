/**
 * Connect with Bybit, in the page: Bybit's consent page in a window of its
 * own, and its code back from `/bybit-oauth.html` (web/public), which hands
 * it over by this origin's storage and a broadcast channel: Bybit's pages
 * cut the window's tie to its opener on the way. The code goes to the trade
 * worker, which has tradoor's server trade it for a key
 * (bins/server/src/bybit_oauth.rs); the key never comes to this page.
 */
import { authHeaders } from '../lib/owner';

export interface OauthSetup {
  authorize: string;
  client_id: string;
  back: string;
}

/** Where `/bybit-oauth.html` leaves what Bybit sent back, and the channel it says so on. */
export const BACK_KEY = 'tradoor.bybit-oauth';
/** A consent left open longer than this is let go. */
const WAIT_MS = 10 * 60_000;

/** What this server offers for it: null where Connect with Bybit is not set up, or not open to this account. */
export async function oauthSetup(): Promise<OauthSetup | null> {
  const res = await fetch('/api/oauth/bybit', { headers: authHeaders() }).catch(() => null);
  const j = res?.ok ? await res.json().catch(() => null) : null;
  return typeof j?.authorize === 'string' && typeof j?.client_id === 'string' && typeof j?.back === 'string' ? j : null;
}

/** Bybit's consent page for this site. */
export function consentUrl(s: OauthSetup, origin: string, state: string): string {
  const q = new URLSearchParams({ client_id: s.client_id, response_type: 'code', redirect_uri: `${origin}${s.back}`, scope: 'openapi', state });
  return `${s.authorize}?${q}`;
}

/** What Bybit sent back, as `/bybit-oauth.html` left it: its code, or its refusal. */
export type Back = { code: string; state: string } | { error: string; state: string };

/** Bybit's answer from the callback's query. */
export function readBack(search: string): Back | null {
  const q = new URLSearchParams(search);
  const state = q.get('state') ?? '';
  const code = q.get('code');
  if (code) return { code, state };
  const error = q.get('error_description') || q.get('error');
  return error ? { error, state } : null;
}

const randomState = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * Opens Bybit's consent page; resolves with Bybit's code once its owner agrees, or rejects with why not. Call it
 * from the press itself: a window opened later is blocked.
 */
export function consent(s: OauthSetup): Promise<string> {
  const state = randomState();
  localStorage.removeItem(BACK_KEY);
  const win = window.open(consentUrl(s, location.origin, state), 'bybit-oauth', 'popup,width=520,height=780');
  if (!win) return Promise.reject(new Error('This browser blocked the window to Bybit: allow pop-ups for tradoor, then press again'));
  return new Promise((resolve, reject) => {
    const channel = 'BroadcastChannel' in self ? new BroadcastChannel(BACK_KEY) : null;
    const done = () => {
      clearTimeout(timer);
      clearInterval(poll);
      removeEventListener('storage', onStorage);
      removeEventListener('focus', look);
      channel?.close();
      localStorage.removeItem(BACK_KEY);
    };
    const take = (b: Back | null) => {
      if (!b || b.state !== state) return;
      done();
      if ('code' in b) resolve(b.code);
      else reject(new Error(`Bybit: ${b.error}`));
    };
    const parse = (raw: string | null): Back | null => {
      try {
        return raw ? (JSON.parse(raw) as Back) : null;
      } catch {
        return null;
      }
    };
    const look = () => take(parse(localStorage.getItem(BACK_KEY)));
    const onStorage = (e: StorageEvent) => e.key === BACK_KEY && take(parse(e.newValue));
    addEventListener('storage', onStorage);
    // A phone that put this page to sleep hears no event: it looks again as the page comes back.
    addEventListener('focus', look);
    if (channel) channel.onmessage = (e) => take(e.data as Back);
    const poll = setInterval(look, 1000);
    const timer = setTimeout(() => (done(), reject(new Error('Bybit gave no answer: press Connect with Bybit again'))), WAIT_MS);
  });
}
