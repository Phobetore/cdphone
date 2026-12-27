import { inspect } from 'node:util';
import type { Gesture } from '../../pages/page-session.js';
import type { Style } from '../ui/style.js';
import { printable } from '../ui/text.js';

/** A value of the page, as the console of Node shows it. A text comes as it is, to be copied. */
export function valueText(type: string, value: unknown, { columns, hasColors, yellow }: Style): string {
  if (type === 'undefined' || type === 'promise') return type;
  if (typeof value === 'string') {
    const text = printable(value);
    // The numbers that JSON lacks, such as NaN and 10n, come as text too.
    return type === 'string' ? text : yellow(text);
  }
  return inspect(value, {
    colors: hasColors, depth: Infinity, maxArrayLength: Infinity, maxStringLength: Infinity, breakLength: columns,
  });
}

export function gestureText(gesture: Gesture): string {
  const at = ([x, y]: readonly [number, number]) => `${x}, ${y}`;
  switch (gesture.kind) {
    case 'tap': return `Tapped at ${at([gesture.x, gesture.y])}`;
    case 'hold': return `Held at ${at([gesture.x, gesture.y])} for ${gesture.ms} ms`;
    case 'swipe': return `Swiped from ${at(gesture.from)} to ${at(gesture.to)} in ${gesture.ms} ms`;
    case 'pinch': {
      const { center, startDistance, endDistance, ms } = gesture;
      return `Pinched around ${at(center)}, from ${startDistance} to ${endDistance} pixels, in ${ms} ms`;
    }
  }
}

export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  return bytes < 1e6 ? `${Math.round(bytes / 1000)} kB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

const twoDigits = (n: number) => String(n).padStart(2, '0');

export function timeOf(date: Date): string {
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join(':');
}

export function dayOf(date: Date): string {
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(twoDigits).join('-');
}
