/**
 * A market's best bid and ask, for the labels and lines a chart draws at them.
 * Read off the order book the DOM and the heatmap read, on the one socket they
 * share, and the trades are not asked for with it.
 */
import { holdFlow, releaseFlow, type Flow } from './orderflow';

/** How often the book is looked at: a price that changes more than ten times a second is not read. */
const EVERY_MS = 100;

/** The best bid and ask while the book is whole and live, else NaN: an old one would say what is no longer there. */
export function quoteOf(flow: Pick<Flow, 'state' | 'book'>): [bid: number, ask: number] {
  if (flow.state.book !== 'live' || !flow.book.synced) return [Number.NaN, Number.NaN];
  const known = (v: number) => (Number.isFinite(v) ? v : Number.NaN);
  return [known(flow.book.bids.best()), known(flow.book.asks.best())];
}

/** `tell` is given each change, and NaN for both once let go. */
export function followQuotes(market: string, tell: (bid: number, ask: number) => void): () => void {
  const flow = holdFlow(market, false);
  let [seen, bid, ask] = [-1, Number.NaN, Number.NaN];
  const timer = setInterval(() => {
    if (flow.version === seen) return;
    seen = flow.version;
    const [b, a] = quoteOf(flow);
    if (Object.is(b, bid) && Object.is(a, ask)) return;
    tell((bid = b), (ask = a));
  }, EVERY_MS);
  return () => {
    clearInterval(timer);
    releaseFlow(flow);
    tell(Number.NaN, Number.NaN);
  };
}
