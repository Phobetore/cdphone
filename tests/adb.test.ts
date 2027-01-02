import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Adb, findAdb, realExec, withoutAdb, type Exec } from '../src/adb/adb.js';
import { serverAddress } from '../src/adb/server.js';
import { ToolError } from '../src/core/errors.js';
import { isAlive } from '../src/core/state.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { FakeAdb, fakeAdbServer } from './helpers/fake-adb.js';
import { freePort } from './helpers/network.js';
import { setEnv, stopsWithin, tempDir, until } from './helpers/system.js';

const SERIAL = 'R5CT1234ABC';

/** An Adb whose commands all get the same answer, and the list of these commands. */
function scripted(answer: { code?: number; stdout?: string | Buffer; stderr?: string }) {
  const calls: string[][] = [];
  const exec: Exec = async (args) => {
    calls.push(args);
    return { code: answer.code ?? 0, stdout: Buffer.from(answer.stdout ?? ''), stderr: answer.stderr ?? '' };
  };
  return { adb: new Adb(exec, 1000), calls };
}

test('version prefers the version of the platform-tools', async () => {
  const text = 'Android Debug Bridge version 1.0.41\r\nVersion 35.0.2-12147458\r\nInstalled as C:\\adb.exe\r\n';
  const { adb, calls } = scripted({ stdout: text });
  assert.equal(await adb.version(), '35.0.2-12147458');
  assert.deepEqual(calls, [['version']]);
  assert.equal(await scripted({ stdout: 'Android Debug Bridge version 1.0.32\n' }).adb.version(), '1.0.32');
});

test('devices asks for the long list and reads it', async () => {
  const { adb, calls } = scripted({ stdout: `List of devices attached\n${SERIAL}  device model:SM_S901U\n\n` });
  assert.deepEqual(await adb.devices(), [{ serial: SERIAL, state: 'device', model: 'SM_S901U' }]);
  assert.deepEqual(calls, [['devices', '-l']]);
});

test('shell sends the command as one argument and returns its output', async () => {
  const { adb, calls } = scripted({ stdout: 'été\n' });
  assert.equal(await adb.shell(SERIAL, "echo 'a  b' && true"), 'été\n');
  assert.deepEqual(calls, [['-s', SERIAL, 'shell', "echo 'a  b' && true"]]);
});

test('forward with port 0 returns the port printed by adb', async () => {
  const { adb, calls } = scripted({ stdout: '41234\r\n' });
  assert.equal(await adb.forward(SERIAL, 0, 'chrome_devtools_remote'), 41234);
  assert.deepEqual(calls, [['-s', SERIAL, 'forward', 'tcp:0', 'localabstract:chrome_devtools_remote']]);
});

test('forward with a chosen port returns it, whether adb prints it or not', async () => {
  for (const stdout of ['', '9300\n']) {
    const { adb, calls } = scripted({ stdout });
    assert.equal(await adb.forward(SERIAL, 9300, 'chrome_devtools_remote'), 9300);
    assert.equal(calls[0]?.[3], 'tcp:9300');
  }
});

test('forward fails when adb does not print the port it chose', async () => {
  await assert.rejects(scripted({}).adb.forward(SERIAL, 0, 'chrome_devtools_remote'), failsWith('internal', /tcp:0/));
});

test('forward on a port in use → port_in_use', async () => {
  const { adb } = scripted({
    code: 1,
    stderr: 'adb.exe: error: cannot bind listener: cannot listen on socket: Only one usage of each socket address '
      + '(protocol/network address/port) is normally permitted. (10048)\r\n',
  });
  await assert.rejects(adb.forward(SERIAL, 9300, 'chrome_devtools_remote'), failsWith('port_in_use', /tcp:9300/));
});

test('reverse maps a port of the phone to a port of this computer, but never replaces what is there', async () => {
  const { adb, calls } = scripted({ stdout: '4780\n' });
  await adb.reverse(SERIAL, 4780, 51000);
  await adb.removeReverse(SERIAL, 4780);
  await adb.removeForward(SERIAL, 41234);
  assert.deepEqual(calls, [
    ['-s', SERIAL, 'reverse', '--no-rebind', 'tcp:4780', 'tcp:51000'],
    ['-s', SERIAL, 'reverse', '--remove', 'tcp:4780'],
    ['-s', SERIAL, 'forward', '--remove', 'tcp:41234'],
  ]);
});

test('listReverses reads the ports open on one phone', async () => {
  const { adb, calls } = scripted({ stdout: 'UsbFfs tcp:4780 tcp:51000\n\n' });
  assert.deepEqual(await adb.listReverses(SERIAL), new Map([[4780, 'tcp:51000']]));
  assert.deepEqual(calls, [['-s', SERIAL, 'reverse', '--list']]);
});

