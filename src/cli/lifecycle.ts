import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Budget } from '../core/budget.js';
import { loadConfig, type Config } from '../core/config.js';
import { ToolError, toToolError, withTimeout, type ErrorBody } from '../core/errors.js';
import { realPathOf } from '../core/files.js';
import { connectedPorts } from '../core/ports.js';
import {
  cannotWrite, isAlive, isInUse, openStateDir, PHONE_RECORDS, readScreenSettings, readState, retryWhileInUse, stateDir,
  type State,
} from '../core/state.js';
import { version } from '../core/version.js';
import type { Driver } from '../drivers/types.js';
import { callService } from '../service/client.js';
import { startedWithout } from '../service/registry.js';
import type { ServiceStatus } from '../service/server.js';
import type { Flags } from './args.js';
import type { Output } from './commands.js';

export interface Started {
  data: ServiceStatus & { alreadyRunning: boolean };
  /** When the service runs in this process, resolves once it has stopped. */
  stopped?: Promise<void>;
}

interface Start { config: Config; cwd: string; budget: Budget }

interface StartOptions {
  /** Runs the service in this process. */
  foreground?: boolean;
  /** Called just before the start, unless another command does it. */
  onStart?(): void;
}

const STARTING = 'Starting the service';
const SERVICE = fileURLToPath(new URL('../service/main.js', import.meta.url));
const LOCK_FILE = 'starting.lock';
const LOG_FILE = 'service.log';
const LOG_LIMIT = 5_000_000;
const POLL_MS = 50;
// A phone that no longer answers can hold the service for 30 seconds, and a browser of this computer for 20 on Windows.
const DOWN_LIMIT_MS = 60_000;
/** Longer than any start. After that, the number in the lock is that of another program. */
const LOCK_LIMIT_MS = 120_000;

/** Starts the service, unless one is already running. */
export async function up(flags: Flags, out: Pick<Output, 'note' | 'warn' | 'wait'>): Promise<Started> {
  const config = await loadConfig(process.cwd(), {
    serve: { dir: flags.serve },
    local: { enabled: flags.noLocal ? false : undefined },
    android: { enabled: flags.noAndroid ? false : undefined },
  }, out.warn);
  const { foreground } = flags;
  // Otherwise, the service writes its log here.
  if (!foreground) out.wait(STARTING);
  const left = await replaceOldService(config, flags, out);
  if (left) out.warn(`${left.message}. ${left.hint}`);
  const started = await findOrStart(config, startBudget(config, flags.timeoutMs), { foreground });
  if (started.data.alreadyRunning) for (const warning of checkRequest(started.data, flags, config)) out.warn(warning);
  return started;
}

/**
 * Stops the service of another version, which goes on running after an update of cdphone, and says so. The next start
 * has the same options, unless the configuration has others. A service that a program uses through a port is left as it
 * is, with what to say of it.
 */
export async function replaceOldService(
  config: Config,
  { timeoutMs = DOWN_LIMIT_MS }: Flags,
  out: Pick<Output, 'note' | 'warn'>,
): Promise<ToolError | undefined> {
  const isOld = async () => {
    const state = await readState();
    return state !== null && state.version !== version;
  };
  if (!await isOld()) return undefined;
  const budget = new Budget('Stopping the service of another version', timeoutMs);
  const lock = join(await openStateDir(), LOCK_FILE);
  // Another command can be doing the same, and the next service is not to be stopped.
  while (await takeLock(lock) !== 'taken') await sleep(Math.min(POLL_MS, budget.left));
  try {
    const running = await isOld() ? await findService(budget) : undefined;
    // The file can be that of a service that is gone.
    if (!running || running.version === version) return undefined;
    const ports = running.targets.flatMap(({ gatewayPort }) => gatewayPort ?? []);
    const [port] = await connectedPorts(ports);
    if (port !== undefined) {
      const message = `The service that runs is that of another version, cdphone ${running.version}`;
      return new ToolError('bad_usage', message, {
        hint: `A program is connected to port ${port}. Once it has ended, run "cdphone down", then this command again.`,
      });
    }
    for (const warning of await stopService((await readState())!, budget) ?? []) out.warn(warning);
    out.note(`The service of cdphone ${running.version} was still running, and gives way to that of cdphone `
      + `${version}. The page in use has to be opened again.`);
    keepOptions(config, running);
    return undefined;
  } finally {
    await releaseLock(lock, process.pid, budget);
  }
}

