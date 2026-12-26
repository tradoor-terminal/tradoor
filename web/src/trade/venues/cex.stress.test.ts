/**
 * The five exchanges of `cex.ts` under what a trader and a bad line can do to
 * them: random orders, exits, moves and closes on a pretend exchange
 * (`cex.world.ts`), and after each, what tradoor shows is what the exchange
 * holds, nothing was sent twice, and nothing went without a word.
 *
 * Longer: `deno test … cex.stress.test.ts -- runs=60 steps=80 only=okx`.
 */
import './alone.ts';
import { DEFAULT_GUARDS } from '../protocol.ts';
import { NAMES, type Name } from './cex.harness.ts';
import { OWN as ON_CORE, run as onCore } from '../core/checks.ts';
import { DIALECTS } from './cex.dialects.ts';
import { CALM, IN_USDC, open, OWN, ROUGH, type Trip } from './cex.trip.ts';
import { Exchange, isWhole, q8, r1, rng, SIDES, type Nature, type Side } from './cex.world.ts';

const test = (name: string, fn: () => Promise<void> | void) => Deno.test({ name, fn, sanitizeOps: false, sanitizeResources: false });
const arg = (k: string) => Deno.args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
const RUNS = Number(arg('runs') ?? 3);
const STEPS = Number(arg('steps') ?? 50);
const FROM = Number(arg('from') ?? 1);

const near = (v: number) => (v > 100 ? Math.round(v) : q8(v));
const pair = (a: string[], b: string[]): string | null => (a.sort().join() === b.sort().join() ? null : `shown ${a.join(', ') || '-'}; held ${b.join(', ') || '-'}`);

/** What tradoor shows against what the exchange holds. */
function mirror({ c, x, coin }: Trip): string[] {
  // BingX and OKX do not say which way an entry's trigger waits: with the price past it on the way there, that is anyone's guess.
  const entry = (kind: string) => (/bingx|okx/.test(c.ref.venue) && x.nature.lose ? '' : kind);
  const out: string[] = [];
  const say = (what: string, a: string[], b: string[]) => {
    const no = pair(a, b);
    if (no) out.push(`${what}: ${no}`);
  };
  const st = c.state;
  say('positions', st.positions.map((p: any) => `${p.size > 0 ? 'long' : 'short'} ${q8(Math.abs(p.size))}`), SIDES.filter((k) => x.pos[k].size > 0).map((k) => `${k} ${x.pos[k].size}`));
  say(
    'orders',
    st.orders.filter((o: any) => o.trigger === null).map((o: any) => `${o.coin} ${o.buy ? 'buy' : 'sell'} ${o.size} @${o.price}${o.reduceOnly ? ' ro' : ''}`),
    [...x.orders.values()].map((o) => `${o.spot ? 'BTC/USDT' : coin} ${o.buy ? 'buy' : 'sell'} ${q8(o.size - o.filled)} @${o.price}${o.reduce ? ' ro' : ''}`),
  );
  say(
    'stops',
    st.orders.filter((o: any) => o.trigger !== null).map((o: any) => `${o.reduceOnly ? '' : 'entry '}${o.buy ? 'buy' : 'sell'} ${((k) => (o.reduceOnly ? k : entry(k)))(/take/i.test(o.kind) ? 'tp' : 'sl')} ${o.trigger}${o.price ? ` @${o.price}` : ''} ${o.positionTpsl ? 'whole' : o.size}`),
    [...x.algos.values()].flatMap((a) => (['tp', 'sl'] as const).flatMap((k) => (a[k] ? [`${a.reduce ? '' : 'entry '}${a.buy ? 'buy' : 'sell'} ${a.reduce ? k : entry(k)} ${a[k]!.trigger}${a[k]!.price ? ` @${a[k]!.price}` : ''} ${a[k]!.size || 'whole'}`] : []))),
  );
  say('fills', st.fills.map((f: any) => `${f.coin} ${f.buy ? 'buy' : 'sell'} ${f.size} @${f.price}`), x.fills.map((f) => `${f.order.spot ? 'BTC/USDT' : coin} ${f.order.buy ? 'buy' : 'sell'} ${f.qty} @${f.price}`));
  if (st.holdings && x.owned) {
    const free = x.free();
    say('spot', st.holdings.map((h: any) => `${h.asset} ${near(h.amount)} (${near(h.available)})`), (['BTC', 'USDT'] as const).map((a) => `${a} ${near(x.owned[a])} (${near(free[a])})`));
  }
  return out;
}

