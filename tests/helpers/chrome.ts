import assert from 'node:assert/strict';
import childProcess, { type ChildProcess, type SpawnOptions } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../../src/cdp/client.js';
import { getVersion, listTargets, type CdpTargetInfo } from '../../src/cdp/http.js';
import { ToolError } from '../../src/core/errors.js';
import { findChrome, launchChrome, type LaunchedChrome } from '../../src/drivers/local-chrome.js';
import { cleanUp, type Cleanable } from './cleanup.js';
import { isRunning, tempDir } from './system.js';

// The first answer of a browser can be slow on a busy computer.
const timeoutMs = 30_000;

interface Skippable { skip(message?: string): void }

/** The path of a browser. Without one, skips the test, or fails it when CDPHONE_REQUIRE_CHROME is 1. */
export function chromeOrSkip(t: Skippable): string | undefined {
  try {
    return findChrome();
  } catch (e) {
    const missing = e instanceof ToolError && e.code === 'chrome_not_found';
    if (!missing || process.env.CDPHONE_REQUIRE_CHROME === '1') throw e;
    t.skip(e.message);
    return undefined;
  }
}

/** The tabs of a browser, without the parts of its own window that it sometimes lists. */
export async function listTabs(base: string): Promise<CdpTargetInfo[]> {
  return (await listTargets(base, timeoutMs)).filter(({ type }) => type === 'page');
}

/** The tabs of a browser that has just started: its first one can come a little after its port. */
export async function firstTabs(base: string): Promise<CdpTargetInfo[]> {
  for (const deadline = Date.now() + timeoutMs; ; await sleep(20)) {
    const tabs = await listTabs(base);
    if (tabs.length > 0) return tabs;
    assert.ok(Date.now() < deadline, 'the browser has no tab');
  }
}

/** Opens a tab and leaves the one in front where it is, as the menu of a link does. Gives its id. */
export async function openInBackground(base: string, url: string): Promise<string> {
  const { webSocketDebuggerUrl } = await getVersion(base, timeoutMs);
  const browser = await CdpClient.connect(webSocketDebuggerUrl!, { timeoutMs });
  try {
    const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url, background: true });
    return targetId;
  } finally {
    await browser.close();
  }
}

/** For the tests that use hideWindow. What they check is the same on each system. */
export const hidesWindows = {
  skip: process.platform === 'darwin' && 'a busy Mac can freeze a browser for seconds when its window goes away',
};

/**
 * Puts the window of a browser out of sight. Like that of a phone behind another application, it then hides its pages
 * even when their tab is in front, and draws nothing. Gives what shows it again.
 */
export async function hideWindow(t: Cleanable, base: string): Promise<() => Promise<void>> {
  const { webSocketDebuggerUrl } = await getVersion(base, timeoutMs);
  const put = async (windowState: 'minimized' | 'normal') => {
    const browser = await CdpClient.connect(webSocketDebuggerUrl!, { timeoutMs });
    try {
      for (const { id: targetId } of await listTabs(base)) {
        const { windowId } = await browser.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId });
        await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState } });
      }
    } finally {
      await browser.close();
    }
  };
  await put('minimized');
  cleanUp(t, () => put('normal'));
  return () => put('normal');
}

/** Notes the tabs that get a DevTools session from now on, and tells which ones have one at this moment. */
export async function watchSessions(t: TestContext, base: string) {
  const { webSocketDebuggerUrl } = await getVersion(base, timeoutMs);
  const browser = await CdpClient.connect(webSocketDebuggerUrl!, { timeoutMs });
  cleanUp(t, () => browser.close());
  const visited = new Set<string>();
  browser.on('Target.targetInfoChanged', ({ targetInfo: { targetId, attached } }) => {
    if (attached) visited.add(targetId);
  });
  await browser.send('Target.setDiscoverTargets', { discover: true });
  const inUse = async (): Promise<string[]> => {
    type Infos = { targetInfos: { targetId: string; type: string; attached: boolean }[] };
    const { targetInfos } = await browser.send<Infos>('Target.getTargets');
    return targetInfos.filter(({ type, attached }) => type === 'page' && attached).map(({ targetId }) => targetId);
  };
  return { visited, inUse };
}

