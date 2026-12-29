import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, type Dirent } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../cdp/client.js';
import { ToolError, toToolError, withTimeout } from '../core/errors.js';
import { isFile, realPathOf } from '../core/files.js';
import { isAlive } from '../core/state.js';

export interface LaunchedChrome {
  port: number;
  base: string;
  /** Of the browser itself, which the program that was run may only have started. */
  pid: number;
  /**
   * What the system says of its process. On a busy computer, Windows can leave its port open for a while after its end.
   */
  isRunning(): boolean;
  kill(): Promise<void>;
}

export interface LaunchOptions {
  chromePath: string;
  headless: boolean;
  /** A value of Chrome's --use-angle switch, or "default" to let the browser choose. */
  backend: string;
  timeoutMs: number;
  /** Where the temporary profile is created. Defaults to the temporary directory of the system. */
  profileRoot?: string;
  /**
   * Receives the work that goes on once the launch has failed: ending the program and the browser that it may have
   * started, then removing the profile. This can take half a minute, and the error does not wait for it.
   */
  onCleanUp?: (work: Promise<void>) => void;
  /** More command-line switches. Only the tests use this. */
  switches?: string[];
}

/** The service keeps the configuration and the environment that it was started with. */
const RESTART = 'Then run "cdphone down" and "cdphone up".';
const PROFILE_PREFIX = 'cdphone-chrome-';
/** Where a browser writes its address once its port is open. */
const PORT_FILE = 'DevToolsActivePort';
/** On Windows, Chrome holds this file for as long as it runs, and nothing can remove it meanwhile. */
const LOCK_FILE = 'lockfile';
const POLL_MS = 25;
const NETWORK_LIMIT_MS = 10_000;
const ASK_AGAIN_MS = 250;
const EXIT_LIMIT_MS = 3000;
/** How much longer to wait for the port of a browser that may still be starting, once its launch is given up. */
const LATE_LIMIT_MS = 5000;
/** How long the end of a process can take to be known here, once its connections are closed. */
const NEWS_LIMIT_MS = 1000;
// Windows only releases the files of a browser once each of its threads has had a processor to end on. A busy computer
// can take longer than this: the profile then waits for the next sweep.
const REMOVE_LIMIT_MS = 15_000;
const REMOVE_RETRY_MS = 50;
const SWEEP_LIMIT_MS = 10_000;
const LOG_LENGTH = 4000;
const CORE_FILTER = '/proc/self/coredump_filter';
/** What Chromium writes on Linux before it aborts. */
const NO_SANDBOX = 'No usable sandbox!';
const BUSY_HINT = 'if this computer was only busy, run the command again in a minute.';
const SANDBOX_HINT = 'Some versions of Linux, such as the recent ones of Ubuntu, only allow this to browsers that they '
  + 'know. Install Chrome from the package at https://www.google.com/chrome/, and remove CDPHONE_CHROME and '
  + 'local.chromePath if they name another browser. Or allow this one, as explained at '
  + `https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md. ${RESTART}`;

export function findChrome(explicit?: string | null): string {
  if (explicit) {
    if (isFile(explicit)) return explicit;
    throw new ToolError('chrome_not_found', `There is no browser at ${explicit}`, {
      hint: `Correct this path, or leave it out to use a browser installed on this computer. ${RESTART}`,
    });
  }
  const fromEnv = process.env.CDPHONE_CHROME;
  if (fromEnv) {
    if (isFile(fromEnv)) return fromEnv;
    throw new ToolError('chrome_not_found', `CDPHONE_CHROME is set, but there is no browser at ${fromEnv}`, {
      hint: `Correct CDPHONE_CHROME, or unset it to use a browser installed on this computer. ${RESTART}`,
    });
  }
  const found = usualLocations().find(isFile);
  if (!found) throw new ToolError('chrome_not_found', 'No Chrome, Edge, Brave or Chromium was found on this computer');
  return found;
}

function usualLocations(): string[] {
  const inEach = (roots: (string | undefined)[], paths: string[][]) =>
    paths.flatMap((path) => roots.filter((root) => root !== undefined).map((root) => join(root, ...path)));

  switch (process.platform) {
    case 'win32':
      return inEach([process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA], [
        ['Google', 'Chrome', 'Application', 'chrome.exe'],
        ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
        ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
        ['Chromium', 'Application', 'chrome.exe'],
      ]);
    case 'darwin':
      return inEach(['/Applications', join(homedir(), 'Applications')],
        ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium']
          .map((name) => [`${name}.app`, 'Contents', 'MacOS', name]));
    default:
      return inEach(['/usr/bin', '/usr/local/bin'], [
        ['google-chrome-stable'], ['google-chrome'],
        ['microsoft-edge-stable'], ['microsoft-edge'],
        ['brave-browser'],
        ['chromium'], ['chromium-browser'],
      ]);
  }
}

