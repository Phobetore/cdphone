import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync,
  writeFileSync,
} from 'node:fs';
import type { RequestListener } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { json, text } from 'node:stream/consumers';
import { after, test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { commandLine } from '../src/cli/output.js';
import type { Config, DeepPartial } from '../src/core/config.js';
import { fail, type Envelope } from '../src/core/envelope.js';
import { ToolError, withTimeout, type ErrorCode } from '../src/core/errors.js';
import { pngSize } from '../src/core/png.js';
import { isAlive } from '../src/core/state.js';
import type { ConsoleEntry } from '../src/pages/console.js';
import { chromeOrSkip } from './helpers/chrome.js';
import { cleanUp } from './helpers/cleanup.js';
import { newProject } from './helpers/cli.js';
import { freePort, send } from './helpers/network.js';
import { serve } from './helpers/page.js';
import { holdFile, profilesAreGone, setEnv, stopsWithin, until, windowsOnly } from './helpers/system.js';

const timeoutMs = 30_000;
const target = ['--target', 'local:default'];
const FOREVER = 'new Promise(() => {})';

type Project = Awaited<ReturnType<typeof newProject>>;

/** Changes some sections of the configuration of a project. */
function writeConfig(dir: string, changes: DeepPartial<Config>): void {
  const file = join(dir, 'cdphone.config.json');
  const config = JSON.parse(readFileSync(file, 'utf8'));
  for (const [section, settings] of Object.entries(changes)) {
    config[section] = typeof settings === 'object' ? { ...config[section], ...settings } : settings;
  }
  writeFileSync(file, JSON.stringify(config));
}

let shared: Promise<Project> | undefined;
const hooks: (() => Promise<void>)[] = [];
after(async () => { for (const hook of hooks) await hook(); });

/** A project whose service runs. The tests that do not stop it share the same one. */
async function sharedProject(t: TestContext): Promise<Project | undefined> {
  if (!chromeOrSkip(t)) return undefined;
  const file = { after: (hook: () => Promise<void>) => { hooks.push(hook); } };
  shared ??= newProject(file).then(async (project) => {
    mkdirSync(join(project.dir, 'site'));
    writeFileSync(join(project.dir, 'site', 'page.html'), `<title>bench</title><script>
      window.__cdphone = { ready: new Promise((done) => setTimeout(() => { window.isReady = true; done(); }, 200)) };
      window.places = [];
      const note = ({ changedTouches }) => {
        for (const { clientX, clientY } of changedTouches) places.push([clientX, clientY]);
      };
      addEventListener('touchstart', note);
      addEventListener('touchend', note);
    </script>`);
    await project.call('up', '--no-android', '--serve', 'site');
    await project.call('open', join('site', 'page.html'), ...target);
    return project;
  });
  return shared;
}

/** The process of the service that a command starts, as soon as it exists. */
async function serviceOf({ servicePid }: Project, command: number | undefined): Promise<number> {
  for (const end = Date.now() + timeoutMs; ; await sleep(1)) {
    // The service holds the lock until it is ready, which can be too short to be seen.
    const pid = [servicePid('starting.lock'), servicePid()].find((holder) => holder && holder !== command);
    if (pid) return pid;
    assert.ok(Date.now() < end, 'the service did not start');
  }
}

/** The process of a service that a test stands in for. It only ends when it is killed. */
function idleProcess(t: TestContext) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  cleanUp(t, () => child.kill('SIGKILL'));
  const { pid } = child;
  assert.ok(pid);
  return { pid, end: () => { child.kill('SIGKILL'); } };
}

test('up returns ok and status lists local:default ; a second up is idempotent', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, call, failure, servicePid } = await newProject(t);
  mkdirSync(join(dir, 'site'));
  mkdirSync(join(dir, 'other'));
  const { data: { alreadyRunning, ...started } } = await call('up', '--no-android', '--serve', 'site');
  assert.equal(alreadyRunning, false);
  assert.equal(started.pid, servicePid());
  assert.equal(started.serve.dir, join(dir, 'site'));

  const { data: status } = await call('status');
  assert.deepEqual(status, started);
  assert.deepEqual(status.targets.map(({ id }: { id: string }) => id), ['local:default']);
  assert.ok(status.targets[0].gatewayPort > 0);
  // With the phones left out, there is not even a word about adb.
  const { data: { devices } } = await call('devices');
  assert.deepEqual(devices.map(({ serial }: { serial: string }) => serial), ['local']);

  for (const args of [[], ['--no-android'], ['--serve', join('other', '..', 'site')]]) {
    assert.deepEqual((await call('up', ...args)).data, { alreadyRunning: true, ...started });
  }
  const refuses = async (args: readonly string[], message: RegExp) => {
    const error = await failure('up', ...args);
    assert.deepEqual([error.code, error.exitCode], ['bad_usage', 2]);
    assert.match(error.message, message);
    assert.match(error.hint, /cdphone down/);
  };
  await refuses(['--serve', 'other'], /site/);
  await refuses(['--no-local'], /the browser of this computer/);
  assert.deepEqual((await call('status')).data, status);

  // Windows refuses this for a directory where a program runs.
  renameSync(dir, `${dir} renamed`);
  renameSync(`${dir} renamed`, dir);
});

test('a later up warns about what the running service leaves out, and refuses what it cannot leave out', async (t) => {
  const { dir, answer, call, failure, runInTerminal } = await newProject(t);
  const upAgain = async (...args: string[]) => {
    const { code, envelope, stderr } = await answer('up', ...args);
    assert.deepEqual([code, envelope.ok && envelope.data.alreadyRunning], [0, true]);
    return stderr;
  };
  // The phones are looked for, even if none is connected.
  await call('up', '--no-local');
  assert.match((await failure('up', '--no-local', '--no-android')).message, /the phones/);
  assert.match((await failure('up', '--no-local', '--serve', '.')).message, /serves no directory$/);
  assert.equal(await upAgain('--no-local'), '');
  assert.match(await upAgain(), /^warning: .*without the browser of this computer\..*cdphone down.*cdphone up.*\n$/);
  assert.match((await runInTerminal({}, 'up')).stderr, /warning: .* without the browser of this computer\. Run/);
  await call('down');

  await call('up', '--no-local', '--no-android');
  assert.equal(await upAgain('--no-local', '--no-android'), '');
  assert.match(await upAgain('--no-local'), /^warning: .*without the phones\..*cdphone down.*cdphone up.*\n$/);
  assert.equal((await failure('eval', '1')).message, 'The service was started without the phones');
  // This project does not want them either.
  writeFileSync(join(dir, 'cdphone.config.json'), JSON.stringify({
    local: { enabled: false }, android: { enabled: false },
  }));
  assert.equal(await upAgain(), '');
});

test('two up at the same time start one service', async (t) => {
  const { call } = await newProject(t);
  const answers = await Promise.all([1, 2, 3].map(() => call('up', '--no-local')));
  assert.equal(new Set(answers.map(({ data }) => data.pid)).size, 1);
  assert.equal(answers.filter(({ data }) => !data.alreadyRunning).length, 1);
});

test('up that runs out of time names the log, and leaves no service behind', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { home, call, failure, servicePid } = await newProject(t);
  const { code, exitCode, message, hint } = await failure('up', '--timeout', '300');
  assert.deepEqual([code, exitCode], ['timeout', 5]);
  assert.match(message, /300 ms/);
  assert.ok(hint.includes(join(home, 'service.log')), hint);
  const pid = servicePid('starting.lock');
  assert.ok(pid);

  // Waits for the end of the first service, which would otherwise still use the same browser profiles. It is watched
  // meanwhile: Windows soon gives its number to another process, such as one of the new browser.
  let hasEnded = false;
  const end = stopsWithin(pid, 80_000).then((ended) => { hasEnded = ended; });
  const { data } = await call('up', '--timeout', '80s');
  assert.equal(hasEnded, true);
  await end;
  assert.equal(data.alreadyRunning, false);
  assert.notEqual(data.pid, pid);
  assert.equal(servicePid('starting.lock'), undefined);
  assert.equal(data.targets.length, 1);
});

test('up takes the lock of a start that is long over, even when its number is that of another program', async (t) => {
  const { home, call } = await newProject(t);
  mkdirSync(home);
  const lock = join(home, 'starting.lock');
  writeFileSync(lock, String(process.pid));
  const before = Date.now() / 1000 - 130;
  utimesSync(lock, before, before);
  assert.equal((await call('up', '--no-local', '--no-android')).data.alreadyRunning, false);
});

test('up that is stopped during the start leaves no service behind', async (t) => {
  if (!chromeOrSkip(t)) return;
  const project = await newProject(t);
  const { call, start } = project;
  const child = start('up');
  const pid = await serviceOf(project, child.pid);
  child.kill('SIGKILL');
  assert.ok(await stopsWithin(pid, timeoutMs));
  assert.equal((await call('up')).data.alreadyRunning, false);
});

