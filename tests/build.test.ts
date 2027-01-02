import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { tempDir } from './helpers/system.js';

const ROOT = join(import.meta.dirname, '..');

test('dist holds nothing but what comes from the sources', () => {
  const files = readdirSync(join(ROOT, 'dist'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map(({ parentPath, name }) => join(parentPath, name).slice(join(ROOT, 'dist').length));
  assert.ok(files.some((file) => file.endsWith('main.js')));
  const leftovers = files.filter((file) => {
    const source = join(ROOT, 'src', file);
    return !existsSync(source) && !existsSync(source.replace(/\.js$/, '.ts'));
  });
  assert.deepEqual(leftovers, []);
});

/** Makes a program say at its end whether it has loaded the "fetch" of Node. */
const PROBE = `data:text/javascript,${encodeURIComponent(`process.on('exit', () => {
  console.error(process.moduleLoadList.includes('NativeModule internal/deps/undici/undici'));
})`)}`;

test('neither a command nor the service loads the "fetch" of Node, which takes a while', (t) => {
  const loadsFetch = (...args: string[]) => {
    const env = { ...process.env, CDPHONE_HOME: tempDir(t) };
    const { stderr } = spawnSync(process.execPath, ['--import', PROBE, ...args], { encoding: 'utf8', env });
    return stderr.trim().split('\n').at(-1);
  };
  const whenImported = (module: string) => (
    loadsFetch('--input-type=module', '--eval', `import ${JSON.stringify(module)}`)
  );
  if (whenImported('node:http') !== 'true') return t.skip('importing node:http does not load it in this version');
  assert.equal(loadsFetch(join(ROOT, 'dist', 'cli', 'main.js'), 'status'), 'false');
  for (const file of ['cli/views/result.js', 'cli/doctor.js', 'service/server.js']) {
    assert.equal(whenImported(pathToFileURL(join(ROOT, 'dist', file)).href), 'false', file);
  }
});

test('the command that "npm link" has linked can still be run after a build', {
  skip: process.platform === 'win32' && 'no POSIX modes',
}, () => {
  assert.equal(statSync(join(ROOT, 'dist', 'cli', 'main.js')).mode & 0o111, 0o111);
});

test('the changelog has notes for this version, which its release shows', () => {
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  const [, after = ''] = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8').split(`\n## ${version}\n`);
  assert.match(after.split('\n## ')[0]!, /\S/, `CHANGELOG.md says nothing of ${version}`);
});
