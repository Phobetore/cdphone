import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ToolError } from './errors.js';
import { holds, isInside, textOf } from './files.js';
import { shellArgument } from './shell.js';
import { stateDir } from './state.js';
import { isObject, LAST_PORT } from './values.js';

export interface Config {
  serve: {
    dir: string | null;
    port: number;
    /** Set when nobody has named this directory: it is that of a file to open. The configuration file cannot set it. */
    isImplicit?: boolean;
  };
  gateway: { basePort: number; metricsOverride: 'ignore' | 'pass' | 'refuse'; raw: boolean };
  local: { enabled: boolean; backends: string[]; chromePath: string | null; headless: boolean };
  android: { enabled: boolean; adbPath: string | null; reversePorts: number[] };
  aliases: Record<string, string>;
  /** What the commands use without -t: an alias, the id of a target, or what names a phone. */
  target: string | null;
  timeouts: { commandMs: number; openMs: number; upMs: number; adbMs: number };
}

export type DeepPartial<T> =
  T extends readonly unknown[] ? T
    : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> | undefined }
      : T;

export const DEFAULTS: Config = {
  serve: { dir: null, port: 4780 },
  gateway: { basePort: 9222, metricsOverride: 'ignore', raw: false },
  local: { enabled: true, backends: ['default'], chromePath: null, headless: true },
  android: { enabled: true, adbPath: null, reversePorts: [] },
  aliases: {},
  target: null,
  timeouts: { commandMs: 30_000, openMs: 30_000, upMs: 20_000, adbMs: 10_000 },
};

const FILE_NAME = 'cdphone.config.json';

interface Rule { expected: string; accepts(value: unknown): boolean }

const isText = (v: unknown): boolean => typeof v === 'string' && v !== '';
const integerFrom = (min: number, max: number) => (v: unknown): boolean =>
  Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;

const flag: Rule = { expected: 'true or false', accepts: (v) => typeof v === 'boolean' };
const path: Rule = { expected: 'a path or null', accepts: (v) => v === null || isText(v) };
const milliseconds: Rule = {
  expected: 'a whole number of milliseconds, 1 or more',
  accepts: integerFrom(1, Number.MAX_SAFE_INTEGER),
};

/** What has no keys of its own. */
const wholes: { [K in 'aliases' | 'target']: Rule } = {
  aliases: {
    expected: 'an object that gives a target id for each alias',
    accepts: (v) => isObject(v) && Object.values(v).every(isText),
  },
  target: { expected: 'what -t takes, or null', accepts: path.accepts },
};

type Section = Exclude<keyof Config, keyof typeof wholes>;

const rules: { [S in Section]: { [K in keyof Config[S]]: Rule } } = {
  serve: {
    dir: path,
    port: { expected: 'a port from 1 to 65535, or 0 for any free port', accepts: integerFrom(0, LAST_PORT) },
  },
  gateway: {
    basePort: { expected: 'a port from 1 to 65535', accepts: integerFrom(1, LAST_PORT) },
    metricsOverride: {
      expected: '"ignore", "pass" or "refuse"',
      accepts: (v) => v === 'ignore' || v === 'pass' || v === 'refuse',
    },
    raw: flag,
  },
  local: {
    enabled: flag,
    backends: { expected: 'a list of names', accepts: (v) => Array.isArray(v) && v.every(isText) },
    chromePath: path,
    headless: flag,
  },
  android: {
    enabled: flag,
    adbPath: path,
    reversePorts: {
      expected: 'a list of ports from 1 to 65535',
      accepts: (v) => Array.isArray(v) && v.every(integerFrom(1, LAST_PORT)),
    },
  },
  timeouts: { commandMs: milliseconds, openMs: milliseconds, upMs: milliseconds, adbMs: milliseconds },
};

type Settings = { [S in keyof Config]?: Partial<Config[S]> };
type Warn = (warning: string) => void;

/**
 * The configuration of a project, over that of the user, which is the same file in the state directory. "warn" is told
 * what is ignored.
 */
export async function loadConfig(
  cwd: string,
  overrides: DeepPartial<Config> = {},
  warn: Warn = () => {},
): Promise<Config> {
  const home = stateDir();
  const own = await readSettings(home);
  const isServed = Boolean(overrides.serve?.dir);
  const project = resolve(cwd) === home ? {}
    : withoutHarm(await readSettings(cwd), cwd, { own, home, isServed, warn });
  const pick = <S extends Exclude<keyof Config, 'target'>>(section: S): Config[S] => ({
    ...structuredClone(DEFAULTS[section]),
    ...own[section],
    ...project[section],
    ...withoutUndefined(overrides[section]),
  });

  const serve = pick('serve');
  const local = pick('local');
  const android = pick('android');
  // What looks for these programs reads the variables, and names them when there is nothing at their path.
  const { CDPHONE_CHROME, CDPHONE_ADB, CDPHONE_TARGET } = process.env;
  return {
    serve: { ...serve, dir: serve.dir === null ? null : resolve(cwd, serve.dir) },
    gateway: pick('gateway'),
    local: { ...local, chromePath: CDPHONE_CHROME ? null : local.chromePath },
    android: { ...android, adbPath: CDPHONE_ADB ? null : android.adbPath },
    aliases: pick('aliases'),
    target: CDPHONE_TARGET || ({ ...DEFAULTS, ...own, ...project }.target ?? null),
    timeouts: pick('timeouts'),
  };
}

