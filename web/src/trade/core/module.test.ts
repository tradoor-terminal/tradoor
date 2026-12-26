/**
 * The order core in Rust held to the TypeScript it replaces: both are asked the
 * same, on numbers an exchange sends and on those it never should, and every
 * answer has to be the same one, to the last digit and the last word.
 *
 * Longer: `deno test … module.test.ts -- runs=200000 from=7`.
 */
import { assert, assertEquals } from 'jsr:@std/assert@1';
import { decimalsOf } from '../../lib/format.ts';
import type { Guards, MarketInfo, OrderRequest, Position } from '../protocol.ts';
import { midOf, reprice } from '../reprice.ts';
import { decimals, fixed, onStep, px, pxWithin, qty, restOf, type Market } from '../venues/cex.ts';
import { rng } from '../venues/cex.world.ts';
import { guard, isPartial, marketBound, partialSize, spotRefusal, tpslOf, triggerLimit } from '../venues/common.ts';
import { compiled } from './checks.ts';
import { Core } from './module.ts';

const arg = (k: string, or: number) => Number(Deno.args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1) ?? or);
const [RUNS, FROM] = [arg('runs', 4_000), arg('from', 1)];

const opened = (exchange: string) => new Core(compiled(), { exchange, network: 'mainnet' }, () => {}, () => {});
const core = opened('bybit');

/** A question's parts as JSON; what JSON has no number for goes as the core reads it. */
const said = (v: unknown): string =>
  typeof v !== 'number' ? JSON.stringify(v ?? null) : Object.is(v, -0) ? '-0' : Number.isNaN(v) ? '"NaN"' : Math.abs(v) === Infinity ? `${v < 0 ? '-' : ''}1e999` : String(v);

const random = rng(FROM);
const pick = <T,>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
const whole = (to: number) => Math.floor(random() * to);
const STRANGE = [0, -0, NaN, Infinity, -Infinity, 5e-324, 1e21, 1.5e22, -1, 0.5, 1.005, 2 ** 53, 1e-7];
/** A number of any size: raw, short as people and exchanges write them, or an exact half, where the two languages round apart. */
const some = (lo = -9, hi = 6): number => {
  const v = 10 ** (lo + random() * (hi - lo));
  const kind = random();
  if (kind < 0.3) return v;
  if (kind < 0.8) return Number(v.toPrecision(1 + whole(8)));
  if (kind < 0.95) return (2 * whole(4000) + 1) / 2 ** (1 + whole(12));
  return kind < 0.98 ? -v : pick(STRANGE);
};
const STEPS = [1e-13, 1e-10, 6.15e-10, 1e-8, 1e-6, 0.0001, 0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 25, 100, 1000];
const step = () => (random() < 0.9 ? pick(STEPS) : some(-12, 3));
/** A size or a price near a grid: on it as a sum lands on it, just off it, or anywhere. */
const near = (by: number): number => {
  const n = 1 + whole(10 ** (1 + whole(6)));
  return random() < 0.4 ? n * by : random() < 0.5 ? n * by + pick([1e-12, -1e-12, by / 2, by / 3, -by / 2]) : some();
};
const market = (): Market => {
  const [tick, size, lot] = [step(), step(), pick([1, 1, 1, 0.01, 0.1, 10, 1000])];
  return { coin: pick(['BTC', 'SATS', '1000000BABYDOGE', 'BTC-USDC', 'A"\\é']), symbol: '', maxLeverage: 50, band: 0, tick, step: size, lot, pxDecimals: decimals(tick), szDecimals: decimals(size), digits: decimals(size / lot), minQty: pick([0, size, 10 * size]), minUsd: pick([0, 1, 5, 10, 5.5, 100]) };
};
const grid = (m: Market) => [m.tick, m.step, m.pxDecimals, m.szDecimals, m.lot, m.digits, m.minQty, m.minUsd];
const book = () => {
  const bid = random() < 0.05 ? 0 : Math.abs(some(-9, 6));
  return random() < 0.1 ? undefined : { bid, ask: random() < 0.05 ? 0 : bid * (1 + random() * 0.01) };
};
const sides = (b: { bid: number; ask: number } | undefined) => (b ? [b.bid, b.ask] : [null, null]);
const yes = () => random() < 0.5;
/** The next number up, the next down, and a little further. */
const HAIRS = [1 + 2 ** -52, 1 - 2 ** -53, 1 + 1e-9, 1 - 1e-9, 1 + 1e-7, 1 - 1e-7];

