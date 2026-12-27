import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULTS, loadConfig, parseDuration } from '../src/core/config.js';
import { ToolError } from '../src/core/errors.js';

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'cdphone-config-')); });
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const writeText = (text: string) => writeFileSync(join(tmp, 'cdphone.config.json'), text);
const write = (config: unknown) => writeText(JSON.stringify(config));

const invalid = (...mentions: string[]) => (e: unknown) => {
  assert.ok(e instanceof ToolError);
  assert.equal(e.code, 'config_invalid');
  for (const mention of mentions) assert.ok(e.message.includes(mention), `${mention} missing from: ${e.message}`);
  return true;
};

test('no file gives the defaults', async () => {
  assert.deepEqual(await loadConfig(tmp), DEFAULTS);
  assert.deepEqual(DEFAULTS, {
    serve: { dir: null, port: 4780 },
    gateway: { basePort: 9222, metricsOverride: 'ignore', raw: false },
    local: { enabled: true, backends: ['default'], chromePath: null, headless: true },
    android: { enabled: true, adbPath: null, reversePorts: [] },
    aliases: {},
    trials: { dir: null },
    timeouts: { commandMs: 30000, openMs: 30000, upMs: 20000, adbMs: 10000 },
  });
});

test('file values override defaults, overrides override file', async () => {
  write({ serve: { port: 5000 }, gateway: { metricsOverride: 'pass' } });
  const c = await loadConfig(tmp, { serve: { port: 6000 } });
  assert.equal(c.serve.port, 6000);
  assert.equal(c.gateway.metricsOverride, 'pass');
  assert.equal(c.gateway.basePort, 9222);
});

test('an undefined override keeps the value of the file', async () => {
  write({ serve: { port: 5000 } });
  assert.equal((await loadConfig(tmp, { serve: { port: undefined }, local: undefined })).serve.port, 5000);
});

test('lists are replaced, aliases are merged', async () => {
  write({ local: { backends: ['vulkan', 'swiftshader'] }, aliases: { a: 'x:chrome', b: 'y:chrome' } });
  const c = await loadConfig(tmp, { aliases: { b: 'z:chrome' } });
  assert.deepEqual(c.local.backends, ['vulkan', 'swiftshader']);
  assert.deepEqual(c.aliases, { a: 'x:chrome', b: 'z:chrome' });
});

test('changing a loaded config leaves the defaults alone', async () => {
  const c = await loadConfig(tmp);
  c.local.backends.push('vulkan');
  c.aliases.phone = 'x:chrome';
  c.serve.port = 1;
  assert.deepEqual(await loadConfig(tmp), DEFAULTS);
  assert.deepEqual(DEFAULTS.local.backends, ['default']);
});

test('relative paths resolve from cwd', async () => {
  write({
    serve: { dir: 'public/été 1' },
    local: { chromePath: 'browser/chrome' },
    android: { adbPath: '../adb' },
    trials: { dir: './checks' },
  });
  const c = await loadConfig(tmp);
  assert.equal(c.serve.dir, join(tmp, 'public', 'été 1'));
  assert.equal(c.local.chromePath, join(tmp, 'browser', 'chrome'));
  assert.equal(c.android.adbPath, join(tmp, '..', 'adb'));
  assert.equal(c.trials.dir, join(tmp, 'checks'));
  assert.equal((await loadConfig(tmp, { serve: { dir: 'other' } })).serve.dir, join(tmp, 'other'));
});

test('absolute serve.dir is kept', async () => {
  const dir = resolve(tmp, '..', 'elsewhere');
  write({ serve: { dir } });
  assert.equal((await loadConfig(tmp)).serve.dir, dir);
});

test('a file saved with a byte order mark is accepted', async () => {
  writeText('\uFEFF{ "serve": { "port": 5000 } }');
  assert.equal((await loadConfig(tmp)).serve.port, 5000);
});

test('invalid JSON is reported with the path of the file', async () => {
  for (const text of ['{ "serve": ', '']) {
    writeText(text);
    await assert.rejects(loadConfig(tmp), invalid(join(tmp, 'cdphone.config.json')));
  }
});