test('removing a forward or a reverse that adb has already dropped succeeds', async () => {
  const { adb } = scripted({ code: 1, stderr: "adb.exe: error: listener 'tcp:41234' not found\r\n" });
  await adb.removeForward(SERIAL, 41234);
  await adb.removeReverse(SERIAL, 41234);

  const gone = scripted({ code: 1, stderr: `adb.exe: error: device '${SERIAL}' not found\r\n` }).adb;
  await assert.rejects(gone.removeForward(SERIAL, 41234), failsWith('device_offline'));
});

test('shell on an unauthorized device → device_unauthorized', async () => {
  const { adb } = scripted({
    code: 1,
    stderr: 'adb.exe: device unauthorized.\r\n'
      + "This adb server's $ADB_VENDOR_KEYS is not set\r\n"
      + "Try 'adb kill-server' if that seems wrong.\r\n"
      + 'Otherwise check for a confirmation dialog on your device.\r\n',
  });
  await assert.rejects(adb.shell(SERIAL, 'true'), (e: ToolError) => {
    failsWith('device_unauthorized', /shell true: adb\.exe: device unauthorized\.$/)(e);
    return !e.retryable;
  });
});

test('shell on a vanished device → device_offline, retryable', async () => {
  for (const stderr of [
    `error: device '${SERIAL}' not found`,
    '* daemon not running; starting now at tcp:5037\n* daemon started successfully\n'
      + `adb: device '${SERIAL}' not found\n`,
    `adb: error: failed to get feature set: device '${SERIAL}' not found`,
    'error: device not found',
    'adb.exe: device offline\r\n',
    'error: no devices/emulators found',
    // The phone has just been plugged in again.
    'adb: device still authorizing',
    'error: device still connecting',
    // The connection was lost while the command was starting.
    'error: closed',
  ]) {
    await assert.rejects(scripted({ code: 1, stderr }).adb.shell(SERIAL, 'true'), (e: ToolError) => {
      failsWith('device_offline', new RegExp(SERIAL))(e);
      assert.doesNotMatch(e.message, /daemon/);
      return e.retryable;
    }, stderr);
  }
});

test('a command that fails on the phone is not taken for a missing phone', async () => {
  for (const stderr of [
    '/system/bin/sh: nope: inaccessible or not found',
    'cat: /proc/1/cmdline: No such file or directory',
    'rmdir: /data/offline: unauthorized',
  ]) {
    await assert.rejects(scripted({ code: 1, stderr }).adb.shell(SERIAL, 'nope'), (e: ToolError) => {
      failsWith('internal', /shell nope: /)(e);
      assert.ok(e.message.endsWith(stderr), e.message);
      return true;
    });
  }
  await assert.rejects(scripted({ code: 3 }).adb.shell(SERIAL, 'exit 3'), failsWith('internal', /exit code 3$/));
});

test('a command that fails gives its exit code and its output, cut when they are long', async () => {
  const failed = (answer: Parameters<typeof scripted>[0]) => scripted(answer).adb.shell(SERIAL, 'pm list').then(
    () => assert.fail('the command succeeded'),
    (e: ToolError) => e,
  );
  // "pm", among others, writes its errors on the standard output.
  const silent = await failed({ code: 1, stdout: 'Failure [DELETE_FAILED_INTERNAL_ERROR]\n' });
  failsWith('internal', /shell pm list: Failure \[DELETE_FAILED_INTERNAL_ERROR\]$/)(silent);
  assert.deepEqual(silent.details, { exitCode: 1, stdout: 'Failure [DELETE_FAILED_INTERNAL_ERROR]\n', stderr: '' });

  const long = await failed({ code: 20, stdout: 'é'.repeat(3000), stderr: 'x'.repeat(3000) });
  assert.deepEqual(long.details, { exitCode: 20, stdout: 'é'.repeat(2000), stderr: 'x'.repeat(2000) });
  assert.ok(long.message.length < 2100, `a message of ${long.message.length} characters`);

  const stderr = `error: device '${SERIAL}' not found`;
  assert.deepEqual((await failed({ code: 1, stderr })).details, { exitCode: 1, stdout: '', stderr });
  // What a command of the phone prints says nothing about the connection to the phone.
  failsWith('internal', /usb: device offline/)(await failed({ code: 1, stdout: 'usb: device offline' }));
});

test('a command that fails repeats no password, even one that would be cut before its "@"', async () => {
  const address = `https://ann:${'S3cret'.repeat(400)}@example.com/`;
  const { adb } = scripted({ code: 1, stderr: `Error: cannot open ${address}` });
  const failure = await adb.shell(SERIAL, `am start -d '${address}'`).catch((e: ToolError) => e.toBody());
  assert.ok(typeof failure === 'object');
  assert.equal(failure.message, (
    `adb -s ${SERIAL} shell am start -d 'https://example.com/': Error: cannot open https://`
  ));
  assert.doesNotMatch(JSON.stringify(failure), /S3cret/);
});

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=',
  'base64',
);

