import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTimeout, type ToolError } from '../src/core/errors.js';
import { readState, writeState } from '../src/core/state.js';
import { callService } from '../src/service/client.js';
import { chromeOrSkip } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { freePort } from './helpers/network.js';
import { serve } from './helpers/page.js';
import { runService, testConfig } from './helpers/service.js';
import { setEnv, tempDir } from './helpers/system.js';

const timeoutMs = 10_000;
const token = 'a'.repeat(64);

/** A state file left by a service whose process number is now that of a living process. */
async function leaveState(t: TestContext, controlPort: number): Promise<void> {
  setEnv(t, { CDPHONE_HOME: tempDir(t) });
  await writeState({ pid: process.pid, controlPort, token, startedAt: '2026-01-02T03:04:05.000Z', version: '0.1.0' });
}

const notRunning = (message = /./) => (e: ToolError) => {
  failsWith('service_not_running', message)(e);
  assert.match(e.hint, /cdphone up/);
  assert.ok(!JSON.stringify(e.toBody()).includes(token));
  return true;
};

test('without a state file → service_not_running hinting cdphone up', async (t) => {
  setEnv(t, { CDPHONE_HOME: tempDir(t) });
  await assert.rejects(callService('status', {}, { timeoutMs }), notRunning());
});

test('a state file whose port nobody answers → service_not_running', async (t) => {
  await leaveState(t, await freePort());
  await assert.rejects(callService('status', {}, { timeoutMs }), notRunning(/ECONNREFUSED/));
});

test('another program on the port of the service → service_not_running', async (t) => {
  for (const answer of ['<title>a web site</title>', '{"status":"fine"}', 'null']) {
    const site = await serve(t, { '/v1/status': answer });
    await leaveState(t, Number(new URL(site).port));
    await assert.rejects(callService('status', {}, { timeoutMs }), notRunning(/another program/), answer);
  }
  const { service } = await runService(t, await testConfig(undefined));
  await leaveState(t, service.controlPort);
  await assert.rejects(callService('status', {}, { timeoutMs }), notRunning(/another program/));
});

test('a service that stops before it answers → service_not_running', async (t) => {
  const site = await serve(t, { '/v1/eval': (req) => { req.socket.destroy(); } });
  await leaveState(t, Number(new URL(site).port));
  await assert.rejects(callService('eval', {}, { timeoutMs }), notRunning(/does not answer/));
});

test('a service that does not answer in time → timeout', async (t) => {
  const site = await serve(t, { '/v1/eval': () => {} });
  await leaveState(t, Number(new URL(site).port));
  await assert.rejects(callService('eval', {}, { timeoutMs: 200 }), failsWith('timeout', /"eval".*200 ms/));
});

