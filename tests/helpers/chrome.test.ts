import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { withTimeout } from '../../src/core/errors.js';
import { isAlive } from '../../src/core/state.js';
import { chromeOrSkip, firstTabs } from './chrome.js';
import { cleanUp } from './cleanup.js';
import { serve } from './page.js';
import { stopsWithin } from './system.js';

test('firstTabs waits for a browser that has just started to have a tab', async (t) => {
  const page = { id: 'page', type: 'page' };
  const answers = [[], [{ id: 'window', type: 'browser_ui' }], [page]];
  const base = await serve(t, { '/json/list': (_req, res) => { res.end(JSON.stringify(answers.shift() ?? [page])); } });
  assert.deepEqual(await firstTabs(base), [page]);
  assert.equal(answers.length, 0);
});

test('an interrupted test file stops its browser', {
  skip: process.platform === 'win32' && 'no signals',
}, async (t) => {
  if (!chromeOrSkip(t)) return;
  const file = `
    import { sharedChrome } from '${new URL('./chrome.ts', import.meta.url)}';
    const { pid } = await sharedChrome({ skip() {} });
    process.send(pid);
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', file], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  cleanUp(t, () => child.kill('SIGKILL'));
  const [pid] = await withTimeout(once(child, 'message'), 60_000, 'The launch of the browser') as [number];
  cleanUp(t, () => { if (isAlive(pid)) process.kill(pid, 'SIGKILL'); });
  child.kill('SIGINT');
  assert.ok(await stopsWithin(pid, 30_000));
});