test('screencap returns the raw PNG buffer untouched', async () => {
  const { adb, calls } = scripted({ stdout: png });
  const image = await adb.screencap(SERIAL);
  assert.ok(image.equals(png));
  assert.deepEqual(calls, [['-s', SERIAL, 'exec-out', 'screencap', '-p']]);
});

test('screencap leaves out the warning that a phone with two screens prints before the image', async () => {
  const warning = '[Warning] Multiple displays were found, but no display id was specified!\n';
  const image = await scripted({ stdout: Buffer.concat([Buffer.from(warning), png]) }).adb.screencap(SERIAL);
  assert.ok(image.equals(png));
});

test('screencap reports an image cut short, or a message instead of an image', async () => {
  await assert.rejects(scripted({ stdout: png.subarray(0, -1) }).adb.screencap(SERIAL), (e: ToolError) => {
    failsWith('device_offline', /screencap/)(e);
    return e.retryable;
  });
  await assert.rejects(scripted({ stdout: 'Failed to take screenshot. Status: -1\n' }).adb.screencap(SERIAL),
    failsWith('internal', /Failed to take screenshot/));
  await assert.rejects(scripted({}).adb.screencap(SERIAL), failsWith('internal', /no image/));
});

/**
 * Makes "node devices" run the given script, and so on for each name. With Node in place of adb, realExec is tried on
 * real processes without ever starting adb.
 */
function fakeAdb(t: TestContext, scripts: Record<string, string>) {
  const dir = tempDir(t);
  const log = join(dir, 'commands.log');
  for (const [name, source] of Object.entries(scripts)) {
    const record = `require('node:fs').appendFileSync('commands.log', '${name}\\n');\n`;
    writeFileSync(join(dir, `${name}.js`), record + source);
  }
  const before = process.cwd();
  process.chdir(dir);
  cleanUp(t, () => process.chdir(before));
  cleanUp(t, () => {
    if (existsSync('server.pid')) process.kill(Number(readFileSync('server.pid', 'utf8')));
  });
  return {
    exec: realExec(process.execPath),
    commands: () => readFileSync(log, 'utf8').trim().split('\n'),
    read: (name: string) => readFileSync(join(dir, name), 'utf8'),
  };
}

// Like adb, starts a server that stays, and that keeps the output of its parent open.
const START_SERVER = `
const fs = require('node:fs');
if (!fs.existsSync('server.pid')) {
  fs.writeFileSync('output.txt', fs.fstatSync(1).isCharacterDevice() ? 'none' : 'held');
  const server = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],
    { cwd: '/', detached: true, windowsHide: true, stdio: 'inherit' });
  server.unref();
  fs.writeFileSync('server.pid', String(server.pid));
}
`;

test('realExec starts the server once, before the first command, without giving it the output to hold', async (t) => {
  const timeoutMs = 12_000;
  const { exec, commands, read } = fakeAdb(t, {
    'start-server': START_SERVER,
    devices: `${START_SERVER} process.stdout.write('phones');`,
  });

  const startedAt = Date.now();
  const results = await Promise.all([exec(['devices'], { timeoutMs }), exec(['devices'], { timeoutMs })]);
  results.push(await exec(['devices'], { timeoutMs }));
  assert.ok(Date.now() - startedAt < timeoutMs, 'a command waited for the server to end');
  for (const { code, stdout } of results) assert.deepEqual([code, String(stdout)], [0, 'phones']);
  assert.deepEqual(commands(), ['start-server', 'devices', 'devices', 'devices']);
  assert.equal(read('output.txt'), 'none');
});

test('a command that has to start the server again ends in its time limit, with its output', async (t) => {
  const { exec } = fakeAdb(t, {
    'start-server': '',
    devices: `${START_SERVER} process.stdout.write('phones'); process.exitCode = 1;`,
  });
  const { code, stdout } = await exec(['devices'], { timeoutMs: 3000 });
  assert.deepEqual([code, String(stdout)], [1, 'phones']);
});

test('exec timeout → timeout', async (t) => {
  const { exec, read } = fakeAdb(t, {
    'start-server': 'setTimeout(() => {}, 1500);',
    version: "require('node:fs').writeFileSync('version.pid', String(process.pid)); setInterval(() => {}, 1000);",
  });
  // On a busy computer, the first limit can be over before the command has begun.
  for (const timeoutMs of [3000, 12_000, 40_000]) {
    const startedAt = Date.now();
    const message = new RegExp(`adb version .*${timeoutMs} ms`);
    await assert.rejects(new Adb(exec, timeoutMs).version(), failsWith('timeout', message));
    assert.ok(Date.now() - startedAt < timeoutMs + 1400, 'the time taken to start the server was not counted');
    if (existsSync('version.pid')) break;
  }
  assert.ok(await stopsWithin(Number(read('version.pid')), 10_000));
});

