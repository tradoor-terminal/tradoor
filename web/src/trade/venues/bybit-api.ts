/** Where Bybit is, and how it knows a request for an account's: what its two ways in (`bybit.ts`, `../core/bybit.ts`) share. */
import type { Network } from '../protocol';
import { hmac256hex, type Creds } from './rest';

export const HOSTS: Record<Network, { rest: string; ws: string }> = {
  mainnet: { rest: 'https://api.bybit.com', ws: 'wss://stream.bybit.com' },
  testnet: { rest: 'https://api-testnet.bybit.com', ws: 'wss://stream-testnet.bybit.com' },
};

/** Bybit's signature: the time, the key, how long it holds, then the query or the body as sent. */
export async function signedHeaders(c: Creds, at: number, payload: string): Promise<Record<string, string>> {
  return { 'X-BAPI-API-KEY': c.k, 'X-BAPI-TIMESTAMP': String(at), 'X-BAPI-RECV-WINDOW': '5000', 'X-BAPI-SIGN': await hmac256hex(c.s, `${at}${c.k}5000${payload}`) };
}
/** Its sockets' login. */
export const login = async (c: Creds, now: number) => ({ op: 'auth', args: [c.k, now + 10_000, await hmac256hex(c.s, `GET/realtime${now + 10_000}`)] });

/** Bybit closes a socket that says nothing for a while: asked every 15 s. */
export const ping = { every: 15_000, text: '{"op":"ping"}', pong: (_: string, m: any) => m?.op === 'pong' || m?.ret_msg === 'pong' };
