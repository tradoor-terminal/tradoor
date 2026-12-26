/**
 * A position's margin ratio, the same way up on every exchange (Gate's): what stands behind it over what the
 * exchange must find there, its maintenance margin. The lower, the nearer to liquidation, which comes at 1.
 * Most exchanges show it turned over, or not at all. Pure: no page, no account but what it is given.
 */
import { isUsdc, type AccountState, type Position } from './protocol';

/** `sure`: from the exchange's own maintenance margins; else from an estimate of them. */
export interface Mmr {
  at: number;
  sure: boolean;
}

type Account = Pick<AccountState, 'positions' | 'value' | 'withdrawable' | 'usdcFree'>;

const priceOf = (p: Position): number => Math.abs(p.value / p.size);

/**
 * `most`: a coin's most leverage, for where the exchange does not say its maintenance: half the initial margin at it.
 *
 * What stands behind a position is worked back from the exchange's own liquidation price, where just the
 * maintenance is left: that counts what each exchange counts, whatever it calls it. Only with no such price (the
 * account covers the coin all the way) is it the margin, or the account's value.
 */
export function mmrOf(p: Position, s: Account, most: (coin: string) => number): Mmr | null {
  if (p.mmr) return { at: p.mmr, sure: true };
  const rate = (x: Position) => x.maint || (most(x.coin) > 0 ? 0.5 / most(x.coin) : 0);
  /** Behind `held`, all of one coin, by the liquidation price of one of them; `need`: the maintenance of all the margin holds. */
  const behind = (need: number, one: Position, held: Position[]) => need + (one.liquidation! - priceOf(one)) * held.reduce((n, x) => n + Math.abs(x.size) * rate(x) - x.size, 0);
  const ratio = (has: number, need: number, sure: boolean): Mmr | null => (need > 0 && Number.isFinite(has) ? { at: Math.max(0, has / need), sure } : null);
  if (!p.size) return null;
  if (!p.cross) {
    const need = Math.abs(p.value) * rate(p);
    return ratio(p.liquidation ? behind(need, p, [p]) : p.margin + p.pnl, need, !!p.maint);
  }
  // One margin behind every cross position; USDC's apart where it is a wallet of its own.
  const apart = s.usdcFree !== undefined && s.usdcFree !== s.withdrawable;
  const held = s.positions.filter((x) => x.cross && x.size && (!apart || isUsdc(x.coin) === isUsdc(p.coin)));
  let [need, sure] = [0, true];
  let near: Position | null = null;
  let away = Infinity;
  for (const x of held) {
    need += Math.abs(x.value) * rate(x);
    // One of them unknown, the sum would be too small and the figure too safe.
    if (!rate(x)) return null;
    if (!x.maint) sure = false;
    const far = x.liquidation ? Math.abs(x.liquidation / priceOf(x) - 1) : Infinity;
    if (far < away) (near = x), (away = far);
  }
  if (near) return ratio(behind(need, near, held.filter((x) => x.coin === near!.coin)), need, sure);
  return ratio(s.value - s.positions.reduce((n, x) => n + (x.cross ? 0 : x.margin + x.pnl), 0), need, sure && !apart);
}

/** As the table shows it: 152.4%, 1,520%; far from any danger it is only that. */
export const mmrText = (at: number): string => (at >= 1000 ? '> 99,999%' : `${(at * 100).toLocaleString('en-US', { minimumFractionDigits: at < 10 ? 1 : 0, maximumFractionDigits: at < 10 ? 1 : 0 })}%`);

/** Under these it is near: yellow, then red. */
export const MMR_WARN = 3;
export const MMR_BAD = 1.5;
