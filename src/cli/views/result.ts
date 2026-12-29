import { STATUS_CODES } from 'node:http';
import { relative } from 'node:path';
import type { Envelope } from '../../core/envelope.js';
import type { ErrorBody } from '../../core/errors.js';
import { isInside } from '../../core/files.js';
import type { DeviceStatus } from '../../drivers/types.js';
import { nameOf, type ElementInfo } from '../../pages/elements.js';
import type { ConsoleEntry, Gesture, Press } from '../../pages/page-session.js';
import type { ListedTarget } from '../../service/registry.js';
import type { ServiceStatus } from '../../service/server.js';
import { advice, headline, paragraph } from '../ui/layout.js';
import type { Style } from '../ui/style.js';
import { cutMiddle, onOneLine, printable, printableColours, widthOf } from '../ui/text.js';
import { entryLines } from './console.js';
import { deviceLines } from './devices.js';
import { infoLines, type Info } from './info.js';
import { dayOf, gestureText, isPress, pressText, sizeText, timeOf, valueText } from './values.js';

/** What a result says in a terminal besides its data. A program only gets the data. */
export interface Details {
  /** Where the command took place, such as "Chrome on Pixel 8". */
  place?: string;
  gesture?: Gesture | Press;
  /** Whether there was a text to type, and not only a field to empty. */
  hasText?: boolean;
  key?: string;
  times?: number;
  devices?: DeviceStatus[];
  drivers?: ServiceStatus['drivers'];
  /** What the commands use without -t, when the user has chosen it. */
  usual?: string;
  /** Why no command can use it, if so. */
  usualProblem?: string;
  /** What to give to -t to see a page that was opened in a browser without a window. */
  unseen?: string;
}

interface View { details: Details; style: Style; durationMs: number }

/** The "data" of the commands that have a view. */
interface Results {
  up: ServiceStatus & { alreadyRunning: boolean };
  down: { wasRunning: boolean; restored?: string[] };
  status: ServiceStatus;
  devices: { devices: DeviceStatus[]; targets: ListedTarget[] };
  open: { url: string; status: number | null };
  eval: { type: string; value: unknown };
  shot: { path: string; width: number; height: number; bytes: number };
  console: { entries: ConsoleEntry[] };
  info: Info;
  type: { field: ElementInfo; length: number };
  key: object;
  touch: { hit?: ElementInfo | null };
}

const VIEWS: { [C in keyof Results]: (data: Results[C], view: View) => string[] } = {
  up: ({ alreadyRunning, ...status }, view) => (
    serviceLines(`The service ${alreadyRunning ? 'was already running' : 'has started'}`, status, view)
  ),
  down: ({ wasRunning, restored = [] }, { style }) => [
    ...done(style, wasRunning ? 'The service has stopped' : 'Nothing to stop: the service was not running'),
    ...restored.flatMap((name) => done(style, `The screen of ${onOneLine(name)} can turn off again`)),
  ],
  status: (status, view) => serviceLines('The service is running', status, view),
  devices: ({ devices, targets }, { details: { drivers, usual, usualProblem }, style }) => (
    ['', ...deviceLines({ devices, targets, drivers, usual, usualProblem }, style), '']
  ),
  open: openLines,
  eval: ({ type, value }, { style }) => [valueText(type, value, style)],
  shot: ({ path, width, height, bytes }, { style }) => {
    const cwd = process.cwd();
    // Shorter, and as easy to copy.
    const shown = isInside(cwd, path) ? relative(cwd, path) : path;
    return done(style, printable(shown), [`${width} x ${height}`, sizeText(bytes)], true);
  },
  console: ({ entries }, { style }) => (
    entries.length > 0 ? entries.flatMap((entry) => entryLines(entry, style)) : [style.dim('The console is empty.')]
  ),
  info: (info, { style }) => infoLines(info, style),
  type: ({ field, length }, { details: { hasText, place = '' }, style }) => {
    if (length === 0) {
      return done(style, `${hasText ? 'Typed the text in' : 'Emptied'} ${elementText(field)}`, [place]);
    }
    return done(style, `Typed ${length} character${length === 1 ? '' : 's'}`, [elementText(field), place]);
  },
  key: (_, { details: { key = 'the key', times = 1, place = '' }, style }) => (
    done(style, `Pressed ${onOneLine(key)}${times === 1 ? '' : ` ${times} times`}`, [place])
  ),
  touch: ({ hit }, { details: { gesture, place = '' }, style }) => {
    const name = hit ? elementText(hit) : hit === null ? 'nothing there' : '';
    if (!gesture) return done(style, 'Done', [name, place]);
    if (isPress(gesture)) return done(style, pressText(gesture, name), [place]);
    return done(style, gestureText(gesture), [name, place]);
  },
};