test('up says at once why the service cannot start', async (t) => {
  const { home, dir, failure, servicePid } = await newProject(t);
  for (const own of [[], ['--foreground']]) {
    const { code, exitCode, message, hint } = await failure(
      'up', ...own, '--no-local', '--serve', 'missing', '--timeout', '80s',
    );
    assert.deepEqual([code, exitCode], ['bad_usage', 2]);
    assert.ok(message.includes(join(dir, 'missing')), message);
    assert.match(hint, /--serve/);
    assert.deepEqual([servicePid(), servicePid('starting.lock')], [undefined, undefined]);
  }

  const { port } = new URL(await serve(t, {}));
  writeConfig(dir, { serve: { port: Number(port) } });
  const busy = await failure('up', '--no-local', '--serve', '.', '--timeout', '80s');
  assert.deepEqual([busy.code, busy.exitCode], ['port_in_use', 3]);
  assert.equal(busy.message, `The files cannot be served: port ${port} is already in use`);
  assert.match(busy.hint, /set serve\.port to another port in cdphone\.config\.json: \{ "serve": \{ "port": \d+ \} \}/);

  const log = join(home, 'service.log');
  chmodSync(log, 0o444);
  const blocked = await failure('up', '--no-local', '--timeout', '80s');
  chmodSync(log, 0o600);
  assert.deepEqual([blocked.code, blocked.exitCode], ['config_invalid', 2]);
  assert.ok(blocked.message.includes(home), blocked.message);
});

test('the paths of the programs in the environment start from the directory of the command', async (t) => {
  const { dir, call } = await newProject(t);
  const path = join('browsers', 'chrome.exe');
  setEnv(t, { CDPHONE_CHROME: path });
  await call('up');
  // There are no such files, and the answer says where the service has looked.
  const { data: { devices: [pc, phones] } } = await call('devices');
  assert.deepEqual([pc.error.code, phones.error.code], ['chrome_not_found', 'adb_not_found']);
  assert.ok(pc.error.message.includes(join(dir, path)), pc.error.message);
  assert.ok(phones.error.message.includes(join(dir, 'no-adb-here')), phones.error.message);
});

test('a project does not choose a program to run, and each command says that it is ignored', async (t) => {
  const { dir, answer } = await newProject(t, { local: { enabled: false } });
  writeConfig(dir, { android: { adbPath: process.execPath } });
  // Even those that fail.
  for (const args of [['doctor'], ['up', '--serve', 'missing'], ['up'], ['devices'], ['eval', '--file', 'missing']]) {
    const { stdout, stderr } = await answer(...args);
    assert.match(stderr, /^warning: .*json: "android\.adbPath" is ignored, .* CDPHONE_ADB is used instead: .*\n/);
    assert.equal(stderr.split('is ignored').length, 2, args.join(' '));
    assert.ok(!stdout.includes(JSON.stringify(process.execPath)), stdout);
  }
});

test('the log starts again once it is large, and the previous one is kept', async (t) => {
  const { home, call } = await newProject(t);
  mkdirSync(home);
  const [log, previous] = [join(home, 'service.log'), join(home, 'service.log.1')];
  const start = async () => {
    await call('up', '--no-local');
    await call('down');
    return readFileSync(log, 'utf8');
  };
  writeFileSync(log, 'recent\n');
  assert.match(await start(), /^recent\n.*the service is ready/);
  assert.equal(existsSync(previous), false);

  writeFileSync(previous, 'oldest');
  const large = 'x'.repeat(5_000_001);
  writeFileSync(log, large);
  const text = await start();
  assert.ok(text.length < 1000 && text.includes('the service is ready'), `${text.length} characters`);
  assert.ok(readFileSync(previous, 'utf8') === large);
  const logs = readdirSync(home).filter((name) => name.startsWith('service.log'));
  assert.deepEqual(logs, ['service.log', 'service.log.1']);
});

/**
 * A project where another program opens the lock of "up" before the service starts, and keeps it open. The lock is only
 * there for a moment, so "up" is made to wait, once it has it, for the end of a service that is still stopping.
 */
async function projectWithLockOpen(t: TestContext, share: 'Read' | 'ReadWrite') {
  const project = await newProject(t);
  const program = await holdFile(t, join(project.home, 'starting.lock'), share);
  let isOpen = false;
  void program.opened.then(() => { isOpen = true; }, () => {});
  const stopping = fail(new ToolError('internal', 'The service is stopping'), { startedAt: Date.now() });
  project.pretend(await serve(t, { '/v1/status': (_req, res) => {
    res.end(isOpen ? '' : JSON.stringify(stopping));
  } }));
  return { ...project, program };
}

test('up waits for another program that has its lock open', windowsOnly, async (t) => {
  for (const share of ['Read', 'ReadWrite'] as const) {
    const { home, call, program, servicePid } = await projectWithLockOpen(t, share);
    const holdDuringStart = async () => {
      await program.opened;
      // When the lock cannot be written either, "up" only tries for a few seconds, and a start can take longer.
      if (share === 'ReadWrite') {
        // Until then, this is still the previous service.
        await until(() => servicePid() !== process.pid, 'the service starts');
      }
      await sleep(500);
      await program.close();
    };
    const [{ data }] = await Promise.all([call('up', '--no-local', '--timeout', '80s'), holdDuringStart()]);
    assert.deepEqual([data.alreadyRunning, data.pid], [false, servicePid()], share);
    assert.equal(existsSync(join(home, 'starting.lock')), false, share);
  }
});

test('up gives its own answer when a program keeps its lock open', { ...windowsOnly, concurrency: true }, async (t) => {
  const upWhileHeld = async (sub: TestContext, share: 'Read' | 'ReadWrite', ...args: string[]) => {
    const project = await projectWithLockOpen(sub, share);
    const [{ envelope }] = await Promise.all([project.answer('up', '--no-local', ...args), project.program.opened]);
    return { ...project, envelope };
  };
  const startsAgain = async (
    { call, program }: Pick<Awaited<ReturnType<typeof upWhileHeld>>, 'call' | 'program'>,
  ) => {
    const closed = sleep(500).then(program.close);
    const [{ data }] = await Promise.all([call('up', '--no-local', '--timeout', '80s'), closed]);
    assert.equal(data.alreadyRunning, false);
  };
  // Together, since each of them waits for several seconds.
  await Promise.all([
    t.test('the service has started', async (sub) => {
      const project = await upWhileHeld(sub, 'ReadWrite');
      assert.equal(project.envelope.ok && project.envelope.data.alreadyRunning, false);
      assert.equal((await project.call('up')).data.alreadyRunning, true);
      await project.call('down');
      await startsAgain(project);
    }),
    t.test('the service cannot start', async (sub) => {
      const project = await upWhileHeld(sub, 'ReadWrite', '--serve', 'missing');
      assert.equal(!project.envelope.ok && project.envelope.error.code, 'bad_usage');
      await startsAgain(project);
    }),
    // Without the number of the service in the lock, the next command could start another one too early.
    t.test('the lock cannot be given to the service', async (sub) => {
      const project = await upWhileHeld(sub, 'Read');
      assert.ok(!project.envelope.ok);
      const { code, message, hint } = project.envelope.error;
      assert.equal(code, 'config_invalid');
      assert.match(message, /starting\.lock/);
      assert.match(hint, /no other program holds its files open/);
      await startsAgain(project);
    }),
    t.test('the time limit is shorter than the usual patience', async (sub) => {
      const [refused, started] = await Promise.all([
        upWhileHeld(sub, 'Read', '--timeout', '2s'), upWhileHeld(sub, 'ReadWrite', '--timeout', '4s'),
      ]);
      assert.equal(!refused.envelope.ok && refused.envelope.error.code, 'config_invalid');
      assert.ok(refused.envelope.durationMs < 3000, `${refused.envelope.durationMs} ms`);
      assert.ok(started.envelope.ok);
      assert.ok(started.envelope.durationMs < 5000, `${started.envelope.durationMs} ms`);
      assert.equal((await started.call('down')).data.wasRunning, true);
    }),
    t.test('the command that took the lock has ended long ago', async (sub) => {
      const project = await newProject(sub);
      const lock = join(project.home, 'starting.lock');
      mkdirSync(project.home);
      writeFileSync(lock, String(spawnSync(process.execPath, ['--version']).pid));
      const program = await holdFile(sub, lock, 'ReadWrite');
      await program.opened;
      const { code, exitCode, message, hint } = await project.failure('up', '--no-local', '--timeout', '1s');
      assert.deepEqual([code, exitCode], ['timeout', 5]);
      assert.ok(message.includes(lock) && message.endsWith('did not finish within 1000 ms'), message);
      assert.match(hint, /Close the program that has this file open/);
      await startsAgain({ ...project, program });
    }),
  ]);
});

test('up --foreground runs the service in its own process until down', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { call, start } = await newProject(t);
  const child = start('up', '--foreground', '--no-android');
  const ended = once(child, 'close');
  const log = text(child.stderr);
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  const { value: line } = await withTimeout(lines.next(), timeoutMs, 'The start');
  const { ok, data } = JSON.parse(line as string);
  assert.deepEqual([ok, data.alreadyRunning, data.pid], [true, false, child.pid]);
  assert.equal((await call('up')).data.pid, child.pid);
  await call('down');
  const [code] = await withTimeout(ended, timeoutMs, 'The end');
  assert.equal(code, 0);
  assert.equal((await lines.next()).done, true);
  assert.match(await log, /the service has stopped/);
});

test('up --foreground goes on once nobody reads its output any more', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { call, start } = await newProject(t);
  const child = start('up', '--foreground', '--no-android');
  const ended = once(child, 'exit');
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  const { value: line } = await withTimeout(lines.next(), timeoutMs, 'The start');
  const { data: { targets: [{ gatewayPort }] } } = JSON.parse(line as string);
  child.stdout.destroy();
  child.stderr.destroy();
  // Each refusal is written in the log, which is this output.
  for (const origin of ['http://a.example', undefined]) {
    const headers = { connection: 'Upgrade', upgrade: 'websocket', ...(origin && { origin }) };
    assert.ok([403, 404].includes((await send(gatewayPort, '/nothing', 'GET', headers)).status ?? 0));
    await sleep(500);
  }
  assert.ok(isAlive(child.pid!), 'the service has ended');
  assert.deepEqual((await call('down')).data, { wasRunning: true, warnings: [] });
  assert.deepEqual(await withTimeout(ended, timeoutMs, 'The end'), [0, null]);
});

