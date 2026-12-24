/// <reference lib="deno.ns" />
/// <reference lib="dom" />
/**
 * Where a picture goes: the share sheet on an iPhone or iPad, a download anywhere else.
 *
 * Run with `deno task test`; tsc skips this file (see tsconfig exclude).
 */
import { assertEquals } from 'jsr:@std/assert@1';
import { savePicture } from './save-picture.ts';
import { dismiss, toasts } from './toasts.ts';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1';
const IPAD = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15';
const ANDROID = 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36';
const PNG = new Blob(['x'], { type: 'image/png' });

/** The browser as `ua`, its share sheet ending each time as `ends` says in turn; what was shared and downloaded. */
async function on(ua: string, touch: number, ends: (string | null)[] | null, run: () => void | Promise<void>): Promise<string[]> {
  const did: string[] = [];
  const set = (key: string, value: unknown) => Object.defineProperty(navigator, key, { value, configurable: true });
  set('userAgent', ua);
  set('maxTouchPoints', touch);
  set('canShare', ends ? () => true : undefined);
  set('share', ({ files, ...rest }: { files: File[] }) => {
    did.push(`share ${files.map((f) => `${f.name} ${f.type}`).join()}${Object.keys(rest).join()}`);
    const end = ends!.shift();
    return end ? Promise.reject(new DOMException('', end)) : Promise.resolve();
  });
  const link = { href: '', download: '', click: () => did.push(`download ${link.download}`) };
  (globalThis as { document?: unknown }).document = { createElement: () => link };
  const later = globalThis.setTimeout;
  globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
  try {
    await run();
    await new Promise((r) => later(r, 0));
  } finally {
    globalThis.setTimeout = later;
    delete (globalThis as { document?: unknown }).document;
    for (const key of ['userAgent', 'maxTouchPoints', 'canShare', 'share']) delete (navigator as unknown as Record<string, unknown>)[key];
  }
  return did;
}
const save = () => savePicture(PNG, 'a.png');

Deno.test('an iPhone and an iPad save a picture through the share sheet, the file alone', async () => {
  assertEquals(await on(IPHONE, 5, [null], save), ['share a.png image/png']);
  assertEquals(await on(IPAD, 5, [null], save), ['share a.png image/png']);
});

Deno.test('Android, a Mac and a browser with no share sheet download it', async () => {
  assertEquals(await on(ANDROID, 5, [null], save), ['download a.png']);
  assertEquals(await on(IPAD, 0, [null], save), ['download a.png']);
  assertEquals(await on(IPHONE, 5, null, save), ['download a.png']);
});

Deno.test('a share sheet put away saves nothing, and one that fails downloads', async () => {
  assertEquals(await on(IPHONE, 5, ['AbortError'], save), ['share a.png image/png']);
  assertEquals(await on(IPHONE, 5, ['DataError'], save), ['share a.png image/png', 'download a.png']);
});

Deno.test('a picture too late for its press asks for one more tap, and downloads if that is refused too', async () => {
  for (const [ends, last] of [[['NotAllowedError', null], 'share a.png image/png'], [['NotAllowedError', 'NotAllowedError'], 'download a.png']] as const) {
    const did = await on(IPHONE, 5, [...ends], async () => {
      save();
      await Promise.resolve();
      await Promise.resolve();
      const [notice] = toasts();
      assertEquals(notice?.title, 'The picture is ready');
      dismiss(notice!.id);
      notice!.action!();
    });
    assertEquals(did.at(-1), last);
    assertEquals(did.filter((d) => d.startsWith('share')).length, 2);
    assertEquals(toasts(), []);
  }
});