/** Gives the next service what somebody had chosen for this one. */
function keepOptions(config: Config, { serve, drivers }: ServiceStatus): void {
  if (serve && !serve.isImplicit) config.serve.dir ??= serve.dir;
  for (const name of ['local', 'android'] as const) if (!drivers.includes(name)) config[name].enabled = false;
}

/** The time that a start can take, or all the steps of a command when --timeout limits it. */
export function startBudget({ timeouts }: Config, timeoutMs = timeouts.upMs): Budget {
  return new Budget(STARTING, timeoutMs);
}

/** Gives the service that runs, whatever its options, or else starts it with this configuration. */
export async function findOrStart(
  config: Config,
  budget: Budget,
  { foreground = false, onStart = () => {} }: StartOptions = {},
): Promise<Started> {
  const cwd = process.cwd();
  const dir = await openStateDir();
  const lock = join(dir, LOCK_FILE);
  const log = join(dir, LOG_FILE);
  // If nothing can be written there, says so now. Taking the lock would look like waiting for another command.
  closeSync(openLog(log));
  const seeLog = foreground ? '' : `Read ${log} to see what the service was doing. `;
  const start = {
    step: STARTING,
    hint: `${seeLog}To allow more time, use --timeout, or set timeouts.upMs in cdphone.config.json.`,
  };
  const removal = {
    step: `Removing ${lock}, which another program has open,`,
    hint: 'This file was left by a command that has ended. Close the program that has this file open, '
      + 'then run this command again.',
  };

  // Two services would take the phones and the browsers from each other, so only one command at a time starts one.
  for (;;) {
    const outcome = await takeLock(lock);
    const isLocked = outcome === 'taken';
    // What to say if the time runs out from here.
    Object.assign(budget, outcome === 'stuck' ? removal : start);
    try {
      const running = await findService(budget);
      if (running) return { data: { alreadyRunning: true, ...running } };
      if (isLocked) {
        onStart();
        return await (foreground ? startHere : startApart)({ config, cwd, budget });
      }
    } finally {
      if (isLocked) await releaseLock(lock, process.pid, budget);
    }
    await sleep(Math.min(POLL_MS, budget.left));
  }
}

/** What the running service says of itself, or undefined if there is none. Waits for one that is starting. */
export async function findRunning(budget: Budget): Promise<ServiceStatus | undefined> {
  Object.assign(budget, {
    step: 'Waiting for the answer of the service',
    hint: 'Allow more time with --timeout. If this goes on, run "cdphone down", then this command again.',
  });
  const lock = join(stateDir(), LOCK_FILE);
  for (;;) {
    // Looked at before the service: a start that ends in between has written its state by then.
    const isStarting = await stateOf(lock) === 'held';
    const running = await findService(budget);
    if (running || !isStarting) return running;
    await sleep(Math.min(POLL_MS, budget.left));
  }
}

/** "restored" names the phones that this command itself gave their screen setting back, in place of the service. */
interface Stopped { wasRunning: boolean; restored?: string[]; warnings?: string[] }

/**
 * Resolves once the process of the service has ended. If a service is starting when this is called, waits for it, then
 * stops it too. A start that begins later is left alone: it was asked for after this.
 */
