import { parseArgs, type ParseArgsConfig } from 'node:util';
import { parseDuration } from '../core/config.js';
import { ToolError, toToolError } from '../core/errors.js';
import { version } from '../core/version.js';
import { nearest } from './nearest.js';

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
  noPreview?: boolean;
  since?: number;
  follow?: boolean;
  ms?: number;
  currentTab?: boolean;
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
  'no-preview': { type: 'boolean' },
  since: { type: 'string' },
  follow: { type: 'boolean' },
  ms: { type: 'string' },
  'current-tab': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const satisfies ParseArgsConfig['options'];

export type Option = keyof typeof OPTIONS;

export type CommandName = 'up' | 'down' | 'doctor' | 'status' | 'devices' | 'open' | 'eval' | 'shot' | 'console'
  | 'info' | 'touch';

export const COMMON: Option[] = ['timeout', 'json'];

/**
 * The usages leave out --current-tab, and -t, which several commands take: "withTarget" adds this one for a terminal.
 */
export const COMMANDS: Record<CommandName, { usage: string[]; options: Option[] }> = {
  up: {
    usage: ['up [--serve <dir>] [--foreground] [--no-local] [--no-android]'],
    options: ['serve', 'foreground', 'no-local', 'no-android'],
  },
  down: { usage: ['down'], options: [] },
  doctor: { usage: ['doctor'], options: ['target'] },
  status: { usage: ['status'], options: [] },
  devices: { usage: ['devices'], options: [] },
  open: { usage: ['open <url|file> [--wait-for <expr>] [--wait]'], options: ['target', 'wait', 'wait-for'] },
  eval: {
    usage: ['eval <expr> | --file <script.js>  [--no-await]'],
    options: ['target', 'file', 'no-await', 'current-tab'],
  },
  shot: {
    usage: ['shot [--out <file.png>] [--source page|screen] [--no-preview]'],
    options: ['target', 'out', 'source', 'no-preview', 'current-tab'],
  },
  console: {
    usage: ['console [--since <seq>] [--follow]'],
    options: ['target', 'since', 'follow', 'current-tab'],
  },
  info: { usage: ['info'], options: ['target', 'current-tab'] },
  touch: {
    usage: [
      'touch tap <x> <y>',
      'touch hold <x> <y> --ms <n>',
      'touch swipe <x1> <y1> <x2> <y2> --ms <n>',
      'touch pinch <cx> <cy> <d0> <d1> --ms <n>',
    ],
    options: ['target', 'ms', 'current-tab'],
  },
};

/** What similar tools call these commands. */
const OTHER_NAMES: Record<string, string> = {
  start: 'up', stop: 'down', check: 'doctor', list: 'devices', ls: 'devices', phones: 'devices',
  goto: 'open', navigate: 'open', exec: 'eval', js: 'eval', screenshot: 'shot', capture: 'shot', log: 'console',
  logs: 'console', tap: 'touch tap', click: 'touch tap', swipe: 'touch swipe', pinch: 'touch pinch',
};

const EXAMPLES = `Examples:
  cdphone open https://example.com            opens this page on the phone
  cdphone shot                                saves an image of it
  cdphone open https://example.com -t local   opens it in a browser of this computer instead`;

const TARGET_HELP = 'Add -t or --target <id|alias|serial> to choose the browser, such as -t local for this computer.';
const CURRENT_TAB_HELP = 'Add --current-tab to use the tab that the browser shows, not that of "cdphone open".';

const NUMBER = /^-?\d+(?:\.\d+)?$/;
const AMOUNT = /^\d+(?:\.\d+)?$/;

/** A command line that makes no sense. Its hint gives the usage of the command, or of all of them. */
export class Misuse extends ToolError {
  constructor(message: string, private readonly usage?: string[], private readonly suggestion?: string) {
    super('bad_usage', message, { hint: [...didYouMean(suggestion), usageText(usage)].join('\n') });
  }

  /** The same with a shorter hint, for a terminal that the usage of every command would fill. */
  toShort(): ToolError {
    const [command] = this.usage?.[0]?.split(' ') ?? [];
    const more = command ? `"cdphone ${command} --help" tells more.` : '"cdphone --help" lists the commands.';
    const usage = this.usage ? [usageText(this.usage.map(withTarget))] : [];
    const hint = [...didYouMean(this.suggestion), ...usage, more].join('\n');
    return new ToolError('bad_usage', this.message, { hint });
  }
}

/** What to print instead of running a command. An empty command line asks for an introduction. */
export type Question = { about: 'version' | 'everything' | 'start' } | { about: 'command'; name: CommandName };

