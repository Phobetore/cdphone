import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CdpClient } from '../src/cdp/client.js';
import { closeTarget, newTarget } from '../src/cdp/http.js';
import { Budget } from '../src/core/budget.js';
import type { ConsoleEntry } from '../src/pages/console.js';
import { Dialogs } from '../src/service/dialogs.js';
import { cleanUp } from './helpers/cleanup.js';
import { html } from './helpers/page.js';
import { localService, phoneService } from './helpers/service.js';
import { until } from './helpers/system.js';

const timeoutMs = 10_000;

/** Waits until the console of the page in use has this text. */
async function untilSaid(call: Ask, text: string, target?: string): Promise<void> {
  await until(async () => {
    const { entries } = await call('console', { target });
    return entries.some((entry: ConsoleEntry) => entry.text === text);
  }, `the page says ${text}`);
}

type Ask = (command: string, body?: object) => Promise<any>;

const SHOP = html(`<title>shop</title><script>var answers = []</script>
  <button id="buy" onclick="answers.push(confirm('Buy\\n  it?'))">Buy</button>
  <button id="name" onclick="answers.push(prompt('Name?', 'Ada'))">Name</button>`);

test('a command answers its dialog boxes by no, and says so, or by yes when it is told to', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { ask, call, target, valueOf } = running;
  await call('open', { target, url: SHOP, timeoutMs });
  const touch = async (selector: string, dialogs?: string) => {
    const { ok, note } = await ask('touch', {
      target, gesture: { kind: 'tap' }, element: { selector }, dialogs, timeoutMs,
    });
    assert.equal(ok, true);
    return note;
  };
  const advice = 'and cdphone has answered no. To answer yes, add --dialogs accept.';
  assert.equal(await touch('#buy'), `The page has asked "Buy it?", ${advice}`);
  assert.equal(await touch('#name'), `The page has asked "Name?", ${advice}`);
  assert.equal(await touch('#buy', 'accept'), undefined);
  assert.equal(await touch('#name', 'accept'), undefined);
  assert.equal(await touch('#buy', 'dismiss'), undefined);
  assert.deepEqual(await valueOf('answers'), [false, null, true, 'Ada', false]);

  const keys = { target, key: 'enter', dialogs: 'accept', timeoutMs };
  await call('eval', { target, expression: 'answers = []; buy.focus()' });
  await call('key', keys);
  assert.deepEqual(await valueOf('answers'), [true]);
  assert.deepEqual((await ask('eval', { target, expression: 'confirm("Really?")', timeoutMs })).note,
    `The page has asked "Really?", ${advice}`);
  const { message } = await running.failure('eval', { target, expression: '1', dialogs: 'yes' });
  assert.match(message, /"dialogs" must be/);
});

test('a tap on a page that a second one would zoom answers what the page asks once Android has waited', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, valueOf } = running;
  await call('open', { url: html(`<!doctype html><script>var answers = []</script><p style="width: 5000px">wide</p>
    <button id="buy" onclick="setTimeout(() => answers.push(confirm('Buy?')), 100)">Buy</button>`), timeoutMs });
  const touch = { gesture: { kind: 'tap' }, element: { selector: '#buy' }, timeoutMs };
  const { ok, note } = await ask('touch', touch);
  assert.deepEqual([ok, note?.startsWith('The page has asked "Buy?"')], [true, true]);
  await call('touch', { ...touch, dialogs: 'accept' });
  assert.deepEqual(await valueOf('answers'), [false, true]);
});

/** Pages that ask something a moment after a touch or a key, as most of them do. */
const LATE = html(`<!doctype html><script>
    var answers = [];
    const ask = (question) => answers.push(confirm(question));
    const send = () => fetch('data:,');
  </script>
  <button id="now" onclick="ask('Now?')">Now</button>
  <button id="soon" onclick="setTimeout(() => ask('Soon?'), 0)">Soon</button>
  <button id="drawn" onclick="requestAnimationFrame(() => ask('Drawn?'))">Drawn</button>
  <button id="sent" onclick="send().then(() => ask('Sent?'))">Sent</button>
  <button id="twice" onclick="send().then(() => { ask('Sure?'); ask('Really?'); })">Twice</button>
  <button id="both" onclick="ask('One?'); ask('Two?')">Both</button>
  <button id="slow" onclick="setTimeout(() => ask('Slow?'), 700)">Slow</button>
  <button id="late" onclick="setTimeout(() => ask('Late?'), 900)">Late</button>
  <button id="after" onclick="alert('Wait.'); setTimeout(() => ask('Done?'), 700)">After</button>
  <button id="none" onclick="answers.push('none')">None</button>
  <form onsubmit="event.preventDefault(); send().then(() => ask('Order?'))"><input id="field"></form>
  <input id="other" oninput="send().then(() => ask('Kept?'))">`);

