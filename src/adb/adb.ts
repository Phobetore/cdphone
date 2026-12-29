import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import {
  hintFor, isTimeout, MAX_DELAY_MS, ToolError, toToolError, withTimeout, type ErrorCode,
} from '../core/errors.js';
import { isFile } from '../core/files.js';
import { PNG_SIGNATURE } from '../core/png.js';
import { excerptOf, withoutLogins } from '../core/text.js';
import { parseDevices, parseReverses, type AdbDevice } from './parse.js';
import { NoAnswer, Refusal, reverseOnLocalhost, type ServerAddress } from './server.js';

export type Exec = (args: string[], opts: { timeoutMs: number }) => Promise<ExecResult>;

interface ExecResult { code: number; stdout: Buffer; stderr: string }

const WINDOWS = process.platform === 'win32';
const PROGRAM = WINDOWS ? 'adb.exe' : 'adb';
const OUTPUT_LENGTH = 2000;
/** The server has just answered another command when it is asked for a port. */
const SERVER_LIMIT_MS = 3000;
/** It can still be busy for a moment, and what adb does without it opens the port to every network of the phone. */
const SERVER_ATTEMPTS = 2;
/** Where Android Studio installs the SDK, in the home directory. It sets no variable that tells it. */
const SDK_AT_HOME: { [platform in NodeJS.Platform]?: string[] } = {
  darwin: ['Library', 'Android', 'sdk'], linux: ['Android', 'Sdk'],
};

/** The path of adb, or null. A path given explicitly, or by CDPHONE_ADB, is never replaced by another adb. */
export function findAdb(explicit?: string | null, platform: NodeJS.Platform = process.platform): string | null {
  const chosen = explicit || process.env.CDPHONE_ADB;
  if (chosen) return isFile(chosen) ? resolve(chosen) : null;
  const { ANDROID_HOME, ANDROID_SDK_ROOT, LOCALAPPDATA } = process.env;
  const atHome = SDK_AT_HOME[platform];
  const directories = [
    ...pathEntries(),
    ...(ANDROID_HOME ? [join(ANDROID_HOME, 'platform-tools')] : []),
    ...(ANDROID_SDK_ROOT ? [join(ANDROID_SDK_ROOT, 'platform-tools')] : []),
    ...(LOCALAPPDATA ? [join(LOCALAPPDATA, 'Android', 'Sdk', 'platform-tools')] : []),
    ...(atHome ? [join(homedir(), ...atHome, 'platform-tools')] : []),
  ];
  return directories.map((dir) => resolve(dir, PROGRAM)).find(isFile) ?? null;
}

/** What to say when "findAdb" gives nothing. */
export function withoutAdb(explicit?: string | null, advice = ''): ToolError {
  const { CDPHONE_ADB } = process.env;
  const path = explicit || CDPHONE_ADB;
  if (!path) {
    const hint = hintFor('adb_not_found') + advice;
    return new ToolError('adb_not_found', 'adb was not found on this computer', { hint });
  }
  const [message, name, removal] = explicit
    ? [`There is no adb at ${explicit}`, 'android.adbPath', 'remove it']
    : [`CDPHONE_ADB is set, but there is no adb at ${resolve(path)}`, 'CDPHONE_ADB', 'unset it'];
  // Often the directory of adb instead of adb itself.
  const inside = resolve(path, PROGRAM);
  const sample = isFile(inside) ? inside : `.../platform-tools/${PROGRAM}`;
  return new ToolError('adb_not_found', message, {
    hint: `Correct ${name}, which must name the program itself, such as ${sample}, or ${removal} to use the adb of `
      + `this computer.${advice}`,
  });
}

function pathEntries(): string[] {
  const path = process.env.PATH ?? '';
  if (!WINDOWS) return path.split(delimiter).filter(Boolean);
  // An entry can be in quotes, and can then contain a semicolon.
  return (path.match(/(?:"[^"]*"|[^;"])+/g) ?? []).map((entry) => entry.replaceAll('"', '')).filter(Boolean);
}

