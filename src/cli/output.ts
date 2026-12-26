import type { Envelope } from '../core/envelope.js';
import { exitCodeFor } from '../core/errors.js';
import type { CheckResult } from '../doctor/checks.js';
import type { DeviceStatus } from '../drivers/types.js';
import type { ConsoleEntry } from '../pages/page-session.js';
import type { ListedTarget } from '../service/registry.js';
import type { ServiceStatus } from '../service/server.js';

/** What a shell leaves as it is, on every system. */
const PLAIN = /^[\w./:=-]+$/;

/** Node crashes when it has tens of millions of characters to replace in one text. */
const SLICE = 1_000_000;

/** The "data" of the commands that have a text of their own. */
interface Results {
  up: ServiceStatus & { alreadyRunning: boolean };
  down: { wasRunning: boolean };
  doctor: { checks: CheckResult[] };
  status: ServiceStatus;
  devices: { devices: DeviceStatus[]; targets: ListedTarget[] };
  open: { url: string; status: number | null };
  eval: { type: string; value: unknown };
  shot: { path: string };
  console: { entries: ConsoleEntry[] };
  touch: object;
}

const TEXTS: { [C in keyof Results]: (data: Results[C]) => string } = {
  up: ({ alreadyRunning, ...status }) => (
    `The service ${alreadyRunning ? 'was already running' : 'has started'}.\n${statusText(status)}`
  ),
  down: ({ wasRunning }) => (wasRunning ? 'The service has stopped.' : 'The service was not running.'),
  doctor: ({ checks }) => {
    const width = Math.max(...checks.map(({ id }) => id.length));
    const onOneLine = (text: string) => text.replace(/\s+/g, ' ');
    return checks.map(({ id, ok, skipped, detail, hint }) => {
      const mark = ok ? 'ok' : skipped ? 'skip' : 'fail';
      const line = `${mark.padEnd(4)}  ${id.padEnd(width)}  ${onOneLine(detail)}`;
      return hint ? `${line}\n      ${onOneLine(hint)}` : line;
    }).join('\n');
  },
  status: statusText,
  devices: ({ devices, targets }) => [
    table(['DEVICE', 'NAME', 'STATE'], devices.map(({ serial, label, state }) => [serial, label, state])),
    ...devices.flatMap(({ serial, hint, error }) => (
      hint ? `${serial}: ${error ? `${error.message}. ` : ''}${hint}` : []
    )),
    '',
    targetTable(targets),
  ].join('\n'),
  open: ({ url, status }) => (status === null ? url : `${url} (${status})`),
  eval: ({ type, value }) => {
    if (type === 'undefined' || type === 'promise') return type;
    return typeof value === 'string' ? value : prettyJson(value);
  },
  shot: ({ path }) => path,
  console: ({ entries }) => entries.map(({ kind, text, url, line }) => {
    const place = url && ` (${url}${line === undefined ? '' : `:${line}`})`;
    return `${kind} ${text}${place ?? ''}`;
  }).join('\n'),
  touch: () => 'Done.',
};

export function render(
  command: string,
  env: Envelope<unknown>,
  opts: { json: boolean; isTTY: boolean; hasColors?: boolean },
): string {
  if (opts.json || !opts.isTTY) return toJson(env);
  if (!env.ok) return printable(`${env.error.code}: ${env.error.message}\n${env.error.hint}`);
  const toText = (TEXTS as Record<string, ((data: any) => string) | undefined>)[command] ?? prettyJson;
  const text = printable(toText(env.data));
  return command === 'doctor' && opts.hasColors ? colourMarks(text) : text;
}

/** To be used last: a colour that comes with the data is removed before. */
function colourMarks(text: string): string {
  return text.replace(/^ok/gm, '\u001b[32m$&\u001b[39m').replace(/^fail/gm, '\u001b[31m$&\u001b[39m');
}

/**
 * Writes on one line, in ASCII only. A terminal would obey some control characters that JSON allows, and Windows
 * PowerShell reads the output of a program with an old code page, which alters every accent.
 */
export function toJson(value: unknown): string {
  const text = JSON.stringify(value);
  let line = '';
  for (let start = 0; start < text.length; start += SLICE) {
    line += text.slice(start, start + SLICE).replace(/[\u007f-\uffff]/g, (unit) => (
      `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`
    ));
  }
  return line;
}

/** A command to be copied into the terminal. */
export function commandLine(args: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const quote = platform === 'win32' ? quoteForWindows : (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
  return ['cdphone', ...args.map((arg) => (PLAIN.test(arg) ? arg : quote(arg)))].join(' ');
}

/** The Command Prompt only knows double quotes, between which PowerShell replaces what starts with a dollar sign. */
function quoteForWindows(arg: string): string {
  if (/["$`]/.test(arg)) return `'${arg.replaceAll("'", "''")}'`;
  return `"${arg.replace(/\\+$/, '$&$&')}"`;
}

export function exitCodeOf(env: Envelope<unknown>): number {
  return env.ok ? 0 : exitCodeFor(env.error.code);
}

/** A page chooses its texts, which could otherwise send commands to the terminal. */
function printable(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]/gu, '');
}

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function statusText({ version, pid, startedAt, serve, targets }: ServiceStatus): string {
  return [
    `cdphone ${version}, process ${pid}, since ${new Date(startedAt).toLocaleString()}`,
    ...(serve ? [`${serve.dir} is served at http://localhost:${serve.port}/`] : []),
    '',
    targetTable(targets),
    ...(targets.length === 0 ? ['Run "cdphone devices" to know why.'] : []),
  ].join('\n');
}

function targetTable(targets: ListedTarget[]): string {
  if (targets.length === 0) return 'No target is ready.';
  return table(['TARGET', 'ALIAS', 'BROWSER', 'PORT'], targets.map(({ id, alias, browser, gatewayPort }) => (
    [id, alias ?? '-', `${browser.name} ${browser.version}`, String(gatewayPort ?? '-')]
  )));
}

function table(titles: string[], rows: string[][]): string {
  const lines = [titles, ...rows];
  const widths = titles.map((_, column) => Math.max(...lines.map((line) => line[column]!.length)));
  return lines.map((line) => line.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()).join('\n');
}
