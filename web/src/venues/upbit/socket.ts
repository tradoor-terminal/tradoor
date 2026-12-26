/**
 * Upbit: spot, in won, bitcoin and USDT, named quote first (`KRW-BTC`).
 * Bithumb speaks the same API.
 *
 * Here: its socket (`upbitSocket`), described once for the chart and the DOM
 * (kit-trades).
 */
import { num, type Json } from '../kit';
import { book, inOrder } from '../kit-frames';
import type { TradeSocket } from '../kit-trades';

/**
 * One request, each type with its markets. Trades only as they happen: the
 * last one would come again with every request, and be counted again.
 */
export function upbitAsk(markets: Record<string, string[]>): unknown[] {
  const types = Object.keys(markets).filter((type) => markets[type]!.length > 0);
  return types.length > 0 ? [[{ ticket: 'tradoor' }, ...types.map((type) => ({ type, codes: markets[type], ...(type === 'trade' ? { isOnlyRealtime: true } : {}) })), { format: 'SIMPLE' }]] : [];
}

/**
 * Upbit and Bithumb: every request names all a socket follows and replaces the
 * one before, so each carries the whole list. Frames use the `SIMPLE` field
 * names; `ab` is the taker's side, `BID` a buy; the book is its best fifteen a
 * side, whole. A quiet socket is closed after two minutes, and `PING` is answered.
 * Every frame is text sent as a binary one.
 */
export function upbitSocket(urls: string[]): TradeSocket {
  return {
    urls,
    books: true,
    whole: true,
    frames: (_op, _what, _symbol, now) => upbitAsk({ trade: now.trades, orderbook: now.book }),
    read(m) {
      const symbol = String(m.cd);
      if (m.ty === 'trade') return { symbol, fills: [{ time: num(m.ttms), price: num(m.tp), qty: num(m.tv), buy: m.ab === 'BID' }] };
      if (m.ty === 'orderbook' && Array.isArray(m.obu)) {
        const units = m.obu as Json[];
        return { symbol, book: book(true, units.map((u) => [u.bp, u.bs]), units.map((u) => [u.ap, u.as])) };
      }
      return null;
    },
    heartbeat: 'PING',
    inflate: inOrder((data) => data.text()),
  };
}
