#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { Adb, findAdb, realExec } from '../adb/adb.js';
import { loadConfig } from '../core/config.js';
import { fail, ok, type Envelope } from '../core/envelope.js';
import { LESS_DATA, ToolError } from '../core/errors.js';
import { isFile } from '../core/files.js';
import type { CheckResult } from '../doctor/checks.js';
import { callService } from '../service/client.js';
import { parseCli, textAskedFor, type Flags } from './args.js';
import { runOnService, type Output } from './commands.js';
import { down, up } from './lifecycle.js';
import { exitCodeOf, render } from './output.js';

const RESULT_LOST = 3;

const { stdout, stderr } = process;
/** What has ended the output, if anything. */
let problem: NodeJS.ErrnoException | undefined;
const out: Output = {
  print: async (line) => {
    if (!problem) await write(`${line}\n`).catch((e: NodeJS.ErrnoException) => { problem = e; });
    return !problem;
  },
  note: (message) => { stderr.write(`${message}\n`); },
  warn: (message) => { out.note(`warning: ${message}`); },
};
// The callback of write tells it too.
stdout.on('error', () => {});

const argv = process.argv.slice(2);
const startedAt = Date.now();
let command = '';
// Known even when the arguments make no sense.
let json = argv.includes('--json');
let stopped: Promise<void> | undefined;
/** The exit code of a command that did its work, and has a problem to tell. */
let verdict = 0;

let envelope = await run().catch((e: unknown) => fail(e, { startedAt }));
if (envelope) {
  let text: string;
  try {
    text = toText(envelope);
  } catch (e) {
    envelope = fail(e instanceof RangeError ? tooLong(e) : e, { target: envelope.target, startedAt });
    text = toText(envelope);
  }
  await out.print(text);
}
const exitCode = isResultLost() ? RESULT_LOST : (envelope && exitCodeOf(envelope)) || verdict;
await stopped;
process.exit(exitCode);

function toText(env: Envelope<unknown>): string {
  const isTTY = stdout.isTTY === true;
  return render(command, env, { json, isTTY, hasColors: isTTY && stdout.hasColors() });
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
  stderr.write(`error: the result cannot be written: ${problem.message}\n`);
  return true;
}

/** Gives what remains to be printed, if anything. */
async function run(): Promise<Envelope<unknown> | undefined> {
  const text = textAskedFor(argv);
  if (text !== undefined) {
    await out.print(text);
    return undefined;
  }
  const parsed = parseCli(argv);
  const { flags } = parsed;
  ({ command } = parsed);
  ({ json } = flags);
  switch (command) {
    case 'up': {
      const { data, warnings, ...started } = await up(flags);
      ({ stopped } = started);
      for (const warning of warnings) out.warn(warning);
      return ok(data, { startedAt });
    }
    case 'down': {
      const data = await down(flags);
      for (const warning of data.warnings ?? []) out.warn(warning);
      return ok(data, { startedAt });
    }
    case 'doctor': {
      const { checks, exitCode } = await doctor(flags);
      verdict = exitCode;
      return ok({ checks }, { startedAt });
    }
    default:
      return runOnService(parsed, out, argv);
  }
}

async function doctor({ target, timeoutMs }: Flags): Promise<{ checks: CheckResult[]; exitCode: number }> {
  const config = await loadConfig(process.cwd(), { timeouts: { commandMs: timeoutMs } });
  const { android, timeouts: { adbMs, commandMs } } = config;
  const adbPath = findAdb(android.adbPath);
  const adb = adbPath === null ? null : new Adb(realExec(adbPath), Math.min(adbMs, commandMs));
  // The other commands start faster without it.
  const { doctorExitCode, runDoctor } = await import('../doctor/checks.js');
  const checks = await runDoctor({ config, adb, call: callService, target });
  return { checks, exitCode: doctorExitCode(checks) };
}