test('down then status exits 3 with service_not_running and a hint naming "cdphone up"', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { home, call, failure, servicePid } = await newProject(t);
  const { data: { pid } } = await call('up');
  assert.deepEqual((await call('down')).data, { wasRunning: true, warnings: [] });
  assert.equal(isAlive(pid), false);
  assert.equal(servicePid(), undefined);
  await profilesAreGone(join(home, 'profiles'));

  const { code, exitCode, hint } = await failure('status');
  assert.deepEqual([code, exitCode], ['service_not_running', 3]);
  assert.match(hint, /cdphone up/);
  assert.deepEqual((await call('down')).data, { wasRunning: false });
});

/** The only line that a command writes on the error output when it starts the service. */
const STARTING = /^Starting the service, which [^\n]*stays in the background until "cdphone down"\.\n$/;
/** The same, when "open" gives a directory to a service that served nothing. */
const SERVING = /^The service now serves [^\n]*, until "cdphone down"\.\n$/;

/** Writes a page in a directory of the project, and gives its path from there. */
function writePage(dir: string, folder: string, title = folder): string {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, 'page.html'), `<title>${title}</title><script>console.log('hello')</script>`);
  return join(folder, 'page.html');
}

test('open then shot work without "up", and only the first one says that it starts the service', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, answer, servicePid } = await newProject(t);
  const site = await serve(t, { '/': '<title>first try</title>' });
  const opened = await answer('open', site, '-t', 'local');
  assert.ok(opened.envelope.ok, opened.stdout);
  assert.deepEqual([opened.code, opened.envelope.target], [0, 'local:default']);
  assert.deepEqual(opened.envelope.data, { url: `${site}/`, status: 200 });
  assert.match(opened.stderr, STARTING);
  const pid = servicePid();

  const shot = await answer('shot', '-t', 'local');
  assert.ok(shot.envelope.ok, shot.stdout);
  assert.equal(dirname(shot.envelope.data.path), join(dir, 'cdphone-out'));
  assert.deepEqual([shot.stderr, servicePid()], ['', pid]);
});

test('the commands from devices to touch start the service, with the configuration of the directory', async (t) => {
  const { dir, answer, call, servicePid } = await newProject(t, { local: { enabled: false } });
  mkdirSync(join(dir, 'site'));
  writeConfig(dir, { serve: { dir: 'site' } });
  for (const [args, code] of [
    [['devices'], 0],
    // There is no phone here, and no adb to look for one.
    ...[['open', 'about:blank'], ['eval', '1'], ['shot'], ['console'], ['info'], ['touch', 'tap', '1', '2']].map(
      (args) => [args, 3] as const,
    ),
  ] as const) {
    const result = await answer(...args);
    const { envelope } = result;
    assert.deepEqual([result.code, envelope.ok || envelope.error.code], [code, code === 0 || 'adb_not_found']);
    assert.match(result.stderr, STARTING, args[0]);
    assert.ok(result.stderr.includes(join(dir, 'site')), result.stderr);
    const { data } = await call('status');
    assert.deepEqual([data.pid, data.drivers, data.serve.dir], [servicePid(), ['android'], join(dir, 'site')]);
    await call('down');
  }
});

test('status, down, doctor and a command that is wrong do not start the service', async (t) => {
  const { home, dir, run } = await newProject(t);
  const left = () => (existsSync(home) ? readdirSync(home) : undefined);
  for (const [args, code, expected] of [
    [['status'], 3, undefined], [['down'], 0, undefined],
    [['open', 'missing.html'], 2, undefined], [['eval', '--file', 'missing.js'], 2, undefined],
    // It makes sure that the directory of the service can be created, and leaves it empty.
    [['doctor'], 3, []],
  ] as const) {
    const result = await run(...args);
    assert.deepEqual([result.code, result.stderr, left()], [code, '', expected], args[0]);
  }
  writeFileSync(join(dir, 'cdphone.config.json'), '{');
  assert.equal((await run('devices')).code, 2);
  assert.deepEqual(left(), []);
});

test('commands run at the same time without a service all succeed, and one of them starts it', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, answer } = await newProject(t);
  const page = writePage(dir, 'site');
  const [opened, ...others] = await Promise.all([
    answer('open', page, '-t', 'local'), answer('devices'), answer('eval', '1 + 1', '-t', 'local'),
    answer('info', '-t', 'local'),
  ]);
  for (const { code, stdout } of [opened, ...others]) assert.equal(code, 0, stdout);
  // Whichever starts the service, the directory of the page is served, and named once.
  const lines = others.map(({ stderr }) => stderr).filter(Boolean);
  const isFirst = STARTING.test(opened.stderr);
  assert.equal(lines.length, isFirst ? 0 : 1);
  assert.match(isFirst ? opened.stderr : lines[0]!, STARTING);
  assert.match(opened.stderr, isFirst ? STARTING : SERVING);
  assert.ok(opened.stderr.includes(` serves ${join(dir, 'site')}`), opened.stderr);
});

test('a page can be opened while the console is followed, although nothing was served', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, answer, call, start } = await newProject(t);
  const page = writePage(dir, 'site');
  const child = start('console', '--follow', '-t', 'local');
  cleanUp(t, () => child.kill('SIGKILL'));
  const notes = createInterface(child.stderr)[Symbol.asyncIterator]();
  assert.match(`${(await withTimeout(notes.next(), timeoutMs, 'The start')).value}\n`, STARTING);
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();

  const opened = await answer('open', page, '-t', 'local');
  assert.equal(opened.code, 0, opened.stdout);
  assert.match(opened.stderr, SERVING);
  assert.ok(opened.stderr.includes(` ${join(dir, 'site')},`), opened.stderr);
  const { value: line } = await withTimeout(lines.next(), timeoutMs, 'The entry');
  assert.equal(JSON.parse(line as string).text, 'hello');
  assert.equal((await call('status')).data.serve.dir, join(dir, 'site'));
  // The directory is only told once.
  assert.equal((await answer('open', page, '-t', 'local')).stderr, '');
});

test('--timeout limits the start of the service and the command together', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { home, answer, failure, servicePid } = await newProject(t);
  const tooShort = await failure('eval', '1', '-t', 'local', '--timeout', '300');
  assert.deepEqual([tooShort.code, tooShort.exitCode], ['timeout', 5]);
  assert.equal(tooShort.message, 'Starting the service did not finish within 300 ms');
  assert.ok(tooShort.hint.includes(join(home, 'service.log')), tooShort.hint);
  const abandoned = servicePid('starting.lock');
  if (abandoned !== undefined) assert.ok(await stopsWithin(abandoned, timeoutMs));

  const { envelope } = await answer('eval', FOREVER, '-t', 'local', '--timeout', '10s');
  assert.ok(!envelope.ok);
  // The limit that was typed, although the command only had what the start has left of it.
  assert.match(envelope.error.message, /expression.* 10000 ms$/);
  assert.ok(envelope.durationMs < 9950, `${envelope.durationMs} ms`);
});

test('a service that a command cannot start gives the error of "up"', async (t) => {
  const { dir, failure, servicePid } = await newProject(t, { local: { enabled: false } });
  writeConfig(dir, { serve: { dir: 'missing' } });
  const expected = await failure('up');
  assert.equal(expected.code, 'bad_usage');
  assert.deepEqual(await failure('devices'), expected);
  assert.equal(servicePid(), undefined);
});

test('a command starts a service when the state file is that of another program', async (t) => {
  const { answer, call, pretend, servicePid } = await newProject(t, { local: { enabled: false } });
  const site = await serve(t, { '/v1/devices': '<title>a web site</title>' });
  for (const other of [site, `http://127.0.0.1:${await freePort()}`]) {
    pretend(other);
    const { code, stderr } = await answer('devices');
    assert.equal(code, 0);
    assert.match(stderr, STARTING);
    assert.notEqual(servicePid(), process.pid);
    await call('down');
  }
});

test('a command waits for the end of a service that is stopping, then starts another one', async (t) => {
  const { answer, pretend, servicePid } = await newProject(t, { local: { enabled: false } });
  const previous = idleProcess(t);
  const problem = fail(new ToolError('service_not_running', 'The service is stopping'), { startedAt: Date.now() });
  const stopping = JSON.stringify(problem);
  let isAsked = false;
  pretend(await serve(t, {
    '/v1/devices': stopping,
    '/v1/status': (_req, res) => {
      if (!isAsked) setTimeout(previous.end, 300);
      isAsked = true;
      res.end(stopping);
    },
  }), previous.pid);
  const { code, stderr } = await answer('devices');
  assert.deepEqual([code, isAlive(previous.pid)], [0, false]);
  assert.match(stderr, STARTING);
  assert.notEqual(servicePid(), previous.pid);
});

test('a command that has begun is not run again when its service ends', async (t) => {
  const { home, failure, run, pretend, servicePid } = await newProject(t, { local: { enabled: false } });
  let count = 0;
  const stopped = fail(new ToolError('service_not_running', 'The service was stopped during the command'), {
    startedAt: Date.now(),
  });
  pretend(await serve(t, {
    '/v1/touch': (_req, res) => {
      count++;
      if (count === 1) res.end(JSON.stringify(stopped));
      else res.destroy();
    },
    '/v1/console': (_req, res) => {
      res.end(JSON.stringify({ ok: true, durationMs: 1, data: { entries: [], cursor: 0 } }));
      rmSync(join(home, 'state.json'), { force: true });
    },
  }));
  for (const expected of [1, 2]) {
    const { code, exitCode } = await failure('touch', 'tap', '1', '2');
    assert.deepEqual([code, exitCode, count], ['service_not_running', 3, expected]);
  }
  // Somebody has stopped the service between two requests.
  const { code, stdout, stderr } = await run('console', '--follow');
  assert.deepEqual([code, JSON.parse(stdout).error.code, stderr], [3, 'service_not_running', '']);
  assert.deepEqual([servicePid(), servicePid('starting.lock')], [undefined, undefined]);
});