/** Each question: what goes to the core, and what the TypeScript answers. */
const QUESTIONS: Record<string, () => [unknown[], unknown]> = {
  fixed: () => ((v, d) => [[v, d], fixed(v, d)] as [unknown[], unknown])(some(-22, 22), whole(26) - 2),
  roundTo: () => ((v, d) => [[v, d], Number(v.toFixed(d))] as [unknown[], unknown])(some(-22, 22), whole(21)),
  print: () => ((v) => [[v], String(v)] as [unknown[], unknown])(some(-30, 30)),
  decimalsOf: () => ((v) => [[v], decimalsOf(v)] as [unknown[], unknown])(some(-15, 15)),
  decimals: () => ((v) => [[v], decimals(v)] as [unknown[], unknown])(step()),
  grouped: () => ((v) => [[v], v.toLocaleString('en-US')] as [unknown[], unknown])(Math.abs(some(-4, 12))),
  round: () => ((v) => [[v], Math.round(v)] as [unknown[], unknown])(some(-3, 15)),
  onStep: () => ((m) => ((v) => [[v, ...grid(m)], onStep(m, v)] as [unknown[], unknown])(near(m.step)))(market()),
  qty: () => ((m) => ((v) => [[v, ...grid(m)], qty(m, v)] as [unknown[], unknown])(near(m.step)))(market()),
  px: () => ((m) => ((v) => [[v, ...grid(m)], px(m, v)] as [unknown[], unknown])(near(m.tick)))(market()),
  pxWithin: () => ((m, buy) => ((v) => [[v, buy, ...grid(m)], pxWithin(m, v, buy)] as [unknown[], unknown])(near(m.tick)))(market(), yes()),
  restOf: () => {
    const m = market();
    const all = near(m.step);
    const [left, filled, price] = [pick([all, all * random()]), pick([0, NaN, all * random(), all]), some()];
    return [[all, left, filled, price, ...grid(m)], restOf(m, { origSize: all, size: left } as Parameters<typeof restOf>[1], filled, price)];
  },
  guard: () => {
    const [m, b, buy, reduce] = [market(), book(), yes(), yes()];
    const band = pick([0, 0.05, 0.05, 0.0025, 0.123, random()]);
    // Mostly at the limits themselves and a hair to either side, where one digit decides.
    const edge = b && (buy ? b.ask * (1 + band) : b.bid * (1 - band));
    const price = edge && random() < 0.8 ? edge * pick([1, ...HAIRS, 0.9 + random() * 0.2]) : some();
    const max = pick([0, 25_000, 1234.5678, 1e6, some(0, 7)]);
    const size = random() < 0.8 ? (pick([max, m.minUsd, m.minUsd * 2, some(0, 7)]) / price) * pick([1, 1, ...HAIRS]) : some();
    const g: Guards = { maxUsd: max, band, slippage: 0.01 };
    return [[m.coin, m.szDecimals, m.minUsd, ...sides(b), buy, size, price, g.maxUsd, g.band, reduce], guard(m as MarketInfo, b, buy, size, price, g, reduce)];
  },
  spotRefusal: () => {
    const [kind, tp, sl, reduceOnly] = [pick(['market', 'limit', 'stop', 'stopLimit'] as const), pick([0, NaN, 5]), pick([0, NaN, 5]), yes()];
    return [[kind, tp, sl, reduceOnly], spotRefusal({ kind, tp, sl, reduceOnly } as OrderRequest)];
  },
  marketBound: () => ((buy, slippage, best) => [[buy, slippage, best], marketBound({ buy, guards: { slippage } } as OrderRequest, best)] as [unknown[], unknown])(yes(), pick([0.01, 0, 1, 0.0123, NaN, random() * 0.1]), some()),
  tpslOf: () => ((buy, b) => ((at) => [[buy, at, ...sides(b)], tpslOf(buy, at, b)] as [unknown[], unknown])(b && yes() ? ((b.bid + b.ask) / 2) * pick([1, ...HAIRS]) : some()))(yes(), book()),
  triggerLimit: () => ((buy, v) => [[buy, v], triggerLimit(buy, v)] as [unknown[], unknown])(yes(), some()),
  partialSize: () => {
    const m = market();
    const [held, share] = [near(m.step) * pick([1, -1]), pick([0.25, 0.5, 1, random()])];
    const taken = pick([0, Math.abs(held) * random(), Math.abs(held) * 2]);
    return [[held, share, taken, ...grid(m)], partialSize(held, share, taken, (x) => onStep(m, x))];
  },
  isPartial: () => ((held, all) => ((size) => [[size, all, held], isPartial({ size, positionTpsl: all }, held)] as [unknown[], unknown])(Math.abs(held) * 0.999 * pick([1, ...HAIRS, random() * 1.1])))(some(), yes()),
  midOf: () => ((b) => [[...sides(b)], midOf(b)] as [unknown[], unknown])(book()),
  reprice: () => {
    const [size, entry, margin, pnl, roe, at] = [some(), some(), pick([0, some()]), some(), random(), some()];
    const price = random() < 0.3 ? entry + pnl / size : at;
    const p = reprice({ size, entry, margin, pnl, roe } as Position, price);
    return [[size, entry, margin, pnl, roe, price], p && [p.pnl, p.roe, p.value].map(String).join(' ')];
  },
};

