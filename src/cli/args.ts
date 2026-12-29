import { parseArgs, type ParseArgsConfig } from 'node:util';
import { parseDuration } from '../core/config.js';
import { ToolError, toToolError } from '../core/errors.js';
import { shellArgument } from '../core/shell.js';
import { addressForMessage } from '../core/text.js';
import { version } from '../core/version.js';
import { ANDROID_KEYS, isAndroidKey, KEY_NAMES, MAX_ANDROID_TIMES, parseKey } from '../pages/keys.js';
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
  background?: boolean;
  out?: string;
  source?: string;
  noPreview?: boolean;
  since?: number;
  follow?: boolean;
  ms?: number;
  selector?: string;
  text?: string;
  into?: string;
  clear?: boolean;
  times?: number;
  dialogs?: string;
  currentTab?: boolean;
}

export interface Parsed { command: CommandName; positionals: string[]; flags: Flags }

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
  background: { type: 'boolean' },
  out: { type: 'string' },
  source: { type: 'string' },
  'no-preview': { type: 'boolean' },
  since: { type: 'string' },
  follow: { type: 'boolean' },
  ms: { type: 'string' },
  selector: { type: 'string' },
  text: { type: 'string' },
  into: { type: 'string' },
  clear: { type: 'boolean' },
  times: { type: 'string' },
  dialogs: { type: 'string' },
  'current-tab': { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
} as const satisfies ParseArgsConfig['options'];

export type Option = keyof typeof OPTIONS;

export type CommandName = 'up' | 'down' | 'doctor' | 'status' | 'devices' | 'open' | 'eval' | 'shot' | 'console'
  | 'info' | 'type' | 'key' | 'touch';

export const COMMON: Option[] = ['timeout', 'json'];

/**
 * The usages leave out --current-tab, --dialogs, and -t, which several commands take: "withTarget" adds this one for a
 * terminal.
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
  open: {
    usage: ['open <url|port|file> [--wait-for <expr>] [--wait]'],
    options: ['target', 'wait', 'wait-for', 'dialogs'],
  },
  eval: {
    usage: ['eval <expr> | --file <script.js>  [--no-await] [--background]'],
    options: ['target', 'file', 'no-await', 'background', 'dialogs', 'current-tab'],
  },
  shot: {
    usage: ['shot [--out <file.png>] [--source page|screen] [--no-preview]'],
    options: ['target', 'out', 'source', 'no-preview', 'dialogs', 'current-tab'],
  },
  console: {
    usage: ['console [--since <seq>] [--follow]'],
    options: ['target', 'since', 'follow', 'current-tab'],
  },
  info: { usage: ['info'], options: ['target', 'dialogs', 'current-tab'] },
  type: {
    usage: ['type <text> | --file <path|->  [--into <css>] [--clear]'],
    options: ['target', 'file', 'into', 'clear', 'dialogs', 'current-tab'],
  },
  key: { usage: ['key <name> [--times <n>]'], options: ['target', 'times', 'dialogs', 'current-tab'] },
  touch: {
    usage: [
      'touch tap <x> <y>',
      'touch hold <x> <y> --ms <n>',
      'touch swipe <x1> <y1> <x2> <y2> --ms <n>',
      'touch pinch <cx> <cy> <d0> <d1> --ms <n>',
      'touch tap --selector <css> | --text <words>',
      'touch hold --selector <css> | --text <words> --ms <n>',
    ],
    options: ['target', 'ms', 'selector', 'text', 'dialogs', 'current-tab'],
  },
};

/** What similar tools call these commands. */
const OTHER_NAMES: Record<string, string> = {
  start: 'up', stop: 'down', check: 'doctor', list: 'devices', ls: 'devices', phones: 'devices',
  goto: 'open', navigate: 'open', exec: 'eval', js: 'eval', screenshot: 'shot', capture: 'shot', log: 'console',
  logs: 'console', tap: 'touch tap', click: 'touch tap', swipe: 'touch swipe', pinch: 'touch pinch',
  write: 'type', input: 'type', press: 'key',
};

const EXAMPLES = `Examples:
  cdphone open https://example.com            opens this page on the phone
  cdphone shot                                saves an image of it
  cdphone open https://example.com -t local   opens it in a browser of this computer instead`;