export async function down(flags: Flags): Promise<Stopped> {
  const lock = join(stateDir(), LOCK_FILE);
  const budget = new Budget('Stopping the service', flags.timeoutMs ?? DOWN_LIMIT_MS);
  let warnings: string[] | undefined;
  const start = await currentStart(lock);
  let isStarting = start !== undefined;
  for (;;) {
    const state = await readState();
    // While a start waits for the previous service to end, this is still the previous one.
    const told = state && await stopService(state, budget);
    if (told) warnings = [...warnings ?? [], ...told];
    if (!isStarting && warnings) {
      if (warnings.length > 0) return { wasRunning: true, warnings };
      // One that was started without the phones, or without adb, knows nothing of those that are still changed.
      const rest = await giveBack(budget).catch((e: unknown) => ({ warnings: [warningOf(toToolError(e))] }));
      return { wasRunning: true, warnings, ...rest };
    }
    if (!isStarting) return { wasRunning: false, ...await giveBack(budget) };
    budget.hint = 'The service is still starting: run "cdphone down" again to wait for it.';
    await sleep(Math.min(POLL_MS, budget.left));
    // Looked at before the state: a start that ends in between has written its state by then.
    isStarting = await currentStart(lock) === start;
  }
}

const warningOf = ({ message, hint }: ToolError) => `${message}. ${hint}`;

/** Gives the phones back what a service has changed there and left so, or says which ones are still to be. */
async function giveBack(budget: Budget): Promise<Pick<Stopped, 'restored' | 'warnings'>> {
  if (Object.keys(await readScreenSettings()).length === 0) return {};
  const lock = join(stateDir(), LOCK_FILE);
  // The service that another command starts meanwhile does it.
  if (await takeLock(lock) !== 'taken') return {};
  try {
    budget.hint = 'Check that the phone still responds, then run "cdphone down" again.';
    const { android: { enabled, adbPath }, timeouts } = await loadConfig(process.cwd());
    const [{ Adb, findAdb, realExec, withoutAdb }, { giveBackPhones }] = await Promise.all([
      import('../adb/adb.js'), import('../drivers/android.js'),
    ]);
    const path = enabled ? findAdb(adbPath) : null;
    const exec = path === null ? async () => {
      if (enabled) throw withoutAdb(adbPath);
      throw new ToolError('bad_usage', 'android.enabled is false in cdphone.config.json', {
        hint: 'Remove it from the file.',
      });
    } : realExec(path);
    const adb = new Adb(exec, timeouts.adbMs);
    const giving = giveBackPhones({ adb, ...PHONE_RECORDS });
    const { restored, problems } = await withTimeout(giving, budget.left, budget.step)
      .catch((e: unknown) => { throw toToolError(e).code === 'timeout' ? budget.spent() : e; });
    return { restored, warnings: problems.map(warningOf) };
  } finally {
    await releaseLock(lock, process.pid, budget);
  }
}

/** Gives the warnings of the service once its process has ended, or undefined if nothing answers as the service. */
async function stopService({ pid }: State, budget: Budget): Promise<string[] | undefined> {
  budget.hint = 'The service may still be stopping: run "cdphone down" again to wait for it. '
    + `If it never ends, end the process ${pid}.`;
  try {
    const answer = await callService<{ warnings: string[] }>('shutdown', {}, { timeoutMs: budget.left });
    if (!answer.ok) throw new ToolError(answer.error.code, answer.error.message, answer.error);
    while (isAlive(pid)) await sleep(Math.min(POLL_MS, budget.left));
    return answer.data.warnings;
  } catch (e) {
    const { code } = toToolError(e);
    if (code === 'service_not_running') return undefined;
    throw code === 'timeout' ? budget.spent() : e;
  }
}

/** What the service says of itself, or undefined if there is none. */
async function findService(budget: Budget): Promise<ServiceStatus | undefined> {
  for (;;) {
    try {
      const answer = await callService<ServiceStatus>('status', {}, { timeoutMs: budget.left });
      if (answer.ok) return answer.data;
    } catch (e) {
      const { code } = toToolError(e);
      if (code === 'service_not_running') return undefined;
      throw code === 'timeout' ? budget.spent() : e;
    }
    // It is stopping, and still has its ports and its browsers.
    await sleep(Math.min(POLL_MS, budget.left));
  }
}

/**
 * Refuses the options that the running service does not follow, rather than ignoring them. Gives what it leaves out,
 * which nobody has asked for by name.
 */