test('a text that never ends on the standard input is not waited for longer than the command can take', async (t) => {
  const { dir, resultOf, servicePid, startWithInput } = await newProject(t, { local: { enabled: false } });
  writeConfig(dir, { timeouts: { commandMs: 700 } });
  for (const [limitMs, ...options] of [[1200, '--timeout', '1200'], [700]] as const) {
    const args = ['type', '--file', '-', ...options];
    const child = startWithInput(...args);
    child.stdin.write('text');
    const { code, stdout } = await resultOf(child, args);
    const { message, hint } = JSON.parse(stdout).error;
    assert.deepEqual([code, message], [5, `Reading the standard input did not finish within ${limitMs} ms`]);
    assert.match(hint, /has to close the standard input.*child\.stdin\.end\(\)/);
  }
  assert.equal(servicePid(), undefined);
});

test('the time that a text takes to come is not taken from that of the start of the service', async (t) => {
  const { dir, resultOf, startWithInput } = await newProject(t, { local: { enabled: false } });
  writeConfig(dir, { timeouts: { upMs: 2000 } });
  const args = ['type', '--file', '-'];
  const child = startWithInput(...args);
  setTimeout(() => child.stdin.end('text'), 5000);
  // On a slow computer, the service can need more than these two seconds, but its start is tried.
  assert.match((await resultOf(child, args)).stderr, /^Starting the service, which /);
});

/** Runs "cdphone up", and gives the means to check that its service was stopped. */
function startToStop({ start, servicePid }: Project) {
  const child = start('up', '--no-local', '--no-android');
  const ended = Promise.all([text(child.stdout), once(child, 'close')]);
  const checkStopped = async () => {
    const [answer, [code]] = await withTimeout(ended, timeoutMs, 'The end of "up"');
    const envelope = JSON.parse(answer) as Envelope<unknown>;
    // "up" may have seen the service before its end, or not.
    assert.deepEqual([code, envelope.ok || envelope.error.code], envelope.ok ? [0, true] : [3, 'service_not_running']);
    assert.deepEqual([servicePid(), servicePid('starting.lock')], [undefined, undefined]);
  };
  return { pid: child.pid, checkStopped };
}

test('down during a start waits for the service, then stops it', async (t) => {
  const project = await newProject(t);
  const up = startToStop(project);
  const pid = await serviceOf(project, up.pid);
  assert.deepEqual((await project.call('down')).data, { wasRunning: true, warnings: [] });
  assert.equal(isAlive(pid), false);
  await up.checkStopped();
});

test('down stops the previous service, then the one that a waiting "up" starts after it', async (t) => {
  const project = await newProject(t);
  const previous = idleProcess(t);
  const warnings = ['The screen of R5CT1234 stays on. Turn "Stay awake" off.'];
  const stopping = fail(new ToolError('service_not_running', 'The service is stopping'), { startedAt: Date.now() });
  project.pretend(await serve(t, {
    '/v1/status': JSON.stringify(stopping),
    '/v1/shutdown': (_req, res) => {
      res.end(JSON.stringify({ ok: true, durationMs: 1, data: { warnings } }));
      setTimeout(previous.end, 300);
    },
  }), previous.pid);
  const up = startToStop(project);
  await until(() => project.servicePid('starting.lock') === up.pid, '"up" takes the lock');
  assert.deepEqual((await project.call('down')).data, { wasRunning: true, warnings });
  await up.checkStopped();
});

test('down does not wait for a start that begins after it', async (t) => {
  for (const isStarting of [false, true]) {
    const { home, call, pretend } = await newProject(t);
    const lock = join(home, 'starting.lock');
    cleanUp(t, () => rmSync(lock, { force: true }));
    const service = idleProcess(t);
    pretend(await serve(t, { '/v1/shutdown': (_req, res) => {
      // "down" has looked at the lock by now. Another command takes it.
      rmSync(lock, { force: true });
      writeFileSync(lock, String(process.pid));
      service.end();
      res.end(JSON.stringify({ ok: true, durationMs: 1, data: { warnings: [] } }));
    } }), service.pid);
    if (isStarting) writeFileSync(lock, String(process.pid));
    assert.deepEqual((await call('down', '--timeout', '10s')).data, { wasRunning: true, warnings: [] });
  }
});

test('down waits for the end of a service whose start was given up, within its time limit', async (t) => {
  const { home, call, failure } = await newProject(t);
  mkdirSync(home);
  // The lock holds the number of the service until its end.
  const service = idleProcess(t);
  writeFileSync(join(home, 'starting.lock'), String(service.pid));
  const { code, exitCode, message, hint } = await failure('down', '--timeout', '300');
  assert.deepEqual([code, exitCode], ['timeout', 5]);
  assert.match(message, /^Stopping the service did not finish within 300 ms$/);
  assert.match(hint, /still starting: run "cdphone down" again/);

  setTimeout(service.end, 1500);
  assert.deepEqual((await call('down')).data, { wasRunning: false });
  assert.equal(isAlive(service.pid), false);
});

test('killing the service process then up starts a fresh one', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { home, call, failure, servicePid } = await newProject(t);
  const { data: before } = await call('up');
  await call('open', 'data:text/html,<title>old</title>', ...target);
  const profiles = readdirSync(join(home, 'profiles'));
  assert.equal(profiles.length, 1);
  process.kill(before.pid, 'SIGKILL');
  assert.ok(await stopsWithin(before.pid, timeoutMs));
  assert.equal(servicePid(), before.pid, 'the state file is still there');
  assert.equal((await failure('status')).code, 'service_not_running');

  const { data: fresh } = await call('up', '--timeout', '80s');
  assert.equal(fresh.alreadyRunning, false);
  assert.notEqual(fresh.pid, before.pid);
  assert.equal(fresh.targets[0].gatewayPort, before.targets[0].gatewayPort);
  await call('open', 'data:text/html,<title>new</title>', ...target);
  assert.equal((await call('eval', 'document.title', ...target)).data.value, 'new');
  await profilesAreGone(join(home, 'profiles'), profiles);
  // What the first one wrote may tell why it ended.
  assert.equal(readFileSync(join(home, 'service.log'), 'utf8').match(/the service is ready/g)?.length, 2);
});

test('down shows the warnings of the service, and waits until its process has ended', async (t) => {
  const { answer, failure, pretend } = await newProject(t);
  const warnings = ['The screen of R5CT1234 stays on. Turn "Stay awake" off.'];
  const service = idleProcess(t);
  let willEnd = false;
  const site = await serve(t, { '/v1/shutdown': (_req, res) => {
    res.end(JSON.stringify({ ok: true, durationMs: 1, data: { warnings } }));
    if (willEnd) setTimeout(service.end, 500);
  } });
  pretend(site, service.pid);
  const { code, exitCode, hint } = await failure('down', '--timeout', '700');
  assert.deepEqual([code, exitCode], ['timeout', 5]);
  assert.match(hint, new RegExp(`cdphone down.*${service.pid}`));

  willEnd = true;
  const { envelope, stderr } = await answer('down');
  assert.equal(isAlive(service.pid), false);
  assert.deepEqual(envelope.ok && envelope.data, { wasRunning: true, warnings });
  assert.equal(stderr, `warning: ${warnings[0]}\n`);
});

test('down names the phones that still have a setting of cdphone, with or without a service', async (t) => {
  const { dir, home, answer, call, runInTerminal } = await newProject(t);
  mkdirSync(home);
  const settings = join(home, 'device-settings.json');
  writeFileSync(settings, '{"9f3c2b7a51d0e846":"0"}');
  writeFileSync(join(home, 'device-names.json'), '{"9f3c2b7a51d0e846":"Redmi A5"}');
  for (const wasRunning of [false, true]) {
    // It does not look at the phones, so it knows nothing of this one.
    if (wasRunning) await call('up', '--no-local', '--no-android');
    const { code, envelope, stderr } = await answer('down');
    assert.equal(code, 0);
    assert.deepEqual(envelope.ok && [envelope.data.wasRunning, envelope.data.restored], [wasRunning, []]);
    assert.match(stderr, /^warning: The phone Redmi A5 may keep its screen on .*no adb at .*\n$/);
    assert.match(stderr, /Correct CDPHONE_ADB, .* Then plug the phone in, and run "cdphone down" again\./);
  }
  // Even when this cannot be read, the service has stopped.
  await call('up', '--no-local', '--no-android');
  const config = join(dir, 'cdphone.config.json');
  const kept = readFileSync(config);
  writeFileSync(config, '{');
  const broken = await answer('down');
  assert.deepEqual([broken.code, broken.envelope.ok && broken.envelope.data.wasRunning], [0, true]);
  assert.match(broken.stderr, /^warning: .*cdphone\.config\.json/);
  writeFileSync(config, kept);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { '9f3c2b7a51d0e846': '0' });
  assert.match((await runInTerminal({}, 'down')).stdout, /Nothing to stop/);
  writeConfig(dir, { android: { enabled: false } });
  assert.match((await answer('down')).stderr, /^warning: The phone Redmi A5 .*android\.enabled is false .* Remove it /);
  assert.deepEqual(readdirSync(home).filter((name) => name.endsWith('.lock')), []);
});