const TARGET_HELP = 'Add -t or --target <id|alias|serial> to choose the browser, such as -t local for this computer.';
const CURRENT_TAB_HELP = 'Add --current-tab to use the tab that the browser shows, not that of "cdphone open".';

const DIALOGS_HELP = 'Add --dialogs accept to answer yes to the questions of the page. By default, the answer is no.';

const KEYS_HELP = `The keys are ${KEY_NAMES.join(', ')} and any character, alone or as in ctrl+a. Those of Android are `
  + `${ANDROID_KEYS.join(', ')}. For several characters, use "cdphone type".`;

type ValueOption = {
  [O in Option]: (typeof OPTIONS)[O]['type'] extends 'string' ? O : never
}[Option];

/** A value for each option that takes one, to show how to write it. */
const SAMPLES: Record<ValueOption, string> = {
  target: 'local', timeout: '30s', serve: 'site', 'wait-for': '"window.isReady"', file: 'script.js', out: 'page.png',
  source: 'screen', since: '12', ms: '500', selector: '"#send"', text: '"Sign in"', into: '"#email"', times: '3',
  dialogs: 'accept',
};

/** What the options that count something accept. No value that starts with a dash is one. */
const AMOUNTS = {
  since: 'a positive number', ms: 'a positive number', times: 'a whole number above 0', timeout: 'a positive duration',
};

const UNKNOWN_OR_TEXT = '"cdphone type" has no such option, or its text starts with a dash';
const TEXT_AFTER_DASHES = 'A text that starts with a dash goes last, after --, as in: cdphone type -- "-5". '
  + 'Or write it in a file, for --file.';

const NUMBER = /^-?\d+(?:\.\d+)?$/;
const AMOUNT = /^\d+(?:\.\d+)?$/;

/** A command line that makes no sense. Its hint gives the usage of the command, or of all of them. */
export class Misuse extends ToolError {
  constructor(message: string, private readonly usage?: string[], private readonly advice: string[] = []) {
    super('bad_usage', message, { hint: [...advice, usageText(usage)].join('\n') });
  }

  /** The same with a shorter hint, for a terminal that the usage of every command would fill. */
  toShort(): ToolError {
    const [command] = this.usage?.[0]?.split(' ') ?? [];
    const more = command ? `"cdphone ${command} --help" tells more.` : '"cdphone --help" lists the commands.';
    const usage = this.usage ? [usageText(this.usage.map(withTarget))] : [];
    const hint = [...this.advice, ...usage, more].join('\n');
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
    ...(question.name === 'key' ? [KEYS_HELP] : []),
    ...(options.includes('target') ? [TARGET_HELP] : []),
    ...(options.includes('current-tab') ? [CURRENT_TAB_HELP] : []),
    ...(options.includes('dialogs') ? [DIALOGS_HELP] : []),
  ].join('\n');
}

export function parseCli(argv: string[]): Parsed {
  const { values, positionals: [command, ...positionals] } = split(argv);
  if (command === undefined) throw misused('No command was given');
  const name = commandNamed(command);
  const { usage, options } = COMMANDS[name];
  // Node takes the sign of "-t=local" for a part of the value.
  if (values.target?.startsWith('=')) values.target = values.target.slice(1);

  for (const [option, value] of Object.entries(values)) {
    if (![...COMMON, ...options].includes(option as Option)) {
      throw misused(`"cdphone ${command}" has no option --${option}`, usage);
    }
    // Often a variable that has no value in a script.
    if (value === '') throw misused(`--${option} has an empty value`, usage);
  }
  const { timeout, json = false, since, ms, times, ...others } = values;
  const flags: Flags = { json };
  for (const [option, value] of Object.entries(others)) Object.assign(flags, { [camelCase(option)]: value });
  if (timeout !== undefined) flags.timeoutMs = parseDuration(timeout);
  if (since !== undefined) flags.since = toNumber('--since', since, AMOUNT, usage, AMOUNTS.since);
  if (ms !== undefined) flags.ms = toNumber('--ms', ms, AMOUNT, usage, AMOUNTS.ms);
  if (times !== undefined) flags.times = toNumber('--times', times, /^0*[1-9]\d*$/, usage, AMOUNTS.times);

  const { timeoutMs, source, dialogs, wait, waitFor, background, currentTab } = flags;
  if (timeoutMs === 0) throw misused('--timeout must be more than 0', usage);
  if (source !== undefined && source !== 'page' && source !== 'screen') {
    throw misused(`--source must be page or screen, not "${source}"`, usage);
  }
  if (dialogs !== undefined && dialogs !== 'accept' && dialogs !== 'dismiss') {
    throw misused(`--dialogs must be accept or dismiss, not "${dialogs}"`, usage);
  }
  if (wait && waitFor !== undefined) throw misused('Give either --wait or --wait-for, not both', usage);
  if (source === 'screen' && currentTab) throw misused('Give either --source screen or --current-tab, not both', usage);
  // Behind another application, no tab is shown.
  if (background && currentTab) throw misused('Give either --background or --current-tab, not both', usage);
  checkArguments(name, positionals, flags, usage);
  return { command: name, positionals, flags };
}