function checkRequest(status: ServiceStatus, flags: Flags, config: Config): string[] {
  const { serve, drivers } = status;
  const refuse = (what: string) => {
    throw new ToolError('bad_usage', `The service is already running, and ${what}`, {
      hint: 'Run "cdphone down", then this command again.',
    });
  };
  const [wanted, served] = [config.serve.dir, serve?.dir].map((path) => path && realPathOf(path));
  if (flags.serve !== undefined && wanted !== served) {
    refuse(serve ? `serves ${serve.dir}` : 'serves no directory');
  }
  if (flags.serve !== undefined && serve?.isImplicit) refuse(`serves ${serve.dir} without what is hidden in it`);
  if (flags.noLocal && drivers.includes('local')) refuse('uses the browser of this computer');
  if (flags.noAndroid && drivers.includes('android')) refuse('uses the phones');
  return leftOut(status, config).map((name) => {
    const { message, hint } = startedWithout(name);
    return `${message}. ${hint}`;
  });
}

/** What the running service does not look at, although the configuration asks for it. */
export function leftOut({ drivers }: Pick<ServiceStatus, 'drivers'>, config: Config): Driver['name'][] {
  return (['local', 'android'] as const).filter((name) => config[name].enabled && !drivers.includes(name));
}

async function startHere({ config, cwd, budget }: Start): Promise<Started> {
  const { launchService } = await import('../service/launch.js');
  const starting = launchService({ config, cwd });
  try {
    const { stopped } = await withTimeout(starting, budget.left, budget.step);
    const data = await findService(budget);
    if (!data) throw stoppedEarly();
    return { data: { alreadyRunning: false, ...data }, stopped };
  } catch (e) {
    await starting.then((service) => service.stop(), () => {});
    throw toToolError(e).code === 'timeout' ? budget.spent() : e;
  }
}

async function startApart({ config, cwd, budget }: Start): Promise<Started> {
  const dir = await openStateDir();
  const lock = join(dir, LOCK_FILE);
  await limitLog(join(dir, LOG_FILE));
  const { child, failure } = spawnService({ config, cwd, dir });
  try {
    // If this command ends before the service is ready, the next one waits for the end of the service too.
    await giveLock(lock, child.pid, budget);
    for (;;) {
      const running = await findService(budget);
      if (running) {
        await letGo(child, budget);
        await releaseLock(lock, child.pid, budget);
        return { data: { alreadyRunning: false, ...running } };
      }
      const error = await Promise.race([failure, sleep(Math.min(POLL_MS, budget.left))]);
      if (error) throw error;
    }
  } catch (e) {
    // This makes the service stop.
    if (child.connected) child.disconnect();
    throw e;
  }
}

function spawnService({ config, cwd, dir }: { config: Config; cwd: string; dir: string }) {
  const logPath = join(dir, LOG_FILE);
  const log = openLog(logPath);
  const { CDPHONE_CHROME: chrome, CDPHONE_ADB: adb } = process.env;
  const child = spawn(process.execPath, [SERVICE], {
    // Windows does not let anyone remove or rename a directory where a program runs, and the service, or the adb server
    // that it starts, can run for days.
    cwd: dir,
    detached: true,
    windowsHide: true,
    env: {
      ...process.env,
      ...(chrome && { CDPHONE_CHROME: resolve(cwd, chrome) }),
      ...(adb && { CDPHONE_ADB: resolve(cwd, adb) }),
      CDPHONE_HOME: dir,
      CDPHONE_SERVICE_OPTS: JSON.stringify({ config, cwd }),
    },
    stdio: ['ignore', log, log, 'ipc'],
  });
  closeSync(log);
  /** Why the service has ended. */
  const failure = new Promise<ToolError>((resolve) => {
    let reason: ToolError | undefined;
    const hint = `Read ${logPath} to see what happened.`;
    child.on('message', (body: ErrorBody) => { reason = new ToolError(body.code, body.message, body); });
    child.on('error', ({ message }) => {
      resolve(new ToolError('internal', `The service cannot be started: ${message}`, { hint }));
    });
    child.on('close', (code, signal) => {
      if (code === 0) return resolve(stoppedEarly());
      const how = signal ?? `exit code ${code}`;
      resolve(reason ?? new ToolError('internal', `The service has ended before it was ready (${how})`, { hint }));
    });
  });
  return { child, failure };
}

