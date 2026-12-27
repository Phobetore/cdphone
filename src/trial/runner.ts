import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import type { Limits, PageSession } from '../pages/page-session.js';
import type { LoadedTrial, ParamSpec, TrialMeta, TrialResult } from './types.js';

const BUILTIN_DIR = fileURLToPath(new URL('builtin/', import.meta.url));
const LOAD_LIMIT_MS = 5000;

// Where the language allows a space, it also allows line breaks and comments. There is only one way to match each of
// them: with two, a long line of slashes could take for ever.
const GAP = String.raw`(?:\s|//.*$|/\*(?:[^*]|\*(?!/))*\*/)`;
const META_EXPORT = new RegExp(String.raw`^\uFEFF?export(${GAP}+const${GAP}+meta${GAP}*=)`, 'gmu');
// With the keywords and the name of the function, when there is one.
const DEFAULT_EXPORT = new RegExp(
  String.raw`^\uFEFF?export(${GAP}+)default\b`
  + String.raw`(?:(${GAP}*(?:async${GAP}+)?function)\b(?:(${GAP}+)([\p{ID_Start}$_][\p{ID_Continue}$]*))?)?`,
  'gmu',
);
const UNNAMED = '__cdphoneRun';

/** The code of the thread that reads a trial. As a string, it needs no file of its own next to this one. */
const READ_EXPORTS = `
  const { parentPort, workerData } = require('node:worker_threads');
  import(workerData).then(({ meta, default: run }) => {
    try {
      parentPort.postMessage({ meta, runType: typeof run });
    } catch (e) {
      parentPort.postMessage({ problem: 'meta must hold only data: ' + e.message });
    }
  }, (e) => parentPort.postMessage({ problem: String(e?.message || e) }));
`;

interface Exports { meta?: unknown; runType?: string; problem?: string }

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const accepts: Record<ParamSpec['type'], (value: unknown) => boolean> = {
  string: (v) => typeof v === 'string',
  // JSON, which takes the parameters to the page, lacks the other numbers.
  number: Number.isFinite,
  boolean: (v) => typeof v === 'boolean',
  object: isObject,
};

/** Reads a trial, and runs its top-level code in a thread of its own to know its "meta". */
export async function loadTrial(file: string): Promise<LoadedTrial> {
  const path = resolve(file);
  let content: Buffer;
  try {
    content = await readFile(path);
  } catch (e) {
    throw new ToolError('bad_usage', `Cannot read the trial ${path}: ${(e as Error).message}`, {
      hint: 'Check the path of this file.',
    });
  }
  const source = content.toString('utf8');

  for (const [pattern, text] of [[META_EXPORT, 'export const meta ='], [DEFAULT_EXPORT, 'export default']] as const) {
    const count = source.match(pattern)?.length ?? 0;
    if (count !== 1) throw notATrial(path, `expected one "${text}" at the start of a line, found ${count}`);
  }
  try {
    // Only compiles it, which finds any import or export that is left.
    new Script(toExpression(source, path, {}), { filename: path });
  } catch (e) {
    const { message, stack = '' } = e as Error;
    const [, line] = /:(\d+)\r?\n/.exec(stack) ?? [];
    throw notATrial(line ? `${path}:${line}` : path, message);
  }

  // Node may take the file itself for a CommonJS script, according to the nearest package.json, and would not read it
  // again once it has changed.
  const url = `data:text/javascript;base64,${content.toString('base64')}`;
  const exports = await readExports(url);
  const problem = findProblem(exports);
  if (problem) throw notATrial(path, problem.replaceAll(url, path));
  return {
    meta: exports.meta as TrialMeta,
    source,
    hash: createHash('sha256').update(content).digest('hex'),
    file: path,
  };
}

/** An endless loop, a late error or a call to process.exit only ends the thread. */
async function readExports(url: string): Promise<Exports> {
  const worker = new Worker(READ_EXPORTS, {
    eval: true,
    workerData: url,
    // The options of this process may load other modules first.
    execArgv: [],
    // Keeps what the trial prints out of the output of this process.
    stdout: true,
    stderr: true,
  });
  try {
    return await withTimeout(new Promise<Exports>((done) => {
      let problem = 'its top-level code stopped before its end';
      worker.on('message', done);
      // An error can overtake a message sent before it, but the end of the thread cannot.
      worker.on('error', (e) => { problem = toToolError(e).message; });
      worker.on('exit', () => done({ problem }));
    }), LOAD_LIMIT_MS, 'Its top-level code');
  } catch (e) {
    return { problem: toToolError(e).message };
  } finally {
    await worker.terminate();
  }
}