function commandNamed(name: string): CommandName {
  if (Object.hasOwn(COMMANDS, name)) return name as CommandName;
  // It can be an address, without "open".
  const typed = addressForMessage(name);
  throw misused(`There is no command "${typed}"`, undefined, nearest(name, Object.keys(COMMANDS), OTHER_NAMES));
}

function split(argv: string[]) {
  try {
    return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  } catch (e) {
    const command = argv.find((arg): arg is CommandName => Object.hasOwn(COMMANDS, arg));
    const lines = command && COMMANDS[command];
    const { message } = toToolError(e);
    const about = valueProblem(message, argv, command);
    if (about) throw misused(about.message, lines?.usage, undefined, about.help);
    // Node goes on with how to give a value that starts with a dash. Only a number or an expression can be one.
    const isValue = /^Unknown option '-[^-]/.test(message) && ['eval', 'touch'].includes(command ?? '');
    const [, unknown = ''] = /^Unknown option '(--?[\w-]+)/.exec(message) ?? [];
    // Node gives a letter of "-text" as an option.
    const isWhole = unknown.startsWith('--') || argv.includes(unknown);
    const known = lines ? [...COMMON, ...lines.options] : Object.keys(OPTIONS);
    const suggestion = isWhole ? nearestOption(unknown, known) : undefined;
    // This can be the text itself, which no message repeats.
    if (command === 'type') throw misused(UNKNOWN_OR_TEXT, lines?.usage, suggestion, TEXT_AFTER_DASHES);
    throw misused(isValue ? message : message.replace(/\. To specify a positional .*/, ''), lines?.usage, suggestion);
  }
}

/** What to say of a value that is missing, or too much. Node tells it in several lines, without any example. */
function valueProblem(message: string, argv: string[], command?: CommandName) {
  const [, known, takesNone] = /^Option '(--?[\w-]+)[^']*' (?:argument|(does not take))/.exec(message) ?? [];
  if (!known) return undefined;
  if (takesNone) return { message: `${known} takes no value` };
  const name = (known === '-t' ? 'target' : known.slice(2)) as ValueOption;
  const isWithout = (arg: string, i: number) => (
    [known, `--${name}`].includes(arg) && (argv[i + 1] ?? '-').startsWith('-')
  );
  const place = argv.findIndex(isWithout);
  const [typed = known, next] = place < 0 ? [] : argv.slice(place, place + 2);
  const [, option] = /^--([\w-]+)/.exec(next ?? '') ?? [];
  const isOption = next === undefined || /^-[th](?:=|$)/.test(next) || Object.hasOwn(OPTIONS, option ?? '');
  const sample = command === 'type' && name === 'file' ? 'notes.txt' : SAMPLES[name];
  if (!isOption && Object.hasOwn(AMOUNTS, name)) {
    return {
      message: `${typed} must be ${AMOUNTS[name as keyof typeof AMOUNTS]}, not "${next}"`,
      help: `Write it as in ${typed} ${sample}.`,
    };
  }
  if (!isOption) {
    return {
      message: `The value of ${typed} starts with a dash`,
      help: `Write it after an equals sign: --${name}=${shellArgument(next)}`,
    };
  }
  return {
    message: `${typed} needs a value${next === undefined ? '' : `, and "${next}" is another option`}`,
    help: `Write it after the option, such as ${typed} ${sample}.`,
  };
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