export function questionIn(argv: string[]): Question | undefined {
  // After a command, the same letter would rather ask for more details, which no command gives.
  if (argv.length === 1 && /^-v$/i.test(argv[0]!)) return { about: 'version' };
  const { values, positionals: [command, subject] } = split(argv);
  if (values.version || command === 'version') return { about: 'version' };
  if (argv.length === 0) return { about: 'start' };
  const isHelp = command === 'help';
  if (!isHelp && !values.help) return undefined;
  const name = isHelp ? subject : command;
  return name === undefined ? { about: 'everything' } : { about: 'command', name: commandNamed(name) };
}

/** The answer for whoever reads it without a terminal. */
export function plainAnswer(question: Question): string {
  if (question.about === 'version') return version;
  if (question.about !== 'command') return `${EXAMPLES}\n\n${usageText()}`;
  const { usage, options } = COMMANDS[question.name];
  return [
    usageText(usage),
    ...(options.includes('target') ? [TARGET_HELP] : []),
    ...(options.includes('current-tab') ? [CURRENT_TAB_HELP] : []),
  ].join('\n');
}

export function parseCli(argv: string[]): Parsed {
  const { values, positionals: [command, ...positionals] } = split(argv);
  if (command === undefined) throw misused('No command was given');
  const { usage, options } = COMMANDS[commandNamed(command)];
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

  const { timeoutMs, source, wait, waitFor, currentTab } = flags;
  if (timeoutMs === 0) throw misused('--timeout must be more than 0', usage);
  if (source !== undefined && source !== 'page' && source !== 'screen') {
    throw misused(`--source must be page or screen, not "${source}"`, usage);
  }
  if (wait && waitFor !== undefined) throw misused('Give either --wait or --wait-for, not both', usage);
  if (source === 'screen' && currentTab) throw misused('Give either --source screen or --current-tab, not both', usage);
  checkArguments(command, positionals, flags, usage);
  return { command, positionals, flags };
}

function commandNamed(name: string): CommandName {
  if (Object.hasOwn(COMMANDS, name)) return name as CommandName;
  throw misused(`There is no command "${name}"`, undefined, nearest(name, Object.keys(COMMANDS), OTHER_NAMES));
}

function split(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (e) {
    const command = argv.find((arg): arg is CommandName => Object.hasOwn(COMMANDS, arg));
    const lines = command && COMMANDS[command];
    // Some of these messages are on several lines.
    const message = toToolError(e).message.replace(/\s*\n\s*/g, ' ');
    // Node goes on with how to give a value that starts with a dash. Only a number or an expression can be one.
    const isValue = /^Unknown option '-[^-]/.test(message) && (command === 'eval' || command === 'touch');
    const [, unknown = ''] = /^Unknown option '(--?[\w-]+)/.exec(message) ?? [];
    throw misused(
      isValue ? message : message.replace(/\. To specify a positional .*/, ''),
      lines?.usage,
      nearestOption(unknown, lines ? [...COMMON, ...lines.options] : Object.keys(OPTIONS)),
    );
  }
}

/** A letter alone stands for the only option that starts with it, as in many other tools. */
function nearestOption(typed: string, options: string[]): string | undefined {
  if (typed.startsWith('--')) return nearest(typed, [...options, 'help', 'version'].map((name) => `--${name}`));
  const alike = options.filter((name) => typed === `-${name[0]}`);
  return alike.length === 1 ? `--${alike[0]}` : undefined;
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
  if (!line) {
    const known = usage.map((gesture) => gesture.split(' ')[1]!);
    throw misused(kind ? `There is no gesture "${kind}"` : 'Give a gesture', usage, nearest(kind, known));
  }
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

function misused(message: string, usage?: string[], suggestion?: string): Misuse {
  return new Misuse(message, usage, suggestion);
}

function didYouMean(suggestion: string | undefined): string[] {
  return suggestion === undefined ? [] : [`Did you mean "${suggestion}"?`];
}

/** A usage that is read alone, in a terminal. */
export function withTarget(usage: string): string {
  const { options } = COMMANDS[usage.split(' ')[0] as CommandName];
  return options.includes('target') ? `${usage} [-t <browser>]` : usage;
}

function usageText(usage?: string[]): string {
  const all = usage ?? Object.values(COMMANDS).flatMap((command) => command.usage);
  // Scripts have always read the option of this command here.
  const lines = all.map((line) => `cdphone ${line === 'doctor' ? 'doctor [--target <id|alias|serial>]' : line}`);
  if (!usage) {
    lines.push('All of them take --timeout <duration>, such as 500, 30s or 2m, and --json.');
    lines.push('From "devices" to "touch", they start the service when it is not running.');
    lines.push('From "open" to "touch", they also take -t or --target <id|alias|serial>, such as -t local for this '
      + 'computer.');
    lines.push('From "eval" to "touch", --current-tab uses the tab that the browser shows, not that of "open".');
  }
  return lines.length === 1 ? `Usage: ${lines[0]}` : ['Usage:', ...lines].join('\n  ');
}
