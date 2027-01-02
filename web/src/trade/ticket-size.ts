// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

export type TicketUnit = 'usd' | 'coin' | 'margin';

const positive = (n: number) => Number.isFinite(n) && n > 0;

/** Only margin is multiplied by leverage. Never guess the leverage while the account loads. */
export function ticketSize(amount: number, unit: TicketUnit, price: number, leverage: number): number {
  if (!positive(amount)) return 0;
  if (unit === 'coin') return amount;
  if (!positive(price) || (unit === 'margin' && !positive(leverage))) return 0;
  const size = (unit === 'margin' ? amount * leverage : amount) / price;
  return positive(size) ? size : 0;
}

/** Rounded, but up where rounding down would send one lot less than the order had. */
function kept(value: number, digits: number, coin: number, decimals: number): number {
  const p = 10 ** digits;
  const lots = (v: number) => Math.floor((v / coin) * 10 ** decimals + 1e-9);
  const near = Math.round(value * p) / p;
  return positive(coin) && lots(near) < lots(value) ? Math.ceil(value * p) / p : near;
}

/** The unit picker starts with an order value, already leveraged. */
export function ticketAmount(value: number, unit: TicketUnit, price: number, leverage: number, decimals: number): number {
  if (!positive(value)) return 0;
  // Margin to a hundredth of a cent: a cent of it is a dollar of the order at 100×.
  if (unit === 'margin') return positive(leverage) ? kept(value / leverage, 4, price / leverage, decimals) : 0;
  if (unit === 'usd') return kept(value, 2, price, decimals);
  return positive(price) ? Math.floor((value / price) * 10 ** decimals + 1e-9) / 10 ** decimals : 0;
}

/** A size down to the coin's decimals, never up: what is left of 0.004 after a fee (0.003996) sells as 0.0039. */
export const downTo = (v: number, decimals: number): number => Math.floor(v * 10 ** decimals + 1e-9) / 10 ** decimals;

/** What a spot ticket's slider is a share of: the coin owned (true) or the USDT. The one picked, unless only the other is enough for an order. */
export const sharesCoin = (picked: boolean | null, usdt: boolean, coin: boolean): boolean => (picked ? coin || !usdt : coin && !usdt);

/** Estimate from the ticket's quantity precision and notional floor. The venue checks its exact lot rules. */
export function minimumCoins(price: number, decimals: number, minUsd: number, reduceOnly: boolean): number {
  if (!positive(price)) return 0;
  const scale = 10 ** decimals;
  return Math.max(1, reduceOnly ? 1 : Math.ceil((minUsd / price) * scale - 1e-9)) / scale;
}