Deno.test('the module imports nothing', () => {
  const shipped = new WebAssembly.Module(Deno.readFileSync(new URL('../../wasm/order/order.wasm', import.meta.url)));
  for (const m of [shipped, compiled()]) assertEquals(WebAssembly.Module.imports(m), []);
  // The tests' ways into it stay in the tests' build.
  const has = (m: WebAssembly.Module) => WebAssembly.Module.exports(m).some((x) => x.name === 'or_check');
  assertEquals([has(shipped), has(compiled())], [false, true]);
  let no = '';
  try {
    opened('nowhere');
  } catch (e) {
    no = (e as Error).message;
  }
  assertEquals(no, 'The order core does not know nowhere');
});

for (const [name, make] of Object.entries(QUESTIONS)) {
  Deno.test(`${name}: the core answers as the TypeScript does`, () => {
    const wrong: string[] = [];
    for (let done = 0; done < RUNS; done += 1_000) {
      const asked = Array.from({ length: Math.min(1_000, RUNS - done) }, make);
      const reply = core.check(`[${asked.map(([q]) => `[${[name, ...q].map(said).join(',')}]`).join(',')}]`);
      const answers = JSON.parse(reply ?? 'null') as unknown[];
      asked.forEach(([q, right], i) => {
        // What JSON has no number for comes back as its word.
        const want = typeof right === 'number' && !Number.isFinite(right) ? String(right) : right;
        if (!Object.is(answers[i], want)) wrong.push(`${name}(${q.map(said).join(', ')}): ${said(want)}, the core ${said(answers[i])}`);
      });
    }
    assertEquals(wrong.slice(0, 5), [], `${wrong.length} of ${RUNS} differ`);
  });
}