test('a command that is told what to answer also does it for what the page asks a moment later', async (t) => {
  for (const service of [phoneService, localService]) {
    const running = await service(t);
    if (!running) return;
    const { ask, call, valueOf } = running;
    const target = 'target' in running ? running.target : undefined;
    await call('open', { target, url: LATE, timeoutMs });
    const run = async (command: string, body: object, answers: unknown[]) => {
      const { ok, note } = await ask(command, { target, ...body, dialogs: 'accept', timeoutMs });
      const given = await valueOf('answers.splice(0)');
      assert.deepEqual([ok, note, given], [true, undefined, answers], JSON.stringify(body));
    };
    for (const [id, answers] of [
      ['soon', [true]], ['drawn', [true]], ['sent', [true]], ['twice', [true, true]], ['slow', [true]],
      ['after', [true]], ['none', ['none']],
    ] as const) await run('touch', { gesture: { kind: 'tap' }, element: { selector: `#${id}` } }, [...answers]);
    if (target === undefined) {
      // The box that is open first, then that of the touch.
      await call('eval', { expression: 'setTimeout(() => ask("Open?"), 200); 0' });
      await untilSaid(call, 'confirm dialog open: Open?');
      await run('touch', { gesture: { kind: 'tap' }, element: { selector: '#slow' } }, [true, true]);
    }
    await call('eval', { target, expression: 'field.focus()' });
    await run('key', { key: 'enter' }, [true]);
    await run('type', { text: 'a', into: '#other' }, [true]);
  }
});

test('a command that is not told what to answer does not wait for a question', async () => {
  const startedAt = performance.now();
  await new Dialogs(() => {}, undefined, 'dismiss').awaitQuestions(startedAt, new Budget('It', 60_000));
  assert.ok(performance.now() - startedAt < 500);
});

test('the tab that the computer shows gets the answer of the command, whoever else is connected to it', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { ask, call, target, valueOf } = running;
  const shown = { target, currentTab: true, timeoutMs };
  const direct = { target, expression: 'confirm("Direct?")', dialogs: 'accept', timeoutMs };
  // What reads the console of the tab is connected first.
  await call('console', shown);
  assert.equal((await call('eval', direct)).value, true);

  await call('open', { target, url: LATE, timeoutMs });
  await call('console', shown);
  assert.equal((await call('eval', { ...direct, currentTab: true })).value, true);
  const touch = async (id: string, dialogs?: string) => {
    const { ok, note } = await ask('touch', {
      ...shown, gesture: { kind: 'tap' }, element: { selector: `#${id}` }, dialogs,
    });
    return [ok, note, await valueOf('answers.splice(0)')];
  };
  for (const id of ['now', 'soon', 'sent']) assert.deepEqual(await touch(id, 'accept'), [true, undefined, [true]], id);
  assert.deepEqual(await touch('now'), [
    true, 'The page has asked "Now?", and cdphone has answered no. To answer yes, add --dialogs accept.', [false],
  ]);

  // In a tab that "open" has not made, a question can come once the command has ended.
  await call('eval', { target, expression: `fetch(${JSON.stringify(LATE)}).then((page) => page.text())
    .then((text) => { open('about:blank').document.write(text); })` });
  const gesture = { gesture: { kind: 'tap' }, element: { selector: '#slow' } };
  const { ok, note = '' } = await ask('touch', { ...shown, ...gesture });
  await sleep(1000);
  const answersOnce = (count: number) => ({ ...shown, expression: `new Promise((resolve) => {
    const look = () => { if (answers.length >= ${count}) resolve(answers.splice(0)); else setTimeout(look, 50); };
    look();
  })` });
  const next = await ask('eval', answersOnce(1));
  assert.deepEqual([ok, next.ok && next.data.value], [true, [false]]);
  assert.match(note + next.note, /the page has asked "Slow\?", and cdphone has answered no/i);
  await call('touch', { ...shown, ...gesture, dialogs: 'accept' });
  assert.deepEqual((await call('eval', answersOnce(1))).value, [true]);
  // The time that it has starts again with each touch.
  await call('touch', { ...shown, gesture: { kind: 'tap' }, element: { selector: '#none' } });
  await sleep(1400);
  await call('touch', { ...shown, gesture: { kind: 'tap' }, element: { selector: '#late' } });
  await sleep(1200);
  assert.deepEqual((await call('eval', answersOnce(2))).value, ['none', false]);
});

