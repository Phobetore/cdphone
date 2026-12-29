import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ToolError } from '../src/core/errors.js';
import {
  clearState, PHONE_RECORDS, readState, savedPorts, savedTabs, stateDir, writeState, type State,
} from '../src/core/state.js';
import { failsWith } from './helpers/errors.js';
import { holdFile, windowsOnly } from './helpers/system.js';

let tmp: string;
let home: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cdphone-state-'));
  home = join(tmp, 'home');
  process.env.CDPHONE_HOME = home;
});
afterEach(() => {
  delete process.env.CDPHONE_HOME;
  rmSync(tmp, { recursive: true, force: true });
});

const alive: State = {
  pid: process.pid, controlPort: 50123, token: 'secret', startedAt: '2026-01-02T03:04:05.000Z', version: '0.1.0',
};

const writeRaw = (name: string, text: string) => {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, name), text);
};

test('stateDir follows CDPHONE_HOME and defaults to the home directory', () => {
  assert.equal(stateDir(), home);
  process.env.CDPHONE_HOME = 'relative';
  assert.equal(stateDir(), resolve('relative'));
  process.env.CDPHONE_HOME = '';
  assert.equal(stateDir(), join(homedir(), '.cdphone'));
  delete process.env.CDPHONE_HOME;
  assert.equal(stateDir(), join(homedir(), '.cdphone'));
});

test('write then read round-trips', async () => {
  await writeState(alive);
  assert.deepEqual(await readState(), alive);
  await writeState({ ...alive, controlPort: 50124 });
  assert.equal((await readState())?.controlPort, 50124);
  assert.deepEqual(readdirSync(home), ['state.json']);
});

test('readState returns null when there is no file', async () => {
  assert.equal(await readState(), null);
});

test('readState returns null when the pid is dead', async () => {
  await writeState({ ...alive, pid: 2 ** 22 + 12345 });
  assert.equal(await readState(), null);

  const { pid } = spawnSync(process.execPath, ['--version']);
  await writeState({ ...alive, pid });
  assert.equal(await readState(), null);
});

test('readState returns null on corrupt file', async () => {
  const { token, ...withoutToken } = alive;
  const contents = [
    '', '{"pid": 12', 'null', '[]', '"text"',
    JSON.stringify(withoutToken),
    JSON.stringify({ ...alive, controlPort: '50123' }),
    JSON.stringify({ ...alive, controlPort: 0 }),
    // Signalling 0 or a negative pid reaches a process group, which always looks alive.
    JSON.stringify({ ...alive, pid: 0 }),
    JSON.stringify({ ...alive, pid: -1 }),
    JSON.stringify({ ...alive, pid: 1e300 }),
  ];
  for (const text of contents) {
    writeRaw('state.json', text);
    assert.equal(await readState(), null, text);
  }
});

test('ports book round-trips and survives clearState', async () => {
  const ports = { 'R5CT1234:chrome': 9222, 'local:default': 9223 };
  await savedPorts.write(ports);
  await writeState(alive);
  await clearState();
  assert.equal(await readState(), null);
  assert.equal(existsSync(join(home, 'state.json')), false);
  assert.deepEqual(await savedPorts.read(), ports);
});

test('clearState succeeds when there is nothing to clear', async () => {
  await clearState();
  assert.equal(existsSync(home), false);
});

test('savedTabs ignores what is not a tab', async () => {
  assert.deepEqual(await savedTabs.read(), {});
  const tabs = { 'A:chrome': { id: '12', digest: 'ab' } };
  writeRaw('tabs.json', JSON.stringify({ ...tabs, b: null, c: '12', d: { id: 12, digest: 'ab' }, e: { id: '12' } }));
  assert.deepEqual(await savedTabs.read(), tabs);
  await savedTabs.write({});
  assert.deepEqual(await savedTabs.read(), {});
});

test('savedPorts ignores what is not a port', async () => {
  assert.deepEqual(await savedPorts.read(), {});
  for (const text of ['', '{"a": 92', 'null', '[9222]']) {
    writeRaw('ports.json', text);
    assert.deepEqual(await savedPorts.read(), {}, text);
  }
  writeRaw('ports.json', '{ "a": 9222, "b": "9223", "c": 0, "d": 70000, "e": null }');
  assert.deepEqual(await savedPorts.read(), { a: 9222 });
});

test('the screen settings of the phones are kept in device-settings.json', async () => {
  const { savedSettings } = PHONE_RECORDS;
  assert.deepEqual(await savedSettings.read(), {});
  await savedSettings.write({ a1b2: '0', c3d4: 'null' });
  assert.ok(existsSync(join(home, 'device-settings.json')));
  assert.deepEqual(await savedSettings.read(), { a1b2: '0', c3d4: 'null' });
  for (const [content, kept] of [['{"a": 3, "b": "7"}', { b: '7' }], ['[]', {}], ['null', {}], ['{', {}]] as const) {
    writeRaw('device-settings.json', content);
    assert.deepEqual(await savedSettings.read(), kept, content);
  }
});

test('a write waits for another process to finish reading', async () => {
  await writeState(alive);
  const reader = await open(join(home, 'state.json'));
  const release = new Promise((done) => setTimeout(done, 1500)).then(() => reader.close());
  await writeState({ ...alive, controlPort: 50124 });
  await release;
  assert.equal((await readState())?.controlPort, 50124);
});

test('clearState waits for another process to finish reading', windowsOnly, async (t) => {
  await writeState(alive);
  const program = await holdFile(t, join(home, 'state.json'), 'ReadWrite');
  await program.opened;
  await Promise.all([clearState(), sleep(1000).then(program.close)]);
  assert.equal(existsSync(join(home, 'state.json')), false);
});

test('a failed write leaves no temporary file behind', async () => {
  mkdirSync(join(home, 'state.json', 'occupied'), { recursive: true });
  await assert.rejects(writeState(alive), failsWith('config_invalid'));
  assert.deepEqual(readdirSync(home), ['state.json']);
  await assert.rejects(clearState(), failsWith('config_invalid'));
});

test('a directory that cannot be written to is reported with its name and CDPHONE_HOME', async () => {
  const file = join(tmp, 'file');
  writeFileSync(file, '');
  for (const dir of [file, join(file, 'home')]) {
    process.env.CDPHONE_HOME = dir;
    await assert.rejects(writeState(alive), (e) => failsWith('config_invalid')(e)
      && (e as ToolError).message.includes(`Cannot write to ${dir}`)
      && /CDPHONE_HOME/.test((e as ToolError).hint));
  }
});

test('simultaneous writes do not collide', async () => {
  await Promise.all(Array.from({ length: 20 }, (_, i) => savedPorts.write({ a: 9222 + i })));
  const { a } = await savedPorts.read();
  assert.ok(a !== undefined && a >= 9222 && a < 9242);
  assert.deepEqual(readdirSync(home), ['ports.json']);
});

test('the state is private to its owner', { skip: process.platform === 'win32' && 'no POSIX modes' }, async () => {
  mkdirSync(home, { mode: 0o755 });
  writeRaw('state.json', '{}');
  await writeState(alive);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, 'state.json')).mode & 0o777, 0o600);
});