function checkArguments(command: CommandName, args: string[], flags: Flags, usage: string[]): void {
  if (command === 'touch') {
    checkGesture(args, flags, usage);
    return;
  }
  const { file, clear, times = 1 } = flags;
  const [first, second] = args;
  if (command === 'open' && !first) throw misused('Give an address, a port of this computer or a file to open', usage);
  if (command === 'eval') {
    if (!first && file === undefined) throw misused('Give an expression, or a script with --file', usage);
    if (first && file !== undefined) throw misused('Give either an expression or --file, not both', usage);
  }
  if (command === 'type') {
    if (first !== undefined && file !== undefined) throw misused('Give either a text or --file, not both', usage);
    if (first === undefined && file === undefined && !clear) throw misused('Give a text, or a file with --file', usage);
    if (first === '' && !clear) throw misused('The text is empty', usage);
    if (second !== undefined) throw misused(`Put the text between quotes: it is in ${args.length} parts`, usage);
  }
  if (command === 'key') {
    if (!first) throw misused('Give the name of a key', usage);
    if (!isAndroidKey(first) && !parseKey(first)) {
      throw misused(`There is no key "${first}"`, usage, nearest(first, [...KEY_NAMES, ...ANDROID_KEYS]), KEYS_HELP);
    }
    if (isAndroidKey(first) && times > MAX_ANDROID_TIMES) {
      throw misused(`--times must be ${MAX_ANDROID_TIMES} at most for a key of Android, not ${times}`, usage);
    }
  }
  const extra = args[['open', 'eval', 'type', 'key'].includes(command) ? 1 : 0];
  if (extra === undefined) return;
  const typed = command === 'open' ? addressForMessage(extra, { start: args[0] }) : extra;
  throw misused(`Unexpected argument "${typed}"`, usage);
}

function checkGesture([kind = '', ...args]: string[], { ms, selector, text }: Flags, usage: string[]): void {
  const [byPlace, byName] = usage.filter((known) => known.startsWith(`touch ${kind} `));
  if (!byPlace) {
    const known = usage.map((gesture) => gesture.split(' ')[1]!);
    throw misused(kind ? `There is no gesture "${kind}"` : 'Give a gesture', usage, nearest(kind, known));
  }
  const [places = '', duration] = byPlace.replace(`touch ${kind} `, '').split(' --ms ');
  const names = places.split(' ');
  const way = selector !== undefined ? '--selector' : text !== undefined && '--text';
  if (way && !byName) throw misused(`"touch ${kind}" has no option ${way}`, [byPlace]);
  const line = way && byName ? byName : byPlace;
  if (selector !== undefined && text !== undefined) throw misused('Give either --selector or --text, not both', [line]);
  if (way && args.length > 0) throw misused(`Give either ${way} or ${places}, not both`, [line, byPlace]);
  if (!way && byName && !NUMBER.test(args[0] ?? '')) {
    const words = args.join(' ');
    const help = words ? `To touch an element, write --selector "${words}" or --text "${words}".` : undefined;
    throw misused(`"touch ${kind}" takes ${places}, --selector or --text`, [byPlace, byName], undefined, help);
  }
  if (!way && args.length !== names.length) throw misused(`"touch ${kind}" takes ${places}`, [line]);
  for (const [i, arg] of args.entries()) toNumber(names[i]!, arg, NUMBER, [line]);
  if (duration && ms === undefined) throw misused(`"touch ${kind}" needs its duration, --ms`, [line]);
  if (!duration && ms !== undefined) throw misused(`"touch ${kind}" has no option --ms`, [line]);
}

function toNumber(name: string, text: string, format: RegExp, usage: string[], expected = 'a number'): number {
  if (!format.test(text)) throw misused(`${name} must be ${expected}, not "${text}"`, usage);
  return Number(text);
}

function misused(message: string, usage?: string[], suggestion?: string, help?: string): Misuse {
  const advice = [suggestion && `Did you mean "${suggestion}"?`, help];
  return new Misuse(message, usage, advice.filter((line) => line !== undefined));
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
    lines.push('Those that act on a page take --dialogs accept, to answer yes to its questions. By default, the answer '
      + 'is no.');
  }
  return lines.length === 1 ? `Usage: ${lines[0]}` : ['Usage:', ...lines].join('\n  ');
}