test('between two commands, a dialog box waits for whoever sees it, then for the next command', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, valueOf } = running;
  await call('open', { url: SHOP, timeoutMs });
  await call('eval', { expression: 'setTimeout(() => { answers.push(confirm("Later?")) }, 200); 0' });
  await untilSaid(call, 'confirm dialog open: Later?');
  await sleep(500);
  // To read the console is not to work on the page.
  assert.equal((await call('console')).entries.length, 1);
  const { data, note } = await ask('eval', { expression: 'answers[0]', timeoutMs }) as { data: object; note?: string };
  assert.deepEqual(data, { type: 'boolean', value: false });
  assert.match(note ?? '', /^The page has asked "Later\?"/);

  // The one that finds it open can also say yes.
  await call('eval', { expression: 'setTimeout(() => { answers.push(confirm("And now?")) }, 200); 0' });
  await untilSaid(call, 'confirm dialog open: And now?');
  const accepted = await ask('eval', { expression: 'answers[1]', dialogs: 'accept', timeoutMs });
  assert.deepEqual([accepted.ok && accepted.data.value, accepted.note], [true, undefined]);

  // Even to leave the page, which has nothing to ask any more.
  await call('eval', { expression: 'setTimeout(() => confirm("Stay?"), 200); 0' });
  await untilSaid(call, 'confirm dialog open: Stay?');
  await call('open', { url: html('<title>next</title>'), timeoutMs });
  assert.equal(await valueOf('document.title'), 'next');
});

test('nobody sees a browser without a window: its dialog boxes get the answer of the last command', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { ask, call, target } = running;
  await call('open', { target, url: SHOP, timeoutMs });
  const askLater = (question: string, dialogs?: string) => (
    call('eval', { target, expression: `setTimeout(() => confirm("${question}"), 200); 0`, dialogs })
  );
  const next = async () => (await ask('eval', { target, expression: '0', timeoutMs })).note;
  await askLater('Later?');
  await untilSaid(call, 'confirm dialog dismissed: Later?', target);
  // The console says it too, and to read it is not to work on the page.
  assert.equal(await next(), 'Since the last command, the page has asked "Later?", and cdphone has answered no. '
    + 'To answer yes, add --dialogs accept to the command that makes it ask.');
  assert.equal(await next(), undefined);
  await askLater('And now?', 'accept');
  await untilSaid(call, 'confirm dialog accepted: And now?', target);
  assert.equal(await next(), undefined);
  await askLater('Again?');
  await untilSaid(call, 'confirm dialog dismissed: Again?', target);
});

test('in the tab that a phone shows, a question is for the user, and the command that raised it says so', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, failure, chrome: { base } } = running;
  const openShown = async () => {
    const { id } = await newTarget(base, SHOP, timeoutMs);
    cleanUp(t, () => closeTarget(base, id, timeoutMs));
    await running.call('eval', { expression: 'document.readyState', currentTab: true, timeoutMs });
  };
  const held = (question: string) => `The page shows a dialog box, "${question}", and does nothing else until it is `
    + 'closed. Answer it on the phone, or add --dialogs accept or --dialogs dismiss to the next command, such as eval, '
    + 'which answers it first.';
  const limits = { currentTab: true, timeoutMs };
  await openShown();
  const touch = await ask('touch', { ...limits, gesture: { kind: 'tap' }, element: { selector: '#buy' } });
  assert.deepEqual([touch.ok, touch.note], [true, held('Buy it?')]);
  // The page answers nothing meanwhile.
  const expression = 'answers';
  const stuck = await failure('eval', { ...limits, expression, timeoutMs: 3000 });
  assert.deepEqual([stuck.code, stuck.hint], ['timeout', held('Buy it?')]);
  const freed = await ask('eval', { ...limits, expression, dialogs: 'accept' });
  assert.deepEqual([freed.ok && freed.data.value, freed.note], [[true], undefined]);
  assert.deepEqual((await call('eval', { ...limits, expression })).value, [true]);
  await openShown();
  await call('eval', { ...limits, expression: 'document.querySelector("#name").focus()' });
  const key = await ask('key', { ...limits, key: 'enter' });
  assert.deepEqual([key.ok, key.note], [true, held('Name?')]);
  await openShown();
  await call('eval', { ...limits, expression: 'buy.focus()' });
  const { code, message, hint } = await failure('key', { ...limits, key: 'enter', times: 3 });
  assert.deepEqual([code, message, hint], [
    'page_exception', 'The page has opened a dialog box, after 1 of the 3 keys', held('Buy it?'),
  ]);
  await openShown();
  const late = await failure('eval', { ...limits, expression: 'confirm("Well?")', timeoutMs: 3000 });
  assert.deepEqual([late.code, late.hint], ['timeout', held('Well?')]);
});

