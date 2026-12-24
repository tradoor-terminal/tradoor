/**
 * Liquidation protection: the exchange never liquidates a position, tradoor
 * acts first, in steps, and the last step lives on the exchange.
 *
 * - A guard stop for the whole position, reduce-only, a buffer before the
 *   liquidation price, kept there as that price moves. It is on the exchange,
 *   so it protects with the browser closed. A stop of the person's own that
 *   already sits before it stands in for it.
 * - A warning when the price comes within the warn distance of liquidation.
 * - Within the act distance: part of the position closed at the market (again
 *   each time it comes back, a few times at most), or all of it.
 *
 * On by default, set in Settings › Trading › Protection. Runs in the page while
 * tradoor is open, as the algos do; with it closed only the guard stop works.
 */
import { createRoot } from 'solid-js';
import { authHeaders } from '../lib/owner';
import { readJson, writePref } from '../lib/prefs';
import { toast } from '../lib/toasts';
import { tlf } from '../lib/i18n';
import { addMargin, cancel, flatten, liqOf, move, order, placeOf, protectPrefs, trade, type ProtectPrefs } from './client';
import { price } from './format';
import { covers, distance, guardAt, inGuardRange, markOf, stopsOf } from './liq';
import { freeFor, type AccountRef, type OpenOrder, type Position } from './protocol';

/** The guard stops placed, by account and coin, and their triggers: kept so a reload still knows its own. */
const KEY = 'liqGuards';
let placed: Record<string, number> = (readJson(KEY) as Record<string, number> | null) ?? {};
const keep = () => writePref(KEY, JSON.stringify(placed));
/** The positions this tab has warned of, and armed, in sessionStorage. */
const SEEN_KEY = 'tradoor:protectSeen';
const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(a, b) * 0.0005;

/** Whether an open order is a guard stop tradoor placed: its line is named so on the chart. */
export const isGuard = (account: string, coin: string, trigger: number | null): boolean => trigger !== null && placed[`${account}|${coin}`] !== undefined && near(placed[`${account}|${coin}`]!, trigger);

/** A message to this browser's own Telegram, Discord and web push, where it linked them: the server sends it. */
const say = (a: AccountRef, text: string) =>
  void fetch('/api/notify/me', { method: 'POST', headers: { ...authHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ text: `⚠ ${text} · ${a.label}${a.network === 'testnet' ? ' (testnet)' : ''}` }) }).catch(() => {});

let started = false;

/**
 * Only one tab of the browser acts: with tradoor open twice, both tabs placed a guard stop for the same
 * position when they looked in the same moment, and each sent the same warning to Telegram. Every tab shows its
 * own warnings; the tab holding this lock places, moves and acts, and when it closes the next one takes over.
 * A browser without Web Locks acts in each tab, as before.
 */
let leader = typeof navigator === 'undefined' || !navigator.locks;

