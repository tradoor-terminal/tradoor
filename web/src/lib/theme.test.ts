/// <reference lib="deno.ns" />
import { assertEquals } from 'jsr:@std/assert@1';
import { candleStyles, numberIn, readableOn, SPACING } from './theme.ts';

Deno.test('the candles as they always were send nothing; each part changed sends its own entry', () => {
  assertEquals(candleStyles({}), '');
  assertEquals(candleStyles({ candleBody: '0' }), 'price/body=,1,1');
  assertEquals(candleStyles({ candleWick: '0', wickUp: '#00ff00' }), 'price/wickUp=,1,1', 'wicks off, whatever their colour');
  assertEquals(candleStyles({ wickDown: '#ff0000' }), 'price/wickUp=,1;price/wickDown=#ff0000,1', 'an up wick in the body’s colour');
  assertEquals(candleStyles({ candleBorder: '1' }), 'price/borderUp=,1;price/borderDown=,1', 'borders in the body’s colours');
  assertEquals(candleStyles({ candleBorder: '1', borderUp: '#0000ff', candlePrev: '1' }), 'price/borderUp=#0000ff,1;price/borderDown=,1;price/prev=1');
});

Deno.test('the last price: its line off, and its colours the candles’ until set', () => {
  assertEquals(candleStyles({ lastLine: '1', lastUp: '' }), '');
  assertEquals(candleStyles({ lastLine: '0' }), 'price/lastLine=,1,1');
  assertEquals(candleStyles({ lastDown: '#ff00ff' }), 'price/lastUp=,1;price/lastDown=#ff00ff,1');
});

Deno.test('the grid is off unless switched on, in the grid and borders’ colour unless given one', () => {
  assertEquals(candleStyles({ gridColor: '#ff0000' }), '');
  assertEquals(candleStyles({ grid: '1' }), 'chart/grid=,1;chart/gridAxes=0');
  assertEquals(candleStyles({ grid: '1', gridColor: '#334433' }), 'chart/grid=#334433,1;chart/gridAxes=0');
});

Deno.test('the grid one way only, and a background fading to a second colour', () => {
  assertEquals(candleStyles({ grid: '1', gridAxes: '2' }), 'chart/grid=,1;chart/gridAxes=2');
  assertEquals(candleStyles({ grid: '1' }), 'chart/grid=,1;chart/gridAxes=0');
  assertEquals(candleStyles({ gridAxes: '1' }), '', 'no grid, no direction');
  assertEquals(candleStyles({ gradient: '1', gradientColor: '#102030' }), 'chart/gradient=#102030,1');
});

Deno.test('a colour reads on a background when their brightness is apart', () => {
  assertEquals(readableOn('#FFFFFF', '#FFFFFF'), false);
  assertEquals(readableOn('#000000', '#FFFFFF'), true);
  assertEquals(readableOn('#a4c588', '#0f0f0f'), true);
  assertEquals(readableOn('#283B39', '#0F0F0F'), false);
});

Deno.test('the least bar spacing goes to the engine as typed, and what is no such number leaves it to the engine', () => {
  const typed = (v: string) => numberIn(v, SPACING.least, SPACING.most);
  assertEquals(['0.05', ' .1 ', '0.02', '', 'x'].map(typed), ['0.05', '0.1', '0.02', null, null]);
  assertEquals(['0.01', '0.001', '0.0001'].map(typed), ['0.01', '0.001', '0.0001'], 'any number the reader wants');
  assertEquals(['0', '-1', '80'].map(typed), ['0.0001', '0.0001', '50'], 'past either end, the nearest there is: never gone from its field');
  assertEquals(candleStyles({ minSpacing: '0.05' }), 'chart/minSpacing=0.05');
});

Deno.test('each label turned off, or on, is its own bit for the engine; none sends nothing', () => {
  assertEquals(candleStyles({ lastLabel: '1', indValues: '0', labelOverlap: '0' }), '');
  assertEquals(candleStyles({ lastLabel: '0' }), 'chart/labels=1');
  assertEquals(candleStyles({ edgeValues: '0', crossLines: '0' }), `chart/labels=${4 | 128}`);
  assertEquals(candleStyles({ labelOverlap: '1', indValues: '1', indEdges: '1' }), `chart/labels=${256 | 512 | 1024}`);
  // As the engine has them: HIGH_LOW, HIGH_LOW_LINES, DAY_CLOSE, DAY_CLOSE_LINE, NAMES, QUOTES, QUOTE_LINES and WEEKDAYS in chart.rs.
  assertEquals(['highLow', 'highLowLines', 'dayClose', 'dayCloseLine', 'indNames', 'bidAsk', 'bidAskLines', 'weekDays'].map((k) => candleStyles({ [k]: '1' })), [11, 12, 13, 14, 15, 16, 17, 18].map((b) => `chart/labels=${1 << b}`));
});