test('in the tab that a phone shows, the next command answers all that the page has asked meanwhile', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, failure, phone, chrome: { base } } = running;
  const limits = { currentTab: true, timeoutMs };
  /** Shows a tab of the user, and follows its dialog boxes as the user sees them. */
  const openShown = async () => {
    const { id, webSocketDebuggerUrl } = await newTarget(base, LATE, timeoutMs);
    cleanUp(t, () => closeTarget(base, id, timeoutMs));
    const devtools = await CdpClient.connect(webSocketDebuggerUrl, { timeoutMs });
    cleanUp(t, () => devtools.close());
    const asked: string[] = [];
    devtools.on('Page.javascriptDialogOpening', ({ message }) => { asked.push(message); });
    await devtools.send('Page.enable');
    await call('eval', { ...limits, expression: 'document.readyState' });
    const seen = async (question: string) => {
      await until(() => asked.at(-1) === question, `the page asks ${question}`);
      asked.length = 0;
      // For cdphone to get it too.
      await sleep(500);
    };
    const answer = (accept: boolean) => devtools.send('Page.handleJavaScriptDialog', { accept });
    return { answer, devtools, seen };
  };
  const touch = async (id: string) => {
    const { ok, note } = await ask('touch', { ...limits, gesture: { kind: 'tap' }, element: { selector: `#${id}` } });
    assert.equal(ok, true);
    return /^The page shows a dialog box, "([^"]+)"/.exec(note ?? '')?.[1];
  };
  const answers = { ...limits, expression: 'answers.splice(0)' };

  // The question comes once two commands have ended, the one that has made the connection after the touch.
  const { answer, devtools, seen } = await openShown();
  const click = call('eval', { ...limits, expression: `new Promise((resolve) => {
    late.addEventListener('click', () => setTimeout(resolve, 500, ['clicked']));
    document.title = 'waiting';
  })` });
  for (let title; title !== 'waiting'; await sleep(20)) {
    title = (await devtools.send<any>('Runtime.evaluate', { expression: 'document.title' })).result.value;
  }
  await touch('late');
  assert.deepEqual((await click).value, ['clicked']);
  await seen('Late?');
  assert.deepEqual((await call('eval', { ...answers, dialogs: 'accept' })).value, [true]);

  // Another question follows the answer at once.
  assert.equal(await touch('both'), 'One?');
  assert.deepEqual((await call('eval', { ...answers, dialogs: 'accept' })).value, [true, true]);
  // The same when the user gives the first answer.
  assert.equal(await touch('both'), 'One?');
  await answer(false);
  await seen('Two?');
  assert.deepEqual((await call('eval', { ...answers, dialogs: 'accept' })).value, [false, true]);

  // Or the question comes once the command has ended.
  assert.equal(await touch('none'), undefined);
  devtools.send('Runtime.evaluate', { expression: 'ask("Later?")' }).catch(() => {});
  await seen('Later?');
  const { code, hint } = await failure('eval', { ...answers, timeoutMs: 3000 });
  assert.equal(code, 'timeout');
  assert.match(hint, /^The page shows a dialog box, "Later\?"/);
  // What has failed is not done later.
  assert.deepEqual((await call('eval', { ...answers, dialogs: 'accept' })).value, ['none', true]);
  // The time that it has starts again with each touch.
  assert.equal(await touch('none'), undefined);
  await sleep(1400);
  await touch('late');
  await seen('Late?');
  assert.deepEqual((await call('eval', { ...answers, dialogs: 'accept' })).value, ['none', true]);

  // The key of the phone closes it too, although the page cannot say that it is shown.
  let pressed = 0;
  phone.onKey = () => {
    pressed++;
    void answer(false);
  };
  assert.equal(await touch('now'), 'Now?');
  assert.equal((await ask('key', { ...limits, key: 'back' })).ok, true);
  assert.deepEqual([(await call('eval', answers)).value, pressed], [[false], 1]);

  // A command that waits for the answer of the user does not keep another one from giving it.
  const waiting = call('eval', { ...limits, expression: 'confirm("Both?")' });
  await seen('Both?');
  assert.equal((await call('eval', { ...limits, expression: '1', dialogs: 'accept' })).value, 1);
  assert.equal((await waiting).value, true);

  // A box in another tab says nothing of the one that is shown now.
  assert.equal(await touch('now'), 'Now?');
  const other = await openShown();
  const endless = await failure('eval', { ...limits, expression: 'new Promise(() => {})', timeoutMs: 3000 });
  assert.equal(endless.code, 'timeout');
  assert.doesNotMatch(endless.hint, /Now\?/);

  // Nobody has told cdphone of this one.
  other.devtools.send('Runtime.evaluate', { expression: 'confirm("Unknown?")' }).catch(() => {});
  await other.seen('Unknown?');
  for (const [command, body] of [['eval', { ...answers, dialogs: 'accept' }], ['console', limits]] as const) {
    const unknown = await failure(command, { ...body, timeoutMs: 3000 });
    assert.equal(unknown.code, 'timeout');
    assert.match(unknown.hint, /^Look at the phone: .* a dialog box can be open/, command);
  }
});