test('an alias written once the service runs is refused with what to do for it to be known', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, answer, call, failure, runInTerminal } = await newProject(t);
  await call('up', '--no-android');
  const configure = (target: string) => writeFileSync(join(dir, 'cdphone.config.json'), JSON.stringify({
    aliases: { tel: 'R5CT1234:chrome' }, target,
  }));
  configure('tel');
  const advice = /^The service only learns this alias when it starts: run "cdphone down", then this command again\./;
  const { code, message, hint } = await failure('eval', '1');
  assert.deepEqual([code, message], ['target_not_found', 'There is no target "tel"']);
  assert.match(hint, advice);
  assert.match(hint, / "tel" comes from "target" in cdphone\.config\.json, and -t goes before it\.$/);
  assert.match((await failure('eval', '1', '-t', 'tel')).hint, new RegExp(`${advice.source}$`));
  const conclusionOf = async () => (await runInTerminal({}, 'devices')).stdout.replace(/\s+/g, ' ');
  assert.match(await conclusionOf(), / There is no target "tel"\. The service only learns this alias when it starts: /);
  // What the service says of itself is for a person: a program gets the same as before.
  const status = await answer('status');
  assert.equal(status.envelope.ok && 'usualProblem' in status.envelope.data, false);

  configure('phone');
  assert.match((await failure('eval', '1')).hint, /^List the available targets with "cdphone devices"\. "phone" comes/);
  assert.match(await conclusionOf(), / There is no target "phone"\. $/);
});

test('each command sends its options, and a time limit that comes from the configuration by default', async (t) => {
  const { dir, call, pretend } = await newProject(t);
  writeFileSync(join(dir, 'cdphone.config.json'), JSON.stringify({ timeouts: { commandMs: 5670, openMs: 12_340 } }));
  const received: unknown[] = [];
  const note: RequestListener = (req, res) => {
    void json(req).then((body) => {
      received.push(body);
      res.end(JSON.stringify({ ok: true, durationMs: 1, data: {} }));
    });
  };
  const names = ['open', 'eval', 'console', 'info', 'devices', 'status'];
  pretend(await serve(t, Object.fromEntries(names.map((name) => [`/v1/${name}`, note]))));
  for (const [args, body] of [
    [['open', 'about:blank'], { url: 'about:blank', timeoutMs: 12_340 }],
    [['open', 'about:blank', '--wait'], { url: 'about:blank', waitFor: true, timeoutMs: 12_340 }],
    [['open', 'about:blank', '--wait-for', 'x', '--timeout', '5s'],
      { url: 'about:blank', waitFor: 'x', timeoutMs: 5000 }],
    [['eval', '1', '--target', 'pixel7'], { expression: '1', awaitPromise: true, target: 'pixel7', timeoutMs: 5670 }],
    [['eval', '1', '--no-await'], { expression: '1', awaitPromise: false, timeoutMs: 5670 }],
    [['console', '--since', '3'], { since: 3, timeoutMs: 5670 }],
    [['console', '--current-tab'], { currentTab: true, timeoutMs: 5670 }],
    [['info', '--dialogs', 'accept'], { dialogs: 'accept', timeoutMs: 5670 }],
    [['devices'], { timeoutMs: 5670 }],
    [['status'], { timeoutMs: 5670 }],
  ] as const) {
    await call(...args);
    assert.deepEqual(received.pop(), body, args.join(' '));
  }
  // The target that the user has chosen once and for all, unless the command names another one.
  writeConfig(dir, { target: 'pixel' });
  await call('info');
  await call('info', '-t', 'local');
  assert.deepEqual(received.map((body) => (body as { target?: string }).target), ['pixel', 'local']);
});

test('console --follow goes on after a passing problem, and ends on another one', async (t) => {
  const { run, pretend } = await newProject(t);
  const entry = (seq: number, text: string) => ({ seq, ts: 0, kind: 'log', text });
  const answer = (entries: object[], cursor: number) => ({ ok: true, durationMs: 1, data: { entries, cursor } });
  const failure = (code: ErrorCode, retryable: boolean) => (
    fail(new ToolError(code, 'the problem', { retryable }), { startedAt: Date.now() })
  );
  const end = failure('browser_not_running', false);
  // The first one has no number: it is about the tab that the browser shows then, and the next ones about the same.
  const script: [since: number | undefined, answer: object][] = [
    [undefined, answer([entry(1, 'a'), entry(2, 'b\u009b2J')], 2)],
    [2, failure('device_offline', true)],
    [2, failure('device_offline', true)],
    [2, answer([entry(3, 'c')], 3)],
    // Another service has taken over, and counts from 1 again.
    [3, answer([], 1)],
    [undefined, answer([entry(1, 'd')], 1)],
    [1, end],
  ];
  const seen: (number | undefined)[] = [];
  pretend(await serve(t, { '/v1/console': (req, res) => {
    void json(req).then((body) => {
      seen.push((body as { since?: number }).since);
      res.end(JSON.stringify(script[seen.length - 1]![1]));
    });
  } }));
  const { code, stdout, stderr } = await run('console', '--follow');
  assert.deepEqual(seen, script.map(([since]) => since));
  const lines = stdout.trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(lines.map(({ text }) => text), ['a', 'b\u009b2J', 'c', 'd', undefined]);
  assert.ok(stdout.includes('b\\u009b2J'), 'the terminal would take it for a command');
  assert.deepEqual([code, lines.at(-1)], [4, end]);
  assert.match(stderr, /^warning: the problem\..*\n$/);
});

test('console --follow ends once the time given has passed', async (t) => {
  const { run, pretend } = await newProject(t);
  const entry = { seq: 1, ts: 0, kind: 'log', text: 'a' };
  const limits: number[] = [];
  let isSilent = false;
  pretend(await serve(t, { '/v1/console': (req, res) => {
    void json(req).then((body) => {
      const { since = 0, timeoutMs: limit } = body as { since?: number; timeoutMs: number };
      limits.push(limit);
      if (isSilent && since > 0) {
        const problem = fail(new ToolError('timeout', 'It did not finish'), { startedAt: Date.now() });
        setTimeout(() => res.end(JSON.stringify(problem)), limit);
        return;
      }
      res.end(JSON.stringify({ ok: true, durationMs: 1, data: { entries: since === 0 ? [entry] : [], cursor: 1 } }));
    });
  } }));
  // A service that stops answering does not make it last longer, nor turn the end into an error.
  for (isSilent of [false, true]) {
    const started = Date.now();
    const { code, stdout, stderr } = await run('console', '--follow', '--timeout', '1500');
    assert.deepEqual([code, stdout, stderr], [0, `${JSON.stringify(entry)}\n`, '']);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 1400 && elapsed < 5000, `${elapsed} ms`);
    assert.ok(limits.every((limit) => limit <= 1500) && limits.at(-1)! < 1500, limits.join());
  }
});

test('a result that cannot be written is told on stderr, with exit code 3', async (t) => {
  const { dir, startInto, pretend } = await newProject(t);
  const entries = [1, 2].map((seq) => ({ seq, ts: 0, kind: 'log', text: 'a' }));
  const answer = JSON.stringify({ ok: true, durationMs: 1, data: { entries, cursor: 2 } });
  pretend(await serve(t, { '/v1/console': answer }));
  // Nothing can be written to a file that is only open for reading, as on a full disk.
  const file = join(dir, 'result.json');
  writeFileSync(file, '');
  const output = openSync(file, 'r');
  t.after(() => closeSync(output));
  for (const args of [['console'], ['console', '--follow'], ['launch']]) {
    const child = startInto(output, ...args);
    const ended = Promise.all([text(child.stderr!), once(child, 'close')]);
    const [stderr, [code]] = await withTimeout(ended, timeoutMs, args.join(' '));
    assert.equal(code, 3, args.join(' '));
    assert.match(stderr, /^error: the result cannot be written: E[A-Z]+\b.*\n$/, args.join(' '));
  }
});

const canWrite = (value: unknown): boolean => {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
};

test('an answer that cannot be written as text becomes an error that advises to return less data', async (t) => {
  // Node reads any depth, but Node 22 cannot write this one. It is quicker to make than a text that is too long.
  const value = `${'['.repeat(100_000)}${']'.repeat(100_000)}`;
  if (canWrite(JSON.parse(value))) return t.skip('this version of Node writes any depth');
  const { failure, pretend } = await newProject(t);
  const answer = `{"ok":true,"target":"local:default","durationMs":1,"data":{"type":"object","value":${value}}}`;
  pretend(await serve(t, { '/v1/eval': answer }));
  const { code, message, hint, exitCode } = await failure('eval', 'deep');
  assert.deepEqual([code, exitCode], ['page_exception', 6]);
  assert.match(message, /^The answer cannot be printed: /);
  assert.match(hint, /return less data/i);
});

test('open page.html --wait ; eval "document.title" → value', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { dir, call } = project;
  const opened = await call('open', join('site', 'page.html'), '--wait', ...target);
  assert.equal(opened.target, 'local:default');
  assert.match(opened.data.url, /^http:\/\/localhost:\d+\/page\.html$/);
  assert.equal(opened.data.status, 200);
  assert.equal((await call('eval', 'isReady', ...target)).data.value, true);
  assert.deepEqual((await call('eval', 'document.title', ...target)).data, { type: 'string', value: 'bench' });

  writeFileSync(join(dir, 'script.js'), 'const parts = [document.title, "é"];\nparts.join(" ");\n');
  for (let i = 0; i < 2; i++) {
    assert.equal((await call('eval', '--file', 'script.js', ...target)).data.value, 'bench é');
  }
  assert.equal((await call('eval', 'Promise.resolve(1)', ...target)).data.value, 1);
  const { data } = await call('eval', 'Promise.resolve(1)', '--no-await', ...target);
  assert.deepEqual(data, { type: 'promise', value: null });

  await call('open', opened.data.url, '--wait-for', 'window.isReady', ...target);
  assert.equal((await call('eval', 'isReady', ...target)).data.value, true);
});

