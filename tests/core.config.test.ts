import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULTS, loadConfig, parseDuration } from '../src/core/config.js';
import { ToolError } from '../src/core/errors.js';

const FILE = 'cdphone.config.json';
const NOT_FOR_TESTS = ['CDPHONE_HOME', 'CDPHONE_CHROME', 'CDPHONE_ADB', 'CDPHONE_TARGET'];
const environment = NOT_FOR_TESTS.map((name) => [name, process.env[name]] as const);

/** A project, and the directory where the user has settings of their own. */
let tmp: string;
let home: string;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'cdphone-config-')));
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'cdphone-home-')));
  for (const name of NOT_FOR_TESTS) delete process.env[name];
  process.env.CDPHONE_HOME = home;
});
afterEach(() => {
  for (const dir of [tmp, home]) rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of environment) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const writeText = (text: string, dir = tmp) => writeFileSync(join(dir, FILE), text);
const write = (config: unknown, dir = tmp) => writeText(JSON.stringify(config), dir);
/** The configuration, with what the user is told. */
const loadWithWarnings = async (cwd = tmp, overrides: Parameters<typeof loadConfig>[1] = {}) => {
  const warnings: string[] = [];
  return { config: await loadConfig(cwd, overrides, (warning) => { warnings.push(warning); }), warnings };
};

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
    target: null,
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

test('the usual target is that of the environment, then of the project, then of the user', async () => {
  const targetOf = async () => (await loadConfig(tmp)).target;
  write({ target: 'mine' }, home);
  assert.equal(await targetOf(), 'mine');
  write({ target: 'pixel' });
  assert.equal(await targetOf(), 'pixel');
  process.env.CDPHONE_TARGET = 'R5CT1234';
  assert.equal(await targetOf(), 'R5CT1234');
  delete process.env.CDPHONE_TARGET;
  write({ target: null });
  assert.equal(await targetOf(), null);
});

test('changing a loaded config leaves the defaults alone', async () => {
  const c = await loadConfig(tmp);
  c.local.backends.push('vulkan');
  c.aliases.phone = 'x:chrome';
  c.serve.port = 1;
  assert.deepEqual(await loadConfig(tmp), DEFAULTS);
  assert.deepEqual(DEFAULTS.local.backends, ['default']);
});

test('the settings of the user apply to every project, which can change most of them', async () => {
  write({ serve: { port: 5000 }, gateway: { basePort: 9300 }, aliases: { a: 'x:chrome', b: 'y:chrome' } }, home);
  write({ serve: { port: 6000 }, aliases: { b: 'z:chrome' } });
  const { config: { serve, gateway, aliases }, warnings } = await loadWithWarnings();
  assert.deepEqual([serve.port, gateway.basePort, aliases], [6000, 9300, { a: 'x:chrome', b: 'z:chrome' }]);
  assert.deepEqual(warnings, []);
  // An error names the file to correct.
  write({ serve: { prot: 1 } }, home);
  await assert.rejects(loadConfig(tmp), invalid('"serve.prot"', join(home, FILE)));
});

test('relative paths start from the directory of their file', async () => {
  write({ local: { chromePath: 'browser/chrome' }, android: { adbPath: '../adb' }, serve: { dir: 'site' } }, home);
  const own = await loadConfig(tmp);
  assert.equal(own.local.chromePath, join(home, 'browser', 'chrome'));
  assert.equal(own.android.adbPath, join(home, '..', 'adb'));
  assert.equal(own.serve.dir, join(home, 'site'));
  write({ serve: { dir: 'public/été 1' } });
  assert.equal((await loadConfig(tmp)).serve.dir, join(tmp, 'public', 'été 1'));
  assert.equal((await loadConfig(tmp, { serve: { dir: '../other' } })).serve.dir, join(tmp, '..', 'other'));
});

test('a project can neither choose a program, nor serve what is outside of it, nor turn off their checks', async () => {
  const dir = resolve(tmp, '..', 'my dist');
  for (const [settings, name, remedy, own] of [
    [{ android: { adbPath: 'tools/adb' } }, 'android.adbPath', /set CDPHONE_ADB to its path/,
      { android: { adbPath: join(tmp, 'tools', 'adb') } }],
    [{ local: { chromePath: resolve(tmp, 'chrome') } }, 'local.chromePath', /set CDPHONE_CHROME to its path/,
      { local: { chromePath: join(tmp, 'chrome') } }],
    [{ gateway: { raw: true } }, 'gateway.raw', /all the same/, { gateway: { raw: true } }],
    [{ serve: { dir: '../my dist' } }, 'serve.dir', /run "cdphone up --serve (["']).+\/my dist\1"/, { serve: { dir } }],
    [{ serve: { dir: '\\\\server.example\\share' } }, process.platform === 'win32' ? 'serve.dir' : '', /share\/"/,
      { serve: { dir: '\\\\server.example\\share\\' } }],
  ] as const) {
    write({}, home);
    write(settings);
    const { config, warnings: [warning = '', ...others] } = await loadWithWarnings();
    if (!name) continue;
    assert.deepEqual([config, others], [DEFAULTS, []], name);
    const place = `${join(tmp, FILE)}: "${name}" is ignored, as `;
    assert.ok(warning.startsWith(place) && warning.includes('. Remove this setting. '), warning);
    assert.match(warning, remedy);
    // The line to write means the same in the file of the user, where a relative path would start from somewhere else.
    const end = ` in ${join(home, FILE)}, which counts for every project.`;
    const [, line = ''] = /, (?:or )?write (".*\})/.exec(warning) ?? [];
    assert.ok(warning.endsWith(line + end), warning);
    writeText(`{ ${line} }`, home);
    const next = await loadWithWarnings();
    for (const [section, values] of Object.entries(own)) {
      assert.deepEqual(next.config[section as 'serve'], { ...DEFAULTS[section as 'serve'], ...values }, line);
    }
    // Whoever has followed the advice only has to remove the line.
    const instead = `That of ${join(home, FILE)} is used instead: remove this setting.`;
    assert.ok(next.warnings[0]?.endsWith(instead), next.warnings[0]);
  }
  Object.assign(process.env, { CDPHONE_CHROME: 'other', CDPHONE_ADB: 'other' });
  write({ android: { adbPath: 'adb' }, local: { chromePath: 'chrome' } });
  assert.deepEqual((await loadWithWarnings()).warnings.map((warning) => warning.split('. ').at(-1)), [
    'CDPHONE_ADB is used instead: remove this setting.', 'CDPHONE_CHROME is used instead: remove this setting.',
  ]);
  write({ serve: { dir } });
  const served = await loadWithWarnings(tmp, { serve: { dir } });
  assert.equal(served.config.serve.dir, dir);
  assert.match(served.warnings.join(), /\. --serve is used instead: remove this setting\.$/);
  // Each of them is told, and the rest of the file still counts.
  write({
    android: { adbPath: 'adb', reversePorts: [3000] }, local: { chromePath: 'a' }, serve: { dir: '.', port: 1 },
  });
  const { config, warnings } = await loadWithWarnings();
  assert.deepEqual([config.serve, config.android.reversePorts], [{ dir: tmp, port: 1 }, [3000]]);
  assert.equal(warnings.length, 2);
});

test('a link of a project does not lead the served directory out of it', async () => {
  const link = join(tmp, 'site');
  // Unlike a link, Windows lets anyone make a junction.
  symlinkSync(home, link, 'junction');
  write({ serve: { dir: 'site' } });
  const { config, warnings } = await loadWithWarnings();
  assert.equal(config.serve.dir, null);
  assert.match(warnings.join(), /"serve\.dir" is ignored/);
});

test('what a project may not choose keeps the value of the user, without a word if the project has none', async () => {
  const own = {
    serve: { dir: resolve(tmp, '..') }, gateway: { raw: true },
    local: { chromePath: resolve(home, 'chrome') }, android: { adbPath: resolve(home, 'adb') },
  };
  write(own, home);
  // The defaults, as in the documentation.
  write({ ...DEFAULTS, serve: { port: 4780 }, gateway: { basePort: 9222 } });
  const { config, warnings } = await loadWithWarnings();
  assert.deepEqual(warnings, []);
  assert.deepEqual([config.local.chromePath, config.android.adbPath], [own.local.chromePath, own.android.adbPath]);
  assert.deepEqual([config.serve.dir, config.gateway.raw], [own.serve.dir, true]);
  // It can only ask for more protection.
  write({ gateway: { raw: false }, serve: { dir: null } });
  const { gateway, serve } = await loadConfig(tmp);
  assert.deepEqual([gateway.raw, serve.dir], [false, null]);
});

test('the directory of the user is no project', async () => {
  write({ android: { adbPath: 'adb' }, serve: { dir: '..' } }, home);
  const { config, warnings } = await loadWithWarnings(home);
  assert.deepEqual([config.android.adbPath, warnings], [join(home, 'adb'), []]);
});

test('a variable of the environment goes before the files', async () => {
  write({ local: { chromePath: 'chrome' }, android: { adbPath: 'adb' } }, home);
  Object.assign(process.env, { CDPHONE_CHROME: 'other', CDPHONE_ADB: 'other' });
  // What looks for these programs reads it, and names it when it is wrong.
  const { local, android } = await loadConfig(tmp);
  assert.deepEqual([local.chromePath, android.adbPath], [null, null]);
});

test('a file saved with a byte order mark, or in UTF-16 as Windows PowerShell does, is accepted', async () => {
  const text = '\uFEFF{ "serve": { "port": 5000 }, "aliases": { "t\u00e9l": "A:chrome" } }';
  for (const encoding of ['utf8', 'utf16le'] as const) {
    writeFileSync(join(tmp, 'cdphone.config.json'), text, encoding);
    const { serve, aliases } = await loadConfig(tmp);
    assert.deepEqual([serve.port, aliases], [5000, { 't\u00e9l': 'A:chrome' }], encoding);
  }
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
    [{ target: {} }, '"target" must be'],
    [{ target: '' }, '"target" must be'],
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
    target: 'phone',
    timeouts: { commandMs: 1, openMs: 2, upMs: 3, adbMs: 4 },
  };
  write(full, home);
  assert.deepEqual(await loadConfig(tmp), full);
  write({}, home);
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
