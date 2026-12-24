import { assertEquals } from 'jsr:@std/assert';
import { keepSent } from './keep-sent.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test('sent once the changes have settled, one at a time, and at once when the page may go away', async () => {
  let sent = 0, busy = 0, most = 0;
  const k = keepSent(async () => {
    most = Math.max(most, ++busy);
    await wait(30);
    busy--;
    sent++;
    return true;
  }, 40, 1_000);
  for (let i = 0; i < 4; i++) (k.changed(), await wait(10));
  assertEquals(sent, 0);
  await wait(110);
  assertEquals(sent, 1, 'the changes together are one');
  k.changed();
  k.now();
  k.changed();
  k.now();
  await wait(90);
  assertEquals([sent, most], [3, 1]);
  k.now();
  await wait(60);
  assertEquals(sent, 3, 'nothing waiting, nothing sent');
});

Deno.test('one that did not get there, refused or thrown, is sent again until it does', async () => {
  const answers: (() => boolean)[] = [
    () => false,
    () => {
      throw new Error('offline');
    },
    () => true,
  ];
  let sent = 0;
  const k = keepSent(async () => answers[sent++]!(), 5, 30);
  k.changed();
  await wait(150);
  assertEquals(sent, 3);
});