test('eval of a throwing expression exits 6 with error.code page_exception', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { code, exitCode, message } = await project.failure('eval', 'missing.thing', ...target);
  assert.deepEqual([code, exitCode], ['page_exception', 6]);
  assert.match(message, /missing is not defined/);
});

test('eval says what to do about the code that it was given, and not about the page', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { dir, failure } = project;
  const scripts = { 'broken.js': 'missing.thing', 'waits.js': 'const a = await fetch("/");\na.status;' };
  for (const [name, script] of Object.entries(scripts)) writeFileSync(join(dir, name), script);
  for (const [args, hint] of [
    [['missing.thing'], /^Check the expression.* A shell can change .* use --file/],
    [['--file', 'broken.js'], /^Check the script/],
    [['await Promise.resolve(1)'], /^Leave out "await"/],
    [['--file', 'waits.js'], /async function/],
  ] as const) {
    const error = await failure('eval', ...args, ...target);
    assert.equal(error.code, 'page_exception');
    assert.match(error.hint, hint);
  }
  // The advice works.
  const { data } = await project.call('eval', '(async () => { return await Promise.resolve(1); })()', ...target);
  assert.equal(data.value, 1);
});

test('eval --timeout 200 on a never-resolving promise exits 5', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { code, exitCode, message } = await project.failure('eval', FOREVER, '--timeout', '200', ...target);
  assert.deepEqual([code, exitCode], ['timeout', 5]);
  // The answer of the service, which knows what was going on, and not that of a client that gave up first.
  assert.match(message, /expression.* 200 ms$/);
});

test('shot writes a PNG and reports its size', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { dir, answer, call, failure } = project;
  const check = ({ path, width, height, bytes, ...rest }: Record<string, any>) => {
    const image = readFileSync(path);
    assert.deepEqual(pngSize(image), { width, height });
    assert.equal(image.length, bytes);
    assert.deepEqual(rest, {});
  };
  const { data } = await call('shot', '--out', join('new dir', 'a.png'), '--source', 'page', ...target);
  assert.equal(data.path, join(dir, 'new dir', 'a.png'));
  check(data);

  // Several images in the same second do not replace each other.
  const shots = await Promise.all([1, 2, 3].map(() => call('shot', ...target)));
  assert.equal(new Set(shots.map((shot) => shot.data.path)).size, 3);
  for (const shot of shots) {
    check(shot.data);
    assert.equal(dirname(shot.data.path), join(dir, 'cdphone-out'));
    assert.match(basename(shot.data.path), /^shot-local-default-\d{8}-\d{6}(-\d)?\.png$/);
  }

  const jpeg = await answer('shot', '--out', 'a.jpg', ...target);
  assert.equal(jpeg.code, 0);
  assert.equal(jpeg.stderr, 'warning: a.jpg is a PNG image, whatever its name\n');
  if (process.platform === 'win32') {
    // Windows would write the image in a hidden part of the file "localhost".
    const { code, exitCode, message } = await failure('shot', '--out', join('new', 'localhost:5173.png'), ...target);
    assert.deepEqual([code, exitCode], ['bad_usage', 2]);
    assert.match(message, /localhost:5173\.png/);
    assert.ok(!existsSync(join(dir, 'new')));
  }

  // Somebody's work is not replaced, and the page is not even captured. An image or an empty file is.
  const work = join(dir, 'work.html');
  for (const content of ['<title>My page</title>', 'short', '\x89PNG in name only']) {
    writeFileSync(work, content, 'latin1');
    const { code, exitCode, message, hint } = await failure('shot', '--out', 'work.html', '-t', 'nobody');
    assert.deepEqual([code, exitCode, message], ['bad_usage', 2, `${work} is not a PNG image, and would be lost`]);
    assert.match(hint, /another name with --out/);
    assert.equal(readFileSync(work, 'latin1'), content);
  }
  writeFileSync(work, '');
  for (let i = 0; i < 2; i++) check((await call('shot', '--out', 'work.html', ...target)).data);

  const error = await failure('shot', '--out', 'site', ...target);
  assert.deepEqual([error.code, error.message.includes(join(dir, 'site'))], ['bad_usage', true]);
  assert.equal((await failure('shot', '--source', 'screen', ...target)).exitCode, 7);
});

test('console --since returns only newer entries', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { call } = project;
  await call('eval', 'console.log("first")', ...target);
  const { data: { entries, cursor } } = await call('console', ...target);
  assert.equal(entries.at(-1).text, 'first');
  await call('eval', 'console.warn("second")', ...target);
  const { data: { entries: newer } } = await call('console', '--since', String(cursor), ...target);
  assert.deepEqual(newer.map(({ kind, text }: ConsoleEntry) => [kind, text]), [['warning', 'second']]);
});

test('console --follow prints one entry per line as they come', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { call, start } = project;
  const { data: { cursor } } = await call('console', ...target);
  const child = start('console', '--follow', '--since', String(cursor), ...target);
  t.after(() => child.kill('SIGKILL'));
  const ended = once(child, 'exit');
  const log = text(child.stderr);
  const lines = createInterface(child.stdout)[Symbol.asyncIterator]();
  const next = async (): Promise<ConsoleEntry> => (
    JSON.parse((await withTimeout(lines.next(), timeoutMs, 'The entry')).value as string)
  );
  await call('eval', 'console.log("one"); console.log("two")', ...target);
  assert.deepEqual([(await next()).text, (await next()).text], ['one', 'two']);
  await call('eval', 'console.log("three")', ...target);
  const third = await next();
  assert.deepEqual([third.text, third.seq], ['three', cursor + 3]);

  // The one who reads has gone, as with "| head -3".
  child.stdout.destroy();
  await call('eval', 'console.log("four")', ...target);
  const [code] = await withTimeout(ended, timeoutMs, 'The end');
  assert.deepEqual([code, await log], [0, '']);
});

test('touch tap exits 0', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { call } = project;
  await call('open', join('site', 'page.html'), ...target);
  const hit = { tag: 'body', text: '', selector: 'body' };
  for (const [gesture, start, end] of [
    [['tap', '20', '30.5'], [[20, 30.5]], [[20, 30.5]]],
    [['hold', '20', '30', '--ms', '20'], [[20, 30]], [[20, 30]]],
    [['swipe', '20', '30', '120', '40', '--ms', '40'], [[20, 30]], [[120, 40]]],
    [['pinch', '100', '90', '80', '20', '--ms', '40'], [[60, 90], [140, 90]], [[90, 90], [110, 90]]],
  ] as const) {
    assert.deepEqual((await call('touch', ...gesture, ...target)).data, { hit });
    assert.deepEqual((await call('eval', 'places.splice(0)', ...target)).data.value, [...start, ...end], gesture[0]);
  }
});

test('type and key write in a field, from an argument, a file or the standard input', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { call, dir, failure, home, run, runWithInput } = project;
  const form = '<!doctype html><input id="a" aria-label="Name"><textarea id="b"></textarea>';
  writeFileSync(join(dir, 'site', 'form.html'), form);
  await call('open', join('site', 'form.html'), ...target);
  const valueOf = async (expression: string) => (await call('eval', expression, ...target)).data.value;
  assert.deepEqual((await call('type', 'Zoé & "co"', '--into', '#a', ...target)).data, {
    field: { tag: 'input', text: 'Name', selector: '#a' }, length: 10,
  });
  await call('key', 'backspace', '--times', '5', ...target);
  assert.equal(await valueOf('a.value'), 'Zoé &');
  await call('key', 'tab', ...target);
  const path = join(dir, 'secret.txt');
  writeFileSync(path, '\ufefffirst\r\nsecond line\r\n');
  await call('type', '--file', path, ...target);
  assert.equal(await valueOf('b.value'), 'first\nsecond line');
  const { code, stderr } = await runWithInput('from a pipe\n', 'type', '--file', '-', '--clear', ...target);
  assert.deepEqual([code, stderr, await valueOf('b.value')], [0, '', 'from a pipe']);
  // Windows PowerShell writes this way what ">" is given.
  const utf16 = Buffer.from('\ufeffpässword\r\n', 'utf16le');
  for (const content of [utf16, Buffer.from(utf16).swap16()]) {
    writeFileSync(path, content);
    await call('type', '--file', path, '--clear', ...target);
    assert.equal(await valueOf('b.value'), 'pässword');
  }
  writeFileSync(path, Buffer.from('\ufeff"é"', 'utf16le'));
  assert.equal((await call('eval', '--file', path, ...target)).data.value, 'é');
  await call('type', '--clear', ...target);
  assert.equal(await valueOf('b.value'), '');

  // What the user has to know comes on the error output, and never in the log of the service.
  await valueOf('a.maxLength = 8, a.value = "", 0');
  const cut = await run('type', 'correct horse', '--into', '#a', ...target);
  assert.deepEqual([JSON.parse(cut.stdout).data.length, cut.stderr], [
    8, 'input "Name" only took 8 of the 13 characters, as it holds 8 at most.\n',
  ]);
  assert.equal('note' in JSON.parse(cut.stdout), false);
  assert.equal((await failure('type', 'horse', ...target)).message, 'input "Name" did not take the text');
  assert.doesNotMatch(readFileSync(join(home, 'service.log'), 'utf8'), /horse|second line|pipe|Zo/);

  for (const [content, message] of [
    ['\n', /^There is nothing to type in .*secret\.txt$/],
    [Buffer.from('é', 'latin1'), /^What is in .*secret\.txt is not a text in UTF-8$/],
    [Buffer.from('ab', 'utf16le'), /is not a text in UTF-8$/],
  ] as const) {
    writeFileSync(path, content);
    assert.match((await failure('type', '--file', path, ...target)).message, message);
  }
  assert.match((await failure('type', '--file', 'none', ...target)).message, /^Cannot read .*none: /);
  assert.equal((await failure('key', 'back', ...target)).exitCode, 7);
});