/** What the browsers made from Chromium are called, by a word in the name of their program. */
const NAMES: [word: RegExp, name: string][] = [
  [/brave/i, 'Brave'], [/edge/i, 'Edge'], [/vivaldi/i, 'Vivaldi'], [/opera/i, 'Opera'], [/chromium/i, 'Chromium'],
];

/**
 * What to call the browser at this path. "product" is what it says of itself: most of them say that they are Chrome,
 * and only their path tells the truth without starting them once more.
 */
export function nameOfBrowser(path: string, product: string): string {
  // On Linux, a name such as "x-www-browser" is only a link. On Windows, Chromium has the program of Chrome.
  const programs = [path, realPathOf(path)].map((whole) => (
    /[^\\/]*$/.exec(whole.replace(/[\\/]Application[\\/]chrome\.exe$/i, ''))![0]
  ));
  const [, known] = NAMES.find(([word]) => programs.some((program) => word.test(program))) ?? [];
  return known ?? { HeadlessChrome: 'Chrome', Edg: 'Edge', OPR: 'Opera' }[product] ?? product;
}

/** Resolves once the browser can load pages. */
export async function launchChrome(opts: LaunchOptions): Promise<LaunchedChrome> {
  const { onCleanUp = () => {} } = opts;
  const root = resolve(opts.profileRoot ?? tmpdir());
  await mkdir(root, { recursive: true });
  const profile = await mkdtemp(join(root, PROFILE_PREFIX));

  let child: ReturnType<typeof spawnBrowser>;
  try {
    child = spawnBrowser(opts, profile);
  } catch (e) {
    // Windows refuses a shortcut, a script or a damaged program here, without an "error" event.
    onCleanUp(removeProfile(profile));
    throw didNotStart(opts.chromePath, toToolError(e).message);
  }

  let log = '';
  let lacksSandbox = false;
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    log += chunk;
    // A long trace follows, which would push this line out of what is kept.
    lacksSandbox ||= log.includes(NO_SANDBOX);
    log = log.slice(-LOG_LENGTH);
  });
  let failure: string | undefined;
  child.on('error', (e) => { failure = e.message; });
  let end: string | undefined;
  let hasEndedWell = false;
  const exited = new Promise<void>((done) => {
    child.on('exit', (code, signal) => {
      end = `it stopped with ${signal ?? `exit code ${code}`}`;
      hasEndedWell = code === 0;
      done();
    });
    child.on('error', () => { if (child.pid === undefined) done(); });
  });
  // "close" comes after "exit", once the whole log has been read. A program that ends well may have started the browser
  // and left it, as those of some package managers do: its port is still to come.
  child.on('close', (code) => { if (code !== 0) failure ??= end; });

  /** The process id that the browser gives, once its port is open. */
  let browserPid: number | undefined;
  const isRunning = () => {
    if (end === undefined) return child.pid !== undefined && isAlive(child.pid);
    return browserPid !== undefined && browserPid !== child.pid && isAlive(browserPid);
  };
  let stopping: Promise<void> | undefined;
  const kill = () => stopping ??= stop(child, exited, profile, { isApart: browserPid !== child.pid });

  const deadline = Date.now() + opts.timeoutMs;
  // The caller has a first answer to get in the same time.
  const atMost = (ms: number) => Math.min(ms, (deadline - Date.now()) / 2);
  while (failure === undefined && Date.now() < deadline) {
    const active = await readActivePort(profile);
    if (active) {
      const { port, path } = active;
      browserPid = await waitForNetwork(`ws://127.0.0.1:${port}${path}`, atMost(NETWORK_LIMIT_MS));
      if (browserPid === undefined || !isRunning()) await settlesWithin(exited, atMost(NEWS_LIMIT_MS));
      const pid = browserPid ?? child.pid;
      if (pid !== undefined && isRunning()) return { port, base: `http://127.0.0.1:${port}`, pid, isRunning, kill };
      // The browser that a program has left may only be slow to say which process it is.
      if (browserPid !== undefined || !hasEndedWell) failure ??= end ?? 'it stopped';
    }
    await sleep(active ? ASK_AGAIN_MS : POLL_MS);
  }

  // Read before kill, which can fail in its turn.
  const cause = failure;
  onCleanUp(kill());
  if (lacksSandbox) {
    // Without the log, where Chromium advises to go without the sandbox.
    throw didNotStart(opts.chromePath, 'this system does not let it use its sandbox', { hint: SANDBOX_HINT });
  }
  const details = { stderr: log.trim() };
  if (cause !== undefined) throw didNotStart(opts.chromePath, cause, { details });
  if (end !== undefined) {
    const problem = `${end}, and no browser answered on a debugging port within ${opts.timeoutMs} ms`;
    throw didNotStart(opts.chromePath, problem, {
      hint: 'If this program only starts a browser, give the path of the browser itself in CDPHONE_CHROME or '
        + `local.chromePath. ${RESTART} Or, ${BUSY_HINT}`,
      details,
    });
  }
  throw new ToolError('timeout', `${opts.chromePath} did not open its debugging port within ${opts.timeoutMs} ms`, {
    hint: `Check that this program is a Chromium-based browser. Or, ${BUSY_HINT}`,
    details,
  });
}