/** A side's whole-position TP and SL as the exchange holds them. */
const fullOf = (x: Exchange, side: Side) => {
  const of = (k: 'tp' | 'sl') => [...x.algos.values()].filter((a) => a.reduce && a.side === side && a[k] && isWhole(a));
  return { tp: of('tp')[0]?.tp?.trigger ?? null, sl: of('sl')[0]?.sl?.trigger ?? null, most: Math.max(of('tp').length, of('sl').length) };
};

/** A refusal that is the right answer to what was asked. */
const FAIR = /smallest size|already cover|No BTC(-USDC)? position|already past this trigger|wrong side|would have crossed|Not enough free|take profit and the stop on either side|nothing for it to reduce|no position (left )?for this|no such order|smallest order|place it from the position once the entry fills|on that side for it to guard|takes no stop that opens a position|can only decrease the position|is too small for \w+ to place again/i;

async function run(name: Name, seed: number, nature: Nature, steps: number, each: (t: Trip, said: (string | null)[]) => void = () => {}): Promise<string[]> {
  const t = await open(name, seed, nature);
  const { c, x, coin, net, clock, problems, notes, until, price } = t;
  const random = rng(seed ^ 0x5eed);
  const over = new Set<string>();
  const rough = nature.lose > 0;
  const g = { ...DEFAULT_GUARDS, maxUsd: 0 };
  const pick = <T>(xs: T[]): T => xs[Math.floor(random() * xs.length)]!;
  const sides = () => SIDES.filter((k) => x.pos[k].size > 0);
  const away = (up: boolean) => r1(x.mark * (1 + (up ? 1 : -1) * (0.003 + random() * 0.017)));
  const spot = t.hub.spotBySymbol.size > 0;
  const kinds = ['entry', 'entry', 'entry', 'exits', 'exits', 'part', 'cancel', 'cancel', 'move', 'move', 'close', 'reduce', 'reduce', 'price', 'price', 'price', 'price', 'kill', 'reread', 'scale', 'stop', 'stopIn', ...(spot ? ['spot', 'spot', 'spotMove'] : [])];
  try {
    const first = mirror(t);
    if (first.length) problems.push(`at the start: ${first.join('; ')}`);
    /** Entries filled in part: one that goes leaves its own TP / SL on the position, as the exchange has it. */
    const leaving = () => [...x.orders.values()].filter((y) => y.filled > 0 && (y.tp || y.sl)).map((y) => ({ ...y }));
    /** One thing a trader does: what, and its answer to come. */
    const act = (): { what: string; no: Promise<string | null>; kept?: { side: Side; tp: number | null; sl: number | null }; untouched?: Side; kill?: boolean; left?: ReturnType<typeof leaving> } | null => {
      const kind = pick(kinds);
      const was = { long: fullOf(x, 'long'), short: fullOf(x, 'short') };
      // Two that came in one moment in one order, whichever way the list has them.
      const as = (o: any) => `${o.time} ${o.coin} ${o.kind} ${o.trigger ?? o.price} ${o.size} ${o.buy}`;
      const shown = (c.state.orders as any[]).slice().sort((a, b) => (as(a) < as(b) ? -1 : 1));
      if (kind === 'entry') {
        const buy = random() < 0.5;
        const market = random() < 0.4;
        const tif = random() < 0.2 ? 'Alo' : 'Gtc';
        const at = market ? undefined : random() < 0.1 ? r1(x.mark + (buy ? 5 : -5)) : away(!buy);
        const size = q8(0.002 * (1 + Math.floor(random() * 10)));
        const [tp, sl] = random() < 0.35 ? [away(buy), away(!buy)] : [];
        return { what: `${buy ? 'buy' : 'sell'} ${size} ${market ? 'market' : `@${at} ${tif}`}${tp ? ` tp ${tp} sl ${sl}` : ''}`, no: c.place({ coin, buy, size, kind: market ? 'market' : 'limit', price: at, tif, ...(tp ? { tp, sl } : {}), guards: g }) };
      }
      if (kind === 'spot') {
        const buy = random() < 0.5;
        const market = random() < 0.4;
        const at = market ? undefined : away(!buy);
        const size = q8(0.002 * (1 + Math.floor(random() * 10)));
        return { what: `spot ${buy ? 'buy' : 'sell'} ${size} ${market ? 'market' : `@${at}`}`, no: c.place({ coin: 'BTC/USDT', buy, size, kind: market ? 'market' : 'limit', price: at, tif: random() < 0.3 ? 'Alo' : 'Gtc', guards: g }) };
      }
      if (kind === 'spotMove') {
        const o = shown.find((o) => o.coin === 'BTC/USDT');
        const to = o && away(!o.buy);
        return o ? { what: `move spot ${o.price} to ${to}`, no: c.move(o, to) } : null;
      }
      if (kind === 'exits' && sides().length) {
        const side = pick(sides());
        const long = side === 'long';
        const tp = random() < 0.7 ? away(long) : null;
        const sl = tp === null || random() < 0.6 ? away(!long) : null;
        return { what: `${side} exits tp ${tp} sl ${sl}`, no: c.exits(coin, tp, sl), kept: { side, tp: tp ?? was[side].tp, sl: sl ?? was[side].sl } };
      }
      if (kind === 'part' && sides().length) {
        const side = pick(sides());
        const isTp = random() < 0.5;
        const at = away(isTp === (side === 'long'));
        return { what: `${side} part ${isTp ? 'tp' : 'sl'} ${at}`, no: c.exits(coin, isTp ? at : null, isTp ? null : at, 0.25 + random() * 0.5), kept: { side, ...was[side] } };
      }
      if (kind === 'cancel' && shown.length) {
        const list = shown.filter(() => random() < 0.5);
        if (!list.length) list.push(pick(shown));
        const off = new Set(list.filter((o) => o.trigger !== null && o.positionTpsl).map((o) => `${o.buy ? 'short' : 'long'}:${/take/i.test(o.kind) ? 'tp' : 'sl'}`));
        const side = SIDES.find((k) => off.has(`${k}:tp`) !== off.has(`${k}:sl`));
        const leaves = leaving().some((y) => list.some((o) => y.price === o.price));
        return { what: `cancel ${list.map((o) => `${o.kind} ${o.trigger ?? o.price}`).join(', ')}`, no: c.cancel(list.map((o) => ({ coin: o.coin, oid: o.oid }))), ...(side && !leaves ? { kept: { side, tp: off.has(`${side}:tp`) ? null : was[side].tp, sl: off.has(`${side}:sl`) ? null : was[side].sl } } : {}) };
      }
      if (kind === 'move' && shown.length) {
        const o = pick(shown);
        const stop = o.trigger !== null;
        const to = stop ? away(/take/i.test(o.kind) !== o.buy) : away(!o.buy);
        const side: Side = o.buy ? 'short' : 'long';
        return { what: `move ${o.coin} ${o.buy ? 'buy' : 'sell'} ${o.kind} ${o.trigger ?? o.price} to ${to}`, no: c.move(o, to), ...(stop && o.positionTpsl ? { kept: { side, ...was[side], [/take/i.test(o.kind) ? 'tp' : 'sl']: to } } : {}) };
      }
      if (kind === 'close' && sides().length) {
        const side = pick(sides());
        return { what: `close the ${side}`, no: c.flatten(coin, g, side === 'long'), untouched: side === 'long' ? 'short' : 'long' };
      }
      if (kind === 'reduce' && sides().length) {
        const side = pick(sides());
        const size = Math.max(0.002, Math.floor((x.pos[side].size / 2) * 1000) / 1000);
        const market = random() < 0.5;
        const at = market ? undefined : away(side === 'long');
        return { what: `close ${size} of the ${side} ${market ? 'at the market' : `@${at}`}`, no: c.place({ coin, buy: side === 'short', size, kind: market ? 'market' : 'limit', price: at, reduceOnly: true, guards: g }) };
      }
      if (kind === 'stop' || kind === 'stopIn') {
        const reduceOnly = kind === 'stop';
        const side = reduceOnly ? pick(sides()) : null;
        if (reduceOnly && !side) return null;
        const buy = side ? side === 'short' : random() < 0.5;
        const trigger = away(random() < 0.7 ? buy : !buy);
        const limit = random() < 0.4;
        const size = q8(side ? Math.max(0.002, Math.floor((x.pos[side].size / 2) * 1000) / 1000) : 0.004);
        return { what: `${buy ? 'buy' : 'sell'} stop ${size} at ${trigger}${reduceOnly ? ' reduce' : ''}${limit ? ' limit' : ''}`, no: c.place({ coin, buy, size, kind: limit ? 'stopLimit' : 'stop', trigger, ...(limit ? { price: r1(trigger * (buy ? 1.001 : 0.999)) } : {}), reduceOnly, guards: g }) };
      }
      if (kind === 'price') {
        const to = r1(x.mark * (1 + (random() - 0.5) * 0.03));
        const what = `price ${x.mark} → ${to}`;
        price(to);
        return { what, no: Promise.resolve(null) };
      }
      if (kind === 'scale') {
        const buy = random() < 0.5;
        const kids = Array.from({ length: 1 + Math.floor(random() * 12) }, (_, i) => ({ id: c.childId(coin), coin, buy, size: 0.002, price: away(!buy), tif: i % 3 ? 'Gtc' : 'Alo', reduceOnly: false }));
        const off = random() < 0.6;
        return { what: `scale ${buy ? 'buy' : 'sell'} ${kids.length}${off ? ', some off again' : ''}`, no: c.childPlace(kids, 'Scale').then((no: string | null) => no ?? (off ? c.childCancel(kids.slice(1), 'Scale') : null)) };
      }
      const left = leaving();
      if (kind === 'kill') return { what: 'kill switch', no: c.flatten(null, g), kill: true, left };
      if (kind === 'reread') return { what: 'read again', no: c.snapshot().then(() => null) };
      return null;
    };

    for (let step = 0; step < steps; step++) {
      const pos = { long: x.pos.long.size, short: x.pos.short.size };
      const full = { long: fullOf(x, 'long'), short: fullOf(x, 'short') };
      const acts: NonNullable<ReturnType<typeof act>>[] = [];
      const known = problems.length;
      notes.length = 0;
      let what = '';
      // On a rough line a trader does not wait either, and the price does not stand still.
      for (let i = rough ? 1 + Math.floor(random() * 4) : 1; i > 0; i--) {
        if (rough && random() < 0.12) {
          const line = pick(['user', 'orders', null, name === 'okx' ? 'algos' : name === 'binance' || name === 'bingx' ? 'spot' : 'user']);
          const ms = random() < 0.3 ? random() * 20_000 : 0;
          what += ` [${line ?? 'public'} line drops${ms ? ` for ${(ms / 1000).toFixed(1)} s` : ''}]`;
          net.downUntil = clock.now + ms;
          net.drop(line);
        }
        if (rough && random() < 0.06) (what += ' [the phone sleeps and wakes]'), net.sleep();
        if (nature.block && random() < nature.block) {
          const ms = random() < 0.5 ? random() * 20_000 : random() * 240_000;
          what += ` [the network blocks it for ${(ms / 1000).toFixed(1)} s]`;
          net.block(ms);
        }
        const a = act();
        if (!a) continue;
        acts.push(a);
        what += ` (${a.what})`;
        if (rough) {
          await clock.advance(random() * 700);
          if (random() < 0.5) price(r1(x.mark * (1 + (random() - 0.5) * 0.006)));
        }
      }
      const said: (string | null)[] = [];
      for (const a of acts) said.push(await until(a.no).catch((e) => `threw: ${e.message}`));
      // The pushes and the reads after it land, and a line that dropped is back.
      await clock.advance(rough ? 60_000 : 1_500 + 2 * nature.lag);
      // A read that never came is asked for again, for as long as it takes: it is not lost while tradoor knows of it.
      for (let i = 0; i < 8 && (c.unreadUntil || c.reading || c.spot?.reading); i++) await clock.advance(20_000);
      const no = said.find((v) => v) ?? null;
      const where = `${name} seed ${seed}${nature.hedge ? ' hedge' : ''} step ${step}${what}${no ? ` → "${said.filter(Boolean).join('" "')}"` : ''}`;
      const tell = (s: string) => problems.push(`${where}: ${s}\n    ${x.log.slice(Number(arg("log") ?? (rough ? -14 : -8))).join(' | ')}`);
      for (let i = known; i < problems.length; i++) problems[i] = `${where}: ${problems[i]}\n    ${x.log.slice(-8).join(' | ')}`;
      for (const v of said) if (v?.startsWith('threw')) tell(v);
      each(t, said);
      const off = mirror(t);
      if (off.length) {
        tell(off.join('; '));
        await until(c.snapshot());
        await clock.advance(2500);
      }
      // Moved, an order may be another by another name there: all of one name here fill no more than was asked for.
      const named = Map.groupBy(x.all.filter((o) => o.cid), (o) => c.spot?.ours?.get(o.cid) ?? c.ours?.get(o.cid) ?? o.cid);
      for (const [cid, all] of named) {
        const first = all[0]!;
        const filled = q8(all.reduce((sum, y) => sum + y.filled, 0));
        if (filled > first.first + (rough ? (first.unheard ?? 0) : 0) + 1e-9 && !over.has(cid)) over.add(cid), tell(`an order for ${first.first} filled ${filled}`);
      }
      for (const side of SIDES) if (fullOf(x, side).most > 1) tell(`more than one TP or SL for the whole ${side}`);
      // A close the book had too little for leaves the rest, and that is said.
      const last = acts.at(-1);
      // Nor is a cancel the exchange refused twice left unsaid, among what else came of it.
      const open = /Still open|could not be read after|by chance/;
      if (last?.kill && !said.some((v) => v && open.test(v)) && said.every((v) => !v || v.split('; ').every((w) => FAIR.test(w))) && !notes.length && (x.pos.long.size || x.pos.short.size || x.orders.size || x.algos.size)) tell(`the kill switch left ${x.pos.long.size}/${x.pos.short.size}, ${x.orders.size} orders, ${x.algos.size} stops`);
      if (rough || acts.length !== 1) continue;
      const a = acts[0]!;
      if (a.kept && !no && x.pos[a.kept.side].size > 0) {
        const now = fullOf(x, a.kept.side);
        // One as large as the position does as well, where the exchange refused one for all of it.
        const is = (k: 'tp' | 'sl', at: number | null) => at === null || now[k] === at || (nature.refuse > 0 && [...x.algos.values()].some((o) => o.reduce && o.side === a.kept!.side && o[k]?.trigger === at && o[k]!.size >= x.pos[o.side].size));
        if (!is('tp', a.kept.tp) || !is('sl', a.kept.sl)) tell(`the ${a.kept.side}'s TP / SL should be ${a.kept.tp}/${a.kept.sl}, the exchange has ${now.tp}/${now.sl}, nothing said`);
      }
      // Not closed, whatever it was refused for: its TP / SL stay on it.
      const shut = a.untouched ? SIDES.filter((k) => k !== a.untouched) : a.kill ? SIDES : [];
      for (const side of shut) {
        const [was, now] = [full[side], fullOf(x, side)];
        const stays = (['tp', 'sl'] as const).every((k) => now[k] === was[k] || (now[k] && a.left?.some((y) => y.side === side && y[k] === now[k])));
        if (pos[side] > 0 && x.pos[side].size === pos[side] && !stays) tell(`the ${side} was not closed and lost its TP / SL: ${was.tp}/${was.sl} → ${now.tp}/${now.sl}`);
      }
      if (a.untouched && pos[a.untouched] > 0) {
        const was = full[a.untouched];
        const now = fullOf(x, a.untouched);
        if (x.pos[a.untouched].size !== pos[a.untouched] || now.tp !== was.tp || now.sl !== was.sl) tell(`the ${a.untouched} changed: ${pos[a.untouched]} ${was.tp}/${was.sl} → ${x.pos[a.untouched].size} ${now.tp}/${now.sl}`);
      }
      if (no && !nature.refuse && !FAIR.test(no) && !(a.kill && open.test(no))) tell('refused');
    }
    const round = nature.block ? await t.home() : [];
    if (round.length) problems.push(`${name} seed ${seed}: still on the relay: ${round.join(', ')}`);
    const off = nature.block ? mirror(t) : [];
    if (off.length) problems.push(`${name} seed ${seed}: back on its own lines: ${off.join('; ')}`);
  } catch (e) {
    problems.push(`${name} seed ${seed}: ${(e as Error).stack}`);
  } finally {
    t.close();
  }
  return problems;
}

