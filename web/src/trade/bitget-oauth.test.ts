/** Connect with Bitget in the trade worker: the wait at tradoor's server, and a key bound to it that never goes straight to Bitget. */
import { assertEquals } from 'jsr:@std/assert';
import type { AccountRef } from './protocol.ts';
import { bitgetOauth } from './venues/bitget.ts';

const KEY = { api_key: 'bg_1', api_secret: 's', passphrase: 'p' };

/** The server's answers for the key in turn, and a Bitget that takes the login; what was opened, asked and kept. */
async function run(answers: (() => Response)[]) {
  const opened: string[] = [];
  const asked: string[] = [];
  const kept: { ref: Omit<AccountRef, 'id' | 'created'>; secret: string }[] = [];
  const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, location: Object.getOwnPropertyDescriptor(globalThis, 'location') };
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    asked.push(`${url} ${init?.body ?? ''}`.trim());
    return Promise.resolve().then(() => (url === '/api/oauth/bitget/key' ? answers.shift()!() : Response.json({ ticket: 't1' })));
  }) as typeof fetch;
  globalThis.WebSocket = class {
    onopen?: () => void;
    onmessage?: (e: { data: string }) => void;
    constructor(url: string) {
      opened.push(url);
      setTimeout(() => this.onopen?.());
    }
    send(raw: string) {
      const m = JSON.parse(raw);
      setTimeout(() => this.onmessage?.({ data: JSON.stringify(m.op === 'login' ? { event: 'login', code: '0' } : { arg: { topic: 'account' }, data: [{}] }) }));
    }
    close() {}
  } as unknown as typeof WebSocket;
  Object.defineProperty(globalThis, 'location', { value: { origin: 'https://tradoor.test' }, configurable: true });
  try {
    const no = await bitgetOauth('Mine', 'abc', (ref, secret) => (kept.push({ ref, secret: new TextDecoder().decode(secret) }), Promise.resolve(null)), () => ({}));
    return { no, opened, asked, kept };
  } finally {
    globalThis.fetch = real.fetch;
    globalThis.WebSocket = real.WebSocket;
    if (real.location) Object.defineProperty(globalThis, 'location', real.location);
  }
}

Deno.test("the key is waited for, tried through tradoor's server alone, and kept as bound to it", async () => {
  const { no, opened, asked, kept } = await run([() => Response.json({ waiting: true }, { status: 202 }), () => Response.json(KEY)]);
  assertEquals(no, null);
  assertEquals(asked, ['/api/oauth/bitget/key {"serial":"abc"}', '/api/oauth/bitget/key {"serial":"abc"}', '/api/trade/bitget/ticket']);
  assertEquals(opened, ['wss://tradoor.test/api/relay/ws/trade/bitget?ticket=t1'], 'never straight to Bitget');
  assertEquals(kept, [{ ref: { venue: 'bitget', network: 'mainnet', owner: 'bg_1', label: 'Mine', mode: 'trade', agent: 'bg_1', validUntil: 0, bound: true }, secret: '{"k":"bg_1","s":"s","p":"p"}' }]);
});

Deno.test('a line lost while it waits is asked again', async () => {
  const { no, kept } = await run([() => { throw new Error('asleep'); }, () => Response.json(KEY)].map((f) => f as () => Response));
  assertEquals([no, kept.length], [null, 1]);
});

Deno.test("a try that ended says why in the server's words, and keeps nothing", async () => {
  const { no, kept } = await run([() => Response.json({ error: 'Bitget did not connect the account' }, { status: 409 })]);
  assertEquals([no, kept.length], ['Bitget did not connect the account', 0]);
});