/**
 * A browser loads its pages through another process, its network service, which it starts again when it ends. The pages
 * asked for in between fail with net::ERR_ABORTED. This can happen just after the port is open: Windows refuses to run
 * this process in its sandbox when the browser is installed in the directory of the user, as those of Playwright are,
 * and on a very busy computer, it can end before it has reached the browser.
 *
 * Gives the process id of the browser, or undefined if it has not said it or is gone. Never fails: a browser that does
 * not answer in time may still load pages.
 */
async function waitForNetwork(wsUrl: string, timeoutMs: number): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  let client: CdpClient;
  try {
    client = await CdpClient.connect(wsUrl, { timeoutMs });
  } catch {
    return undefined;
  }
  let isGone = false;
  void client.closed.then(() => { isGone = true; });
  const limits = () => ({ timeoutMs: Math.max(1, deadline - Date.now()) });
  const pid = askPid(client, limits()).catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  await new Promise<void>((resolve) => {
    // Only the network service knows the cookies, of which a new profile has none.
    const ask = () => {
      void client.send('Storage.getCookies', {}, limits()).catch(() => {}).then(() => resolve());
    };
    // What the browser had asked of a process that has ended never gets an answer.
    timer = setInterval(ask, ASK_AGAIN_MS);
    ask();
  });
  clearInterval(timer);
  const answer = await pid;
  if (isGone) return undefined;
  await client.close();
  return answer;
}

function spawnBrowser({ chromePath, headless, backend, switches = [] }: LaunchOptions, profile: string) {
  const start = () => spawn(chromePath, [
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    // Chrome started as administrator, and sometimes Edge, start themselves again and exit. The process started here
    // would then no longer be the browser, and would not tell why it has failed.
    '--do-not-de-elevate',
    '--edge-skip-compat-layer-relaunch',
    ...(headless ? ['--headless=new'] : []),
    ...(backend === 'default' ? [] : [`--use-angle=${backend}`]),
    ...switches,
    'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    // A process group of its own, which can be ended as a whole.
    detached: process.platform !== 'win32',
  });
  return process.platform === 'linux' ? withoutCores(start) : start();
}

/**
 * When a process crashes, Linux can hand its memory to a program such as systemd-coredump or Apport. For a page, this
 * can take more than a minute, and Chrome only learns of the crash afterwards. The program started here, and all those
 * that it starts, keep their memory: only the crash itself is reported.
 */
function withoutCores<T>(start: () => T): T {
  let restore = () => {};
  try {
    const filter = readFileSync(CORE_FILTER, 'utf8').trim();
    writeFileSync(CORE_FILTER, '0');
    restore = () => writeFileSync(CORE_FILTER, `0x${filter}`);
  } catch {
    // Not every kernel has this setting, and a container can protect it.
  }
  try {
    return start();
  } finally {
    restore();
  }
}

function didNotStart(chromePath: string, cause: string, more?: { details?: { stderr: string }; hint?: string }) {
  return new ToolError('chrome_not_found', `${chromePath} did not start as a browser: ${cause}`, more);
}

async function stop(
  child: ChildProcess,
  exited: Promise<void>,
  profile: string,
  /** Whether the browser can be another process, that this one has started. */
  { isApart }: { isApart: boolean },
): Promise<void> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    child.kill(signal);
    if (await settlesWithin(exited, EXIT_LIMIT_MS)) break;
  }
  endGroup(child.pid);
  // On macOS, Chrome starts its updater, which outlives it and holds this pipe too. Node would wait for its end.
  child.stderr?.destroy();
  await (isApart ? sweepProfile(profile, SWEEP_LIMIT_MS, LATE_LIMIT_MS) : removeProfile(profile));
}

/** The processes of a browser can outlive it for a while, or for good, and write in its profile again. */
function endGroup(leader: number | undefined): void {
  // Windows has no such groups, and -1 would stand for every process of the user.
  if (process.platform === 'win32' || leader === undefined || leader <= 1) return;
  try {
    process.kill(-leader, 'SIGKILL');
  } catch {
    // None is left.
  }
}

