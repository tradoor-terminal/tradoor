/**
 * Something kept sent as it changes: `settle` ms after the last change, one send at a time, each of what is so by
 * then; one that did not get there again after `retry` ms. Pure but for its timers, for the journal sync.
 */
export function keepSent(send: () => Promise<boolean>, settle: number, retry: number): { changed(): void; now(): void } {
  let waiting: ReturnType<typeof setTimeout> | undefined;
  let last: Promise<void> = Promise.resolve();
  const after = (ms: number) => {
    clearTimeout(waiting);
    waiting = setTimeout(go, ms);
  };
  const go = () => {
    clearTimeout(waiting);
    waiting = undefined;
    last = last
      .then(send)
      .catch(() => false)
      .then((there) => {
        if (!there && waiting === undefined) after(retry);
      });
  };
  return {
    changed: () => after(settle),
    /** What waits goes at once: the page may not get to it. */
    now: () => void (waiting !== undefined && go()),
  };
}
