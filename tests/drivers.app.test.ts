import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Budget } from '../src/core/budget.js';
import { ToolError } from '../src/core/errors.js';
import { showApp } from '../src/drivers/app.js';
import type { TargetHandle } from '../src/drivers/types.js';
import { failsWith } from './helpers/errors.js';

const never = () => new Promise<never>(() => {});

/** The application of a browser on a phone that says what is on its screen, or not, and that obeys, or not. */
function appOf(phone: {
  id?: string;
  isInFront?: () => Promise<boolean | undefined>;
  bring?: () => Promise<void>;
  isLocked?: boolean;
}) {
  const { id = 'A:chrome', isInFront = async () => undefined, bring = async () => {}, isLocked = false } = phone;
  const lines: string[] = [];
  let brought = 0;
  const handle = {
    descriptor: { id, driver: 'android', browser: { name: 'Chrome', slug: id.slice(2) } },
    deviceName: 'Pixel 8',
    isInFront,
    isLocked: async () => isLocked,
    bringToFront: async () => {
      brought++;
      await bring();
    },
  } as unknown as TargetHandle;
  const show = (isHidden = false, budget = new Budget('It', 30_000), options: object = {}) => (
    showApp(handle, budget, (line) => { lines.push(line); }, { isHidden, ...options })
  );
  return { handle, lines, show, get brought() { return brought; } };
}

test('an application is only brought to the front when it is not there, as far as anything tells', async () => {
  const noIcon = async () => { throw new Error('it has no icon'); };
  for (const [what, phone, isHidden, state, brought, logged] of [
    ['Android sees it, whatever its page says', { isInFront: async () => true }, true, 'in front', 0, /^$/],
    ['nothing tells that it is behind', {}, false, 'unknown', 0, /^$/],
    ['only its page tells', {}, true, 'unknown', 1, /^$/],
    ['only its page tells, which another tab may hide', { bring: noIcon }, true, 'unknown', 1,
      /^the application could not be brought to the front: it has no icon$/],
  ] as const) {
    const app = appOf(phone);
    assert.deepEqual([await app.show(isHidden), app.brought], [state, brought], what);
    assert.match(app.lines.join('\n'), logged);
  }

  let looks = 0;
  const slow = appOf({ isInFront: async () => ++looks > 4 });
  assert.deepEqual([await slow.show(), slow.brought, looks], ['brought', 1, 5]);

  // This computer has no other application to put behind.
  const { handle } = appOf({});
  const pc = { ...handle, bringToFront: undefined };
  assert.equal(await showApp(pc, new Budget('It', 1000), assert.fail, { isHidden: true }), 'unknown');
});

test('an application that does not come is told with its reason, without waiting for nothing', async () => {
  const isInFront = async () => false;
  const bring = async () => { throw new Error('it has no icon'); };
  const locked = /^The screen of Pixel 8 is locked or off/;
  for (const [phone, code, message, hint, limitMs] of [
    [{ isInFront }, 'browser_not_running',
      /^Chrome on Pixel 8 stays behind another application of the phone$/, /^Look at .*the browser to/, 7000],
    [{ isInFront, id: 'A:webview:com.example' }, 'browser_not_running',
      /^com\.example on Pixel 8 stays behind another/, /^Look at .*the application to/, 7000],
    [{ isInFront, bring }, 'browser_not_running',
      /^Chrome on Pixel 8 could not be brought to the front: it has no icon$/, /^Look at the phone/, 1000],
    [{ isInFront, isLocked: true }, 'device_locked', locked, /^Unlock the phone/, 1000],
    [{ isInFront, bring, isLocked: true }, 'device_locked', locked, /^Unlock the phone/, 1000],
  ] as const) {
    const startedAt = Date.now();
    await assert.rejects(appOf(phone).show(), (e: ToolError) => {
      assert.match(e.hint, hint);
      return failsWith(code, message)(e);
    });
    assert.ok(Date.now() - startedAt < limitMs, `${message}: ${Date.now() - startedAt} ms`);
  }
});

test('an application is not waited for longer than asked, nor brought back for nobody', async () => {
  let isInFront: boolean | undefined = false;
  const startedAt = Date.now();
  const behind = appOf({ isInFront: async () => isInFront });
  await assert.rejects(behind.show(false, undefined, { limitMs: 500 }), failsWith('browser_not_running'));
  assert.ok(Date.now() - startedAt < 2000);

  let isWanted = false;
  const show = (isHidden: boolean) => behind.show(isHidden, undefined, { isWanted: () => isWanted });
  assert.deepEqual([await show(true), behind.brought], ['behind', 1]);
  isWanted = true;
  setTimeout(() => { isWanted = false; }, 300);
  assert.deepEqual([await show(true), behind.brought], ['behind', 2]);
  isInFront = undefined;
  assert.deepEqual([await show(true), behind.brought], ['unknown', 2]);
  assert.ok(Date.now() - startedAt < 4000);
});

test('a phone that no longer answers while an application comes back leaves the page to tell', async () => {
  let looks = 0;
  const { show } = appOf({ isInFront: async () => {
    if (++looks > 1) throw new Error('adb is busy');
    return false;
  } });
  assert.equal(await show(false, undefined, { limitMs: 500 }), 'unknown');
});

test('a phone that does not answer leaves the page to tell, and some time to the command', async () => {
  const mute = appOf({ isInFront: never });
  const startedAt = Date.now();
  assert.equal(await mute.show(), 'unknown');
  assert.ok(Date.now() - startedAt < 5000);
  assert.match(mute.lines.join('\n'), /did not say what is on its screen/);

  const stuck = appOf({ isInFront: async () => false, bring: never });
  const stopped = failsWith('browser_not_running', /could not be brought to the front: .* did not finish/);
  await assert.rejects(stuck.show(false, new Budget('It', 2000)), stopped);
  assert.ok(Date.now() - startedAt < 8000);

  const controller = new AbortController();
  const reason = new ToolError('timeout', 'nobody waits any more');
  setTimeout(() => controller.abort(reason), 200);
  const { signal } = controller;
  const { show } = appOf({ isInFront: async () => false });
  const left = show(false, new Budget('It', 30_000, { signal }));
  await assert.rejects(left, (e) => e === reason);
});
