/**
 * The algorithms on the five exchanges of `cex.ts`, on Bitget and on Gate, under a price that moves
 * and a line that fails: whatever is lost on the way, one never fills more
 * than it was asked for, leaves no order behind, and says what it filled.
 *
 * Longer: `deno test … cex.algos.test.ts -- runs=60 only=okx kind=bad`.
 */
import './alone.ts';
import { Runner } from '../algos.ts';
import { DEFAULT_GUARDS, type AlgoSpec, type AlgoState } from '../protocol.ts';
import { NAMES } from './cex.harness.ts';
import { CALM, IN_USDC, open, OWN, ROUGH, type Any } from './cex.trip.ts';
import { q8, r1, rng, type Nature } from './cex.world.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const arg = (k: string) => Deno.args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
const RUNS = Number(arg('runs') ?? 3);
const FROM = Number(arg('from') ?? 1);
const EACH = Number(arg('each') ?? 4);

async function run(name: Any, seed: number, nature: Nature): Promise<string[]> {
  const t = await open(name, seed, nature);
  const { c, hub, x, net, clock, problems, notes, price } = t;
  const random = rng(seed ^ 0xa190);
  const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!;
  const rough = nature.lose > 0;
  const chance = Math.random;
  Math.random = rng(seed ^ 0xbeef);
  let algos: AlgoState[] = [];
  const runner = new Runner({ conn: () => c, books: () => hub.books, market: (_: string, coin: string) => hub.markets.get(coin) ?? hub.byCoin.get(coin), want: () => {}, candles: async () => [] }, (m) => m.t === 'algos' && (algos = m.algos));
  try {
    for (let n = 0; n < EACH; n++) {
      const spot = random() < 0.3 && name !== 'bitunix';
      const buy = spot ? random() < 0.5 : random() < 0.5;
      const coin = spot ? 'BTC/USDT' : t.coin;
      const size = q8(0.02 + Math.floor(random() * 30) / 1000);
      const base = { account: c.ref.id, coin, buy, size, reduceOnly: false };
      const kind = pick(['chase', 'twap', 'twap', 'swarm', 'scale'] as const);
      const spec: AlgoSpec =
        kind === 'chase'
          ? { ...base, kind, aggressive: random() < 0.5, offset: Math.floor(random() * 3), stalk: random() < 0.2 ? { mode: pick(['maintain', 'trail'] as const), distance: 0.001 } : null, chaseTo: random() < 0.3 ? 0.004 : 0, minutes: random() < 0.7 ? 1 + random() * 3 : 0, onEnd: pick(['cancel', 'market'] as const) }
          : kind === 'twap'
            ? { ...base, kind, minutes: 0.5 + random() * 3, lots: 2 + Math.floor(random() * 6), jitter: random() * 0.5, irregular: random() * 0.5, bounds: null, slice: pick(['market', 'chase'] as const), timeout: 0.3 + random() * 0.6, onTimeout: pick(['market', 'next'] as const) }
            : kind === 'swarm'
              ? { ...base, kind, lots: 2 + Math.floor(random() * 6), irregular: random() * 0.5 }
              : { ...base, kind, from: r1(x.mark * (buy ? 0.999 : 1.001)), to: r1(x.mark * (buy ? 0.99 : 1.01)), count: 2 + Math.floor(random() * 6), priceSkew: 0, sizeSkew: random() - 0.5, postOnly: random() < 0.5 };
      const before = new Set(x.all.map((o) => o.id));
      const since = (clock.now - 1_766_534_400_000) / 1000;
      notes.length = 0;
      const no = runner.start(spec, { ...DEFAULT_GUARDS, maxUsd: 0 });
      if (no) {
        if (!/free on spot/.test(no)) problems.push(`${name} seed ${seed} ${kind}: not started: ${no}`);
        continue;
      }
      const state = () => algos.at(-1)!;
      await clock.advance(200);
      const id = state().id;
      const quits = random() < 0.15 ? clock.now + random() * 60_000 : 0;
      for (let i = 0; i < 1200 && /running|paused/.test(state().status); i++) {
        await clock.advance(rough ? 250 + random() * 700 : 500);
        if (random() < 0.6) price(r1(x.mark * (1 + (random() - 0.5) * 0.0012)));
        if (rough && random() < 0.02) (net.downUntil = clock.now + (random() < 0.5 ? random() * 15_000 : 0)), net.drop(pick(['user', 'orders', null, name === 'okx' ? 'algos' : 'spot']));
        if (rough && random() < 0.01) net.sleep();
        if (nature.block && random() < nature.block) net.block(random() * 90_000);
        if (quits && clock.now > quits && /running|paused/.test(state().status)) await t.until(runner.stop(id));
      }
      const end = state();
      // One with no time of its own goes on for as long as the price runs from it.
      const [how, why] = [end.status, end.detail];
      if (/running|paused/.test(how)) await t.until(runner.stop(id));
      await clock.advance(rough ? 60_000 : 5_000);
      for (let i = 0; i < 8 && c.unreadUntil; i++) await clock.advance(20_000);
      const mine = x.all.filter((o) => !before.has(o.id));
      const filled = q8(mine.reduce((sum, o) => sum + o.filled, 0));
      const left = mine.filter((o) => o.state === 'open');
      const what = `${name} seed ${seed} ${kind} ${buy ? 'buy' : 'sell'} ${size}${spot ? ' spot' : ''} ${JSON.stringify({ ...spec, account: undefined, coin: undefined, buy: undefined, size: undefined, kind: undefined, reduceOnly: undefined })}: ${how} "${why}"`;
      const tell = (s: string) => problems.push(`${what}: ${s}\n    ${x.log.filter((l) => parseFloat(l) >= since).slice(-Number(arg('log') ?? 24)).join(' | ')}`);
      const off = 1e-7;
      if (filled > size + off) tell(`filled ${filled} of ${size}`);
      if (kind !== 'scale' && left.length) tell(`${left.length} orders left open`);
      if (kind !== 'scale' && Math.abs(state().filled - filled) > off) tell(`says ${q8(state().filled)}, the exchange filled ${filled}`);
      if (end.status === 'done' && kind === 'scale' && Math.abs(mine.reduce((sum, o) => sum + o.first, 0) - size) > off) tell(`its orders come to ${q8(mine.reduce((sum, o) => sum + o.first, 0))}`);
      const kept = await t.until(c.flatten(null, { ...DEFAULT_GUARDS, maxUsd: 0 }));
      await clock.advance(rough ? 30_000 : 3_000);
      if (!rough && kept === null && !notes.length && (x.pos.long.size || x.pos.short.size)) tell(`the kill switch left ${x.pos.long.size}/${x.pos.short.size}, nothing said`);
    }
    const round = nature.block ? await t.home() : [];
    if (round.length) problems.push(`${name} seed ${seed}: still on the relay: ${round.join(', ')}`);
  } catch (e) {
    problems.push(`${name} seed ${seed}: ${(e as Error).stack}`);
  } finally {
    Math.random = chance;
    t.close();
  }
  return problems;
}

const KINDS: [string, Partial<Nature>][] = [
  ['a good line', {}],
  ['a bad line', ROUGH],
  ['a network that blocks it at times', { ...ROUGH, block: 0.03 }],
];
for (const name of [...NAMES, 'bitget', 'gate'] as Any[]) {
  if (arg('only') && arg('only') !== name) continue;
  for (const [what, nature] of KINDS) {
    // Gate's lines have no way round.
    if ((arg('kind') && !what.includes(arg('kind')!)) || (name === 'gate' && nature.block)) continue;
    test(`${name} algos, ${what}: no more than asked, nothing left behind, and it says what it filled`, async () => {
      const all: string[] = [];
      for (let i = 0; i < RUNS; i++) all.push(...(await run(name, (FROM + i) * 6151, { ...CALM, ...OWN[name], ...nature, hedge: (FROM + i) % 2 === 0, usdc: IN_USDC.includes(name) && (FROM + i) % 3 === 0 })));
      if (all.length) throw new Error(`${all.length} problems:\n${all.slice(0, Number(arg('show') ?? 12)).join('\n')}`);
    });
  }
}