test('a server that does not start counts in the time limit, and the next command tries again', async (t) => {
  const { exec, commands, read } = fakeAdb(t, {
    'start-server': `
      if (!require('node:fs').existsSync('start.pid')) {
        require('node:fs').writeFileSync('start.pid', String(process.pid));
        setInterval(() => {}, 1000);
      }`,
    devices: "process.stdout.write('phones');",
  });
  // Long enough for the server to say that it is there, even on a busy computer.
  await assert.rejects(exec(['devices'], { timeoutMs: 5000 }), failsWith('timeout', /5000 ms/));
  assert.ok(await stopsWithin(Number(read('start.pid')), 1000));
  assert.equal(String((await exec(['devices'], { timeoutMs: 10_000 })).stdout), 'phones');
  assert.deepEqual(commands(), ['start-server', 'start-server', 'devices']);
});

test('each command waits for the server within its own time limit, and leaves the start to the others', async (t) => {
  for (const isHastyFirst of [true, false]) {
    const { exec, commands } = fakeAdb(t, {
      'start-server': "setTimeout(() => require('node:fs').writeFileSync('started', ''), 2500);",
      devices: "process.stdout.write(require('node:fs').existsSync('started') ? 'started' : 'not started');",
    });
    const hasty = async () => {
      await assert.rejects(exec(['devices'], { timeoutMs: 500 }), failsWith('timeout', /500 ms/));
      assert.ok(!existsSync('started'), 'the command waited beyond its limit');
    };
    const patient = async () => {
      assert.equal(String((await exec(['devices'], { timeoutMs: 20_000 })).stdout), 'started');
    };
    await Promise.all(isHastyFirst ? [hasty(), patient()] : [patient(), hasty()]);
    assert.deepEqual(commands(), ['start-server', 'devices']);
  }
});

test('a command that ran out of time makes the next one start the server again', async (t) => {
  const { exec, commands } = fakeAdb(t, {
    'start-server': '',
    devices: `
      if (!require('node:fs').existsSync('tried')) {
        require('node:fs').writeFileSync('tried', '');
        setInterval(() => {}, 1000);
      }`,
  });
  await assert.rejects(exec(['devices'], { timeoutMs: 3000 }), failsWith('timeout'));
  await exec(['devices'], { timeoutMs: 20_000 });
  await exec(['devices'], { timeoutMs: 20_000 });
  assert.deepEqual(commands(), ['start-server', 'devices', 'start-server', 'devices', 'devices']);
});

test('a command runs even if the server cannot be started, so that adb says why', async (t) => {
  const { exec } = fakeAdb(t, {
    'start-server': 'process.exitCode = 1;',
    devices: "console.error('error: cannot connect to daemon'); process.exitCode = 1;",
  });
  await assert.rejects(new Adb(exec, 10_000).devices(), failsWith('internal', /cannot connect to daemon/));
});

/** An Adb whose "shell" runs this script in place of a command of the phone. */
function adbWithShell(t: TestContext, script: string, timeoutMs: number): Adb {
  const { exec } = fakeAdb(t, { 'start-server': '', shell: script });
  return new Adb((args, opts) => exec(args.slice(2), opts), timeoutMs);
}

test('a command that is held goes on until it is released, and gives all that it has written', async (t) => {
  const adb = adbWithShell(t, `
    process.stdout.write('first words, mark');
    process.stdin.resume().on('end', () => setTimeout(() => process.stdout.write(', last words'), 100));`, 20_000);
  const held = await adb.hold(SERIAL, 'command', 'mark');
  await sleep(200);
  assert.equal(held.isOver, false);
  assert.equal(await held.release(), 'first words, mark, last words');
  assert.equal(held.isOver, true);
});

test('a command that ends before its mark, or never, is a failure', async (t) => {
  const refused = adbWithShell(t, "console.error('Permission denial'); process.exitCode = 255;", 20_000);
  await assert.rejects(refused.hold(SERIAL, 'command', 'mark'), failsWith('internal', /Permission denial$/));
  const early = adbWithShell(t, "process.stdout.write('words')", 20_000);
  await assert.rejects(early.hold(SERIAL, 'command', 'mark'), failsWith('internal', /shell command: words$/));

  // It does not see the end of its input.
  const deaf = adbWithShell(t, `
    require('node:fs').writeFileSync('shell.pid', String(process.pid));
    process.stdout.write('mark');
    setInterval(() => {}, 1000);`, 5000);
  const held = await deaf.hold(SERIAL, 'command', 'mark');
  await assert.rejects(held.release(), failsWith('timeout', /5000 ms/));
  assert.equal(held.isOver, true);
  assert.ok(await stopsWithin(Number(readFileSync('shell.pid', 'utf8')), 10_000));
});