test('a file path with spaces and accents opens', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { dir, call } = project;
  const folder = join('site', "l'été & moi");
  mkdirSync(join(dir, folder));
  writeFileSync(join(dir, folder, 'page #1 100%.html'), '<title>accents</title>');
  for (const path of [join(folder, 'page #1 100%.html'), join(dir, folder, 'page #1 100%.html')]) {
    await call('open', path, ...target);
    assert.equal((await call('eval', 'document.title', ...target)).data.value, 'accents');
    await call('open', 'about:blank', ...target);
  }
});

test('a file opens with what follows its path in an address', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { dir, call, failure } = project;
  writeFileSync(join(dir, 'site', 'sharp #1.html'), '<title>sharp</title>');
  const page = join('site', 'page.html');
  for (const [argument, path] of [
    [`${page}?x=1&y=a b#low`, '/page.html?x=1&y=a%20b#low'], [`${page}#low`, '/page.html#low'],
    // The whole name comes first.
    [join('site', 'sharp #1.html'), '/sharp%20%231.html'],
    [`${join('site', 'sharp #1.html')}?a#b`, '/sharp%20%231.html?a#b'],
  ] as const) {
    const { data: { url } } = await call('open', argument, ...target);
    assert.equal(url.replace(/^http:\/\/localhost:\d+/, ''), path);
  }
  const missing = await failure('open', join('site', 'missing.html?x=1'), ...target);
  assert.match(missing.message, /^File not found/);
});

test('an address where cdphone served its files says how to serve them again', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, call, failure } = await newProject(t);
  writeConfig(dir, { serve: { port: await freePort() } });
  const { data: { url } } = await call('open', writePage(dir, 'site'), '-t', 'local');
  await call('down');
  const { code, hint } = await failure('open', url, '-t', 'local');
  assert.equal(code, 'navigation_failed');
  assert.match(hint, /^cdphone serves its files on this port, but none yet\. Open the file by its path, or run/);
  assert.match(hint, /"cdphone up --serve <dir>"/);
});

test('open a file without a service serves its directory, or that of the configuration', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, answer, call } = await newProject(t);
  const page = join(dir, 'my site', 'a', 'page.html');
  mkdirSync(dirname(page), { recursive: true });
  writeFileSync(page, '<title>served</title>');
  for (const [serveDir, served, path] of [
    [null, dirname(page), '/page.html'], ['my site', join(dir, 'my site'), '/a/page.html'],
  ] as const) {
    writeConfig(dir, { serve: { dir: serveDir } });
    const { envelope, stderr } = await answer('open', join('my site', 'a', 'page.html'), '-t', 'local');
    assert.ok(envelope.ok, JSON.stringify(envelope));
    assert.equal(new URL(envelope.data.url).pathname, path);
    assert.match(stderr, STARTING);
    assert.ok(stderr.includes(`serves ${served} and`), stderr);
    assert.equal((await call('status')).data.serve.dir, served);
    await call('down');
  }
});

test('a service that serves nothing serves the directory of the first file, or the configured one', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, answer, call } = await newProject(t);
  const page = writePage(dir, join('my site', 'a'));
  const port = await freePort();
  for (const [settings, served, path] of [
    [{ port }, { dir: join(dir, 'my site', 'a'), port, isImplicit: true }, '/page.html'],
    [{ dir: 'my site', port }, { dir: join(dir, 'my site'), port }, '/a/page.html'],
  ] as const) {
    await call('up', '--no-android');
    // Written once the service runs: the command that asks for the file says how to serve it.
    writeConfig(dir, { serve: settings });
    const { envelope, stderr } = await answer('open', page, '-t', 'local');
    assert.ok(envelope.ok, JSON.stringify(envelope));
    assert.equal(envelope.data.url, `http://localhost:${port}${path}`);
    assert.equal(stderr, `The service now serves ${served.dir}, until "cdphone down".\n`);
    assert.deepEqual((await call('status')).data.serve, served);
    await call('down');
    writeConfig(dir, { serve: { port: 0 } });
  }
});

test('open does not serve the home directory unless it is named, and says how to do it', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { home, dir, call, failure, servicePid } = await newProject(t);
  const page = writePage(dir, '.', 'at home');
  writePage(dir, 'site');
  mkdirSync(join(dir, '.ssh'));
  writeFileSync(join(dir, '.ssh', 'id'), 'SECRET');
  const open = ['open', page, '-t', 'local'];
  const { HOME, USERPROFILE } = process.env;
  const refuses = async (...commands: string[][]) => {
    setEnv(t, { HOME: dir, USERPROFILE: dir });
    const { code, exitCode, message, hint } = await failure(...open);
    // The service starts without it, as an installed Chrome refuses to work with a home directory that is not real.
    setEnv(t, { HOME, USERPROFILE });
    assert.deepEqual([code, exitCode], ['bad_usage', 2]);
    assert.ok(message.includes(join(dir, 'page.html')), message);
    const [title = '', ...lines] = hint.split('\n');
    assert.match(title, /in a directory of its own/);
    assert.ok(title.includes(`${dir} `), title);
    assert.deepEqual(lines, commands.map((args) => `  ${commandLine(args)}`));
  };
  const name = ['up', '--serve', dir];
  await refuses(name, open);
  assert.equal(existsSync(home), false, 'nothing has started');

  await call('devices');
  await refuses(['down'], name, open);
  assert.equal((await call('status')).data.serve, null);
  await call('open', join('site', 'page.html'), '-t', 'local');
  await refuses(['down'], name, open);

  await call('down');
  await call(...name);
  const pid = servicePid();
  await call(...open);
  assert.equal(servicePid(), pid);
  assert.equal((await call('eval', 'fetch("/.ssh/id").then((r) => r.text())', '-t', 'local')).data.value, 'SECRET');
});

test('open a file of the home directory waits for a service that starts or is slow, not for a dead one', async (t) => {
  const { home, dir, answer, failure, pretend } = await newProject(t);
  setEnv(t, { HOME: dir, USERPROFILE: dir });
  const page = writePage(dir, '.', 'at home');
  let delayMs = 0;
  // A service that was told to serve this directory.
  const site = await serve(t, {
    '/v1/status': (_req, res) => {
      setTimeout(() => res.end(JSON.stringify({ ok: true, data: { serve: { dir, port: 1 }, drivers: [] } })), delayMs);
    },
    '/v1/open': (_req, res) => { res.end(JSON.stringify({ ok: true, data: { url: 'x', status: 200 } })); },
  });
  const opens = async (...args: string[]) => {
    const { envelope } = await answer('open', page, ...args);
    assert.ok(envelope.ok, JSON.stringify(envelope));
  };

  // As long as this process has the lock, a service is starting.
  const starter = idleProcess(t);
  mkdirSync(home);
  const lock = join(home, 'starting.lock');
  writeFileSync(lock, String(starter.pid));
  await Promise.all([opens(), sleep(1500).then(() => {
    pretend(site);
    rmSync(lock);
  })]);

  // Longer than the service usually takes to say what it serves.
  delayMs = 3000;
  await opens();
  const late = await failure('open', page, '--timeout', '1s');
  assert.deepEqual([late.code, late.exitCode], ['timeout', 5]);
  assert.match(late.hint, /--timeout.*cdphone down/);

  rmSync(join(home, 'state.json'));
  writeFileSync(lock, String(starter.pid));
  starter.end();
  assert.ok(await stopsWithin(starter.pid, timeoutMs));
  const started = Date.now();
  assert.match((await failure('open', page)).message, /^No directory is served/);
  assert.ok(Date.now() - started < 10_000);
});

test('open a file of the home directory shares --timeout between its steps, and waits little for a hint', async (t) => {
  const { dir, failure, pretend } = await newProject(t);
  setEnv(t, { HOME: dir, USERPROFILE: dir });
  const page = writePage(dir, '.', 'at home');
  let looks = 0;
  let given = 0;
  let problem = (_limitMs: number) => new ToolError('bad_usage', 'Not served', { details: { served: 'elsewhere' } });
  pretend(await serve(t, {
    // It takes a second to say what it serves, and does not say it again.
    '/v1/status': (_req, res) => {
      const answer = JSON.stringify({ ok: true, data: { serve: { dir: 'elsewhere', port: 1 }, drivers: [] } });
      if (++looks === 1) setTimeout(() => res.end(answer), 1000);
    },
    '/v1/open': async (req, res) => {
      given = ((await json(req)) as { timeoutMs: number }).timeoutMs;
      res.end(JSON.stringify(fail(problem(given), { startedAt: Date.now() })));
    },
  }));

  const started = Date.now();
  const { hint } = await failure('open', page, '--timeout', '20s');
  assert.ok(Date.now() - started < 15_000, `${Date.now() - started} ms`);
  assert.ok(given <= 19_000, `${given} ms`);
  assert.deepEqual(hint.split('\n').slice(1), [['down'], ['up', '--serve', dir], ['open', page, '--timeout', '20s']]
    .map((args) => `  ${commandLine(args)}`));

  looks = 0;
  problem = (limitMs) => new ToolError('timeout', `Loading the page did not finish within ${limitMs} ms`);
  const { message } = await failure('open', page, '--timeout', '20s');
  assert.ok(given <= 19_000, `${given} ms`);
  assert.equal(message, 'Loading the page did not finish within 20000 ms');
});