test('the console of the tab that a phone shows names the dialog box that keeps it from being read', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, failure, chrome: { base } } = running;
  const { id } = await newTarget(base, SHOP, timeoutMs);
  cleanUp(t, () => closeTarget(base, id, timeoutMs));
  const limits = { currentTab: true, timeoutMs };
  await call('eval', { ...limits, expression: 'document.readyState' });
  const touch = () => ask('touch', { ...limits, gesture: { kind: 'tap' }, element: { selector: '#buy' } });
  await touch();
  const { code, hint } = await failure('console', { ...limits, timeoutMs: 3000 });
  assert.equal(code, 'timeout');
  assert.match(hint, /^The page shows a dialog box, "Buy it\?", .* to the next command, such as eval, which answers/);
  // It has only been named.
  assert.deepEqual((await call('eval', { ...limits, expression: 'answers', dialogs: 'accept' })).value, [true]);
  assert.ok((await call('console', limits)).cursor > 0);
  // Its console is followed for a while by now, and tells of the box.
  await touch();
  const { entries } = await call('console', { ...limits, timeoutMs: 3000 });
  assert.match(entries.at(-1).text, /^confirm dialog open: Buy/);
});

test('the key back only closes the dialog box that is open, as cdphone does in its place', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, phone, valueOf } = running;
  let pressed = 0;
  phone.onKey = (key) => { if (key === 'KEYCODE_BACK') pressed++; };
  await call('open', { url: SHOP, timeoutMs });
  const back = async (question: string, body: object) => {
    await call('eval', { expression: `setTimeout(() => { answers.push(confirm("${question}")) }, 200); 0` });
    await untilSaid(call, `confirm dialog open: ${question}`);
    const { ok, note = '' } = await ask('key', { key: 'back', timeoutMs, ...body });
    assert.equal(ok, true);
    assert.match(note, /A dialog box was open, and cdphone has answered it in place of one "back"\.$/);
    return note.split('\n').length;
  };
  assert.deepEqual([await back('Leave?', {}), pressed], [2, 0]);
  assert.deepEqual([await back('Sure?', { dialogs: 'accept' }), pressed], [1, 0]);
  assert.deepEqual([await back('Still?', { times: 3 }), pressed], [2, 2]);
  assert.deepEqual(await valueOf('answers'), [false, true, false]);
  assert.equal((await ask('key', { key: 'back', timeoutMs })).note, undefined);
  assert.equal(pressed, 3);
});
