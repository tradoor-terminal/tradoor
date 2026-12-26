/**
 * The order core (crates/order-wasm): what an order is held to and how its
 * size and price are written, in a module that imports nothing. No key is
 * ever handed to it.
 */
interface Exports {
  memory: WebAssembly.Memory;
  or_alloc(len: number): number;
  or_free(ptr: number, len: number): void;
  or_out(): number;
  or_check(req: number, len: number): number;
}

export interface OrderCore {
  /** Answers to a list of questions, JSON both ways (crates/order/src/check.rs); null for a list it cannot read. */
  check(questions: string): string | null;
}

/** The module, from its bytes or its address. */
export async function loadOrderCore(source: BufferSource | string | URL): Promise<OrderCore> {
  const instance =
    typeof source === 'string' || source instanceof URL
      ? (await WebAssembly.instantiateStreaming(fetch(source), {}).catch(async () => WebAssembly.instantiate(await (await fetch(source)).arrayBuffer(), {}))).instance
      : (await WebAssembly.instantiate(source, {})).instance;
  const x = instance.exports as unknown as Exports;
  const [enc, dec] = [new TextEncoder(), new TextDecoder()];
  return {
    check(questions) {
      const req = enc.encode(questions);
      const at = x.or_alloc(req.length);
      try {
        new Uint8Array(x.memory.buffer).set(req, at);
        const n = x.or_check(at, req.length);
        // Read after the call: the memory may have grown, and its old view gone.
        return n ? dec.decode(new Uint8Array(x.memory.buffer, x.or_out(), n)) : null;
      } finally {
        x.or_free(at, req.length);
      }
    },
  };
}
