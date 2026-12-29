import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import type { Config } from '../../src/core/config.js';
import type { Envelope, Fail, Ok } from '../../src/core/envelope.js';
import { withTimeout } from '../../src/core/errors.js';
import { isAlive } from '../../src/core/state.js';
import { version as ownVersion } from '../../src/core/version.js';
import { sweepOrphanBrowsers } from '../../src/drivers/local-chrome.js';
import { cleanUp, type Cleanable } from './cleanup.js';
import { freePort } from './network.js';
import { stopsWithin, tempDir } from './system.js';

const ROOT = join(import.meta.dirname, '..', '..');
const MAIN = join(ROOT, 'dist', 'cli', 'main.js');
const TERMINAL = new URL('terminal.js', import.meta.url).href;
const RUN_LIMIT_MS = 90_000;

// "npm test" does it once for the whole suite: a test must not replace these files while another one runs them.
if (!existsSync(MAIN)) throw new Error('These tests run what users run. Run "npm run build" first.');

export interface Result { code: number | null; stdout: string; stderr: string }

/** What a command finds in place of its output and of its error output. */
export interface FakeTerminal {
  columns?: number;
  colours?: number;
  streams?: ('stdout' | 'stderr')[];
  /** Whether it is that of a build server. */
  isCi?: boolean;
  /** Ends each part of the output that is written at once with a form feed. */
  marksWrites?: boolean;
}

/**
 * A directory where the commands run like those of a user, with a configuration that uses no fixed port and no adb, and
 * a service of its own that is stopped at the end.
 */
export async function newProject(t: Cleanable, { local }: { local?: Partial<Config['local']> } = {}) {
  // On macOS, the temporary directory is reached through a link, which a command does not see in its own directory. On
  // Windows, its name can be a short one, such as RUNNER~1, which the messages do not always repeat.
  const root = realpathSync.native(tempDir(t));
  const [home, dir] = [join(root, 'home'), join(root, 'project')];
  mkdirSync(dir);
  writeFileSync(join(dir, 'cdphone.config.json'), JSON.stringify({
    serve: { port: 0 },
    gateway: { basePort: await freePort() },
    local,
  }));

  // Neither the phones nor the choices of whoever runs the tests.
  const chosen = { CDPHONE_HOME: home, CDPHONE_ADB: 'no-adb-here', CDPHONE_TARGET: undefined };
  const options = () => ({ cwd: dir, env: { ...process.env, ...chosen } });
  const start = (...args: string[]) => (
    spawn(process.execPath, [MAIN, ...args], { ...options(), stdio: ['ignore', 'pipe', 'pipe'] })
  );
  /** The same, with a standard input that stays open until the test ends it. */
  const startWithInput = (...args: string[]) => {
    const child = spawn(process.execPath, [MAIN, ...args], { ...options(), stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});
    return child;
  };
  /** The same, with an open file in place of the pipe that carries the result. */
  const startInto = (file: number, ...args: string[]) => (
    spawn(process.execPath, [MAIN, ...args], { ...options(), stdio: ['ignore', file, 'pipe'] })
  );
  /** The same, with pipes that the command takes for a recent terminal. */
  const startInTerminal = (terminal: FakeTerminal, ...args: string[]) => {
    const { cwd, env } = options();
    return spawn(process.execPath, ['--import', TERMINAL, MAIN, ...args], {
      cwd,
      env: {
        ...env,
        FAKE_TERMINAL: JSON.stringify(terminal),
        TERM: 'xterm-256color',
        LC_ALL: 'C.UTF-8',
        // These tests can run on a build server themselves.
        CI: terminal.isCi ? 'true' : undefined,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  };
  const resultOf = async (
    child: ChildProcessByStdio<Writable | null, Readable, Readable>,
    args: string[],
  ): Promise<Result> => {
    // Also waits for the end of the output, which a service that inherited it would keep open.
    const ended = Promise.all([text(child.stdout), text(child.stderr), once(child, 'close')]);
    const [stdout, stderr, [code]] = await withTimeout(ended, RUN_LIMIT_MS, `cdphone ${args.join(' ')}`);
    return { stdout, stderr, code };
  };
  const run = (...args: string[]) => resultOf(start(...args), args);
  /** The same for a command that reads this text on its standard input. */
  const runWithInput = (input: string, ...args: string[]) => {
    const child = startWithInput(...args);
    child.stdin.end(input);
    return resultOf(child, args);
  };
  const runInTerminal = (terminal: FakeTerminal, ...args: string[]) => (
    resultOf(startInTerminal(terminal, ...args), args)
  );
  const answer = async (...args: string[]) => {
    const result = await run(...args);
    return { ...result, envelope: JSON.parse(result.stdout) as Envelope<any> };
  };
  /** The answer to a command that must succeed. */
  const call = async (...args: string[]): Promise<Ok<any>> => {
    const { code, envelope, stderr } = await answer(...args);
    if (envelope.ok && code === 0) return envelope;
    throw new Error(`cdphone ${args.join(' ')} exited with ${code}: ${JSON.stringify(envelope)} ${stderr}`);
  };
  /** The answer to a command that must fail. */
  const failure = async (...args: string[]): Promise<Fail['error'] & { exitCode: number | null }> => {
    const { code, envelope } = await answer(...args);
    if (!envelope.ok) return { ...envelope.error, exitCode: code };
    throw new Error(`cdphone ${args.join(' ')} succeeded: ${JSON.stringify(envelope)}`);
  };
  /** The process of the service, read from the files of this project only. */
  const servicePid = (name = 'state.json'): number | undefined => {
    const file = join(home, name);
    const text = existsSync(file) && readFileSync(file, 'utf8');
    if (!text) return undefined;
    const content = JSON.parse(text) as number | { pid: number };
    return typeof content === 'number' ? content : content.pid;
  };

  /** Makes the commands talk to a site that stands in for the service, as if it were the given process. */
  const pretend = (site: string, pid = process.pid, version = ownVersion) => {
    mkdirSync(home, { recursive: true });
    const controlPort = Number(new URL(site).port);
    const state = { pid, controlPort, token: 'a'.repeat(64), startedAt: '2026-01-02T03:04:05.000Z', version };
    writeFileSync(join(home, 'state.json'), JSON.stringify(state));
  };

  cleanUp(t, async () => {
    // A service whose start was given up ends by itself.
    const abandoned = servicePid('starting.lock');
    if (abandoned !== undefined) await stopsWithin(abandoned, RUN_LIMIT_MS);
    const { code } = await run('down');
    const pid = servicePid();
    if (code !== 0 && pid !== undefined && pid !== process.pid && isAlive(pid)) {
      process.kill(pid, 'SIGKILL');
      await stopsWithin(pid, 10_000);
    }
    await sweepOrphanBrowsers(join(home, 'profiles'));
  });
  return {
    home, dir, start, startInto, startInTerminal, startWithInput, resultOf, run, runInTerminal, runWithInput, answer,
    call, failure, servicePid, pretend,
  };
}
