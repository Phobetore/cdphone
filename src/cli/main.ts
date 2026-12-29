#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { Adb, findAdb, realExec } from '../adb/adb.js';
import { loadConfig } from '../core/config.js';
import { fail, ok, type Envelope } from '../core/envelope.js';
import { LESS_DATA, ToolError } from '../core/errors.js';
import { isFile } from '../core/files.js';
import type { CheckResult } from '../doctor/checks.js';
import { callService } from '../service/client.js';
import { Misuse, parseCli, plainAnswer, questionIn, type Flags, type Parsed } from './args.js';
import { runOnService, type Output } from './commands.js';
import { down, up } from './lifecycle.js';
import { exitCodeOf, toJson } from './output.js';
import { paragraph } from './ui/layout.js';
import { createStyle, lookOf } from './ui/style.js';
import { printable } from './ui/text.js';
import { createWait } from './ui/wait.js';

const RESULT_LOST = 3;

const { stdout, stderr } = process;
/** What has ended the output, if anything. */
let problem: NodeJS.ErrnoException | undefined;
/**
 * What happens besides the result is only laid out for a terminal that can erase a line. A build server can give one to
 * its commands, but then keeps everything in its log.
 */
const canWait = stderr.isTTY === true && process.env.TERM !== 'dumb' && !isOnBuildServer(process.env.CI);
const wait = createWait((text) => { stderr.write(text); }, () => createStyle(lookOf(stderr)));
const out: Output = {
  // Read again each time: the window can change.
  get style() { return stdout.isTTY && !json ? createStyle(lookOf(stdout)) : undefined; },
  canWait,
  print: async (line) => {
    wait.stop();
    if (!problem) await write(`${line}\n`).catch((e: NodeJS.ErrnoException) => { problem = e; });
    return !problem;
  },
  note: (message) => { tell(message); },
  warn: (message) => { tell(message, 'warning'); },
  wait: (what) => { if (canWait) wait.start(what); },
};
// The callback of write tells it too.
stdout.on('error', () => {});

const argv = process.argv.slice(2);
const startedAt = Date.now();
let parsed: Parsed | undefined;
// Known even when the arguments make no sense.
let json = argv.includes('--json');
let stopped: Promise<void> | undefined;
/** The exit code of a command that did its work, and has a problem to tell. */
let verdict = 0;

let envelope = await run().catch((e: unknown) => (
  fail(e instanceof Misuse && out.style ? e.toShort() : e, { startedAt })
));
if (envelope) {
  let text: string;
  try {
    text = await toText(envelope);
  } catch (e) {
    envelope = fail(e instanceof RangeError ? tooLong(e) : e, { target: envelope.target, startedAt });
    text = await toText(envelope);
  }
  const isRead = await out.print(text);
  // This takes a while, and nobody has to wait for it to know where the image is.
  if (isRead && envelope.ok && parsed?.command === 'shot') {
    await draw(envelope.data as { path: string }, parsed.flags);
  }
}
wait.stop();
const exitCode = isResultLost() ? RESULT_LOST : (envelope && exitCodeOf(envelope)) || verdict;
await stopped;
process.exit(exitCode);

async function toText(env: Envelope<unknown>): Promise<string> {
  const { style } = out;
  if (!style) return toJson(env);
  // Only loaded for a terminal: a program gets its result sooner without them.
  const [{ detailsOf }, { resultText }] = await Promise.all([import('./details.js'), import('./views/result.js')]);
  const details = parsed && env.ok ? await detailsOf(parsed, env.target).catch(() => ({})) : {};
  return resultText(parsed?.command ?? '', env, details, style);
}

async function draw({ path }: { path: string }, { noPreview }: Flags): Promise<void> {
  const { style } = out;
  if (!style?.hasImages || noPreview) return;
  const { drawingOf } = await import('./details.js');
  const drawing = await drawingOf(path, style).catch(() => undefined);
  if (drawing !== undefined) await out.print(drawing);
}

/** Travis, GitHub, GitLab and most of the others set this variable. */
function isOnBuildServer(ci = ''): boolean {
  return !['', '0', 'false'].includes(ci);
}

