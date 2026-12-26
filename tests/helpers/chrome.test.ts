import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstTabs } from './chrome.js';
import { serve } from './page.js';

test('firstTabs waits for a browser that has just started to have a tab', async (t) => {
  const page = { id: 'page', type: 'page' };
  const answers = [[], [{ id: 'window', type: 'browser_ui' }], [page]];
  const base = await serve(t, { '/json/list': (_req, res) => { res.end(JSON.stringify(answers.shift() ?? [page])); } });
  assert.deepEqual(await firstTabs(base), [page]);
  assert.equal(answers.length, 0);
});
