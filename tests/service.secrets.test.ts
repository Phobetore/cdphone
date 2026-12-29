import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freePort, send } from './helpers/network.js';
import { html, serve } from './helpers/page.js';
import { localService, phoneService } from './helpers/service.js';

const timeoutMs = 30_000;
const SECRET = 'hunter2';

test('no answer gives the name and the password of an address', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { ask, call, target } = running;
  const site = await serve(t, {
    '/': `<title>private</title><script src="/none"></script><script>
      const fails = () => { throw new Error('late') };
      console.log('at', document.URL);
      setTimeout(fails);
    </script>`,
  });
  const withLogin = (address: string) => address.replace('//', `//ann:${SECRET}@`);
  const answers = [await ask('open', { target, url: withLogin(`${site}/#top`), timeoutMs })];
  assert.deepEqual(answers[0]!.ok && answers[0]!.data, { url: `${site}/#top`, status: 200 });
  await running.until('document.title === "private"');
  answers.push(await ask('eval', { target, expression: 'fails()' }), await ask('console', { target }));
  const { entries } = await call('console', { target });
  assert.deepEqual(entries.map(({ kind }: { kind: string }) => kind), ['browser', 'log', 'exception']);
  assert.equal(entries[1].text, `at ${site}/#top`);
  assert.match(entries[2].text, /^Uncaught Error: late\n +at fails \(http:\/\/127/);

  const url = withLogin(`http://127.0.0.1:${await freePort()}/`);
  answers.push(await ask('open', { target, url, timeoutMs }));
  assert.deepEqual(answers.map(({ ok }) => ok), [true, false, true, false]);
  assert.doesNotMatch(JSON.stringify(answers), /ann:|@|hunter/);
  assert.doesNotMatch(running.lines.join('\n'), /hunter/);
});

test('nor does a message that is too long, or that is about a password with special characters', async (t) => {
  const running = await localService(t);
  if (!running) return;
  const { ask, call, lines, target } = running;
  const token = SECRET.repeat(40);
  const port = await freePort();
  const answers = [];
  for (const [address, expected] of [
    [`http://ann:${token}@localhost:${port}/`, `Cannot load http://localhost:${port}/: `],
    [`http:ann:${SECRET}@localhost:${port}/`, `Cannot load http://localhost:${port}/: `],
    [`http://ann:a#${SECRET}@localhost:${port}/`, `Cannot load ...@localhost:${port}/: `],
    // This one looks right, and leads to another site.
    [`http://ann.invalid:12#${SECRET}@localhost:${port}/`, `Cannot load ...@localhost:${port}/: net::ERR_`],
    // And these ones have no password, which only a person can tell of the second.
    ['http://medium.invalid/@someone/article', 'Cannot load http://medium.invalid/@someone/article: net::ERR_'],
    ['http://medium.invalid:8080/@someone/article', 'Cannot load ...@someone/article: net::ERR_'],
  ] as const) {
    const answer = await ask('open', { target, url: address, timeoutMs });
    assert.ok(!answer.ok && answer.error.message.startsWith(expected), JSON.stringify(answer));
    const advice = /it can hold a password\. If so, its special characters must be encoded, such as %23 for #\.$/;
    assert.equal(advice.test(answer.error.hint), expected.includes('...'), address);
    answers.push(answer);
  }
  const site = await serve(t, { '/': '<title>private</title>' });
  await call('open', { target, url: site.replace('//', `//ann:${token}@`), timeoutMs });
  const expression = `confirm("Leave " + document.URL.replace("//", "//ann:${token}@") + "?")`;
  const leave = await ask('eval', { target, expression, timeoutMs });
  assert.match(leave.note ?? '', new RegExp(`^The page has asked "Leave ${site}/\\?", and `));
  answers.push(leave, await ask('console', { target }));
  assert.doesNotMatch(JSON.stringify(answers), /ann[.:]|hunter/);
  assert.doesNotMatch(lines.join('\n'), /hunter/);
});

test('no error, no warning and no line of the log repeats what was typed', async (t) => {
  const running = await phoneService(t);
  if (!running) return;
  const { ask, call, lines, service: { controlPort, token } } = running;
  await call('open', { url: html(`<!doctype html><input id="short" maxlength="3"><input id="fixed" readonly>
    <input id="number" type="number"><button id="button">Button</button><input id="off" disabled>
    <input id="picky"><input id="gone"><input id="slow"><input id="asks"><script>
      asks.addEventListener('input', () => confirm('Send  ' + asks.value.toUpperCase() + '?'));
      picky.addEventListener('beforeinput', (event) => event.preventDefault());
      gone.addEventListener('input', () => { gone.value = ''; });
      slow.addEventListener('input', () => { for (const end = Date.now() + 3000; Date.now() < end;); });
    </script>`), timeoutMs });
  const answers: unknown[] = [];
  let failures = 0;
  const type = async (body: object) => {
    const answer = await ask('type', { text: SECRET, timeoutMs, ...body });
    if (!answer.ok) failures++;
    answers.push(answer);
  };
  await type({});
  for (const into of ['#none', '#fixed', '#button', '#off', '#number', '#short', '#picky', '#gone', '#slow']) {
    await type({ into });
  }
  await type({ into: '#asks' });
  const { note } = answers.at(-1) as { note?: string };
  assert.match(note ?? '', /^The page has asked a question about this text, and cdphone has answered no\./);
  await type({ into: '#slow', timeoutMs: 1000 });
  await type({ dialogs: SECRET.length });
  // On a slow computer, some of the others fail too.
  assert.ok(failures >= 6, `${failures} failures`);
  const headers = { authorization: `Bearer ${token}` };
  answers.push((await send(controlPort, '/v1/type', 'POST', headers, `{"text": ${SECRET}}`)).body);
  assert.doesNotMatch(JSON.stringify(answers), /hunter/i);
  assert.doesNotMatch(lines.join('\n'), /hunter/i);
});
