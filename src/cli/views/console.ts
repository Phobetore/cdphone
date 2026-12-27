import type { ConsoleEntry } from '../../pages/page-session.js';
import type { Style } from '../ui/style.js';
import { cutMiddle, onOneLine, printable, widthOf, wrap } from '../ui/text.js';
import { timeOf } from './values.js';

const KINDS: Record<ConsoleEntry['kind'], 'red' | 'yellow' | 'cyan' | 'magenta' | 'dim' | undefined> = {
  error: 'red', exception: 'red', warning: 'yellow', info: 'cyan', browser: 'magenta', debug: 'dim', log: undefined,
};
const KIND_WIDTH = Math.max(...Object.keys(KINDS).map((kind) => kind.length));

/** The source goes at the end of the line, but not too far from its message. */
const LINE_WIDTH = 120;
/** The longest address that is given whole. */
const SHORT_ADDRESS = 30;
/** Below that, the message needs the room of the time. */
const TIME_FROM = 50;

/** A message of the console: its time, its level, its text and where it comes from. */
export function entryLines({ ts, kind, text, url, line }: ConsoleEntry, style: Style): string[] {
  const { columns, dim, signs } = style;
  const time = columns < TIME_FROM ? '' : `${dim(timeOf(new Date(ts)))}  `;
  const start = widthOf(time) + KIND_WIDTH + 2;
  const width = Math.max(10, Math.min(columns, LINE_WIDTH) - start);
  const lines = wrap(printable(text), width);

  if (url) {
    const source = cutMiddle(sourceText(url, line), width, signs.cut);
    const [first = '', last = ''] = [lines[0], lines.at(-1)];
    const gapAfter = (part: string) => width - widthOf(part) - widthOf(source);
    if (gapAfter(first) >= 2) lines[0] = `${first}${' '.repeat(gapAfter(first))}${dim(source)}`;
    else if (gapAfter(last) >= 2) lines[lines.length - 1] = `${last}  ${dim(source)}`;
    else lines.push(dim(source));
  }
  const color = KINDS[kind];
  const level = kind.padEnd(KIND_WIDTH);
  return lines.map((part, i) => {
    const margin = i === 0 ? `${time}${color ? style[color](level) : level}  ` : ' '.repeat(start);
    return (margin + part).trimEnd();
  });
}

/** The name of the file, or the whole address when it is short. */
function sourceText(url: string, line: number | undefined): string {
  const place = line === undefined ? '' : `:${line}`;
  const address = onOneLine(url);
  const parts = URL.canParse(address) ? new URL(address) : undefined;
  const file = parts?.pathname.split('/').at(-1);
  // As the DevTools call it. After the name of a host, the line would look like a port.
  if (parts?.host && !file && place) return `(index)${place}`;
  if (address.length + place.length <= SHORT_ADDRESS) return address + place;
  if (parts?.protocol === 'data:') return `data:${place}`;
  return (file || parts?.host || address) + place;
}