/** A message as an exchange might send it, spaces, signs and escapes and all. */
function message(deep = 0): string {
  const gap = () => pick(['', '', '', ' ', '\n\t', '\r ']);
  const word = () => pick(['"px"', '"a\\"b"', '"\\u00e9\\ud83d\\ude00"', '"é😀"', '""', '"\\\\\\/\\b\\f\\n\\r\\t"', '"0.10"', '"__x"', '"12"']);
  const leaf = () => pick([word, word, () => pick(['null', 'true', 'false', '0', '-0', '1e5', '1.50E-3', '1234567890123456789', '-12.5e+2']), () => said(some()).replaceAll('"', '')])();
  if (deep > 4 || random() < 0.4) return gap() + leaf() + gap();
  const parts = Array.from({ length: whole(5) }, () => (deep % 2 ? message(deep + 1) : `${gap()}${word()}${gap()}:${message(deep + 1)}`));
  return `${gap()}${deep % 2 ? '[' : '{'}${parts.join(',') || gap()}${deep % 2 ? ']' : '}'}${gap()}`;
}
/** The same with a character lost, doubled or changed: half a message, a gateway's own words. */
function damaged(text: string): string {
  const [i, c] = [whole(text.length + 1), pick([...'{}[]",:\\0-+.eEu tn\u0000'])];
  return pick([() => text.slice(0, i), () => text.slice(0, i) + text.slice(i + 1), () => text.slice(0, i) + c + text.slice(i), () => text.slice(0, i) + c + text.slice(i + 1)])();
}

Deno.test('messages: the core reads what JSON.parse reads, and refuses what it refuses', () => {
  const wrong: string[] = [];
  let [read, refused] = [0, 0];
  for (let done = 0; done < RUNS; done += 1_000) {
    const texts = Array.from({ length: 1_000 }, () => (yes() ? message() : damaged(message()))).filter((t) => t.isWellFormed());
    const answers = JSON.parse(core.check(JSON.stringify(texts.map((t) => ['json', t])))!) as (string | null)[];
    texts.forEach((t, i) => {
      let right: unknown;
      try {
        right = JSON.stringify(JSON.parse(t));
        read++;
      } catch {
        right = null;
        refused++;
      }
      // Half of an emoji's two is no text to Rust, which puts a mark in its place.
      if (typeof right === 'string' && /\\ud[89a-f]/.test(right)) return;
      const got = answers[i] === null ? null : JSON.stringify(JSON.parse(answers[i]!));
      if (got !== right) wrong.push(`${JSON.stringify(t)}: ${right}, the core ${got}`);
    });
  }
  assertEquals(wrong.slice(0, 5), [], `${wrong.length} of ${RUNS} differ`);
  assert(read > RUNS / 4 && refused > RUNS / 10, `${read} read, ${refused} refused`);
});

Deno.test('numbers sent as words are read as Number reads them', () => {
  const words = Array.from({ length: RUNS }, () => String(some(-12, 12))).filter((w) => !/N|Inf/.test(w));
  const answers = JSON.parse(core.check(JSON.stringify(words.map((w) => ['number', w])))!) as number[];
  // An endless amount is none to trade on: refused here, where Number takes the word.
  assertEquals(core.check('[["number","Infinity"],["number","-Infinity"],["number","nan"],["number","inf"]]'), '["NaN","NaN","NaN","NaN"]');
  assertEquals(words.flatMap((w, i) => (Object.is(answers[i], Number(w)) ? [] : [[w, answers[i]]])).slice(0, 5), []);
});

Deno.test('a list the core cannot read is refused, and the next one answered', () => {
  for (const bad of ['', '[', '[["nothing"]]', '{"a":1', '[[]]']) assertEquals(core.check(bad), null, bad);
  assertEquals(core.check('[["px",100.15,0.1,1,1,0,1,0,0,0]]'), '["100.2"]');
});

Deno.test('a message that the memory has to grow for goes in whole, short or long, and its answer comes out whole', () => {
  for (const each of ['a', 'é', '€', '\u{1f989}']) {
    // One of its own for each: what the last one made room for would be there.
    const core = opened('bybit');
    for (let n = 1_000; n < 6_000_000; n = Math.ceil(n * 1.7)) {
      const text = JSON.stringify(each.repeat(n / each.length));
      assertEquals(JSON.parse(core.check(JSON.stringify([['json', text]]))!)[0] === text, true, `${each} × ${n}`);
    }
  }
});