/** Runs the adb program at this path. */
export function realExec(adbPath: string): Exec {
  let server: ServerStart | undefined;
  const forget = (start: ServerStart) => { if (server === start) server = undefined; };

  // The commands share one start, and each of them waits for as long as it can. The last one to give up stops it.
  const waitForServer = async (timeoutMs: number): Promise<ServerStart> => {
    const start = server ??= startServer(adbPath);
    start.waiting++;
    try {
      // Without a server, the command still runs: it tries to start one too, and says what goes wrong.
      if (!await withTimeout(start.succeeded, timeoutMs, 'adb start-server')) forget(start);
      return start;
    } catch (e) {
      if (!isTimeout(e) || start.waiting === 1) {
        forget(start);
        start.stop();
      }
      throw e;
    } finally {
      start.waiting--;
    }
  };

  return async (args, { timeoutMs }) => {
    const deadline = performance.now() + timeoutMs;
    try {
      const start = await waitForServer(timeoutMs);
      const result = await run(adbPath, args, deadline - performance.now());
      if (result) return result;
      // The server may be what did not answer, or be stopped by the user as advised below.
      forget(start);
    } catch (e) {
      if (!isTimeout(e)) throw cannotRun(adbPath, args, e as NodeJS.ErrnoException);
    }
    throw new ToolError('timeout', `${commandLine(args)} did not finish within ${timeoutMs} ms`, {
      hint: 'Check the cable and that the phone still responds, then run "adb kill-server". '
        + 'To allow more time, set timeouts.adbMs in cdphone.config.json.',
    });
  };
}

interface ServerStart {
  succeeded: Promise<boolean>;
  /** How many commands wait for it. */
  waiting: number;
  stop(): void;
}

/**
 * A command starts the server if needed, and on Windows the server can then keep the output of that command open for as
 * long as it runs. Started here on its own, it has no output to hold.
 */
function startServer(adbPath: string): ServerStart {
  let child: ChildProcess | undefined;
  const succeeded = new Promise<boolean>((done, reject) => {
    child = spawn(adbPath, ['start-server'], { stdio: 'ignore', windowsHide: true });
    child.on('error', reject);
    child.on('exit', (code) => done(code === 0));
  });
  return { succeeded, waiting: 0, stop: () => { child?.kill('SIGKILL'); } };
}

/** The command as it appears in messages. An address to open can be very long. */
function commandLine(args: string[]): string {
  return excerptOf(`adb ${args.join(' ')}`);
}

/** What is kept of an output, for the details of an error. Nothing else looks for a login there. */
function outputOf(text: string): string {
  return withoutLogins(text.slice(0, OUTPUT_LENGTH), { isCut: text.length > OUTPUT_LENGTH });
}

function cannotRun(adbPath: string, args: string[], { code, message }: NodeJS.ErrnoException): ToolError {
  if (code === 'ENOENT' || code === 'EACCES') {
    const hint = code === 'ENOENT' ? undefined : 'This file is not a program, or you do not have the right to run it. '
      + 'Correct the path of adb, in CDPHONE_ADB or android.adbPath, or install adb again.';
    return new ToolError('adb_not_found', `${adbPath} cannot be run: ${message}`, { hint });
  }
  return new ToolError('internal', `${adbPath} cannot run "${commandLine(args)}": ${message}`, {
    hint: 'Run this command in a terminal to see what is wrong. If adb does not start there either, install it again, '
      + 'or correct its path, in CDPHONE_ADB or android.adbPath.',
  });
}

