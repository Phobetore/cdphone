import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanUp } from './cleanup.js';

test('cleanUp runs every step, the last one first, and reports the failures', async () => {
  const hooks: (() => Promise<void>)[] = [];
  const t = { after: (hook: () => Promise<void>) => { hooks.push(hook); } };
  const ran: string[] = [];
  cleanUp(t, () => { ran.push('remove the directory'); });
  cleanUp(t, async () => {
    ran.push('close the page');
    throw new Error('already closed');
  });
  cleanUp(t, () => { ran.push('stop the browser'); });

  assert.equal(hooks.length, 1);
  await assert.rejects(hooks[0]!(), /already closed/);
  assert.deepEqual(ran, ['stop the browser', 'close the page', 'remove the directory']);
});
