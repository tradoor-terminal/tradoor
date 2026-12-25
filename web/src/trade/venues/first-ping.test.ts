/// <reference lib="deno.ns" />
/** Bitget and Gate, whose hubs hold a socket of their own: the answer to the first ping after it opens is not the line's time (`reach.test.ts` has the others'). */
import './alone.ts';
import { assertEquals } from 'jsr:@std/assert';
import type { FromWorker } from '../protocol.ts';
import { BitgetHub } from './bitget.ts';
import type { Env } from './common.ts';
import { GateHub } from './gate.ts';

let last: Sock;
class Sock {
  static OPEN = 1;
  readyState = 1;
  pings = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  private others: ((e: { data: string }) => void)[] = [];
  constructor() {
    last = this;
    setTimeout(() => this.onopen?.(), 0);
  }
  send(m: string) {
    if (m.includes('ping')) this.pings++;
  }
  close() {
    this.readyState = 3;
  }
  addEventListener(kind: string, run: (e: { data: string }) => void) {
    if (kind === 'message') this.others.push(run);
  }
  say(data: string) {
    for (const run of this.others) run({ data });
    this.onmessage?.({ data });
  }
}

for (const [name, Hub, pong] of [['bitget', BitgetHub, 'pong'], ['gate', GateHub, '{"channel":"futures.pong"}']] as const) {
  Deno.test({
    name: `${name}: the first ping of a line is not shown, the next is`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn: async () => {
      const real = globalThis.WebSocket;
      const said: FromWorker[] = [];
      Object.assign(globalThis, { WebSocket: Sock });
      try {
        const hub = new Hub('mainnet', { say: (m: FromWorker) => said.push(m), auth: () => ({}) } as unknown as Env);
        void (hub as unknown as { connect(): unknown }).connect();
        await new Promise((r) => setTimeout(r, 30));
        const seen = () => [last.pings, said.filter((m) => m.t === 'rtt').length];
        assertEquals(seen(), [1, 0]);
        last.say(pong);
        assertEquals(seen(), [2, 0]);
        last.say(pong);
        assertEquals(seen(), [2, 1]);
        last.close();
      } finally {
        globalThis.WebSocket = real;
      }
    },
  });
}