export async function loadBuiltin(name: string): Promise<LoadedTrial> {
  const files = (await readdir(BUILTIN_DIR)).filter((file) => file.endsWith('.js'));
  const file = `${name}.js`;
  if (!files.includes(file)) {
    throw new ToolError('bad_usage', `There is no built-in trial named "${name}"`, {
      hint: `The built-in trials are: ${files.map((known) => basename(known, '.js')).join(', ')}.`,
    });
  }
  return loadTrial(join(BUILTIN_DIR, file));
}

/** The parameters to give to the trial, with the default values of those that are absent. */
export function validateParams(meta: TrialMeta, params: Record<string, unknown>): Record<string, unknown> {
  const refuse = (problem: string) => new ToolError('bad_usage', `Trial "${meta.name}": ${problem}`, {
    hint: describeParams(meta),
  });
  for (const name of Object.keys(params)) {
    if (!Object.hasOwn(meta.params, name)) throw refuse(`unknown parameter "${name}"`);
  }

  // A parameter can have the name of something that every object inherits, such as "constructor".
  const given: Record<string, unknown> = { __proto__: null, ...params };
  const complete: Record<string, unknown> = {};
  for (const [name, { type, required, default: fallback }] of Object.entries(meta.params)) {
    const { [name]: value = fallback } = given;
    if (value === undefined) {
      if (required) throw refuse(`the parameter "${name}" is required`);
      continue;
    }
    if (!accepts[type](value)) throw refuse(`the parameter "${name}" must be of type ${type}`);
    complete[name] = value;
  }
  return complete;
}

export async function runTrial(
  page: PageSession,
  trial: LoadedTrial,
  params: Record<string, unknown>,
  limits: Limits,
): Promise<TrialResult> {
  const expression = toExpression(trial.source, trial.file, validateParams(trial.meta, params));
  const { value } = await page.evaluate(expression, limits);
  if (value === null) {
    throw new ToolError('trial_failed', `The trial "${trial.meta.name}" returned no result`, {
      hint: 'Its default function must return an object with a "result" property that holds JSON data.',
    });
  }
  return value as TrialResult;
}

/**
 * An expression that runs the trial, and gives null if it returned no result. The two exports become declarations
 * inside a function, as the security policy of the page may forbid to import a module. The lines keep their numbers,
 * for the errors.
 */
function toExpression(source: string, file: string, params: Record<string, unknown>): string {
  let run = UNNAMED;
  const body = source
    .replace(META_EXPORT, '$1')
    .replace(DEFAULT_EXPORT, (_, start: string, keywords?: string, gap = ' ', name?: string) => {
      // Still a declaration, as the rest of the module may call it by its name.
      if (name) run = name;
      return start + (keywords ? keywords + gap + run : `const ${run} = `);
    });
  const json = JSON.stringify(JSON.stringify(params));
  return `(async () => { const output = await (async function () { 'use strict'; ${body}
return ${run}(JSON.parse(${json}));
})(); return output?.result === undefined ? null : { result: output.result, images: output.images }; })()
//# sourceURL=${encodeURIComponent(basename(file))}`;
}

function findProblem({ meta, runType, problem }: Exports): string | undefined {
  if (problem !== undefined) return problem;
  if (runType !== 'function') return 'its default export must be a function';
  if (!isObject(meta)) return 'meta must be an object';
  for (const key of ['name', 'description']) {
    if (typeof meta[key] !== 'string') return `meta.${key} must be a string`;
  }
  if (!isObject(meta.params)) return 'meta.params must be an object, {} if the trial takes no parameter';
  for (const [name, spec] of Object.entries(meta.params)) {
    const type = isObject(spec) ? String(spec.type) : '';
    if (!isObject(spec) || !Object.hasOwn(accepts, type)) {
      return `meta.params.${name} must have a type among ${Object.keys(accepts).join(', ')}`;
    }
    if (spec.default !== undefined && !accepts[type as ParamSpec['type']](spec.default)) {
      return `meta.params.${name}.default must be of type ${type}`;
    }
  }
  return undefined;
}

function describeParams({ params }: TrialMeta): string {
  const list = Object.entries(params).map(([name, { type, required }]) =>
    `${name} (${type}${required ? ', required' : ''})`);
  return list.length > 0 ? `Its parameters are: ${list.join(', ')}.` : 'It takes no parameter.';
}

function notATrial(place: string, problem: string): ToolError {
  return new ToolError('bad_usage', `${place}: ${problem}`, {
    hint: 'A trial is a JavaScript module with one "export const meta =" and one "export default" at the start of a '
      + 'line, no import, and no other export. Only its default function may use the page.',
  });
}
