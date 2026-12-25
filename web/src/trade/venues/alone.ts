/**
 * Imported first by a test that wakes the page: test files run side by side
 * (`deno test --parallel`) share their channels, and one's wake would reach
 * the lines of another.
 */
(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;