const KINDS: [string, Partial<Nature>][] = [
  ['nothing refused', {}],
  ['some requests refused', { refuse: 0.15 }],
  ['a bad line', ROUGH],
  ['a network that blocks it at times', { ...ROUGH, block: 0.12 }],
];
for (const name of NAMES) {
  if (!(name in DIALECTS) || (arg('only') && arg('only') !== name)) continue;
  for (const [what, nature] of KINDS) {
    if (arg('kind') && !what.includes(arg('kind')!)) continue;
    test(`${name} stress, ${what}: what tradoor shows is what the exchange holds, nothing lost unsaid`, async () => {
      const all: string[] = [];
      for (const hedge of [false, true]) for (let i = 0; i < RUNS; i++) all.push(...(await run(name, (FROM + i) * 7919 + (hedge ? 1 : 0), { ...CALM, ...OWN[name], ...nature, hedge, tidy: (FROM + i) % 2 === 1, stays: !!OWN[name].stays && (FROM + i) % 3 === 1, usdc: IN_USDC.includes(name) && (FROM + i) % 3 === 0 }, STEPS)));
      if (all.length) throw new Error(`${all.length} problems:\n${all.slice(0, Number(arg('show') ?? 12)).join('\n')}`);
    });
  }
}

/** Its fields in one order, whoever wrote them. */
const sorted = (_: string, v: unknown): unknown => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v);
/** Without the page's own small numbers, given in the order things came in, and those of one moment in one order. */
const apart = (list: any[]) => list.map(({ oid: _, tid: __, xid: ___, ...o }) => o).sort((a, b) => b.time - a.time || (JSON.stringify(a, sorted).replace(ID, '') < JSON.stringify(b, sorted).replace(ID, '') ? -1 : 1));
/** tradoor's ids and the pretend exchange's. */
const ID = /\btdx?[0-9a-z]{9,}|\b7000000\d{12}\b/g;
/** All that was sent, said and shown on one run. What differs of itself is evened out: which of two sent in one moment went first, and the ids, by the order they came in. */
async function story(name: Name, seed: number, nature: Nature): Promise<string[]> {
  const out: string[] = [];
  const chance = Math.random;
  Math.random = rng(seed ^ 0xc0de);
  let at = 0;
  try {
    out.push(...(await run(name, seed, nature, STEPS, ({ c, net }, said) => {
      const moments = Map.groupBy(net.wrote.slice(at), (l) => parseFloat(l));
      for (const l of moments.values()) out.push(...l.map((l) => [l.replace(ID, ''), l] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, l]) => l));
      out.push(`answered ${JSON.stringify(said)}`, `shown ${JSON.stringify({ ...c.state, at: c.state.at > 0, orders: apart(c.state.orders), fills: apart(c.state.fills) }, sorted)}`);
      at = net.wrote.length;
    })));
  } finally {
    Math.random = chance;
  }
  const ids = new Map<string, number>();
  return out.map((l) => l.replace(ID, (id) => `${id.replace(/^(tdx?|7).*/, '$1')}#${ids.get(id) ?? (ids.set(id, ids.size), ids.size - 1)}`));
}