/** Writes on the error output, which can be a terminal even when the result goes elsewhere. */
function tell(message: string, kind?: 'warning' | 'error'): void {
  wait.stop();
  const text = stderr.isTTY ? printable(message) : message;
  if (!canWait) {
    stderr.write(`${kind ? `${kind}: ` : ''}${text}\n`);
    return;
  }
  const { columns, dim, yellow, red, cyan } = createStyle(lookOf(stderr));
  const lines = kind
    ? paragraph(`${kind}: ${text}`, columns, 0, cyan).map((line, i) => (
      i === 0 ? line.replace(`${kind}:`, kind === 'warning' ? yellow : red) : line
    ))
    : paragraph(text, columns, 0).map(dim);
  stderr.write(`${lines.join('\n')}\n`);
}

/** In ASCII, a text can take six times as many characters, which can be more than the longest one of Node. */
function tooLong({ message }: RangeError): ToolError {
  return new ToolError('page_exception', `The answer cannot be printed: ${message}`, { hint: LESS_DATA });
}

function write(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (isFile(stdout.fd)) {
      // The stream would not tell that the disk only had room for the beginning of the text.
      writeFileSync(stdout.fd, text);
      resolve();
    } else {
      stdout.write(text, (e) => (e ? reject(e) : resolve()));
    }
  });
}

/** The one who reads may stop first, as with "| head -1". Any other problem is told. */
function isResultLost(): boolean {
  // Windows says EOF.
  if (!problem || problem.code === 'EPIPE' || problem.code === 'EOF') return false;
  tell(`the result cannot be written: ${problem.message}`, 'error');
  return true;
}

/** Gives what remains to be printed, if anything. */
async function run(): Promise<Envelope<unknown> | undefined> {
  const question = questionIn(argv);
  if (question) {
    const { style } = out;
    await out.print(style ? (await import('./help.js')).helpText(question, style) : plainAnswer(question));
    return undefined;
  }
  parsed = parseCli(argv);
  const { command, flags } = parsed;
  ({ json } = flags);
  switch (command) {
    case 'up': {
      const { data, ...started } = await up(flags, out);
      ({ stopped } = started);
      return ok(data, { startedAt });
    }
    case 'down': {
      out.wait('Stopping the service');
      const data = await down(flags);
      for (const warning of data.warnings ?? []) out.warn(warning);
      return ok(data, { startedAt });
    }
    case 'doctor': {
      const checks = await doctor(flags);
      return out.style ? undefined : ok({ checks }, { startedAt });
    }
    default:
      return runOnService(parsed, out, argv);
  }
}

/** In a terminal, prints each result as it comes, then what to conclude. */
async function doctor({ target: named, timeoutMs }: Flags): Promise<CheckResult[]> {
  const config = await loadConfig(process.cwd(), { timeouts: { commandMs: timeoutMs } }, out.warn);
  const target = named ?? config.target ?? undefined;
  const { android, timeouts: { adbMs, commandMs } } = config;
  const adbPath = findAdb(android.adbPath);
  const adb = adbPath === null ? null : new Adb(realExec(adbPath), Math.min(adbMs, commandMs));
  // The other commands start faster without it.
  const [{ doctorExitCode, runDoctor }, { activityOf, checkLines, verdictLines }] = await Promise.all([
    import('../doctor/checks.js'), import('./views/doctor.js'),
  ]);
  /** What the command to try has to give to -t, as far as is known without the service. */
  let choice: string | undefined;
  const checks = await runDoctor({
    config,
    adb,
    call: callService,
    target,
    onStart: (id) => out.wait(activityOf(id)),
    onResult: (result) => { if (out.style) void out.print(checkLines(result, out.style).join('\n')); },
    onChoice: (selector) => { choice = selector; },
  });
  verdict = doctorExitCode(checks);
  const { style } = out;
  if (style) {
    const { findSelector } = await import('./details.js');
    // The command to try has to work as it is. The checks have just looked for the browsers that are not open.
    const isClosed = checks.some(({ id, skipped }) => id === 'browsers' && skipped);
    const isKnown = target !== undefined || verdict !== 0;
    const selector = isKnown ? named : (isClosed && choice) || await findSelector().catch(() => choice);
    await out.print(verdictLines(checks, selector, style).join('\n'));
  }
  return checks;
}