/** Resolves to undefined when the time is up. */
function run(adbPath: string, args: string[], timeoutMs: number): Promise<ExecResult | undefined> {
  if (timeoutMs <= 0) return Promise.resolve(undefined);
  return new Promise((done, reject) => {
    execFile(adbPath, args, {
      encoding: 'buffer',
      maxBuffer: Infinity,
      windowsHide: true,
      timeout: Math.min(Math.ceil(timeoutMs), MAX_DELAY_MS),
      killSignal: 'SIGKILL',
    }, (error, stdout, stderr) => {
      if (typeof error?.code === 'string') return reject(error);
      // If the server was stopped and this command started it again, the output stays open until the time limit.
      // The command itself has ended by then, with an exit code, and its output is complete.
      if (error?.killed && error.signal) return done(undefined);
      done({ code: error ? error.code ?? 1 : 0, stdout, stderr: stderr.toString() });
    });
  });
}

// Only whole phrases of adb itself: the commands run on the phone write to the same place, and a shell that does not
// know a command also says "not found".
const FAILURES: [pattern: RegExp, code: ErrorCode][] = [
  [/^.*device unauthorized.*$/m, 'device_unauthorized'],
  [/^.*(?:device offline|device still |device (?:'.*' )?not found|no devices|error: closed).*$/m, 'device_offline'],
  [/^.*cannot bind.*$/m, 'port_in_use'],
];

function failure(args: string[], result: ExecResult, otherwise = `exit code ${result.code}`): ToolError {
  const command = commandLine(args);
  const [stdout, stderr] = [outputOf(result.stdout.toString()), outputOf(result.stderr)];
  const details = { exitCode: result.code, stdout, stderr };
  for (const [pattern, code] of FAILURES) {
    const line = pattern.exec(result.stderr)?.[0];
    if (line) return new ToolError(code, `${command}: ${line}`, { retryable: code === 'device_offline', details });
  }
  // Some commands of the phone write their errors on the standard output.
  return new ToolError('internal', `${command}: ${stderr.trim() || stdout.trim() || otherwise}`, {
    hint: 'Run this command in a terminal to see what is wrong. "adb kill-server" makes adb start afresh.',
    details,
  });
}

const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');

interface AdbOptions {
  /** Where the server of adb listens. Without it, the ports of the phones are open on all of their networks. */
  server?: ServerAddress;
  log?: (line: string) => void;
}

export class Adb {
  constructor(
    private readonly exec: Exec,
    private readonly timeoutMs: number,
    private readonly opts: AdbOptions = {},
  ) {}

  /** The version of the platform-tools, or that of adb itself if it is too old to tell. */
  async version(): Promise<string> {
    const text = await this.text(['version']);
    return (/^Version (\S+)/m.exec(text) ?? /version (\S+)/.exec(text))?.[1] ?? text.trim();
  }

  async devices(): Promise<AdbDevice[]> {
    return parseDevices(await this.text(['devices', '-l']));
  }

  shell(serial: string, command: string): Promise<string> {
    return this.text(['-s', serial, 'shell', command]);
  }

  /** Port 0 lets adb choose a free port. Returns the port. */
  async forward(serial: string, localPort: number, abstractSocket: string): Promise<number> {
    const args = ['-s', serial, 'forward', `tcp:${localPort}`, `localabstract:${abstractSocket}`];
    const result = await this.execute(args);
    const port = localPort || Number(result.stdout.toString());
    if (!port) throw failure(args, result, 'adb did not print the port it chose');
    return port;
  }

  /** The ports open for all the phones, each as "<serial> tcp:<port> localabstract:<socket>". */
  async listForwards(): Promise<string[]> {
    return (await this.text(['forward', '--list'])).split(/\r?\n/);
  }

  async removeForward(serial: string, localPort: number): Promise<void> {
    await this.remove(['-s', serial, 'forward', '--remove', `tcp:${localPort}`]);
  }

