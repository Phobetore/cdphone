import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { ToolError, toToolError } from './errors.js';

export interface State { pid: number; controlPort: number; token: string; startedAt: string; version: string }

/** A tab that cdphone has opened: its id in the browser, and the digest of its address. */
export interface KnownTab { id: string; digest: string }

const STATE_FILE = 'state.json';
const PORTS_FILE = 'ports.json';
const SCREENS_FILE = 'device-settings.json';
const NAMES_FILE = 'device-names.json';
const FORWARDS_FILE = 'forwards.json';
const REVERSES_FILE = 'reverses.json';
const TABS_FILE = 'tabs.json';

export function stateDir(): string {
  const custom = process.env.CDPHONE_HOME;
  return custom ? resolve(custom) : join(homedir(), '.cdphone');
}

/** Creates the directory if needed, for this user only, and returns its path. */
export async function openStateDir(): Promise<string> {
  const dir = stateDir();
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // mkdir leaves the mode of an existing directory as it is.
    await chmod(dir, 0o700);
  } catch (e) {
    throw cannotWrite(e);
  }
  return dir;
}

export async function readState(): Promise<State | null> {
  const state = await readJson(STATE_FILE);
  return isState(state) && isAlive(state.pid) ? state : null;
}

export async function writeState(s: State): Promise<void> {
  await writeJson(STATE_FILE, s);
}

export async function clearState(): Promise<void> {
  try {
    await retryWhileInUse(() => rm(join(stateDir(), STATE_FILE), { force: true }));
  } catch (e) {
    throw cannotWrite(e);
  }
}

export async function readPorts(): Promise<Record<string, number>> {
  return readRecord(PORTS_FILE, isPort);
}

export async function writePorts(p: Record<string, number>): Promise<void> {
  await writeJson(PORTS_FILE, p);
}

/** The screen setting that each phone had before cdphone changed it, by the identifier of the phone in Android. */
export async function readScreenSettings(): Promise<Record<string, string>> {
  return readRecord(SCREENS_FILE, (value) => typeof value === 'string');
}

export async function writeScreenSettings(settings: Record<string, string>): Promise<void> {
  await writeJson(SCREENS_FILE, settings);
}

/** What these phones are called, for whoever has to plug one in again, by the same identifier. */
export async function readDeviceNames(): Promise<Record<string, string>> {
  return readRecord(NAMES_FILE, (value) => typeof value === 'string');
}

export async function writeDeviceNames(names: Record<string, string>): Promise<void> {
  await writeJson(NAMES_FILE, names);
}

/** The ports of this computer that adb leads to the browsers of the phones, by serial number and name of socket. */
export async function readForwards(): Promise<Record<string, number>> {
  return readRecord(FORWARDS_FILE, isPort);
}

export async function writeForwards(ports: Record<string, number>): Promise<void> {
  await writeJson(FORWARDS_FILE, ports);
}

/**
 * The ports that cdphone has opened on the phones, by serial number and port, with the port of this computer behind
 * each.
 */
export async function readReverses(): Promise<Record<string, number>> {
  return readRecord(REVERSES_FILE, isPort);
}

export async function writeReverses(ports: Record<string, number>): Promise<void> {
  await writeJson(REVERSES_FILE, ports);
}

/** What cdphone has changed on the phones and in adb, which outlives a service that is killed. */
export const PHONE_RECORDS = {
  savedSettings: { read: readScreenSettings, write: writeScreenSettings },
  savedNames: { read: readDeviceNames, write: writeDeviceNames },
  savedForwards: { read: readForwards, write: writeForwards },
  savedReverses: { read: readReverses, write: writeReverses },
};

/** The tab that cdphone has opened in each browser of the phones, by target id. */
export async function readTabs(): Promise<Record<string, KnownTab>> {
  return readRecord(TABS_FILE, isKnownTab);
}

export async function writeTabs(tabs: Record<string, KnownTab>): Promise<void> {
  await writeJson(TABS_FILE, tabs);
}

/** What cannot be read or makes no sense is left out. */
async function readRecord<T>(name: string, accepts: (value: unknown) => value is T): Promise<Record<string, T>> {
  const record = await readJson(name);
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return {};
  return Object.fromEntries(Object.entries(record).filter((entry): entry is [string, T] => accepts(entry[1])));
}

async function readJson(name: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(join(stateDir(), name), 'utf8'));
  } catch {
    return undefined;
  }
}

async function writeJson(name: string, value: unknown): Promise<void> {
  const dir = await openStateDir();
  const temporary = join(dir, `${name}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await retryWhileInUse(() => rename(temporary, join(dir, name)));
  } catch (e) {
    await rm(temporary, { force: true }).catch(() => {});
    throw cannotWrite(e);
  }
}

export function cannotWrite(cause: unknown): ToolError {
  return new ToolError('config_invalid', `Cannot write to ${stateDir()}: ${toToolError(cause).message}`, {
    hint: 'Check that this is a directory you can write to, and that no other program holds its files open, '
      + 'or set CDPHONE_HOME to another directory.',
  });
}

const IN_USE_LIMIT_MS = 5000;
const IN_USE_RETRY_MS = 20;

/**
 * Windows can refuse to write to a file, to replace it or to remove it while any process, an antivirus included, has it
 * open. It is rarely for long, so this tries again for a while, within the time given.
 */
export async function retryWhileInUse<T>(work: () => Promise<T>, limitMs = Infinity): Promise<T> {
  const deadline = Date.now() + Math.min(limitMs, IN_USE_LIMIT_MS);
  for (;;) {
    try {
      return await work();
    } catch (e) {
      if (!isInUse(e) || Date.now() >= deadline) throw e;
      // Processes that wait for the same time would keep meeting each other.
      await sleep(IN_USE_RETRY_MS * (0.5 + Math.random()));
    }
  }
}

export function isInUse(e: unknown): boolean {
  return ['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '');
}

function isState(value: unknown): value is State {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<keyof State, unknown>;
  return Number.isSafeInteger(s.pid) && Number(s.pid) > 0
    && isPort(s.controlPort)
    && typeof s.token === 'string' && typeof s.startedAt === 'string' && typeof s.version === 'string';
}

function isKnownTab(value: unknown): value is KnownTab {
  if (typeof value !== 'object' || value === null) return false;
  const { id, digest } = value as Record<keyof KnownTab, unknown>;
  return typeof id === 'string' && typeof digest === 'string';
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 65_535;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // The process exists but belongs to another user.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