export function startProtect(): void {
  if (started) return;
  started = true;
  // Held until the tab closes; the guards placed are read again on taking over (another tab placed them).
  void navigator.locks?.request('tradoor-protect', () => new Promise<void>(() => ((leader = true), (placed = (readJson(KEY) as Record<string, number> | null) ?? {}))));
  createRoot(() => {
    // Kept for the tab's life: every reload warned of the same positions again, and on a phone three
    // warnings stacked over Buy and Sell; one armed before a reload stays armed.
    const seen = (() => {
      try {
        return (JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? 'null') as Record<string, string[]> | null) ?? {};
      } catch {
        return {};
      }
    })();
    const warned = new Set<string>(seen.warned);
    /** Positions the price has been outside the act distance of, since they opened: only those are acted on.
     *  One opened inside it (50× and over, at the defaults) was cut by a quarter a second after opening,
     *  three times over; it keeps its guard stop, and the warning says why nothing more acts. */
    const armed = new Set<string>(seen.armed);
    const inside = new Set<string>(seen.inside);
    let wrote = '';
    const remember = () => {
      const now = JSON.stringify({ warned: [...warned], armed: [...armed], inside: [...inside] });
      if (now === wrote) return;
      wrote = now;
      try {
        sessionStorage.setItem(SEEN_KEY, now);
      } catch {
        // Storage full or closed: warnings may repeat after a reload, nothing worse.
      }
    };
    const acted = new Map<string, { n: number; at: number }>();
    const busy = new Set<string>();
    /** A guard just sent, until the exchange lists it: not sent again meanwhile. */
    const sent = new Map<string, number>();
    /** After a refusal, a coin is left alone a minute: no order a second sent again and again. Unless the
     *  account's open orders have fallen since (a refusal for "at most N open orders", then some cancelled):
     *  then there may be room, and the guard is tried at once. */
    const resting = new Map<string, number>();
    const restOrders = new Map<string, number>();
    const openOrders = (key: string) => trade.states()[key.split('|')[0]!]?.orders.length ?? 0;
    const rest = (key: string, why: string, coin: string) => {
      restOrders.set(key, openOrders(key));
      if (!resting.has(key)) toast({ tone: 'warn', title: tlf('{0}: liquidation guard not placed', coin), body: why }, 10_000);
      const a = trade.accounts().find((x) => key.startsWith(`${x.id}|`));
      if (!resting.has(key) && a) say(a, `${coin}: liquidation guard not placed — ${why}`);
      resting.set(key, Date.now() + 60_000);
    };
    const run = async (key: string, job: () => Promise<void>) => {
      if (busy.has(key) || ((resting.get(key) ?? 0) > Date.now() && openOrders(key) >= (restOrders.get(key) ?? 0))) return;
      busy.add(key);
      try {
        await job();
      } finally {
        busy.delete(key);
      }
    };

    const guard = (a: AccountRef, orders: OpenOrder[], p: Position, liq: number, mark: number, o: ProtectPrefs) => {
      const key = `${a.id}|${p.coin}`;
      const long = p.size > 0;
      // The buffer short of liquidation, never nearer the mark than halfway (liq.ts): one there is kept while it is
      // still between the two, not chased after the mark.
      const g = guardAt(long, liq, mark, o.buffer / 100);
      if (!g) return;
      const { at, tight } = g;
      const stops = stopsOf(orders, p.coin, long);
      const mine = stops.find((s) => placed[key] !== undefined && near(placed[key]!, s.trigger!));
      if (!mine && stops.some((s) => covers(s, long, at))) return;
      if (!mine && Date.now() - (sent.get(key) ?? 0) < 10_000) return;
      const size = Math.abs(p.size);
      void run(key, async () => {
        if (mine && mine.size >= size * 0.99) {
          if (Math.abs(mine.trigger! - at) / mark <= 0.0025 || (tight && inGuardRange(long, liq, mark, mine.trigger!))) return;
          const no = await move(a.id, mine, at);
          if (no) return rest(key, no, p.coin);
        } else {
          // The position grew (a TWAP's slices, an add): the new guard first, then the old one off. The other
          // way round left it unguarded between the two, and its line went off and on with every slice.
          const no = await order(a.id, { coin: p.coin, buy: !long, size, kind: 'stop', trigger: at, reduceOnly: true });
          if (no) return rest(key, no, p.coin);
          if (mine) await cancel(a.id, [{ coin: p.coin, oid: mine.oid }]);
        }
        placed = { ...placed, [key]: at };
        sent.set(key, Date.now());
        keep();
      });
    };

    const act = (a: AccountRef, p: Position, d: number, o: ProtectPrefs) => {
      const key = `${a.id}|${p.coin}`;
      const done = acted.get(key) ?? { n: 0, at: 0 };
      if (o.action === 'none' || done.n >= o.times || Date.now() - done.at < 20_000) return;
      acted.set(key, { n: done.n + 1, at: Date.now() });
      void run(`${key}|act`, async () => {
        // Margin first where it is chosen and can be: an isolated Hyperliquid position, money free. Else a reduce.
        const free = freeFor(trade.states()[a.id], p.coin);
        const usd = Math.min(o.addUsd, Math.floor(free * 100) / 100);
        if (o.action === 'margin' && !p.cross && usd >= 1) {
          const no = await addMargin(a.id, p.coin, usd);
          if (!no) {
            say(a, `${p.coin}: $${usd.toFixed(2)} margin added, ${(d * 100).toFixed(1)}% from liquidation`);
            return void toast({ tone: 'warn', title: tlf('{0} protected from liquidation', p.coin), body: tlf('${0} margin added, {1} from liquidation', usd.toFixed(2), `${(d * 100).toFixed(1)}%`) }, 15_000);
          }
        }
        const dec = trade.markets()[placeOf(a)]?.get(p.coin)?.szDecimals ?? 4;
        const part = Math.floor(Math.abs(p.size) * (o.part / 100) * 10 ** dec) / 10 ** dec;
        const all = o.action === 'close' || !(part > 0);
        const no = all ? await flatten(a.id, p.coin, p.size > 0) : await order(a.id, { coin: p.coin, buy: p.size < 0, size: part, kind: 'market', reduceOnly: true });
        toast(
          no
            ? { tone: 'warn', title: tlf('{0}: protection could not act', p.coin), body: no }
            : { tone: 'warn', title: tlf('{0} protected from liquidation', p.coin), body: all ? tlf('Closed at the market, {0} from liquidation', `${(d * 100).toFixed(1)}%`) : tlf('{0}% closed at the market, {1} from liquidation', o.part, `${(d * 100).toFixed(1)}%`) },
          15_000,
        );
        say(a, no ? `${p.coin}: protection could not act — ${no}` : `${p.coin}: ${all ? 'closed' : `${o.part}% closed`} at the market, ${(d * 100).toFixed(1)}% from liquidation`);
      });
    };

    const check = () => {
      const o = protectPrefs();
      if (!o.on || trade.vault().locked) return;
      for (const a of trade.accounts()) {
        if (a.mode !== 'trade') continue;
        const s = trade.states()[a.id];
        if (!s) continue;
        const open = new Set<string>();
        for (const p of s.positions) {
          if (p.size === 0) continue;
          open.add(p.coin);
          const liq = liqOf(a, p);
          const mark = markOf(p);
          if (!liq || !(liq > 0) || !(mark > 0)) continue;
          const key = `${a.id}|${p.coin}`;
          const d = distance(mark, liq);
          if (leader) guard(a, s.orders, p, liq, mark, o);
          // Warned once each time it comes near; acted again only after it has moved well away.
          // Already inside the distance protection acts at, and never outside it: the one toast below says so.
          const deep = d < o.act / 100 && !armed.has(key) && !inside.has(key);
          if (d < o.warn / 100 && !warned.has(key)) {
            warned.add(key);
            if (!deep) toast({ tone: 'warn', title: tlf('{0} near liquidation', p.coin), body: tlf('{0} from liquidation at {1}', `${(d * 100).toFixed(1)}%`, price(liq)) }, 15_000);
            if (leader) say(a, `${p.coin} ${p.size > 0 ? 'long' : 'short'} is ${(d * 100).toFixed(1)}% from liquidation at ${price(liq)}`);
          } else if (d > (o.warn / 100) * 1.2) {
            warned.delete(key);
            acted.delete(key);
          }
          if (d >= o.act / 100) armed.add(key);
          if (d < o.act / 100) {
            if (armed.has(key)) {
              if (leader) act(a, p, d, o);
            }
            else if (!inside.has(key)) {
              inside.add(key);
              toast({ tone: 'warn', title: tlf('{0} near liquidation', p.coin), body: tlf('{0} from liquidation at {1}: inside the {2} protection acts at, so only the guard stop protects it', `${(d * 100).toFixed(1)}%`, price(liq), `${o.act}%`) }, 15_000);
            }
          }
        }
        for (const key of [...armed, ...inside, ...warned]) if (key.startsWith(`${a.id}|`) && !open.has(key.slice(a.id.length + 1))) armed.delete(key), inside.delete(key), warned.delete(key);
        // A guard whose position is gone is taken off.
        if (leader) for (const key of Object.keys(placed)) {
          const [id, coin] = key.split('|') as [string, string];
          if (id !== a.id || open.has(coin)) continue;
          const left = s.orders.find((x) => x.coin === coin && x.reduceOnly && near(placed[key]!, x.trigger ?? 0));
          const { [key]: _, ...rest } = placed;
          placed = rest;
          keep();
          if (left) void cancel(a.id, [{ coin, oid: left.oid }]);
        }
      }
    };
    setInterval(() => (check(), remember()), 2_000);
  });
}
