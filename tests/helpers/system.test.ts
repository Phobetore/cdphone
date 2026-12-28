import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { getVersion } from '../../src/cdp/http.js';
import { launchChrome } from '../../src/drivers/local-chrome.js';
import { chromeOrSkip } from './chrome.js';
import { cleanUp } from './cleanup.js';
import { holdFile, profilesAreGone, sweepTempDirs, tempDir, windowsOnly } from './system.js';

test('profilesAreGone refuses a profile that is left, among those that it is given', async (t) => {
  const root = tempDir(t);
  await profilesAreGone(root);
  mkdirSync(join(root, 'left'));
  await profilesAreGone(root, ['removed']);
  await assert.rejects(profilesAreGone(root, undefined, 100), /still there: left/);
});

test('profilesAreGone accepts a profile whose files are still open', windowsOnly, async (t) => {
  const root = tempDir(t);
  const file = join(root, 'ending', 'Default', 'data');
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, '');
  const program = await holdFile(t, file, 'ReadWrite');
  await program.opened;
  await profilesAreGone(root, undefined, 100);
  await program.close();
  await assert.rejects(profilesAreGone(root, undefined, 100), /still there: ending/);
});

test('profilesAreGone refuses the profile of a browser that still runs', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const profileRoot = tempDir(t);
  const chrome = await launchChrome({ chromePath, headless: true, backend: 'default', timeoutMs: 30_000, profileRoot });
  cleanUp(t, () => chrome.kill());
  // On a busy computer, one that has just started can take longer to answer than one that is ending.
  await getVersion(chrome.base, 30_000);
  await assert.rejects(profilesAreGone(profileRoot, undefined, 100), /still there/);
  await chrome.kill();
  await profilesAreGone(profileRoot);
});

test('sweepTempDirs removes the old directories of the tests, and nothing else', (t) => {
  const recent = tempDir(t);
  const old = mkdtempSync(join(tmpdir(), 'cdphone-test-'));
  const other = join(recent, 'other');
  mkdirSync(other);
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const dir of [old, other]) utimesSync(dir, twoDaysAgo, twoDaysAgo);
  sweepTempDirs();
  assert.deepEqual([recent, other, old].map((dir) => existsSync(dir)), [true, true, false]);
});
