import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ToolError } from './errors.js';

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
  trials: { dir: string | null };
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
  trials: { dir: null },
  timeouts: { commandMs: 30_000, openMs: 30_000, upMs: 20_000, adbMs: 10_000 },
};

const FILE_NAME = 'cdphone.config.json';

interface Rule { expected: string; accepts(value: unknown): boolean }

const isText = (v: unknown): boolean => typeof v === 'string' && v !== '';
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const integerFrom = (min: number, max: number) => (v: unknown): boolean =>
  Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;

const flag: Rule = { expected: 'true or false', accepts: (v) => typeof v === 'boolean' };
const path: Rule = { expected: 'a path or null', accepts: (v) => v === null || isText(v) };
const milliseconds: Rule = {
  expected: 'a whole number of milliseconds, 1 or more',
  accepts: integerFrom(1, Number.MAX_SAFE_INTEGER),
};

const aliasRule: Rule = {
  expected: 'an object that gives a target id for each alias',
  accepts: (v) => isObject(v) && Object.values(v).every(isText),
};

type Section = Exclude<keyof Config, 'aliases'>;

const rules: { [S in Section]: { [K in keyof Config[S]]: Rule } } = {
  serve: {
    dir: path,
    port: { expected: 'a port from 1 to 65535, or 0 for any free port', accepts: integerFrom(0, 65_535) },
  },
  gateway: {
    basePort: { expected: 'a port from 1 to 65535', accepts: integerFrom(1, 65_535) },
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
      accepts: (v) => Array.isArray(v) && v.every(integerFrom(1, 65_535)),
    },
  },
  trials: { dir: path },
  timeouts: { commandMs: milliseconds, openMs: milliseconds, upMs: milliseconds, adbMs: milliseconds },
};

export async function loadConfig(cwd: string, overrides: DeepPartial<Config> = {}): Promise<Config> {
  const file = await readConfigFile(join(cwd, FILE_NAME));
  const pick = <S extends keyof Config>(section: S): Config[S] => ({
    ...structuredClone(DEFAULTS[section]),
    ...file[section],
    ...withoutUndefined(overrides[section]),
  });
  const fromCwd = (path: string | null) => (path === null ? null : resolve(cwd, path));

  const serve = pick('serve');
  const local = pick('local');
  const android = pick('android');
  const trials = pick('trials');
  return {
    serve: { ...serve, dir: fromCwd(serve.dir) },
    gateway: pick('gateway'),
    local: { ...local, chromePath: fromCwd(local.chromePath) },
    android: { ...android, adbPath: fromCwd(android.adbPath) },
    aliases: pick('aliases'),
    trials: { ...trials, dir: fromCwd(trials.dir) },
    timeouts: pick('timeouts'),
  };
}

function withoutUndefined(section: object = {}): object {
  return Object.fromEntries(Object.entries(section).filter(([, value]) => value !== undefined));
}

async function readConfigFile(file: string): Promise<{ [S in keyof Config]?: Partial<Config[S]> }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new ToolError('config_invalid', `Cannot read ${file}: ${(e as Error).message}`);
  }

  let content: unknown;
  try {
    // Notepad and Windows PowerShell may start a UTF-8 file with a byte order mark.
    content = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new ToolError('config_invalid', `${file} is not valid JSON: ${(e as Error).message}`);
  }

  const problem = findProblem(content);
  if (problem) throw new ToolError('config_invalid', `${file}: ${problem}`);
  return content as { [S in keyof Config]?: Partial<Config[S]> };
}

function findProblem(content: unknown): string | undefined {
  if (!isObject(content)) return 'the file must hold a JSON object';
  for (const [section, settings] of Object.entries(content)) {
    if (section === 'aliases') {
      if (!aliasRule.accepts(settings)) return `"aliases" must be ${aliasRule.expected}`;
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