test('a command that is held does not wait for the server that it has started again', async (t) => {
  const adb = adbWithShell(t, `${START_SERVER}
    process.stdout.write('mark');
    process.stdin.resume();`, 20_000);
  const held = await adb.hold(SERIAL, 'command', 'mark');
  assert.match(await held.release(), /^mark/);
  // It keeps the output open for as long as it runs.
  assert.ok(isAlive(Number(readFileSync('server.pid', 'utf8'))));
});

test('a command that writes its mark too late still sees the end of its input', async (t) => {
  const adb = adbWithShell(t, `
    setTimeout(() => process.stdout.write('mark'), 6000);
    process.stdin.resume().on('end', () => require('node:fs').writeFileSync('ended', ''));
    setTimeout(() => process.exit(), 30000);`, 5000);
  await assert.rejects(adb.hold(SERIAL, 'command', 'mark'), failsWith('timeout', /5000 ms/));
  await until(() => existsSync('ended'), 'the end of its input');
});

test('a command that is held ends with the process that holds it, even one that is killed', async (t) => {
  const shell = join(tempDir(t), 'shell.js');
  // It ends with its input. Windows ends it even before.
  writeFileSync(shell, "process.stdout.write('mark' + process.pid); process.stdin.resume();");
  const holder = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { Adb, realExec } from ${JSON.stringify(new URL('../src/adb/adb.ts', import.meta.url).href)};
    const exec = realExec(process.execPath);
    const adb = new Adb((args, { input, ...opts }) => exec([${JSON.stringify(shell)}], { ...opts, input: {
      ...input, onOutput: (text) => { console.log(text.slice(4)); input.onOutput(text); },
    } }), 60_000);
    await adb.hold('', '', 'mark');
    setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  cleanUp(t, () => holder.kill('SIGKILL'));
  const [output] = await once(holder.stdout, 'data') as [Buffer];
  const pid = Number(output);
  assert.ok(pid > 0 && isAlive(pid));
  holder.kill('SIGKILL');
  assert.ok(await stopsWithin(pid, 30_000));
});

test('realExec passes arguments and output through unchanged', async () => {
  const script = `
    process.stdout.write(Buffer.concat([Buffer.from([0x0d, 0x0a, 0x00, 0xff]), Buffer.alloc(3e6, 7)]));
    process.stderr.write(JSON.stringify(process.argv.slice(1)));
    process.exitCode = 3;`;
  const args = ['shell', `am start -d 'http://h/é?x=1&y=it'\\''s' "a  b" %PATH% ^`, ''];
  const { code, stdout, stderr } = await realExec(process.execPath)(['-e', script, ...args], { timeoutMs: 10_000 });
  assert.equal(code, 3);
  assert.deepEqual(JSON.parse(stderr), args);
  assert.deepEqual([...stdout.subarray(0, 4)], [0x0d, 0x0a, 0x00, 0xff]);
  assert.equal(stdout.length, 3e6 + 4);
});

test('a time limit beyond that of setTimeout is accepted', async () => {
  const { stdout } = await realExec(process.execPath)(['-p', '1 + 1'], { timeoutMs: 2 ** 31 });
  assert.equal(String(stdout).trim(), '2');
});

test('a command that cannot be given to adb does not mean that adb is missing', async (t) => {
  const { exec, commands } = fakeAdb(t, { 'start-server': '', devices: "process.stdout.write('phones');" });
  for (const text of ['x'.repeat(200_000), 'a\0b']) {
    await assert.rejects(new Adb(exec, 10_000).shell(SERIAL, text), (e: ToolError) => {
      failsWith('internal', /shell/)(e);
      assert.ok(e.message.length < 1000, `a message of ${e.message.length} characters`);
      assert.match(e.hint, /in a terminal/);
      return true;
    });
  }
  assert.equal(String((await exec(['devices'], { timeoutMs: 10_000 })).stdout), 'phones');
  assert.equal(commands().at(-1), 'devices');
});

test('a file that is not a program → an error that tells to correct its path', async (t) => {
  const text = join(tempDir(t), 'notes.txt');
  writeFileSync(text, 'not a program');
  await assert.rejects(new Adb(realExec(text), 10_000).devices(), (e: ToolError) => {
    // Elsewhere than on Windows, the file lacks the right to be run.
    assert.equal(e.code, process.platform === 'win32' ? 'internal' : 'adb_not_found');
    assert.ok(e.message.includes(text), e.message);
    assert.match(e.hint, /android\.adbPath/);
    return true;
  });
});