for (const name of Object.keys(ON_CORE) as Name[]) {
  if (!(name in DIALECTS) || (arg('only') && arg('only') !== name)) continue;
  for (const [what, nature] of KINDS) {
    if (arg('kind') && !what.includes(arg('kind')!)) continue;
    test(`${name} on both cores, ${what}: the same is sent, said and shown`, async () => {
      const all: string[] = [];
      const how = { ...CALM, ...OWN[name], ...nature };
      for (const hedge of [false, true]) for (let i = 0; i < RUNS; i++) {
        const seed = (FROM + i) * 7919 + (hedge ? 1 : 0);
        const now = { ...how, hedge, tidy: (FROM + i) % 2 === 1, usdc: IN_USDC.includes(name) && (FROM + i) % 3 === 0 };
        const [ts, rust] = [await onCore(false, () => story(name, seed, now)), await onCore(true, () => story(name, seed, now))];
        const k = ts.findIndex((l, i) => l !== rust[i]);
        if (k >= 0 || ts.length !== rust.length) all.push(`seed ${seed}, line ${k} of ${ts.length}/${rust.length}:\n  before ${ts[k - 1]}\n  ts   ${ts[k]}\n  rust ${rust[k]}\n  then ${ts[k + 1]}\n  then ${rust[k + 1]}`.replace(/"/g, ''));
        // For looking into: both told whole around it.
        if (k >= 0 && arg('around')) for (const l of [ts, rust]) console.log(l.slice(Math.max(0, k - Number(arg('around'))), k + Number(arg('around'))).map((l) => l.replace(/"/g, '')).join('\n'), '\n-----');
      }
      // Two requests waiting on a line that closes are asked again over REST, in turn: which goes first is a toss-up, and all after it differs.
      if (all.length > (how.lose ? Math.ceil(RUNS / 5) : 0)) throw new Error(`${all.length} differ:\n${all.slice(0, Number(arg('show') ?? 6)).join('\n')}`);
    });
  }
}
