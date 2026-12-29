import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { version } from '../src/core/version.js';
import { chromeOrSkip } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { newProject } from './helpers/cli.js';
import { serve } from './helpers/page.js';
import { isRunning, tempDir } from './helpers/system.js';

const ROOT = join(import.meta.dirname, '..');
const OLD = '0.0.1';

/** The program that is tested, as if it were of another version. Gives its entry point. */
function anotherVersion(t: TestContext): string {
  const dir = tempDir(t);
  cpSync(join(ROOT, 'dist'), join(dir, 'dist'), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, version: OLD }));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction');
  return join(dir, 'dist', 'cli', 'main.js');
}

test('after an update, the service that still runs is replaced by that of the command, with its options', async (t) => {
  if (!chromeOrSkip(t)) return;
  const project = await newProject(t);
  const { dir, home, answer, call } = project;
  mkdirSync(join(dir, 'site'));
  writeFileSync(join(dir, 'site', 'page.html'), '<title>served</title>');
  const env = { ...process.env, CDPHONE_HOME: home, CDPHONE_ADB: 'no-adb-here' };
  const args = [anotherVersion(t), 'up', '--serve', 'site', '--no-android'];
  const started = await project.resultOf(
    spawn(process.execPath, args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] }), args,
  );
  const { data: old } = JSON.parse(started.stdout);
  assert.equal(old.version, OLD);

  const { envelope, stderr } = await answer('eval', '6 * 7', '-t', 'local');
  assert.equal(envelope.ok && envelope.data.value, 42);
  assert.match(stderr, new RegExp(`^The service of cdphone ${OLD} was still running, .* cdphone ${version}\\. .*\\n`));
  assert.equal(isRunning(old.pid), false);
  const { data: status } = await call('status');
  assert.deepEqual([status.version, status.serve.dir, status.drivers], [version, old.serve.dir, ['local']]);
  assert.equal(status.targets[0].gatewayPort, old.targets[0].gatewayPort);
  assert.equal((await answer('eval', '1', '-t', 'local')).stderr, '');
});

test('a service of another version that a script uses is left, and only asked for what it knows', async (t) => {
  const { answer, call, dir, failure, pretend } = await newProject(t, { local: { enabled: false } });
  const received: string[] = [];
  const used = createServer((socket) => socket.on('error', () => {}));
  await new Promise<void>((resolve) => used.listen(0, '127.0.0.1', resolve));
  const { port: gatewayPort } = used.address() as AddressInfo;
  const script = connect(gatewayPort, '127.0.0.1');
  cleanUp(t, () => {
    script.destroy();
    used.close();
  });
  await once(script, 'connect');
  const site = (its: string) => {
    const targets = [{ gatewayPort: null }, { gatewayPort }];
    const status = { version: its, targets, serve: null, drivers: ['android'] };
    const note: RequestListener = ({ url = '' }, res) => {
      if (url !== '/v1/status') received.push(url);
      res.end(JSON.stringify({ ok: true, durationMs: 1, data: url === '/v1/status' ? status : {} }));
    };
    return serve(t, Object.fromEntries(['status', 'eval', 'touch', 'type'].map((name) => [`/v1/${name}`, note])));
  };
  pretend(await site(OLD), process.pid, OLD);
  writeFileSync(join(dir, 'text.txt'), 'text');
  for (const args of [
    ['eval', '1', '--background'], ['touch', 'tap', '--selector', 'a'], ['touch', 'tap', '--text', 'a'],
    ['type', '--file', 'text.txt'], ['key', 'enter'], ['eval', '1', '--dialogs', 'accept'],
  ]) {
    const { code, exitCode, message, hint } = await failure(...args);
    assert.deepEqual([code, exitCode], ['bad_usage', 2], args.join(' '));
    assert.equal(message, `The service that runs is that of another version, cdphone ${OLD}`);
    assert.equal(hint, `A program is connected to port ${gatewayPort}. Once it has ended, run "cdphone down", then `
      + 'this command again.');
  }
  assert.deepEqual(received, []);
  for (const args of [['eval', '1'], ['touch', 'tap', '1', '2'], ['up']]) {
    const { code, stderr } = await answer(...args);
    assert.equal(code, 0, args.join(' '));
    assert.match(stderr, new RegExp(`^warning: The service .* cdphone ${OLD}\\. A program .* port ${gatewayPort}\\. `));
  }
  // The file of the state can be older than the service that answers there.
  pretend(await site(version), process.pid, OLD);
  await call('type', 'text');
  assert.deepEqual(received, ['/v1/eval', '/v1/touch', '/v1/type']);
});
