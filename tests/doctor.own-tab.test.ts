import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { activateTarget, closeTarget, newTarget } from '../src/cdp/http.js';
import { openOwnTab } from '../src/doctor/own-tab.js';
import { PageSession } from '../src/pages/page-session.js';
import type { ListedTarget } from '../src/service/registry.js';
import { listTabs, openInBackground, sharedChrome } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { browserOfPhone } from './helpers/fake-browser.js';
import { serve } from './helpers/page.js';

const timeoutMs = 30_000;

/** Three tabs of the user, in the order of their opening, and the means to look at them as the user does. */
async function tabsOfUser(t: TestContext, { isLastHidden = false } = {}) {
  const chrome = await sharedChrome(t);
  if (!chrome) return undefined;
  const { base } = chrome;
  const ids: string[] = [];
  const sessions: PageSession[] = [];
  for (let i = 0; i < 3; i++) {
    const isHidden = i === 2 && isLastHidden;
    const id = isHidden ? await openInBackground(base, 'about:blank')
      : (await newTarget(base, 'about:blank', timeoutMs)).id;
    cleanUp(t, () => closeTarget(base, id, timeoutMs).catch(() => {}));
    ids.push(id);
  }
  for (const id of ids) {
    const { webSocketDebuggerUrl } = (await listTabs(base)).find((tab) => tab.id === id)!;
    const session = await PageSession.attach(webSocketDebuggerUrl, { isGuest: true, timeoutMs });
    cleanUp(t, () => session.close());
    sessions.push(session);
  }
  const valuesOf = (expression: string) => Promise.all(sessions.map(async (session) => (
    (await session.evaluate(expression, { timeoutMs })).value
  )));
  /** Waits until the user sees this tab. */
  const seen = async (i: number) => {
    const expected = sessions.map((_, other) => (other === i ? 'visible' : 'hidden'));
    for (const end = Date.now() + timeoutMs; ; await sleep(20)) {
      const states = await valuesOf('document.visibilityState');
      if (states.join() === expected.join()) return;
      assert.ok(Date.now() < end, `the tabs are ${states.join(', ')}`);
    }
  };
  const show = async (i: number) => {
    await activateTarget(base, ids[i]!, timeoutMs);
    await seen(i);
  };
  /** Waits until these tabs are the only ones left, besides those that were there before the test. */
  const others = (await listTabs(base)).length - ids.length;
  const areAlone = async () => {
    for (const end = Date.now() + timeoutMs; (await listTabs(base)).length !== others + ids.length; await sleep(20)) {
      assert.ok(Date.now() < end, 'a tab was left open');
    }
  };
  return { chrome, base, ids, valuesOf, seen, show, areAlone };
}

const targetAt = (gatewayPort: number) => ({ id: 'A:chrome', gatewayPort } as ListedTarget);

test('the tab in front does not even notice the one of the checks, and those in the background neither', async (t) => {
  const user = await tabsOfUser(t, { isLastHidden: true });
  if (!user) return;
  const { chrome, seen, valuesOf, areAlone } = user;
  await seen(1);
  await valuesOf('window.changes = 0; addEventListener("visibilitychange", () => { changes++; })');
  const site = await serve(t, { '/': 'served' });
  const tab = await openOwnTab(targetAt(chrome.port), timeoutMs);
  assert.equal(await tab.evaluate('1+1', timeoutMs), 2);
  await tab.navigate(`${site}/`, timeoutMs);
  assert.equal(await tab.evaluate('fetch("").then((answer) => answer.text())', timeoutMs), 'served');
  await seen(1);
  await tab.close();
  await areAlone();
  await seen(1);
  assert.deepEqual(await valuesOf('changes'), [0, 0, 0]);
});

test('on a phone, which always shows a new tab, the one that the user was reading comes back', async (t) => {
  const user = await tabsOfUser(t);
  if (!user) return;
  const { base, ids, seen, show, areAlone } = user;
  const { port, opened, asked } = await browserOfPhone(t, base, ids, { hasSpare: true });
  // Not the last one opened, which the browser would show by itself.
  await show(0);
  const tab = await openOwnTab(targetAt(port), timeoutMs);
  assert.equal(await tab.evaluate('document.visibilityState', timeoutMs), 'visible');
  assert.equal(opened.length, 1);
  await tab.close();
  await areAlone();
  await seen(0);

  // Whoever holds the phone can go to another tab in the meantime.
  await show(2);
  const other = await openOwnTab(targetAt(port), timeoutMs);
  await show(1);
  await other.close();
  await areAlone();
  await seen(1);
  assert.deepEqual(asked, ['activate 1', 'close new', 'close new']);
});

test('no tab is shown in place of the browser when it cannot be told which one was in front', async (t) => {
  const user = await tabsOfUser(t, { isLastHidden: true });
  if (!user) return;
  const { base, ids, seen, areAlone } = user;
  await seen(1);
  const { port, asked } = await browserOfPhone(t, base, ids);
  const tab = await openOwnTab(targetAt(port), timeoutMs);
  await tab.close();
  await areAlone();
  assert.deepEqual(asked, ['close new']);
});

test('a tab that comes too late, or never answers, is closed all the same', async (t) => {
  const user = await tabsOfUser(t);
  if (!user) return;
  const { base, ids, seen, show, areAlone } = user;
  for (const behaviour of [{ opensAfterMs: 2500 }, { isMute: true }, { isMute: true, listsOnce: true }]) {
    await show(0);
    const { port, opened } = await browserOfPhone(t, base, ids, behaviour);
    const works: Promise<void>[] = [];
    const startedAt = performance.now();
    const opening = openOwnTab(targetAt(port), 1000, (work) => { works.push(work); });
    await assert.rejects(opening, failsWith('timeout', /^No tab could be opened: .* did not finish within \d+ ms$/));
    // The problem is told at once.
    assert.ok(performance.now() - startedAt < 2000);
    assert.equal(works.length, 1);
    await works[0];
    assert.equal(opened.length, 1);
    await areAlone();
    await seen(0);
  }
});

test('a browser that opens no tab is not waited for', async (t) => {
  const user = await tabsOfUser(t);
  if (!user) return;
  const { base, ids, seen, show, areAlone } = user;
  await show(0);
  const { port, asked } = await browserOfPhone(t, base, ids, { refuses: true });
  const works: Promise<void>[] = [];
  const startedAt = performance.now();
  const opening = openOwnTab(targetAt(port), timeoutMs, (work) => { works.push(work); });
  await assert.rejects(opening, failsWith('browser_not_running', /^No tab could be opened: .*Could not create a Tab$/));
  await Promise.all(works);
  assert.ok(performance.now() - startedAt < 3000);
  assert.deepEqual(asked, []);
  await areAlone();
  await seen(0);
});
