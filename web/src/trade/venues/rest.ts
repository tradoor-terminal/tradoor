/**
 * What the API-key venues share: the signatures they ask for (WebCrypto,
 * no wasm) and tradoor's relay to their private REST APIs, where they refuse
 * browsers (Bitget, Gate, BingX, Bitunix) or a network blocks them (the others, `reach.ts`).
 * A request is signed here, in the worker, and only carried by the
 * server (`/api/trade/{exchange}`, bins/server/src/trade_relay.rs), which adds
 * tradoor's partner code and never sees a secret.
 */
import type { Env } from './common';

const enc = new TextEncoder();

const hex = (b: ArrayBuffer): string => {
  let s = '';
  for (const x of new Uint8Array(b)) s += x.toString(16).padStart(2, '0');
  return s;
};

const hmac = async (hash: 'SHA-256' | 'SHA-512', secret: string, text: string): Promise<ArrayBuffer> => crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash }, false, ['sign']), enc.encode(text));

/** HMAC-SHA256 in base64: Bitget's. */
export async function hmac256b64(secret: string, text: string): Promise<string> {
  let s = '';
  for (const b of new Uint8Array(await hmac('SHA-256', secret, text))) s += String.fromCharCode(b);
  return btoa(s);
}

/** HMAC-SHA256 in hex: Binance's, Bybit's and BingX's. */
export const hmac256hex = async (secret: string, text: string): Promise<string> => hex(await hmac('SHA-256', secret, text));

/** An Ed25519 signature in base64, by a private key in PEM: Binance's, for a key made by its owner. The PEM may have lost its line breaks in a paste. */
export async function ed25519b64(pem: string, text: string): Promise<string> {
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')), (ch) => ch.charCodeAt(0));
  try {
    const key = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.sign('Ed25519', key, enc.encode(text)))));
  } finally {
    der.fill(0);
  }
}

/** A new Ed25519 pair, both halves in PEM: `shared` to give the exchange, `secret` to sign with. */
export async function keyPair(): Promise<{ shared: string; secret: string }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const pem = (what: string, der: ArrayBuffer) => `-----BEGIN ${what} KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(der)))}\n-----END ${what} KEY-----`;
  return { shared: pem('PUBLIC', await crypto.subtle.exportKey('spki', pair.publicKey)), secret: pem('PRIVATE', await crypto.subtle.exportKey('pkcs8', pair.privateKey)) };
}

/** HMAC-SHA512 in hex: Gate's. */
export const hmac512hex = async (secret: string, text: string): Promise<string> => hex(await hmac('SHA-512', secret, text));

/** SHA-512 in hex: Gate signs its body's. */
export const sha512hex = async (text: string): Promise<string> => hex(await crypto.subtle.digest('SHA-512', enc.encode(text)));

/** SHA-256 in hex: Bitunix signs with two of them, one in the other. */
export const sha256hex = async (text: string): Promise<string> => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));

/** Query parameters sorted and joined, unencoded, as Bitget and Gate sign them; empty values left out. */
export function queryOf(params: Record<string, string | number | undefined>): string {
  return Object.entries(params)
    .flatMap(([k, v]) => (v === undefined || v === '' ? [] : [[k, String(v)] as [string, string]]))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/** A key as it is kept: the API key, its secret, and OKX's passphrase, one JSON. */
export interface Creds {
  k: string;
  s: string;
  p?: string;
}

/** An account's key for one use: read, parsed, and its bytes wiped. */
export async function credsOf(env: Env, account: string, quiet = false): Promise<Creds> {
  let raw: Uint8Array | null;
  try {
    raw = await env.secret(account, quiet);
  } catch {
    throw new Error('The keys are locked: unlock them to trade');
  }
  if (!raw) throw new Error('This account has no API key');
  try {
    return JSON.parse(new TextDecoder().decode(raw)) as Creds;
  } finally {
    raw.fill(0);
  }
}

/** An answer left as it came, for the order core to read. tradoor's own refusal, `{error}` alone, is read; what is no JSON is none. */
export function asItCame(text: string): any {
  if (/^\s*\{\s*"error"/.test(text)) return JSON.parse(text);
  if (!/^\s*[[{]/.test(text)) throw new SyntaxError('no JSON');
  return text;
}

/** JSON whose whole numbers past what a number holds come as text, digit for digit: Binance's order ids are some of them, and all of BingX's. */
export function exactly(text: string): any {
  try {
    return JSON.parse(text.replace(/([:[,]\s*)(\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
  } catch {
    // Such a number inside a sentence, in quotes already: the text as it came.
    return JSON.parse(text);
  }
}

export interface Carried {
  /** The exchange's own answer, parsed; null when tradoor refused it or it never came. */
  json: any;
  status: number;
  /** tradoor's refusal, or no way to the server, in words. */
  refused: string | null;
}

/** tradoor's server gives the exchange ten seconds; past these, no answer comes at all. */
const CARRY_MS = 15_000;

/** One request to an exchange's private REST API, through tradoor's server. `read`: how its answer is parsed. */
export async function carry(env: Env, exchange: string, demo: boolean, req: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; query?: string; body?: string; headers?: Record<string, string> }, read: (text: string) => any = JSON.parse): Promise<Carried> {
  const abort = new AbortController();
  let late = false;
  const timer = setTimeout(() => ((late = true), abort.abort()), CARRY_MS);
  let res: Response;
  let text: string | null;
  try {
    res = await fetch(`/api/trade/${exchange}`, { method: 'POST', headers: { ...env.auth(), 'content-type': 'application/json' }, body: JSON.stringify({ query: '', body: '', headers: {}, ...req, demo }), signal: abort.signal });
    text = await res.text().catch((e) => (late ? Promise.reject(e) : null));
  } catch {
    return { json: null, status: 0, refused: late ? `tradoor's server did not answer in 15 s${req.method === 'GET' ? '' : ': check the order before sending it again'}` : "tradoor's server could not be reached" };
  } finally {
    clearTimeout(timer);
  }
  let json: any = null;
  try {
    json = text === null ? null : read(text);
  } catch {
    // Not JSON: said below, by its status.
  }
  // tradoor's own refusals are `{error}` alone; the exchanges' answers never are.
  if (json && typeof json.error === 'string' && Object.keys(json).length === 1) return { json: null, status: res.status, refused: json.error };
  if (json === null) return { json: null, status: res.status, refused: `${exchange} answered ${res.status}` };
  return { json, status: res.status, refused: null };
}