/** The text of an answer for a terminal. */
export function resultText(command: string, env: Envelope<unknown>, details: Details, style: Style): string {
  const view = VIEWS[command as keyof Results] as (data: unknown, view: View) => string[];
  const lines = env.ok
    ? view(env.data, { details, style, durationMs: env.durationMs })
    : errorLines(env.error, style);
  // The views only write texts that they have checked. This is in case one of them forgets it.
  return (style.hasColors ? printableColours : printable)(lines.join('\n'));
}

function errorLines({ message, code, hint }: ErrorBody, style: Style): string[] {
  const { columns, red, dim, signs } = style;
  const [first = '', ...others] = printable(message).trim().split('\n');
  const lines = paragraph(first, columns, 2);
  const last = lines.length - 1;
  // Before the details that some messages have on other lines.
  if (widthOf(lines[last]!) + 3 + code.length <= columns) lines[last] += `   ${dim(code)}`;
  else lines.push(`  ${dim(code)}`);
  return [
    `${red(signs.fail)} ${lines[0]!.trimStart()}`,
    ...lines.slice(1),
    ...others.flatMap((line) => paragraph(line, columns, 2)),
    ...advice(printable(hint), style, 2),
  ];
}

/** The page chooses the words of its elements. */
function elementText(element: ElementInfo): string {
  return onOneLine(nameOf(element));
}

function done(style: Style, text: string, about?: string[], isToCopy?: boolean): string[] {
  return headline(style, style.green(style.signs.ok), text, about, isToCopy);
}

function openLines({ url, status }: Results['open'], { details, style, durationMs }: View): string[] {
  const { place = '', unseen } = details;
  const { columns, yellow, red, signs } = style;
  const address = cutMiddle(onOneLine(url), columns - 2, signs.cut);
  const about = [place, `${Math.max(0.1, durationMs / 1000).toFixed(1)} s`];
  const look = unseen === undefined ? [] : paragraph(
    `This browser has no window: "cdphone shot -t ${unseen}" shows the page.`, columns, 2, style.cyan,
  );
  if (status === null) return [...done(style, address, about), ...look];
  if (status < 400) return [...done(style, address, [String(status), ...about]), ...look];
  // The page has loaded all the same, but it is hardly the one expected.
  const paint = status < 500 ? yellow : red;
  const answer = `${status} ${STATUS_CODES[status] ?? ''}`.trimEnd();
  return headline(style, paint(signs.warn), address, [paint(answer), ...about]);
}

function serviceLines(title: string, status: ServiceStatus, { details, style }: View): string[] {
  const { devices, usual, usualProblem } = details;
  const { columns, dim, signs } = style;
  const { version, pid, startedAt, serve, targets, drivers } = status;
  const since = new Date(startedAt);
  const day = dayOf(since) === dayOf(new Date()) ? '' : `${dayOf(since)} `;
  const lines = done(style, title, [
    `cdphone ${version}`, `process ${pid}`, `since ${day}${timeOf(since).slice(0, 5)}`,
  ]);
  if (serve) {
    const site = `http://localhost:${serve.port}/`;
    const dir = cutMiddle(onOneLine(serve.dir), columns - site.length - 13, signs.cut);
    lines.push(`  ${dim('Serves')} ${dir} ${dim('at')} ${site}`);
  }
  // A service that has run since an earlier version does not give them.
  if (!devices) return lines;
  return [...lines, '', ...deviceLines({ devices, targets, drivers, usual, usualProblem }, style), ''];
}