test('a file that cannot be read is not taken for a missing one', async () => {
  mkdirSync(join(tmp, 'cdphone.config.json'));
  await assert.rejects(loadConfig(tmp), invalid(join(tmp, 'cdphone.config.json')));
});

test('an unknown key is reported by name', async () => {
  const cases: Array<[text: string, key: string]> = [
    ['{ "server": {} }', '"server"'],
    ['{ "serve": { "prot": 5000 } }', '"serve.prot"'],
    ['{ "__proto__": {} }', '"__proto__"'],
    ['{ "serve": { "constructor": 1 } }', '"serve.constructor"'],
  ];
  for (const [text, key] of cases) {
    writeText(text);
    await assert.rejects(loadConfig(tmp), invalid(key, tmp));
  }
});

test('a value of the wrong type or out of range is reported by key', async () => {
  const cases: Array<[config: unknown, key: string]> = [
    [{ serve: { port: 'x' } }, '"serve.port"'],
    [{ serve: { port: 65536 } }, '"serve.port"'],
    [{ serve: { dir: '' } }, '"serve.dir"'],
    [{ serve: null }, '"serve"'],
    [{ serve: [] }, '"serve"'],
    [{ gateway: { basePort: 0 } }, '"gateway.basePort"'],
    [{ gateway: { metricsOverride: 'block' } }, '"gateway.metricsOverride"'],
    [{ gateway: { raw: 'true' } }, '"gateway.raw"'],
    [{ local: { backends: 'default' } }, '"local.backends"'],
    [{ local: { backends: ['default', 1] } }, '"local.backends"'],
    [{ android: { adbPath: 1 } }, '"android.adbPath"'],
    [{ android: { reversePorts: 3000 } }, '"android.reversePorts"'],
    [{ android: { reversePorts: ['3000'] } }, '"android.reversePorts"'],
    [{ android: { reversePorts: [3000, 0] } }, '"android.reversePorts"'],
    [{ android: { reversePorts: [65536] } }, '"android.reversePorts"'],
    [{ aliases: { phone: 1 } }, '"aliases"'],
    [{ aliases: ['phone'] }, '"aliases"'],
    [{ timeouts: { commandMs: '30s' } }, '"timeouts.commandMs"'],
    [{ timeouts: { openMs: 0 } }, '"timeouts.openMs"'],
    [{ timeouts: { upMs: 1.5 } }, '"timeouts.upMs"'],
  ];
  for (const [config, key] of cases) {
    write(config);
    await assert.rejects(loadConfig(tmp), invalid(key, tmp), JSON.stringify(config));
  }
});

test('a file that does not hold an object is refused', async () => {
  for (const text of ['null', '[]', '42']) {
    writeText(text);
    await assert.rejects(loadConfig(tmp), invalid(tmp), text);
  }
});

test('every setting can be written in the file', async () => {
  const full = {
    serve: { dir: resolve(tmp, 'www'), port: 0 },
    gateway: { basePort: 9300, metricsOverride: 'refuse', raw: true },
    local: { enabled: false, backends: ['vulkan'], chromePath: resolve(tmp, 'chrome'), headless: false },
    android: { enabled: false, adbPath: resolve(tmp, 'adb'), reversePorts: [3000, 8080] },
    aliases: { phone: 'R5CT1234:chrome' },
    trials: { dir: resolve(tmp, 'checks') },
    timeouts: { commandMs: 1, openMs: 2, upMs: 3, adbMs: 4 },
  };
  write(full);
  assert.deepEqual(await loadConfig(tmp), full);
  write(DEFAULTS);
  assert.deepEqual(await loadConfig(tmp), DEFAULTS);
});

test('parseDuration', () => {
  assert.equal(parseDuration('30s'), 30000);
  assert.equal(parseDuration('2m'), 120000);
  assert.equal(parseDuration('500'), 500);
  for (const text of ['soon', '', '-5', '1.5s', '30 s', '5h', 's', '9'.repeat(400)]) {
    assert.throws(() => parseDuration(text), (e: unknown) => e instanceof ToolError && e.code === 'bad_usage', text);
  }
});