test('a program that cannot be found → adb_not_found with the command that installs it', async (t) => {
  const path = join(tempDir(t), 'absent');
  const command = {
    win32: 'winget install Google.PlatformTools',
    darwin: 'brew install android-platform-tools',
  }[process.platform as string] ?? 'sudo apt install adb';
  await assert.rejects(new Adb(realExec(path), 10_000).devices(), (e: ToolError) => {
    assert.equal(e.code, 'adb_not_found');
    assert.ok(e.message.includes(path), e.message);
    assert.ok(e.hint.includes(command), e.hint);
    return true;
  });
  assert.ok(!process.getActiveResourcesInfo().includes('Timeout'), 'a timer would keep cdphone running');
});

const PROGRAM = process.platform === 'win32' ? 'adb.exe' : 'adb';

/** A directory where nothing finds adb, and a function that puts a file with its name there. */
function nowhere(t: TestContext) {
  const root = tempDir(t);
  setEnv(t, {
    PATH: '', ANDROID_HOME: undefined, ANDROID_SDK_ROOT: undefined, LOCALAPPDATA: undefined, HOME: root,
    USERPROFILE: root, CDPHONE_ADB: undefined,
  });
  const install = (...path: string[]) => {
    const dir = join(root, ...path);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PROGRAM), '');
    return join(dir, PROGRAM);
  };
  return { root, install };
}

test('findAdb looks at its argument, PATH, ANDROID_HOME, ANDROID_SDK_ROOT, then the SDK of Android Studio', (t) => {
  const { root, install } = nowhere(t);
  setEnv(t, {
    PATH: ['', join(root, 'absent'), join(root, 'été 1')].join(delimiter),
    ANDROID_HOME: join(root, 'home'),
    ANDROID_SDK_ROOT: join(root, 'sdk'),
    LOCALAPPDATA: join(root, 'local'),
  });
  const explicit = install('chosen');
  const places = [
    install('été 1'),
    install('home', 'platform-tools'),
    install('sdk', 'platform-tools'),
    install('local', 'Android', 'Sdk', 'platform-tools'),
  ];
  assert.equal(findAdb(explicit), explicit);
  for (const place of places) {
    assert.equal(findAdb(null), place);
    rmSync(place);
  }
  assert.equal(findAdb(), null);
});

test('findAdb knows where Android Studio installs the SDK on macOS and on Linux, without any variable', (t) => {
  const { install } = nowhere(t);
  const places = {
    darwin: install('Library', 'Android', 'sdk', 'platform-tools'), linux: install('Android', 'Sdk', 'platform-tools'),
  };
  assert.equal(findAdb(null, 'darwin'), places.darwin);
  assert.equal(findAdb(null, 'linux'), places.linux);
  assert.equal(findAdb(null, 'win32'), null);
});

test('findAdb takes that of CDPHONE_ADB, and does not replace a wrong path with another adb', (t) => {
  const { root, install } = nowhere(t);
  const [inPath, chosen, typo] = [install('bin'), install('chosen'), join(root, 'typo', PROGRAM)];
  setEnv(t, { PATH: join(root, 'bin') });
  assert.equal(findAdb(), inPath);
  assert.equal(findAdb(typo), null);
  const sample = `, which must name the program itself, such as .../platform-tools/${PROGRAM}, or `;
  const wrong = withoutAdb(typo, ' Then try again.');
  assert.deepEqual([wrong.message, wrong.hint], [`There is no adb at ${typo}`,
    `Correct android.adbPath${sample}remove it to use the adb of this computer. Then try again.`]);
  setEnv(t, { CDPHONE_ADB: chosen });
  assert.equal(findAdb(), chosen);
  assert.equal(findAdb(inPath), inPath);
  setEnv(t, { CDPHONE_ADB: typo });
  assert.equal(findAdb(), null);
  const { code, message, hint } = withoutAdb();
  assert.deepEqual([code, message], ['adb_not_found', `CDPHONE_ADB is set, but there is no adb at ${typo}`]);
  assert.equal(hint, `Correct CDPHONE_ADB${sample}unset it to use the adb of this computer.`);
  // The directory of adb is easily given in its place.
  setEnv(t, { CDPHONE_ADB: join(root, 'chosen') });
  assert.equal(findAdb(), null);
  assert.ok(withoutAdb().hint.includes(`the program itself, such as ${chosen}, or unset it`), withoutAdb().hint);
});

test('findAdb ignores a directory named like adb', (t) => {
  const { root } = nowhere(t);
  mkdirSync(join(root, 'bin', PROGRAM), { recursive: true });
  setEnv(t, { PATH: join(root, 'bin') });
  assert.equal(findAdb(), null);
});

