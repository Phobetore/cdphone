import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join, parse, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { Budget } from '../core/budget.js';
import { loadConfig, usualLimitOf, type Config } from '../core/config.js';
import { fail, type Envelope } from '../core/envelope.js';
import { explain, hintFor, ToolError, toToolError, type ErrorBody } from '../core/errors.js';
import { folderOf, holds, isDirectory, isFile, isTooWide } from '../core/files.js';
import { PNG_SIGNATURE } from '../core/png.js';
import { addressForMessage, canHoldPassword, ENCODE_LOGIN } from '../core/text.js';
import { isObject, isPort, LAST_PORT } from '../core/values.js';
import type { ElementGesture, Gesture } from '../pages/gestures.js';
import type { Answers, ServiceStatus } from '../service/answers.js';
import { callService, NoService, STOPPING } from '../service/client.js';
import { isNewAlias, KNOW_ALIAS } from '../service/selector.js';
import type { CommandName, Flags, Parsed } from './args.js';
import { readScript, readTypedText } from './input.js';
import { findOrStart, findRunning, leftOut, replaceOldService, startBudget } from './lifecycle.js';
import { commandLine, toJson } from './output.js';
import type { Style } from './ui/style.js';

export interface Output {
  /** Set when the result is for someone to read in a terminal, and not for a program. */
  readonly style: Style | undefined;
  /** Whether "wait" can show anything. */
  readonly canWait: boolean;
  /** Writes a line of the result. Gives false once nobody reads it any more. */
  print(line: string): Promise<boolean>;
  /** Writes something else than the result. */
  note(message: string): void;
  warn(message: string): void;
  /** Says what is going on, until something is written. */
  wait(what: string): void;
}

/** Sends the command to the service, and gives its answer. The limit can only shorten that of the command. */
type Ask = <T>(body?: object, limitMs?: number) => Promise<Envelope<T>>;

/** The service answers within the time limit, even to say that it was too short. */
const ANSWER_MARGIN_MS = 2000;
const HINT_LIMIT_MS = 2000;
const FOLLOW_MS = 250;
/** The commands that the service of any version knows, and the options that the first ones ignore. */
const NEW_OPTIONS: (keyof Flags)[] = ['background', 'selector', 'text', 'dialogs'];
const KNOWN_FROM_START: CommandName[] = ['status', 'devices', 'open', 'eval', 'shot', 'console', 'info', 'touch'];

/** What ends the name of a file rather than that of a site, among what somebody can want to open. */
const FILE_EXTENSIONS = [
  'html', 'htm', 'xhtml', 'shtml', 'mhtml', 'php', 'asp', 'aspx', 'jsp', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'vue', 'css',
  'json', 'xml', 'svg', 'txt', 'md', 'csv', 'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'mp4', 'webm', 'zip',
];

/** What each command does, for whoever waits for it. */
const ACTIVITIES: Record<string, string> = {
  eval: 'Running the script', shot: 'Taking the image', console: 'Reading the console', touch: 'Touching the page',
  type: 'Typing the text', key: 'Pressing the key', info: 'Asking the device and its browser',
  devices: 'Looking for phones', status: 'Asking the service',
};

/**
 * Gives the answer of the service, or undefined when everything is printed already. Except for "status", starts the
 * service if there is none.
 */
