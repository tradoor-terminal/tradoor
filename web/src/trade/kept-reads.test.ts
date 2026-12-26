/// <reference lib="deno.ns" />
import { assertEquals, assertStrictEquals } from 'jsr:@std/assert@1';
import { keptReads } from './kept-reads.ts';

type Row = { id: number; at: number };
const settled = () => new Promise((r) => setTimeout(r));
const make = (fresh = 60_000) => {
  const asked: string[] = [];
  const answers: Record<string, Row[] | null | Error> = {};
  const now = { ms: 1_000_000 };
  const reads = keptReads<Row>(async (a) => {
    asked.push(a);
    const x = answers[a] ?? null;
    if (x instanceof Error) throw x;
    return x && structuredClone(x);
  }, (r) => String(r.id), fresh, (a) => a === 'training', () => now.ms);
  return { asked, answers, now, reads };
};

Deno.test('what was read is kept, and asked again only once it is no longer fresh, or by hand', async () => {
  const { asked, answers, now, reads } = make();
  answers.a = [{ id: 1, at: 1 }];
  reads.read(['a']);
  assertEquals(reads.reading(['a']), true);
  reads.read(['a']);
  await settled();
  assertEquals([asked, reads.of('a'), reads.reading(['a'])], [['a'], [{ id: 1, at: 1 }], false]);
  now.ms += 59_000;
  reads.read(['a']);
  assertEquals(asked.length, 1);
  reads.read(['a'], true);
  await settled();
  assertEquals(asked.length, 2);
  now.ms += 60_000;
  reads.read(['a']);
  assertEquals(asked.length, 3);
});

Deno.test('a row that did not change keeps its object, and one new joins it', async () => {
  const { answers, reads } = make();
  answers.a = [{ id: 1, at: 1 }];
  reads.read(['a']);
  await settled();
  const was = reads.of('a');
  reads.read(['a'], true);
  await settled();
  assertStrictEquals(reads.of('a'), was);
  answers.a = [{ id: 2, at: 2 }, { id: 1, at: 1 }];
  reads.read(['a'], true);
  await settled();
  assertStrictEquals(reads.of('a')[1], was[0]);
  assertEquals(reads.of('a').length, 2);
});

Deno.test('no answer, an error or an empty one where there were rows leaves what was read, and is asked again', async () => {
  const { asked, answers, reads } = make(5_000);
  answers.a = [{ id: 1, at: 1 }];
  reads.read(['a']);
  await settled();
  for (const bad of [null, new Error('down'), []]) {
    answers.a = bad;
    reads.read(['a'], true);
    await settled();
    assertEquals([reads.of('a').length, reads.reading(['a'])], [1, false]);
  }
  // Training begun again has no past: its empty answer is believed.
  answers.training = [{ id: 1, at: 1 }];
  reads.read(['training']);
  await settled();
  answers.training = [];
  reads.read(['training'], true);
  await settled();
  assertEquals(reads.of('training'), []);
  // Never read, and not answered: asked again at the next look.
  answers.b = null;
  reads.read(['b']);
  await settled();
  reads.read(['b']);
  await settled();
  assertEquals(asked.filter((a) => a === 'b').length, 2);
});

Deno.test('an empty answer is trusted for five seconds, not a minute; one account does not wait for another', async () => {
  const { asked, answers, now, reads } = make();
  answers.a = [];
  reads.read(['a', 'b']);
  await settled();
  now.ms += 4_000;
  reads.read(['a']);
  assertEquals(asked.filter((x) => x === 'a').length, 1);
  now.ms += 1_000;
  reads.read(['a']);
  assertEquals(asked.filter((x) => x === 'a').length, 2);
});
