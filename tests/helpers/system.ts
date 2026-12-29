import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { getVersion } from '../../src/cdp/http.js';
import { withTimeout } from '../../src/core/errors.js';
import { isAlive, isInUse } from '../../src/core/state.js';
import { cleanUp, type Cleanable } from './cleanup.js';

/** Asks again until this gives something true, and gives it. "what" says what was expected, for the one that fails. */
export async function until<T>(
  condition: () => T | Promise<T>,
  what: string,
  limitMs = 30_000,
): Promise<NonNullable<T>> {
  for (const deadline = Date.now() + limitMs; ; await sleep(20)) {
    const value = await condition();
    if (value) return value;
    assert.ok(Date.now() < deadline, `this never happened: ${what}`);
  }
}

const PREFIX = 'cdphone-test-';
const DAY_MS = 24 * 60 * 60 * 1000;
let isSwept = false;

export function tempDir(t: Cleanable): string {
  if (!isSwept) sweepTempDirs();
  isSwept = true;
  const dir = mkdtempSync(join(tmpdir(), PREFIX));
  cleanUp(t, () => removeUnlessInUse(dir));
  return dir;
}

/** Removes what earlier runs have left. Another run can be in progress, so recent directories stay. */
export function sweepTempDirs(): void {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(tmpdir(), name);
    try {
      if (Date.now() - statSync(dir).mtimeMs > DAY_MS) removeUnlessInUse(dir);
    } catch {
      // The next run tries again.
    }
  }
}

/**
 * Windows only ends a browser once each of its threads has had a processor, and keeps its files until then. On a busy
 * computer, no wait is long enough.
 */
function removeUnlessInUse(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    if (!isInUse(e) && (e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e;
  }
}

/**
 * Checks that these browser profiles, by default all those of the directory, were removed. One that Windows still
 * protects is accepted when its browser no longer answers: it has not finished ending.
 */
export async function profilesAreGone(root: string, names = readdirSync(root), limitMs = 20_000): Promise<void> {
  for (const deadline = Date.now() + limitMs; ; await sleep(50)) {
    const states = await Promise.all(names.map((name) => isForgotten(join(root, name))));
    const forgotten = names.filter((_, i) => states[i]);
    if (forgotten.length === 0) return;
    assert.ok(Date.now() < deadline, `still there: ${forgotten.join(', ')}`);
  }
}

async function isForgotten(profile: string): Promise<boolean> {
  try {
    // Windows refuses to rename a directory in which a file is open, even to the name that it already has.
    renameSync(profile, profile);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    if (!isInUse(e)) throw e;
  }
  const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n');
  return Boolean(port) && getVersion(`http://127.0.0.1:${port}`, 1000).then(() => true, () => false);
}

export function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    const assign = (v: string | undefined) => {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    };
    assign(value);
    cleanUp(t, () => assign(before));
  }
}

/** Asks the process itself: Windows soon gives its number to another program. */
export function hasEnded({ exitCode, signalCode }: ChildProcess): boolean {
  return exitCode !== null || signalCode !== null;
}

export async function stopsWithin(pid: number, ms: number): Promise<boolean> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(20)) {
    if (!isAlive(pid)) return true;
  }
  return false;
}

/** For the tests about files that another program has open: elsewhere, it does not prevent anything. */
export const windowsOnly = { skip: process.platform !== 'win32' && 'only Windows protects a file that is open' };

const HOLD = `
  'ready'
  while (-not $file) { try { $file = [IO.File]::Open($env:HELD_FILE, 'Open', 'Read', $env:HELD_SHARE) } catch {} }
  'open'
  [void][Console]::ReadLine()
`;

/**
 * Runs a program that opens a file as soon as it exists, and keeps it open until close() is called. Nobody can remove
 * the file meanwhile, nor write to it when only 'Read' is shared. Node always shares everything.
 */
export async function holdFile(t: Cleanable, file: string, share: 'Read' | 'ReadWrite') {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', HOLD], {
    env: { ...process.env, HELD_FILE: file, HELD_SHARE: share },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const ended = once(child, 'close');
  const close = async () => {
    child.stdin.end();
    await ended;
  };
  cleanUp(t, () => {
    child.kill();
    return ended;
  });
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  await withTimeout(lines.next(), 30_000, 'Starting PowerShell');
  return { opened: withTimeout(lines.next(), 60_000, `Opening ${file}`), close };
}
