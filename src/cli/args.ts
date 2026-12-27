import { parseArgs, type ParseArgsConfig } from 'node:util';
import { parseDuration } from '../core/config.js';
import { ToolError, toToolError } from '../core/errors.js';
import { version } from '../core/version.js';

export interface Flags {
  target?: string;
  timeoutMs?: number;
  json: boolean;
  serve?: string;
  foreground?: boolean;
  noLocal?: boolean;
  noAndroid?: boolean;
  wait?: boolean;
  waitFor?: string;
  file?: string;
  noAwait?: boolean;
  out?: string;
  source?: string;
  since?: number;
  follow?: boolean;
  ms?: number;
  [k: string]: unknown;
}

export interface Parsed { command: string; positionals: string[]; flags: Flags }

const OPTIONS = {
  target: { type: 'string', short: 't' },
  timeout: { type: 'string' },
  json: { type: 'boolean' },
  serve: { type: 'string' },
  foreground: { type: 'boolean' },
  'no-local': { type: 'boolean' },
  'no-android': { type: 'boolean' },
  wait: { type: 'boolean' },
  'wait-for': { type: 'string' },
  file: { type: 'string' },
  'no-await': { type: 'boolean' },
  out: { type: 'string' },
  source: { type: 'string' },
  since: { type: 'string' },
  follow: { type: 'boolean' },
  ms: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const satisfies ParseArgsConfig['options'];

type Option = keyof typeof OPTIONS;

const COMMON: Option[] = ['timeout', 'json'];

const COMMANDS: Record<string, { usage: string[]; options: Option[] }> = {
  up: {
    usage: ['up [--serve <dir>] [--foreground] [--no-local] [--no-android]'],
    options: ['serve', 'foreground', 'no-local', 'no-android'],
  },
  down: { usage: ['down'], options: [] },
  doctor: { usage: ['doctor [--target <id|alias|serial>]'], options: ['target'] },
  status: { usage: ['status'], options: [] },
  devices: { usage: ['devices'], options: [] },
  open: { usage: ['open <url|file> [--wait-for <expr>] [--wait]'], options: ['target', 'wait', 'wait-for'] },
  eval: { usage: ['eval <expr> | --file <script.js>  [--no-await]'], options: ['target', 'file', 'no-await'] },
  shot: { usage: ['shot [--out <file.png>] [--source page|screen]'], options: ['target', 'out', 'source'] },
  console: { usage: ['console [--since <seq>] [--follow]'], options: ['target', 'since', 'follow'] },
  info: { usage: ['info'], options: ['target'] },
  touch: {
    usage: [
      'touch tap <x> <y>',
      'touch hold <x> <y> --ms <n>',
      'touch swipe <x1> <y1> <x2> <y2> --ms <n>',
      'touch pinch <cx> <cy> <d0> <d1> --ms <n>',
    ],
    options: ['target', 'ms'],
  },
};

const EXAMPLES = `Examples:
  cdphone open https://example.com            opens this page on the phone
  cdphone shot                                saves an image of it
  cdphone open https://example.com -t local   opens it in a browser of this PC instead`;

const TARGET_HELP = 'Add -t or --target <id|alias|serial> to choose the browser, such as -t local for this PC.';

const NUMBER = /^-?\d+(?:\.\d+)?$/;
const AMOUNT = /^\d+(?:\.\d+)?$/;

/** What to print instead of running a command: the usage, which also answers an empty command line, or the version. */
export function textAskedFor(argv: string[]): string | undefined {
  const { values, positionals: [command, subject] } = split(argv);
  if (values.version) return version;
  const isHelp = command === 'help';
  if (!isHelp && !values.help && argv.length > 0) return undefined;
  const name = isHelp ? subject : command;
  if (name === undefined) return `${EXAMPLES}\n\n${usageText()}`;
  const { usage, options } = commandNamed(name);
  return options.includes('target') ? `${usageText(usage)}\n${TARGET_HELP}` : usageText(usage);
}

export function parseCli(argv: string[]): Parsed {
  const { values, positionals: [command, ...positionals] } = split(argv);
  if (command === undefined) throw misused('No command was given');
  const { usage, options } = commandNamed(command);
  // Node takes the sign of "-t=local" for a part of the value.
  if (values.target?.startsWith('=')) values.target = values.target.slice(1);

  for (const [name, value] of Object.entries(values)) {
    if (![...COMMON, ...options].includes(name as Option)) {
      throw misused(`"cdphone ${command}" has no option --${name}`, usage);
    }
    // Often a variable that has no value in a script.
    if (value === '') throw misused(`--${name} has an empty value`, usage);
  }
  const { timeout, json = false, since, ms, ...others } = values;
  const flags: Flags = { json };
  for (const [name, value] of Object.entries(others)) flags[camelCase(name)] = value;
  if (timeout !== undefined) flags.timeoutMs = parseDuration(timeout);
  if (since !== undefined) flags.since = toNumber('--since', since, AMOUNT, usage);
  if (ms !== undefined) flags.ms = toNumber('--ms', ms, AMOUNT, usage);

  const { timeoutMs, source, wait, waitFor } = flags;
  if (timeoutMs === 0) throw misused('--timeout must be more than 0', usage);
  if (source !== undefined && source !== 'page' && source !== 'screen') {
    throw misused(`--source must be page or screen, not "${source}"`, usage);
  }
  if (wait && waitFor !== undefined) throw misused('Give either --wait or --wait-for, not both', usage);
  checkArguments(command, positionals, flags, usage);
  return { command, positionals, flags };
}

function commandNamed(name: string) {
  if (!Object.hasOwn(COMMANDS, name)) throw misused(`There is no command "${name}"`);
  return COMMANDS[name]!;
}

function split(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (e) {
    const command = argv.find((arg) => Object.hasOwn(COMMANDS, arg)) ?? '';
    // Some of these messages are on several lines.
    const message = toToolError(e).message.replace(/\s*\n\s*/g, ' ');
    // Node goes on with how to give a value that starts with a dash. Only a number or an expression can be one.
    const isValue = /^Unknown option '-[^-]/.test(message) && ['eval', 'touch'].includes(command);
    throw misused(isValue ? message : message.replace(/\. To specify a positional .*/, ''), COMMANDS[command]?.usage);
  }
}

function camelCase(name: string): string {
  return name.replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
}

function checkArguments(command: string, args: string[], { file, ms }: Flags, usage: string[]): void {
  if (command === 'touch') {
    checkGesture(args, ms, usage);
    return;
  }
  const [first] = args;
  if (command === 'open' && !first) throw misused('Give an address or a file to open', usage);
  if (command === 'eval') {
    if (!first && file === undefined) throw misused('Give an expression, or a script with --file', usage);
    if (first && file !== undefined) throw misused('Give either an expression or --file, not both', usage);
  }
  const extra = args[command === 'open' || command === 'eval' ? 1 : 0];
  if (extra !== undefined) throw misused(`Unexpected argument "${extra}"`, usage);
}

function checkGesture([kind = '', ...args]: string[], ms: number | undefined, usage: string[]): void {
  const line = usage.find((known) => known.startsWith(`touch ${kind} `));
  if (!line) throw misused(kind ? `There is no gesture "${kind}"` : 'Give a gesture', usage);
  const [places = '', duration] = line.replace(`touch ${kind} `, '').split(' --ms ');
  const names = places.split(' ');
  if (args.length !== names.length) throw misused(`"touch ${kind}" takes ${places}`, [line]);
  for (const [i, arg] of args.entries()) toNumber(names[i]!, arg, NUMBER, [line]);
  if (duration && ms === undefined) throw misused(`"touch ${kind}" needs its duration, --ms`, [line]);
  if (!duration && ms !== undefined) throw misused(`"touch ${kind}" has no option --ms`, [line]);
}

function toNumber(name: string, text: string, format: RegExp, usage: string[]): number {
  if (!format.test(text)) throw misused(`${name} must be a number, not "${text}"`, usage);
  return Number(text);
}

/** Without the usage of a command, the hint gives that of all of them. */
function misused(message: string, usage?: string[]): ToolError {
  return new ToolError('bad_usage', message, { hint: usageText(usage) });
}

function usageText(usage?: string[]): string {
  const lines = (usage ?? Object.values(COMMANDS).flatMap((command) => command.usage)).map((line) => `cdphone ${line}`);
  if (!usage) {
    lines.push('All of them take --timeout <duration>, such as 500, 30s or 2m, and --json.');
    lines.push('From "devices" to "touch", they start the service when it is not running.');
    lines.push('From "open" to "touch", they also take -t or --target <id|alias|serial>, such as -t local for this PC.');
  }
  return lines.length === 1 ? `Usage: ${lines[0]}` : ['Usage:', ...lines].join('\n  ');
}
