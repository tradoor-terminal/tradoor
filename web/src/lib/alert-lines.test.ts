/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { alertLines } from './alert-lines.ts';

Deno.test('alerts go to the engine five numbers each, 0 for what the theme decides', () => {
  assertEquals([...alertLines([{ id: 7, price: 101.5 }])], [7, 101.5, 0, 0, 0]);
  assertEquals([...alertLines([{ id: 1, price: 2, style: { color: '#ff8000', dash: 'dotted', width: 2 } }, { id: 3, price: 4, style: { color: '#11223344', dash: 'solid' } }])], [1, 2, 0xff8000ff, 3, 2, 3, 4, 0x11223344, 1, 0]);
  assertEquals([...alertLines([{ id: 1, price: 2, style: { color: 'red', dash: 'dashed' } }])], [1, 2, 0, 2, 0], 'a colour not written as one is the theme’s');
  assertEquals(alertLines([]).length, 0);
});