  /**
   * Opens this port on the localhost of the phone. Fails when it already leads somewhere. If the server of adb does not
   * do it, adb opens the port on every network of the phone.
   */
  async reverse(serial: string, devicePort: number, hostPort: number): Promise<void> {
    const { server, log = () => {} } = this.opts;
    let problem = server ? undefined : 'ADB_SERVER_SOCKET does not name a port';
    let mayBeOpen = false;
    for (let count = 0; server && count < SERVER_ATTEMPTS; count++) {
      const attempt = await this.#reverseOnLocalhost(server, serial, devicePort, hostPort);
      if (attempt.problem === undefined) return;
      // The first one: what comes next can be a consequence of it.
      problem ??= attempt.problem;
      mayBeOpen ||= attempt.mayBeOpen === true;
      if (attempt.isRefused) break;
    }
    try {
      await this.text(['-s', serial, 'reverse', '--no-rebind', `tcp:${devicePort}`, `tcp:${hostPort}`]);
    } catch (e) {
      // The phone had opened it for the server, without the answer coming back in time.
      const isOpen = mayBeOpen && toToolError(e).message.includes('cannot rebind')
        && await this.#leadsTo(serial, devicePort, hostPort);
      if (!isOpen) throw e;
      return;
    }
    log(`${serial}: port ${devicePort} can be open on every network of the phone, as adb had to open it without its `
      + `server: ${problem}`);
  }

  /** Gives what went wrong, if anything, whether to ask again is of no use, and whether the port may be open anyway. */
  async #reverseOnLocalhost(
    server: ServerAddress,
    serial: string,
    devicePort: number,
    hostPort: number,
  ): Promise<{ problem?: string; isRefused?: boolean; mayBeOpen?: boolean }> {
    try {
      const limitMs = Math.min(SERVER_LIMIT_MS, Math.floor(this.timeoutMs / (SERVER_ATTEMPTS + 1)));
      const port = await reverseOnLocalhost(server, serial, devicePort, hostPort, limitMs);
      if (port === devicePort) return {};
      if (await this.#leadsTo(serial, port, hostPort)) await this.removeReverse(serial, port);
      return { problem: `the phone has opened port ${port} instead`, isRefused: true };
    } catch (e) {
      return { problem: toToolError(e).message, isRefused: e instanceof Refusal, mayBeOpen: e instanceof NoAnswer };
    }
  }

  async #leadsTo(serial: string, devicePort: number, hostPort: number): Promise<boolean> {
    return (await this.listReverses(serial)).get(devicePort) === `tcp:${hostPort}`;
  }

  /** Where the ports of the phone lead, whoever has opened them. */
  async listReverses(serial: string): Promise<Map<number, string>> {
    return parseReverses(await this.text(['-s', serial, 'reverse', '--list']));
  }

  async removeReverse(serial: string, devicePort: number): Promise<void> {
    await this.remove(['-s', serial, 'reverse', '--remove', `tcp:${devicePort}`]);
  }

  async screencap(serial: string): Promise<Buffer> {
    const args = ['-s', serial, 'exec-out', 'screencap', '-p'];
    const result = await this.execute(args);
    const output = result.stdout;
    // exec-out succeeds whatever happens on the phone, and puts the messages of the command in its output. A phone
    // with two screens gets a warning before the image.
    const start = output.indexOf(PNG_SIGNATURE);
    if (start === -1) throw failure(args, result, 'no image');
    const end = output.lastIndexOf(PNG_END);
    if (end === -1) {
      const message = `${commandLine(args)}: the image stops before its end`;
      throw new ToolError('device_offline', message, { retryable: true });
    }
    return output.subarray(start, end + PNG_END.length);
  }

  private async text(args: string[]): Promise<string> {
    return (await this.execute(args)).stdout.toString();
  }

  // adb drops the ports of a phone that is unplugged.
  private async remove(args: string[]): Promise<void> {
    await this.execute(args, /listener '.*' not found/);
  }

  private async execute(args: string[], harmless?: RegExp): Promise<ExecResult> {
    const result = await this.exec(args, { timeoutMs: this.timeoutMs });
    if (result.code !== 0 && !harmless?.test(result.stderr)) throw failure(args, result);
    return result;
  }
}