test('a time limit that --timeout does not change is given as it is', async (t) => {
  const { failure, pretend } = await newProject(t);
  for (const limitMs of [15_000, 13_000]) {
    const message = `The browser did not open its debugging port within ${limitMs} ms`;
    pretend(await serve(t, {
      '/v1/open': (_req, res) => {
        res.end(JSON.stringify(fail(new ToolError('timeout', message), { startedAt: Date.now() })));
      },
    }));
    assert.equal((await failure('open', 'about:blank', '--timeout', '3s')).message, message);
  }
});

test('a page opened without naming its directory cannot read what is hidden beside it', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, call, failure } = await newProject(t);
  const page = writePage(dir, 'site');
  writeFileSync(join(dir, 'site', '.env'), 'SECRET');
  writeFileSync(join(dir, 'site', 'data.txt'), 'data');
  const read = async (name: string) => (
    (await call('eval', `fetch("/${name}").then(async (r) => [r.status, await r.text()])`, '-t', 'local')).data.value
  );
  for (const isStarted of [false, true]) {
    if (isStarted) await call('up');
    await call('open', page, '-t', 'local');
    assert.deepEqual(await read('data.txt'), [200, 'data']);
    assert.deepEqual(await read('.env'), [403, '403 Forbidden']);
    // Whoever names this directory now expects to get all of it.
    const { code, message, hint } = await failure('up', '--serve', 'site');
    assert.equal(code, 'bad_usage');
    assert.ok(message.endsWith(`${join(dir, 'site')} without what is hidden in it`), message);
    assert.match(hint, /cdphone down/);
    assert.equal((await call('up')).data.serve.isImplicit, true);
    await call('down');
  }
});

test('open a file that the running service does not serve gives the commands to type', async (t) => {
  if (!chromeOrSkip(t)) return;
  const { dir, call, failure } = await newProject(t);
  for (const name of ['site', 'other']) writePage(dir, name);
  const open = ['open', 'other/page.html', '-t', 'local', '--timeout', '60s'];
  /** Checks the advice, then follows it. */
  const follow = async (message: RegExp, between: string[][] = []) => {
    const { code, hint, ...error } = await failure(...open);
    assert.equal(code, 'bad_usage');
    assert.match(error.message, message);
    const [title, ...lines] = hint.split('\n');
    assert.equal(title, 'Run these commands:');
    assert.deepEqual(lines, [['down'], ...between, open].map((args) => `  ${commandLine(args)}`));
    await call('down');
    for (const args of between) await call(...args);
    await call(...open);
    assert.equal((await call('eval', 'document.title', '-t', 'local')).data.value, 'other');
  };
  await call('open', 'site/page.html', '-t', 'local');
  await follow(/outside the served directory/);
  await call('down');
  // The devices that were left out stay so.
  await call('up', '--no-android', '--serve', 'site');
  await follow(/outside the served directory/, [['up', '--no-android']]);
  assert.deepEqual((await call('status')).data.drivers, ['local']);
  await call('down');
  // Without "up --serve", the service would serve the directory of the configuration again.
  writeConfig(dir, { serve: { dir: 'site' }, android: { enabled: false } });
  await follow(/outside the served directory/, [['up', '--serve', join(dir, 'other')]]);
});

test('open takes a port or an address of this computer without http://, unless a file has this name', async (t) => {
  const { dir, answer, pretend } = await newProject(t);
  let received: unknown;
  pretend(await serve(t, { '/v1/open': (req, res) => {
    void json(req).then((body) => {
      received = body;
      res.end(JSON.stringify({ ok: true, durationMs: 1, data: { url: 'x', status: 200 } }));
    });
  } }));
  const place = async (argument: string, said = '') => {
    const { code, stderr } = await answer('open', argument, '--timeout', '5s');
    assert.deepEqual([code, stderr], [0, said], argument);
    const { timeoutMs: _, ...rest } = received as Record<string, unknown>;
    return rest;
  };
  for (const address of [
    'localhost:5173', 'LOCALHOST:80/', '127.0.0.1:8080/x', '[::1]:3000', 'localhost:5173?a=1', '[::1]:3000/a#b',
  ]) {
    assert.deepEqual(await place(address), { url: `http://${address}` });
  }
  for (const [port, url] of [
    ['5173', 'http://localhost:5173'], [':5173', 'http://localhost:5173'], ['65535', 'http://localhost:65535'],
    [':80/a?b=1#c', 'http://localhost:80/a?b=1#c'], [':3000?a', 'http://localhost:3000?a'],
  ] as const) assert.deepEqual(await place(port), { url }, port);
  // Windows takes the part after the colon for a stream of this file, which is there all the same.
  writeFileSync(join(dir, 'localhost:5173'), '');
  const serveIt = { dir, port: 0, isImplicit: true };
  assert.deepEqual(await place('localhost:5173'), { file: join(dir, 'localhost:5173'), serve: serveIt });
  for (const name of ['5173', '20261228']) writeFileSync(join(dir, name), '');
  // The browser may not show such a file, and nothing else would tell that the server was not asked.
  const said = (port: string) => `5173 is a file here. For the server on port 5173, write ":${port}".\n`;
  assert.deepEqual(await place('5173', said('5173')), { file: join(dir, '5173'), serve: serveIt });
  assert.deepEqual(await place('5173?a', said('5173?a')), { file: join(dir, '5173'), ending: '?a', serve: serveIt });
  assert.deepEqual(await place(':5173'), { url: 'http://localhost:5173' });
  // No port has this number.
  assert.deepEqual(await place('20261228'), { file: join(dir, '20261228'), serve: serveIt });
});

test('open refuses what is neither a file nor an address', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { dir, failure } = project;
  for (const [argument, message, hint] of [
    ['missing.html', `File not found: ${join(dir, 'missing.html')}`, /http:\/\//],
    ['site', `${join(dir, 'site')} is a directory`, /index\.html/],
    ['ftp://example.com/a', 'File not found', /http:\/\//],
    ['example.com', `File not found: ${join(dir, 'example.com')}`, /^Check .* starts with http:.* :5173\/admin\.$/],
    ['example.com:8080', '"example.com:8080" is not', /"http:\/\/example\.com:8080"/],
    ['127.0.0.10:80', '"127.0.0.10:80" is not', /"http:\/\/127\.0\.0\.10:80"/],
    ['192.168.1.5:3000/a?b=1', '"192.168.1.5:3000/a?b=1" is not', /"http:\/\/192\.168\.1\.5:3000\/a\?b=1"/],
    ['localhost', '"localhost" is not', /"http:\/\/localhost"/],
    ['0', 'There is no port 0', /from 1 to 65535/],
    [':70000/a', 'There is no port 70000', /from 1 to 65535/],
    // As likely a file that is missing.
    ['2026/index.html', 'File not found', /^For the server on port 2026, write ":2026\/index\.html"\. For a file, /],
    ['5173?x=1', 'File not found', /^For the server on port 5173, write ":5173\?x=1"\./],
    ['70000/a', 'File not found', /^Check the path/],
    // Nothing tells where a password ends.
    ['ann:hunter2@localhost:5199', `File not found: ${join(dir, '...@localhost:5199')}`, /^Check .* %23 for #\.$/],
    ['ann:12#hunter2@localhost', '"...@localhost" is not', /^Write http:\/\/ or https:\/\/ before it\. .* for #\.$/],
    ['example.com:80/@ann', '"...@ann" is not', /^Write http:/],
    // There is no password in these ones.
    ['logo@2x.png', `File not found: ${join(dir, 'logo@2x.png')}`, /^Check .* :5173\/admin\.$/],
    [join(dir, 'me@corp', 'a.html'), `File not found: ${join(dir, 'me@corp', 'a.html')}`, /^Check .* :5173\/admin\.$/],
  ] as const) {
    const error = await failure('open', argument, ...target);
    assert.deepEqual([error.code, error.exitCode], ['bad_usage', 2], argument);
    assert.ok(error.message.includes(message), error.message);
    assert.match(error.hint, hint);
  }
  assert.equal((await failure('eval', '--file', 'missing.js', ...target)).code, 'bad_usage');
});

test('open warns when the server answers with an error', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const site = await serve(t, {
    '/': '<title>fine</title>',
    '/missing': (_req, res) => { res.writeHead(404, { 'content-type': 'text/html' }).end('nothing here'); },
  });
  const missing = await project.answer('open', `${site}/missing`, ...target);
  assert.deepEqual([missing.code, missing.envelope.ok], [0, true]);
  assert.match(missing.stderr, /^warning: .*\/missing answered 404/);
  assert.equal((await project.answer('open', site, ...target)).stderr, '');
});

test('stdout carries only the result ; logs go to stderr', async (t) => {
  const project = await sharedProject(t);
  if (!project) return;
  const { run } = project;
  for (const args of [
    ['status'], ['devices'], ['up', '--no-android'], ['eval', '1', ...target], ['eval', '1'], ['launch'], ['--json'],
  ]) {
    const { stdout, stderr } = await run(...args);
    assert.match(stdout, /^\{.*\}\n$/, args.join(' '));
    assert.equal(typeof JSON.parse(stdout).ok, 'boolean');
    assert.equal(stderr, '');
  }
});