/** The service in a process of its own, as "cdphone up" starts it. The process can run another module first. */
function spawnService(t: TestContext, options: string | undefined, preload?: string) {
  const main = join(import.meta.dirname, '..', 'src', 'service', 'main.ts');
  const args = [...(preload ? ['--import', preload] : []), '--import', 'tsx', main];
  const child = spawn(process.execPath, args, {
    env: { ...process.env, CDPHONE_SERVICE_OPTS: options },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  cleanUp(t, () => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const ended = Promise.all([once(child, 'close'), text(child.stdout)])
    .then(([[code], stdout]) => ({ code: code as number | null, stdout, stderr }));
  return { child, ended, log: () => stderr };
}

async function whenReady(): Promise<void> {
  for (const deadline = Date.now() + 30_000; !await readState(); await sleep(50)) {
    assert.ok(Date.now() < deadline, 'the service did not start');
  }
}

test('the service runs in a process of its own until shutdown', async (t) => {
  const chromePath = chromeOrSkip(t);
  if (!chromePath) return;
  const home = tempDir(t);
  setEnv(t, { CDPHONE_HOME: home });
  const options = JSON.stringify({ config: await testConfig(chromePath), cwd: home });
  // Whatever is left open, such as a request to a phone that no longer answers, does not keep the process alive.
  const { child, ended } = spawnService(t, options, 'data:text/javascript,setInterval(() => {}, 1000)');
  await whenReady();
  const status = await callService<{ pid: number }>('status', {}, { timeoutMs });
  assert.equal(status.ok && status.data.pid, child.pid);
  const { token: secret } = await readState() ?? assert.fail('no state');
  const target = 'local:default';
  assert.ok((await callService('open', { target, url: 'about:blank' }, { timeoutMs: 60_000 })).ok);
  const answer = await callService('eval', { target, expression: '6 * 7' }, { timeoutMs });
  assert.deepEqual(answer.ok && answer.data, { type: 'number', value: 42 });

  assert.ok((await callService('shutdown', {}, { timeoutMs: 60_000 })).ok);
  const { code, stdout, stderr } = await withTimeout(ended, timeoutMs, 'The end of the process');
  assert.equal(code, 0);
  assert.equal(stdout, '');
  assert.match(stderr, /local:default: ready at http:\/\/127\.0\.0\.1:\d+/);
  assert.ok(!stderr.includes(secret));
  assert.equal(await readState(), null);
});

test('a signal stops the service cleanly, even when it comes again', {
  skip: process.platform === 'win32' && 'no signals',
}, async (t) => {
  const home = tempDir(t);
  setEnv(t, { CDPHONE_HOME: home });
  const { child, ended, log } = spawnService(t, JSON.stringify({ config: await testConfig(undefined), cwd: home }));
  await whenReady();
  // A request that never ends makes the service take a second to stop.
  const request = connect((await readState())!.controlPort, '127.0.0.1').on('error', () => {});
  cleanUp(t, () => request.destroy());
  request.write('POST /v1/status HTTP/1.1\r\n');
  await once(request, 'connect');
  child.kill('SIGTERM');
  for (const deadline = Date.now() + timeoutMs; !log().includes('stopping on SIGTERM'); await sleep(5)) {
    assert.ok(Date.now() < deadline, 'the signal was ignored');
  }
  child.kill('SIGTERM');
  assert.equal((await ended).code, 0);
  assert.equal(await readState(), null);
});

test('a rejection that nothing handles is logged, and the service goes on', async (t) => {
  const home = tempDir(t);
  setEnv(t, { CDPHONE_HOME: home });
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { existsSync } from 'node:fs';
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(join(home, 'state.json'))})) return;
      clearInterval(timer);
      Promise.reject(new Error('left alone'));
    }, 20);
  `)}`;
  const options = JSON.stringify({ config: await testConfig(undefined), cwd: home });
  const { ended, log } = spawnService(t, options, preload);
  for (const deadline = Date.now() + 30_000; !log().includes('left alone'); await sleep(20)) {
    assert.ok(Date.now() < deadline, 'nothing was logged');
  }
  assert.ok((await callService('status', {}, { timeoutMs })).ok);
  assert.ok((await callService('shutdown', {}, { timeoutMs })).ok);
  const { code, stderr } = await ended;
  assert.equal(code, 0);
  // With the place it comes from, and on a dated line like the others.
  assert.match(stderr, /^\d{4}-\S+Z .*Error: left alone\n\s+at /m);
});

test('a service that cannot start says why, and exits with the code of the error', async (t) => {
  const home = tempDir(t);
  setEnv(t, { CDPHONE_HOME: home });
  const config = await testConfig(undefined, { serve: { dir: join(home, 'missing') } });
  for (const [options, message] of [
    [undefined, /CDPHONE_SERVICE_OPTS is not set/],
    [JSON.stringify({ config, cwd: home }), /bad_usage.*no directory at .*missing/],
  ] as const) {
    const { code, stdout, stderr } = await spawnService(t, options).ended;
    assert.deepEqual([code, stdout], [2, '']);
    assert.match(stderr, message);
  }
});