test('findAdb accepts quoted entries in PATH', { skip: process.platform !== 'win32' }, (t) => {
  const { root, install } = nowhere(t);
  const adb = install('tools; more');
  const quoted = `"${join(root, 'tools; more')}"`;
  for (const path of [quoted, `C:\\absent;${quoted};C:\\absent`, `"C:\\absent";${quoted}`]) {
    setEnv(t, { PATH: path });
    assert.equal(findAdb(), adb, path);
  }
  const plain = install('plain');
  setEnv(t, { PATH: `C:\\absent";${join(root, 'plain')}` });
  assert.equal(findAdb(), plain, 'after an entry with a stray quote');
});

test('serverAddress reads the variables of adb, in the same order', () => {
  const local = (port: number) => ({ host: '127.0.0.1', port });
  for (const [env, expected] of [
    [{}, local(5037)],
    [{ ANDROID_ADB_SERVER_PORT: '5038' }, local(5038)],
    [{ ANDROID_ADB_SERVER_ADDRESS: 'pc.example', ANDROID_ADB_SERVER_PORT: '5038' }, { host: 'pc.example', port: 5038 }],
    [{ ANDROID_ADB_SERVER_ADDRESS: '', ANDROID_ADB_SERVER_PORT: '' }, local(5037)],
    [{ ADB_SERVER_SOCKET: 'tcp:5039', ANDROID_ADB_SERVER_PORT: '5038' }, local(5039)],
    [{ ADB_SERVER_SOCKET: 'tcp:localhost:5039' }, { host: 'localhost', port: 5039 }],
    [{ ADB_SERVER_SOCKET: 'tcp:[::1]:5039' }, { host: '::1', port: 5039 }],
    [{ ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' }, undefined],
    [{ ANDROID_ADB_SERVER_PORT: 'none' }, undefined],
  ] as const) assert.deepEqual(serverAddress(env), expected, JSON.stringify(env));
});

/** An Adb with a server that answers as told, and what it has written in the log. */
async function withServer(t: TestContext, opts: Parameters<typeof fakeAdbServer>[2] = {}, timeoutMs = 10_000) {
  const fake = new FakeAdb({ [SERIAL]: { takenPorts: [5173] } });
  const { address, asked } = await fakeAdbServer(t, fake, opts);
  const lines: string[] = [];
  const adb = new Adb(fake.exec, timeoutMs, { server: address, log: (line) => { lines.push(line); } });
  return { fake, address, asked, lines, adb };
}

test('a port of the phone is opened on its localhost only, through the server of adb', async (t) => {
  const { fake, asked, lines, adb } = await withServer(t);
  await adb.reverse(SERIAL, 4780, 51_000);
  const entry = `${SERIAL} tcp:4780 tcp:51000`;
  assert.deepEqual([[...fake.reverses], [...fake.onLocalhost]], [[entry], [entry]]);
  assert.deepEqual(asked, [`${SERIAL} reverse:forward:norebind:tcp:localhost:4780;tcp:51000`]);
  assert.deepEqual([fake.commands, lines], [[], []]);
  // It is listed and closed like the others.
  assert.deepEqual([...await adb.listReverses(SERIAL)], [[4780, 'tcp:51000']]);
  await adb.removeReverse(SERIAL, 4780);
  assert.equal(fake.reverses.size, 0);
});

test('a port that the phone refuses gives the same error with the server of adb as without', async (t) => {
  const { fake, lines, adb } = await withServer(t);
  await adb.reverse(SERIAL, 4780, 4780);
  const without = new Adb(fake.exec, 10_000);
  for (const [port, code, message] of [
    [4780, 'internal', /cannot rebind existing socket/], [5173, 'port_in_use', /Address already in use/],
    [80, 'port_in_use', /Permission denied/],
  ] as const) {
    for (const either of [adb, without]) {
      await assert.rejects(either.reverse(SERIAL, port, 51_000), failsWith(code, message));
    }
  }
  // Nothing was opened on the networks of the phone.
  assert.deepEqual(lines, []);
});

test('when the server of adb cannot do it, adb opens the port itself, and the log says why', async (t) => {
  const refusal = 'cannot bind listener: listening on specified hostname currently unsupported';
  const cases: [what: string, answer: ((socket: Socket) => void) | undefined, reason: RegExp][] = [
    ['it refuses', (socket) => { socket.end(`OKAYFAIL004b${refusal}`); }, new RegExp(refusal)],
    ['it does not know this service', (socket) => { socket.end('FAIL0006closed'); }, /closed/],
    ['it is something else', (socket) => { socket.end('HTTP/1.1 400 Bad Request'); }, /"HTTP"/],
    ['it leaves', (socket) => { socket.end('OKAY'); }, /it answered ""/],
    ['it breaks the connection', (socket) => { socket.resetAndDestroy(); }, /./],
    ['it does not answer', () => {}, /did not finish within 333 ms/],
    ['nothing listens', undefined, /ECONNREFUSED/],
  ];
  assert.equal(refusal.length, 0x4b);
  await Promise.all(cases.map(async ([what, answer, reason]) => {
    const { fake, lines, address, adb } = await withServer(t, { answer }, 1000);
    if (!answer) address.port = await freePort();
    await adb.reverse(SERIAL, 4780, 51_000);
    assert.deepEqual([[...fake.reverses], fake.onLocalhost.size], [[`${SERIAL} tcp:4780 tcp:51000`], 0], what);
    assert.equal(lines.length, 1, what);
    assert.match(lines[0]!, /^R5CT1234ABC: port 4780 can be open on every network of the phone/);
    assert.match(lines[0]!, reason, what);
  }));
});

test('a server of adb that was only busy is asked once more, so that the port stays on the localhost', async (t) => {
  for (const [what, first] of [
    ['it does not answer', () => {}], ['it breaks the connection', (socket: Socket) => { socket.resetAndDestroy(); }],
  ] as const) {
    let count = 0;
    const { fake, asked, lines, adb } = await withServer(t, { answer: (socket) => {
      if (count++ === 0) return first(socket);
      fake.onLocalhost.add(fake.openReverse(SERIAL, 'tcp:4780', 'tcp:51000'));
      socket.end('OKAYOKAY00044780');
    } }, 1000);
    await adb.reverse(SERIAL, 4780, 51_000);
    assert.deepEqual([asked.length, fake.onLocalhost.size, fake.commands, lines], [2, 1, [], []], what);
  }
});

test('a port that the phone has opened is told as open, even when the answer comes too late or is cut', async (t) => {
  const cases: [what: string, answer: string | undefined][] = [
    ['no answer', undefined], ['nothing about the port', 'OKAY'], ['a part of a status', 'OKAYOK'],
    ['a part of the length', 'OKAYOKAY00'], ['no port after its length', 'OKAYOKAY0004'],
    ['a part of the port', 'OKAYOKAY000447'],
  ];
  await Promise.all(cases.map(async ([what, answer]) => {
    const { fake, lines, adb } = await withServer(t, { answer: (socket) => {
      fake.onLocalhost.add(fake.openReverse(SERIAL, 'tcp:4780', 'tcp:51000'));
      if (answer !== undefined) socket.end(answer);
    } }, 1000);
    await adb.reverse(SERIAL, 4780, 51_000);
    const entry = `${SERIAL} tcp:4780 tcp:51000`;
    assert.deepEqual([[...fake.reverses], [...fake.onLocalhost]], [[entry], [entry]], what);
    assert.deepEqual(lines, [], `${what}: no other network of the phone reaches it`);
  }));

  // It leads elsewhere: another tool has opened it.
  const { fake, adb } = await withServer(t, { answer: () => {
    fake.openReverse(SERIAL, 'tcp:4780', 'tcp:9000');
  } }, 1000);
  await assert.rejects(adb.reverse(SERIAL, 4780, 51_000), failsWith('internal', /cannot rebind existing socket/));
});

test('a version of Android that opens another port than the one asked for is made to close it', async (t) => {
  const { fake, lines, adb } = await withServer(t, { answer: (socket) => {
    fake.openReverse(SERIAL, 'tcp:40123', 'tcp:51000');
    socket.end('OKAYOKAY000540123');
  } });
  await adb.reverse(SERIAL, 4780, 51_000);
  assert.deepEqual([...fake.reverses], [`${SERIAL} tcp:4780 tcp:51000`]);
  assert.match(lines.join(), /has opened port 40123 instead/);

  // Another tool uses this port: what is left of a number once the answer is cut looks like a number too.
  const cut = await withServer(t, { answer: (socket) => {
    cut.fake.openReverse(SERIAL, 'tcp:40123', 'tcp:51000');
    socket.end('OKAYOKAY00054012');
  } });
  const ofAnother = `${SERIAL} tcp:4012 tcp:9000`;
  cut.fake.reverses.add(ofAnother);
  await cut.adb.reverse(SERIAL, 4780, 51_000);
  assert.ok(cut.fake.reverses.has(ofAnother));
  assert.deepEqual(cut.fake.received('--remove'), []);
  assert.match(cut.lines.join(), /its answer is cut short/);
  // Neither is one closed that leads elsewhere by the time cdphone looks at it.
  const taken = await withServer(t, { answer: (socket) => { socket.end('OKAYOKAY00044012'); } });
  taken.fake.reverses.add(ofAnother);
  await taken.adb.reverse(SERIAL, 4780, 51_000);
  assert.ok(taken.fake.reverses.has(ofAnother));

  // The one that says nothing of the port has opened the right one.
  const silent = await withServer(t, { answer: (socket) => { socket.end('OKAYOKAY'); } });
  await silent.adb.reverse(SERIAL, 4780, 51_000);
  assert.deepEqual([silent.fake.commands, silent.lines], [[], []]);
});