/**
 * Closes the browsers left behind by a launcher that died, removes their profiles, and returns how many
 * browsers were closed. A browser that does not close keeps its profile, where the next sweep finds its address.
 * It closes every browser whose profile is in this directory at the time of the call, including those still in use, so
 * the directory must not be shared. A browser launched there after the call is left alone.
 */
export async function sweepOrphanBrowsers(profileRoot: string, timeoutMs = SWEEP_LIMIT_MS): Promise<number> {
  // Read synchronously: by the time an asynchronous read starts, the caller may have launched a browser.
  const entries = listDirectory(profileRoot);
  const outcomes = await Promise.all(entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(PROFILE_PREFIX))
    .map(({ name }) => sweepProfile(join(profileRoot, name), timeoutMs)));
  return outcomes.filter((outcome) => outcome === 'closed').length;
}

type Outcome = 'absent' | 'closed' | 'stuck';

/**
 * Closes the browser that uses a profile, if any, and removes the profile. A browser that is still starting cannot be
 * reached before its port is open: this waits for it, first for the time given, then as long as Windows protects the
 * profile.
 */
async function sweepProfile(profile: string, timeoutMs: number, lateMs = 0): Promise<Outcome> {
  const removeFrom = Date.now() + lateMs;
  const removeBy = removeFrom + REMOVE_LIMIT_MS;
  for (;;) {
    const active = await readActivePort(profile);
    if (active) {
      // The path holds an identifier unique to each launch: another browser on the same port refuses it.
      const outcome = await closeBrowser(`ws://127.0.0.1:${active.port}${active.path}`, timeoutMs);
      if (outcome !== 'stuck') await removeProfile(profile);
      return outcome;
    }
    const now = Date.now();
    if (now >= removeFrom && (await isRemoved(profile) || now >= removeBy)) return 'absent';
    await sleep(POLL_MS);
  }
}

function listDirectory(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

async function closeBrowser(wsUrl: string, timeoutMs: number): Promise<Outcome> {
  let client: CdpClient;
  try {
    client = await CdpClient.connect(wsUrl, { timeoutMs });
  } catch (e) {
    // A port that is open but silent may be that of a frozen browser.
    return toToolError(e).code === 'timeout' ? 'stuck' : 'absent';
  }
  try {
    // Browser.close is the second choice: a browser that is still starting may ignore it, or disconnect and never
    // exit. The reply to it does not matter, only the end of the connection.
    await killBrowser(client).catch(() => { client.send('Browser.close').catch(() => {}); });
    return await settlesWithin(client.closed, timeoutMs) ? 'closed' : 'stuck';
  } finally {
    await client.close();
  }
}

/**
 * Ends a browser and the processes that it has started. It gives its own process id over a connection still open, so
 * the id cannot belong to another program.
 */
async function killBrowser(client: CdpClient): Promise<void> {
  const pid = await askPid(client);
  process.kill(pid, 'SIGKILL');
  endGroup(pid);
}

async function askPid(client: CdpClient, limits?: { timeoutMs: number }): Promise<number> {
  type Info = { processInfo: { type: string; id: number }[] };
  const { processInfo } = await client.send<Info>('SystemInfo.getProcessInfo', {}, limits);
  const browser = processInfo.find(({ type }) => type === 'browser');
  if (!browser) throw new Error('no browser process in the reply');
  return browser.id;
}

async function readActivePort(profile: string): Promise<{ port: number; path: string } | null> {
  const content = await readFile(join(profile, PORT_FILE), 'utf8').catch(() => '');
  const [, port, path] = /^(\d{1,5})\r?\n(\/devtools\/browser\/[\w-]+)\s*$/.exec(content) ?? [];
  return port && path ? { port: Number(port), path } : null;
}

// Windows keeps the files locked for a moment after the browser has exited. A profile that still cannot
// be removed is only a leftover temporary directory, not worth failing for.
async function removeProfile(profile: string): Promise<void> {
  const deadline = Date.now() + REMOVE_LIMIT_MS;
  while (!await isRemoved(profile) && Date.now() < deadline) await sleep(REMOVE_RETRY_MS);
}

/**
 * Tries to remove a profile. When a browser still runs there, Windows refuses from the first file, and the profile
 * stays whole. The address of the browser goes last, for the next sweep to find it.
 */
async function isRemoved(profile: string): Promise<boolean> {
  try {
    const others = (await readdir(profile)).filter((name) => name !== PORT_FILE);
    for (const name of [LOCK_FILE, ...others, PORT_FILE]) {
      await rm(join(profile, name), { recursive: true, force: true });
    }
    // It refuses when a browser has written there meanwhile.
    await rmdir(profile);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  return withTimeout(p, ms, '').then(() => true, () => false);
}
