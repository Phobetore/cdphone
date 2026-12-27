import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { after, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { listTargets, type CdpTargetInfo } from '../../src/cdp/http.js';
import { ToolError } from '../../src/core/errors.js';
import { findChrome, launchChrome, type LaunchedChrome } from '../../src/drivers/local-chrome.js';
import { cleanUp, type Cleanable } from './cleanup.js';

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
 * none yet, and throws when the browser has to seem not ready. Gives the means to stop this before the end of the test.
 */
export function replacePorts(t: TestContext, portFor: (realPort: number) => number): () => void {
  const { readFile } = fs;
  const mock = t.mock.method(fs, 'readFile', async (...args: Parameters<typeof readFile>) => {
    if (!String(args[0]).endsWith('DevToolsActivePort')) return readFile(...args);
    const content = String(await readFile(...args).catch(() => ''));
    return `${portFor(Number.parseInt(content, 10))}\n/devtools/browser/00000000-0000-0000-0000-000000000000`;
  });
  const restore = () => {
    mock.mock.restore();
    syncBuiltinESMExports();
  };
  syncBuiltinESMExports();
  cleanUp(t, restore);
  return restore;
}

cleanUp({ after }, async () => {
  const chrome = await shared?.catch(() => undefined);
  await chrome?.kill();
});