let shared: Promise<LaunchedChrome> | undefined;
let ready: Promise<unknown> | undefined;

/** One headless browser for the whole test file, launched on first use and stopped after the last test. */
export async function sharedChrome(t: Skippable): Promise<LaunchedChrome | undefined> {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return undefined;
  shared ??= launchChrome({ chromePath, headless: true, backend: 'default', timeoutMs });
  const chrome = await shared;
  ready ??= firstTabs(chrome.base);
  await ready;
  return chrome;
}

/**
 * A browser for one test that needs WebGL. SwiftShader draws without a graphics card, while the default backend has no
 * WebGL on a computer that lacks one.
 */
export async function webglChrome(t: Cleanable & Skippable): Promise<LaunchedChrome | undefined> {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return undefined;
  const chrome = await launchChrome({ chromePath, headless: true, backend: 'swiftshader', timeoutMs });
  cleanUp(t, () => chrome.kill());
  await firstTabs(chrome.base);
  return chrome;
}

/**
 * Makes each browser launched seem to have opened another port. "portFor" receives the real one, or NaN when there is
 * none yet, and throws when the browser has to seem not ready. With the real one, the browser can be reached. Gives the
 * means to stop this before the end of the test.
 */
export function replacePorts(t: TestContext, portFor: (realPort: number) => number): () => void {
  const { readFile } = fs;
  const mock = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
    if (!String(args[0]).endsWith('DevToolsActivePort')) return readFile(...args);
    const content = String(await readFile(...args).catch(() => ''));
    const realPort = Number.parseInt(content, 10);
    const port = portFor(realPort);
    return port === realPort ? content : `${port}\n/devtools/browser/00000000-0000-0000-0000-000000000000`;
  });
  const restore = () => {
    mock.mock.restore();
    syncBuiltinESMExports();
  };
  syncBuiltinESMExports();
  cleanUp(t, restore);
  return restore;
}

/**
 * Gives the processes of the browsers launched from now on. With a script, Node runs it in place of each of them, with
 * the path of the browser and its options in process.argv. With another path, the program there is run in their place.
 */
export function watchBrowsers(t: TestContext, script?: string, otherPath?: string): () => ChildProcess[] {
  const { spawn } = childProcess;
  const { mock } = t.mock.method(childProcess, 'spawn', (path: string, args: string[], options: SpawnOptions) => {
    if (script === undefined) return spawn(otherPath ?? path, args, options);
    return spawn(process.execPath, ['-e', script, '--', path, ...args], options);
  });
  syncBuiltinESMExports();
  cleanUp(t, () => {
    mock.restore();
    syncBuiltinESMExports();
  });
  return () => mock.calls.flatMap(({ result }) => result ?? []);
}

/**
 * Has each browser started by a program that is not a browser, like those of some package managers. It ends after this
 * time with this exit code, and gives its error output to the browser or not. Gives the process ids of the browsers,
 * and the processes of these programs.
 */
export function useLauncher(
  t: TestContext,
  { staysMs = 0, givesOutput = true, exitCode = 0 } = {},
): { started: () => number[]; launchers: () => ChildProcess[] } {
  const file = join(tempDir(t), 'started');
  writeFileSync(file, '');
  const launchers = watchBrowsers(t, `
    const [, path, ...args] = process.argv;
    const stdio = ['ignore', 'ignore', '${givesOutput ? 'inherit' : 'ignore'}'];
    const browser = require('node:child_process').spawn(path, args, { detached: true, stdio });
    require('node:fs').appendFileSync(${JSON.stringify(file)}, browser.pid + ' ');
    browser.unref();
    process.exitCode = ${exitCode};
    setTimeout(() => {}, ${staysMs});`);
  const started = () => readFileSync(file, 'utf8').split(' ').filter(Boolean).map(Number);
  cleanUp(t, () => { for (const pid of started().filter(isRunning)) process.kill(pid, 'SIGKILL'); });
  return { started, launchers };
}

cleanUp({ after }, async () => {
  const chrome = await shared?.catch(() => undefined);
  await chrome?.kill();
});