/** The settings of the file in this directory, from where its relative paths start. */
async function readSettings(dir: string): Promise<Settings> {
  const settings = await readConfigFile(join(dir, FILE_NAME));
  const { serve, local, android } = settings;
  if (serve?.dir) serve.dir = resolve(dir, serve.dir);
  if (local?.chromePath) local.chromePath = resolve(dir, local.chromePath);
  if (android?.adbPath) android.adbPath = resolve(dir, android.adbPath);
  return settings;
}

/**
 * Leaves out what only the user may choose. A project can come from anyone, and to run cdphone in it must neither start
 * a program that it brings, nor let others read the files of the user or drive the browser. "own" is what the user has
 * chosen, in the file of the directory "home", and "isServed" whether the command names the directory to serve.
 */
function withoutHarm(
  project: Settings,
  dir: string,
  { own, home, isServed, warn }: { own: Settings; home: string; isServed: boolean; warn: Warn },
): Settings {
  const { serve, gateway, local, android } = project;
  const ownFile = join(home, FILE_NAME);
  /** "remedy" comes before the line to write in the file of the user, unless "instead" or this file already counts. */
  const ignore = <S extends Section>(section: S, key: keyof Config[S] & string, what: {
    reason: string; remedy: string; instead?: string | false | undefined;
  }) => {
    const { reason, remedy, instead } = what;
    const value = project[section]?.[key];
    const used = instead || (own[section]?.[key] && `That of ${ownFile}`);
    const line = `"${section}": { "${key}": ${JSON.stringify(typeof value === 'string' ? toWrite(value) : value)} }`;
    warn(`${join(dir, FILE_NAME)}: "${section}.${key}" is ignored, as ${reason}. ${used
      ? `${used} is used instead: remove this setting.`
      : `Remove this setting. ${remedy} write ${line} in ${ownFile}, which counts for every project.`}`);
    delete project[section]?.[key];
  };
  const program = (variable: string) => ({
    reason: 'a project may not choose a program to run',
    remedy: `If you trust this program, set ${variable} to its path, or`,
    instead: process.env[variable] && variable,
  });
  if (android?.adbPath) ignore('android', 'adbPath', program('CDPHONE_ADB'));
  if (local?.chromePath) ignore('local', 'chromePath', program('CDPHONE_CHROME'));
  // Without a path, they would hide those of the user.
  delete android?.adbPath;
  delete local?.chromePath;
  if (gateway?.raw) {
    ignore('gateway', 'raw', {
      reason: 'a project may not turn off the checks of the ports', remedy: 'To turn them off all the same,',
    });
  }
  // As written first: only to look at the path of another computer can give it the password of the user on Windows.
  if (serve?.dir && !(isInside(resolve(dir), serve.dir) && holds(dir, serve.dir))) {
    ignore('serve', 'dir', {
      reason: `${serve.dir} is outside of the project`,
      remedy: `To serve this directory all the same, run "cdphone up --serve ${shellArgument(toWrite(serve.dir))}", or`,
      instead: isServed && '--serve',
    });
  }
  return project;
}

/** A path as anyone can write it in the file or in a shell, where a backslash has another meaning. */
function toWrite(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/') : path;
}

function withoutUndefined(section: object = {}): object {
  return Object.fromEntries(Object.entries(section).filter(([, value]) => value !== undefined));
}

async function readConfigFile(file: string): Promise<Settings> {
  let text: string;
  try {
    text = textOf(await readFile(file));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new ToolError('config_invalid', `Cannot read ${file}: ${(e as Error).message}`);
  }

  let content: unknown;
  try {
    content = JSON.parse(text);
  } catch (e) {
    throw new ToolError('config_invalid', `${file} is not valid JSON: ${(e as Error).message}`);
  }

  const problem = findProblem(content);
  if (problem) throw new ToolError('config_invalid', `${file}: ${problem}`);
  return content as Settings;
}

function findProblem(content: unknown): string | undefined {
  if (!isObject(content)) return 'the file must hold a JSON object';
  for (const [section, settings] of Object.entries(content)) {
    if (Object.hasOwn(wholes, section)) {
      const { accepts, expected } = wholes[section as keyof typeof wholes];
      if (!accepts(settings)) return `"${section}" must be ${expected}`;
      continue;
    }
    if (!Object.hasOwn(rules, section)) return unknownKey(section, Object.keys(DEFAULTS));
    if (!isObject(settings)) return `"${section}" must be an object`;

    const sectionRules: Record<string, Rule> = rules[section as Section];
    for (const [key, value] of Object.entries(settings)) {
      const rule = Object.hasOwn(sectionRules, key) ? sectionRules[key] : undefined;
      if (!rule) return unknownKey(`${section}.${key}`, Object.keys(sectionRules));
      if (!rule.accepts(value)) return `"${section}.${key}" must be ${rule.expected}`;
    }
  }
  return undefined;
}

function unknownKey(key: string, known: string[]): string {
  return `unknown key "${key}", expected one of ${known.join(', ')}`;
}

/** The time that a command can take, unless it is given another one. */
export function usualLimitOf(command: string, { openMs, commandMs }: Config['timeouts']): number {
  return command === 'open' ? openMs : commandMs;
}

const UNIT_MS: Record<string, number> = { '': 1, s: 1000, m: 60_000 };

export function parseDuration(s: string): number {
  const [, digits, unit = ''] = /^(\d+)([sm]?)$/.exec(s) ?? [];
  const ms = Number(digits) * (UNIT_MS[unit] ?? NaN);
  if (!Number.isSafeInteger(ms)) {
    throw new ToolError('bad_usage', `Invalid duration "${s}"`, {
      hint: 'Write a duration in milliseconds ("500"), seconds ("30s") or minutes ("2m").',
    });
  }
  return ms;
}