export async function runOnService(
  { command, positionals, flags }: Parsed,
  out: Output,
  argv: string[],
): Promise<Envelope<unknown> | undefined> {
  const config = await loadConfig(process.cwd(), {}, out.warn);
  const [first = ''] = positionals;
  const page = command === 'open' ? fileIn(first) : undefined;
  const activity = ACTIVITIES[command] ?? `Opening ${page ? first : addressForMessage(first)}`;
  out.wait(activity);
  const limit = startBudget(config, flags.timeoutMs);
  if (command !== 'status') await checkVersion(command, config, flags, out);
  // Without --timeout, the time that this can take is not that of the command.
  const budget = flags.timeoutMs === undefined ? startBudget(config) : limit;
  const ask = connect(command, flags, config, budget, out, activity);
  switch (command) {
    case 'open': {
      const [, port] = /^(\d+)(?:[?#]|$)/.exec(first) ?? [];
      if (page && isPort(Number(port))) {
        out.note(`${port} is a file here. For the server on port ${port}, write ":${first}".`);
      }
      return page
        ? openFile(page, config, flags, budget, argv, (place, limitMs) => (
          open(place, flags, <T>(body?: object) => ask<T>(body, limitMs), out)
        ))
        : open({ url: checkAddress(first, out) }, flags, ask, out);
    }
    case 'eval': {
      const { file, background } = flags;
      const expression = file === undefined ? first : await readScript(file);
      const answer = await ask({ expression, awaitPromise: !flags.noAwait, background });
      return answer.ok ? answer : { ...answer, error: aboutScript(answer.error, file !== undefined) };
    }
    case 'shot':
      return shot(flags, ask, out);
    case 'console':
      return flags.follow ? follow(flags, ask, out) : ask({ since: flags.since });
    case 'type': {
      const { file, into, clear } = flags;
      const text = file === undefined ? first : await readTypedText(file, config, flags, budget, out);
      return ask({ text, into, clear }, timeLeft(budget, flags));
    }
    case 'key':
      return ask({ key: first, times: flags.times });
    case 'touch': {
      const { selector, text: words } = flags;
      const element = selector === undefined && words === undefined ? undefined : { selector, text: words };
      return ask({ gesture: gestureOf(positionals, flags.ms), element });
    }
    default:
      return ask();
  }
}

/**
 * A service goes on running after an update of cdphone. It is replaced, unless it is in use: what it may not know is
 * then refused, as it could ignore it without a word.
 */
async function checkVersion(command: CommandName, config: Config, flags: Flags, out: Output): Promise<void> {
  const left = await replaceOldService(config, flags, out);
  if (!left) return;
  const isKnown = KNOWN_FROM_START.includes(command) && NEW_OPTIONS.every((option) => flags[option] === undefined);
  if (!isKnown) throw left;
  out.warn(explain(left));
}

/** Gives the means to send this command to the service, which the first request starts if needed. */
function connect(command: string, flags: Flags, config: Config, budget: Budget, out: Output, activity: string): Ask {
  const { timeouts, serve } = config;
  const usualMs = flags.timeoutMs ?? usualLimitOf(command, timeouts);
  const send = async <T>(body: object | undefined, timeoutMs: number) => {
    const limits = { timeoutMs: timeoutMs + ANSWER_MARGIN_MS };
    const { target = config.target ?? undefined, currentTab, dialogs } = flags;
    const request = { ...body, target, currentTab, dialogs, timeoutMs };
    const { note, ...answer } = await callService<T>(command, request, limits);
    for (const line of note?.split('\n') ?? []) out.note(line);
    if (flags.timeoutMs !== undefined && !answer.ok && answer.error.code === 'timeout') {
      // The service only knows what the previous steps have left of the time. Any other limit is one of its own, which
      // --timeout does not change.
      const chosen = `${flags.timeoutMs} ms`;
      answer.error.message = answer.error.message.replace(/\d+ ms$/, (limit) => (
        limit === `${timeoutMs} ms` ? chosen : limit
      ));
    }
    if (!answer.ok && answer.error.code === 'target_not_found' && target !== undefined) {
      const { error } = answer;
      if (isNewAlias(target, error.message, config)) error.hint = KNOW_ALIAS;
      if (flags.target === undefined) {
        error.hint += ` "${target}" comes from ${process.env.CDPHONE_TARGET ? 'CDPHONE_TARGET'
          : '"target" in cdphone.config.json'}, and -t goes before it.`;
      }
    }
    return answer;
  };
  const describeService = () => {
    const served = serve.dir === null ? '' : `serves ${serve.dir} and `;
    return `the service, which ${served}stays in the background until "cdphone down".`;
  };
  const onStart = () => {
    if (out.canWait) out.wait('Starting the service');
    else out.note(`Starting ${describeService()}`);
  };
  // When the service goes away between two requests, somebody has stopped it.
  let canStart = command !== 'status';

  return async <T>(body?: object, limitMs = usualMs) => {
    const timeoutMs = Math.min(limitMs, usualMs);
    if (!canStart) return send<T>(body, timeoutMs);
    canStart = false;
    try {
      const answer = await send<T>(body, timeoutMs);
      if (answer.ok || answer.error.message !== STOPPING) return answer;
    } catch (e) {
      if (!(e instanceof NoService)) throw e;
    }
    // Without --timeout, the start has all of its own time, whatever somebody took to write a text before.
    const start = flags.timeoutMs === undefined ? startBudget(config) : budget;
    const { data: { alreadyRunning } } = await findOrStart(config, start, { onStart });
    if (out.canWait && !alreadyRunning) out.note(`Started ${describeService()}`);
    out.wait(activity);
    return send<T>(body, Math.min(timeoutMs, timeLeft(budget, flags)));
  };
}

/** What the steps already done have left of --timeout. */
function timeLeft(budget: Budget, { timeoutMs }: Flags): number {
  if (timeoutMs === undefined) return Infinity;
  return budget.isSpent ? 1 : budget.left;
}

/** A file, with what follows its path in the address of its page, such as "?debug=1#top". */
interface PageFile { file: string; ending?: string }

/** With a file, "serve" is what to serve when nothing is yet. */
type Place = (PageFile & { serve?: Config['serve'] }) | { url: string };

/** The file that somebody wants to open, if this is one. Its own name can hold these characters too. */
function fileIn(text: string): PageFile | undefined {
  if (isFile(text)) return { file: resolve(text) };
  for (const { index } of text.matchAll(/[?#]/g)) {
    const path = text.slice(0, index);
    if (isFile(path)) return { file: resolve(path), ending: text.slice(index) };
  }
  return undefined;
}

async function open(place: Place, { wait, waitFor }: Flags, ask: Ask, out: Output): Promise<Envelope<unknown>> {
  const answer = await ask<Answers['open']>({ ...place, waitFor: wait || waitFor });
  // In a terminal, the result tells it well enough.
  if (answer.ok && (answer.data.status ?? 0) >= 400 && !out.style) {
    out.warn(`${answer.data.url} answered ${answer.data.status}`);
  }
  return answer;
}

/**
 * Opens a file from the directory that the service serves. When there is none, this is the one of the configuration, or
 * else that of the file, unless this would let other programs read far more than the user has in mind.
 */
async function openFile(
  { file, ending }: PageFile,
  config: Config,
  flags: Flags,
  budget: Budget,
  argv: string[],
  send: (place: Place, limitMs: number) => Promise<Envelope<unknown>>,
): Promise<Envelope<unknown>> {
  const { serve } = config;
  const folder = folderOf(file);
  if (serve.dir === null && !isTooWide(folder)) Object.assign(serve, { dir: folder, isImplicit: true });
  if (serve.dir === null && !await findRunning(budget)) {
    // A service would have nothing to serve.
    throw new ToolError('bad_usage', `No directory is served, so the target cannot load ${file}`, {
      hint: adviseToServe(file, config, argv),
    });
  }
  const page = { file, ending };
  const answer = await send(serve.dir === null ? page : { ...page, serve }, timeLeft(budget, flags));
  if (answer.ok || !isNotServed(answer.error.details)) return answer;
  const look = new Budget('Looking at the service', Math.min(HINT_LIMIT_MS, timeLeft(budget, flags)));
  // It has just answered: when it does not say what it leaves out, only this is missing from the hint.
  const running = await findRunning(look).catch(() => undefined) ?? { drivers: ['local', 'android'] };
  return { ...answer, error: { ...answer.error, hint: adviseToServe(file, config, argv, running) } };
}

/** The commands to type for this file to be served, with the options of the service that runs, if any. */
function adviseToServe(file: string, config: Config, argv: string[], running?: Pick<ServiceStatus, 'drivers'>): string {
  const { serve: { dir } } = config;
  const folder = folderOf(file);
  const mustName = dir === null || !holds(dir, file);
  const options = [
    ...(running ? leftOut(running, config).map((name) => `--no-${name}`) : []),
    ...(mustName ? ['--serve', folder] : []),
  ];
  const commands = [...(running ? [['down']] : []), ...(options.length > 0 ? [['up', ...options]] : []), argv];
  const title = mustName && isTooWide(folder)
    ? `Serving ${folder} would let other programs read everything in it. Put this file in a directory of its own. `
      + 'Or, to serve it all anyway, run these commands:'
    : 'Run these commands:';
  return [title, ...commands.map((args) => commandLine(args))].join('\n  ');
}

function isNotServed(details: unknown): boolean {
  return isObject(details) && 'served' in details;
}

function checkAddress(text: string, { style }: Output): string {
  if (/^(?:https?|data|about):/i.test(text)) return text;
  // A development server gives its port, and often nothing else.
  const [, colon, port, rest] = /^(:?)(\d+)((?:[/?#].*)?)$/s.exec(text) ?? [];
  if (port && (colon || !rest)) {
    if (isPort(Number(port))) return `http://localhost:${Number(port)}${rest}`;
    throw new ToolError('bad_usage', `There is no port ${port}`, { hint: `Give a port from 1 to ${LAST_PORT}.` });
  }
  // The usual address of such a server, which rarely has a certificate.
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]):\d+(?:[/?#]|$)/i.test(text)) return `http://${text}`;
  const hasPassword = canHoldPassword(text);
  if (/^(?:localhost|[\w.-]+:\d+|\d+(?:\.\d+){3})(?:[:/?#]|$)/i.test(text)) {
    throw new ToolError('bad_usage', `"${addressForMessage(text)}" is not a complete address`, {
      hint: hasPassword ? `Write http:// or https:// before it. ${ENCODE_LOGIN}` : `Write "http://${text}".`,
    });
  }
  if (isDirectory(text)) {
    throw new ToolError('bad_usage', `${resolve(text)} is a directory`, {
      hint: `Open a file in it, such as ${join(text, 'index.html')}.`,
    });
  }
  // Whoever types "example.com/page" means a site, as in the address bar of a browser. For a script, it is a file.
  const [, ending] = /^(?:[\p{L}\d-]+\.)+(\p{L}{2,})(?:[/?#]|$)/u.exec(text) ?? [];
  if (style && ending && !FILE_EXTENSIONS.includes(ending.toLowerCase())) {
    throw new ToolError('bad_usage', `"${text}" is not a complete address, and there is no such file`, {
      hint: `For a site, write "https://${text}". For a file, check its path: ${resolve(text)}`,
    });
  }
  throw new ToolError('bad_usage', `File not found: ${resolve(hasPassword ? addressForMessage(text) : text)}`, {
    // The name of a directory can be a number, such as that of a year.
    hint: isPort(Number(port)) ? `For the server on port ${port}, write ":${text}". For a file, check its path.`
      : 'Check the path of this file. An address starts with http:// or https://, or is a port of this computer, as in '
        + `5173 or :5173/admin.${hasPassword ? ` ${ENCODE_LOGIN}` : ''}`,
  });
}

/** What to say of an error in the code that somebody has typed, instead of an advice about the script of the page. */
function aboutScript(error: ErrorBody, isFromFile: boolean): ErrorBody {
  if (error.code !== 'page_exception' || error.hint !== hintFor(error.code)) return error;
  if (/\bawait is only valid\b/.test(error.message)) {
    return {
      ...error,
      hint: 'Leave out "await": cdphone waits for the result of a promise. Or put the code in an async function: '
        + '(async () => { ... })()',
    };
  }
  const what = `Check the ${isFromFile ? 'script' : 'expression'}, and what it uses in the page.`;
  if (isFromFile) return { ...error, hint: what };
  return {
    ...error,
    hint: `${what} A shell can change the quotes, the slashes and the dollar signs: write the strings with single `
      + 'quotes, or put the code in a file and use --file.',
  };
}

async function shot({ out: file, source }: Flags, ask: Ask, out: Output): Promise<Envelope<unknown>> {
  if (file !== undefined && process.platform === 'win32' && hasStream(resolve(file))) {
    throw new ToolError('bad_usage', `Windows allows no colon in the name of a file: ${file}`, {
      hint: 'Give another name with --out.',
    });
  }
  if (file !== undefined && isFile(file)) await checkReplaceable(resolve(file));
  const answer = await ask<Answers['shot']>({ source });
  if (!answer.ok) return answer;
  const { pngBase64, width, height, name } = answer.data;
  const image = Buffer.from(pngBase64, 'base64');
  const path = await saveImage(image, name, file);
  if (file !== undefined && !['', '.png'].includes(extname(file).toLowerCase())) {
    out.warn(`${file} is a PNG image, whatever its name`);
  }
  return { ...answer, data: { path, width, height, bytes: image.length } };
}

/** An image can take the place of another one or of an empty file, but not that of somebody's work. */
async function checkReplaceable(path: string): Promise<void> {
  const start = await buffer(createReadStream(path, { end: PNG_SIGNATURE.length - 1 })).catch(() => undefined);
  if (start && (start.length === 0 || start.equals(PNG_SIGNATURE))) return;
  throw new ToolError('bad_usage', `${path} ${start ? 'is not a PNG image' : 'cannot be read'}, and would be lost`, {
    hint: 'Give another name with --out, or remove this file first.',
  });
}

/** Windows would write in a hidden part of the file named before the colon, and succeed. */
function hasStream(path: string): boolean {
  return path.slice(parse(path).root.length).includes(':');
}

async function saveImage(image: Buffer, subject: string, out: string | undefined): Promise<string> {
  const now = new Date();
  const localTime = new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString();
  const time = localTime.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const words = subject.toLowerCase().split(/[^\p{L}\p{N}_.]+/u).filter(Boolean);
  const name = join('cdphone-out', ['shot', ...words, time].join('-'));
  let path = resolve(out ?? `${name}.png`);
  try {
    await mkdir(dirname(path), { recursive: true });
    for (let count = 2; ; count++) {
      try {
        await writeFile(path, image, { flag: out === undefined ? 'wx' : 'w' });
        return path;
      } catch (e) {
        // Another image was taken during the same second.
        if (out !== undefined || (e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        path = resolve(`${name}-${count}.png`);
      }
    }
  } catch (e) {
    throw new ToolError('bad_usage', `Cannot write ${path}: ${toToolError(e).message}`, {
      hint: 'Give the path of a file that can be written, with --out.',
    });
  }
}

/**
 * Prints the entries of the console as they come, until the time given has passed, if any, or until something other
 * than a passing problem stops it. Gives this problem.
 */
async function follow(
  { since, timeoutMs = Infinity }: Flags,
  ask: Ask,
  out: Output,
): Promise<Envelope<unknown> | undefined> {
  const end = performance.now() + timeoutMs;
  let state: 'new' | 'following' | 'interrupted' = 'new';
  // Only loaded for a terminal: a program gets its result sooner without it.
  const { resultText } = out.style ? await import('./views/result.js') : {};
  for (;;) {
    const startedAt = Date.now();
    const leftMs = Math.max(1, Math.ceil(end - performance.now()));
    const answer = await ask<Answers['console']>({ since }, leftMs)
      .catch((e: unknown) => fail(e, { startedAt }));
    if (answer.ok) {
      const { entries, cursor } = answer.data;
      if (since !== undefined && cursor < since) {
        // This number came from a service that has stopped since: the next one has started again from 1.
        since = undefined;
        continue;
      }
      if (state === 'new' && out.canWait) out.note('Following the console. Ctrl+C to stop.');
      for (const entry of entries) {
        const { style } = out;
        const text = style && resultText
          ? resultText('console', { ...answer, data: { entries: [entry] } }, {}, style)
          : toJson(entry);
        if (!await out.print(text)) return undefined;
      }
      since = cursor;
      state = 'following';
    } else {
      const { code, retryable, message } = answer.error;
      const isLate = code === 'timeout' && performance.now() + FOLLOW_MS >= end;
      if (state === 'new' || !(retryable || isLate)) return answer;
      if (isLate) return undefined;
      if (state === 'following') out.warn(`${message}. Still trying`);
      state = 'interrupted';
    }
    await sleep(Math.max(0, Math.min(FOLLOW_MS, end - performance.now())));
    if (performance.now() >= end) return undefined;
  }
}

/** Without any place, that of an element is only known by the page. */
export function gestureOf([kind, ...numbers]: string[], ms = 0): Gesture | ElementGesture {
  if (numbers.length === 0) return kind === 'hold' ? { kind, ms } : { kind: 'tap' };
  const [a = 0, b = 0, c = 0, d = 0] = numbers.map(Number);
  switch (kind) {
    case 'hold':
      return { kind, x: a, y: b, ms };
    case 'swipe':
      return { kind, from: [a, b], to: [c, d], ms };
    case 'pinch':
      return { kind, center: [a, b], startDistance: c, endDistance: d, ms };
    default:
      return { kind: 'tap', x: a, y: b };
  }
}