/** Keeps one previous log. To be called while no service writes in it. */
async function limitLog(path: string): Promise<void> {
  const size = await stat(path).then((log) => log.size, () => 0);
  // If another program prevents it, this log goes on, and the next start tries again.
  if (size > LOG_LIMIT) await rename(path, `${path}.1`).catch(() => {});
}

function openLog(path: string): number {
  try {
    return openSync(path, 'a', 0o600);
  } catch (e) {
    throw cannotWrite(e);
  }
}

/** By "cdphone down", for example. */
function stoppedEarly(): ToolError {
  return new ToolError('service_not_running', 'The service was stopped while it was starting');
}

/** Lets the service outlive this command. */
async function letGo(child: ChildProcess, budget: Budget): Promise<void> {
  const parted = once(child, 'disconnect');
  child.send('ready');
  await withTimeout(parted, budget.left, budget.step);
  child.unref();
}

/**
 * The lock is a file that contains the number of the process that holds it. It is "stuck" when this process has ended,
 * but another program prevents the file from being removed.
 */
async function takeLock(file: string): Promise<'taken' | 'waiting' | 'stuck'> {
  try {
    await writeFile(file, String(process.pid), { flag: 'wx', mode: 0o600 });
    return 'taken';
  } catch (e) {
    // For a moment, Windows refuses access to a file that is being removed.
    if (!['EEXIST', 'EPERM', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw cannotWrite(e);
  }
  if (await stateOf(file) !== 'abandoned') return 'waiting';
  try {
    await rm(file, { force: true });
  } catch (e) {
    if (!isInUse(e)) throw cannotWrite(e);
    // Not tried again here: by then, the lock may be that of another command.
    return 'stuck';
  }
  return 'waiting';
}

async function stateOf(lock: string): Promise<'free' | 'held' | 'abandoned'> {
  try {
    const [holder, { mtimeMs }] = await Promise.all([readFile(lock, 'utf8'), stat(lock)]);
    if (Date.now() - mtimeMs > LOCK_LIMIT_MS) return 'abandoned';
    // Empty when it has just been created.
    return holder === '' || isAlive(Number(holder)) ? 'held' : 'abandoned';
  } catch (e) {
    // Another program can prevent it from being read.
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'free' : 'held';
  }
}

/** Identifies the start that holds the lock, if any. It stays the same once the service has the lock of its command. */
async function currentStart(lock: string): Promise<string | undefined> {
  if (await stateOf(lock) !== 'held') return undefined;
  try {
    // The number alone is not enough: on Linux, a new file can get that of the file it replaces.
    const { ino, birthtimeNs } = await stat(lock, { bigint: true });
    return `${ino} ${birthtimeNs}`;
  } catch {
    // It is being removed.
    return undefined;
  }
}

/** How long to wait for another program to close the lock. Once the time is up, there is still one attempt. */
const patience = (budget: Budget) => (budget.isSpent ? 0 : budget.left);

async function giveLock(file: string, pid: number | undefined, budget: Budget): Promise<void> {
  try {
    await retryWhileInUse(() => writeFile(file, String(pid)), patience(budget));
  } catch (e) {
    throw cannotWrite(e);
  }
}

/**
 * Removes the lock if it is that of the given process, or of one that has ended. It thus stays with a service that this
 * command has given up on, or with another command. If it cannot be removed, that does no harm: the next command finds
 * the service, or sees that the holder has ended.
 */
async function releaseLock(file: string, pid: number | undefined, budget: Budget): Promise<void> {
  const release = async () => {
    const holder = Number(await readFile(file, 'utf8'));
    if (holder === pid || !isAlive(holder)) await rm(file, { force: true });
  };
  await retryWhileInUse(release, patience(budget)).catch(() => {});
}
