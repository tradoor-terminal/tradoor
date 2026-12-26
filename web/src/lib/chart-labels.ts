/**
 * What every chart writes and draws around its bars, each on or off: the price
 * scale's Labels and Lines menus and Settings, Scales and lines, show the same
 * switches from here. Kept with the theme's values, for every chart; one left
 * as it comes stores nothing. The engine is sent them by `candleStyles`.
 */
import { doc, setThemeValue } from '../workspace/store';
import type { LabelKey } from './theme';

/** One the engine has a bit for, or a line's own. */
type SwitchKey = LabelKey | 'lastLine' | 'grid';

export interface LabelSwitch {
  /** Its name in the theme. */
  key: SwitchKey;
  label: string;
  tip: string;
  /** What the theme holds once it is not as it comes, and whether it comes on. */
  other: '0' | '1';
  comesOn: boolean;
}

const on = (key: SwitchKey, label: string, tip: string, other: '0' | '1' = '0'): LabelSwitch => ({ key, label, tip, other, comesOn: true });
const off = (key: SwitchKey, label: string, tip: string): LabelSwitch => ({ key, label, tip, other: '1', comesOn: false });

export interface LabelGroup {
  name: string;
  switches: readonly LabelSwitch[];
}

export const LABEL_GROUPS: readonly LabelGroup[] = [
  {
    name: 'Price',
    switches: [
      on('lastLabel', 'Last price label', 'The price now, also while scrolled back. With the newest bar on screen, the last visible label shows it too: turn off both to hide it'),
      on('edgeValues', 'Last visible price label', 'The close of the last bar on screen: the price now, or outlined once you scroll back'),
      on('countdown', 'Countdown to bar close', 'The time left in this bar, under the last price'),
      off('bidAsk', 'Bid and ask labels', 'The best price to sell at and to buy at now, from the order book. None in a bar replay, nor on an index'),
      off('highLow', 'High and low labels', 'The highest and the lowest price on screen'),
      off('dayClose', 'Previous day close label', 'Where the day before closed, in UTC. None where the chart’s bars do not reach back to it, nor on bars longer than a day'),
    ],
  },
  {
    name: 'Indicators',
    switches: [
      off('indNames', 'Indicator name labels', 'Each indicator’s name by its value, beside the price scale. One indicator alone is turned on or off in its settings, under Style'),
      off('indValues', 'Indicator value labels', 'Each indicator’s latest value, Volume’s too. One indicator alone is turned on or off in its settings, under Style'),
      off('indEdges', 'Last visible indicator labels', 'Each indicator’s value at the last bar on screen: its latest, or outlined once you scroll back'),
    ],
  },
  {
    name: 'Other labels',
    switches: [
      on('alertLabels', 'Alert price labels', 'The price of each alert on the chart; its line stays'),
      on('crossPrice', 'Crosshair price label', 'The price under the pointer'),
      on('crossTime', 'Crosshair time label', 'The time under the pointer'),
      on('timeLabels', 'Time axis labels', 'The dates and times along the foot'),
      off('weekDays', 'Day of the week', 'Beside each date along the foot: Fri 26. Not on weekly bars and longer'),
      on('labelOverlap', 'No overlapping labels', 'On, labels move apart so that each can be read. Off, each stands at its exact price, the last price on top', '1'),
    ],
  },
];

export const LINES: readonly LabelSwitch[] = [
  on('lastLine', 'Price line', 'Dotted across the chart at the last price'),
  off('bidAskLines', 'Bid and ask lines', 'Dotted across the chart at the best bid and the best ask'),
  off('highLowLines', 'High and low lines', 'Dotted across the chart at the highest and the lowest price on screen'),
  off('dayCloseLine', 'Previous day close line', 'Dotted across the chart where the day before closed, in UTC'),
  on('crossLines', 'Crosshair lines', 'The two lines that follow the pointer'),
  off('grid', 'Grid lines', 'Behind the bars; which way and what colour are in Settings, Themes'),
];

export const isShown = (s: LabelSwitch, theme: Record<string, string | undefined> = doc.theme): boolean => (theme[s.key] === s.other) !== s.comesOn;
export const flipSwitch = (s: LabelSwitch): void => setThemeValue(s.key, isShown(s) === s.comesOn ? s.other : null);

/** The round button by the price scale, at the crosshair: an alert at that price, a menu of what can be put there, or none. */
export const CROSS_BUTTON = 'crossButton';
export const CROSS_BUTTONS = [
  { value: '1', label: 'Plus: a menu at that price', short: 'Plus' },
  { value: '', label: 'Alert only', short: 'Alert' },
  { value: '0', label: 'No button', short: 'None' },
] as const;
export const crossButton = (): string => doc.theme[CROSS_BUTTON] ?? '';
export const setCrossButton = (value: string): void => setThemeValue(CROSS_BUTTON, value || null);
