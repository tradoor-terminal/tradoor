/**
 * Whether an exchange's line is still there. A phone that was locked, another
 * app opened, a wifi changed: the socket from before may be open and dead, its
 * prices old, and the browser can take minutes to say so. So a line is pinged
 * all the time, and at once when the page is back in view or on another
 * network; one that does not answer is ended here, as if it had closed.
 */
import { onWake } from '../../engine/reach';

/** How long a line has to answer the ping sent as the page wakes. */
export const WAKE_MS = 4_000;

/** Watches an open socket until it closes: `ping` sent every `every` ms, `pong` its answer. A dead one's own `onclose` runs at once, not when the browser gets to it. */
export function alive(sock: WebSocket, every: number, ping: () => unknown, pong: (raw: string) => boolean): void {
  let heard = Date.now();
  let proof = 0;
  const stop = () => (clearInterval(timer), clearTimeout(proof), unwake());
  const gone = () => {
    stop();
    const ended = sock.onclose as (() => void) | null;
    sock.onclose = null;
    sock.close();
    ended?.();
  };
  const timer = setInterval(() => {
    if (sock.readyState !== WebSocket.OPEN) return stop();
    // Nothing heard over two pings: dead, whatever the socket says.
    if (Date.now() - heard > every * 2.5) return gone();
    ping();
  }, every);
  const unwake = onWake(() => {
    if (sock.readyState !== WebSocket.OPEN || proof) return;
    ping();
    proof = setTimeout(gone, WAKE_MS) as unknown as number;
  });
  sock.addEventListener('message', (e) => {
    heard = Date.now();
    // Its answer alone proves it: what else comes may have waited here since before the page slept.
    if (!proof || !pong(String(e.data))) return;
    clearTimeout(proof);
    proof = 0;
  });
  sock.addEventListener('close', stop);
}
