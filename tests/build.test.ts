import assert from 'node:assert/strict';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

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

test('the command that "npm link" has linked can still be run after a build', {
  skip: process.platform === 'win32' && 'no POSIX modes',
}, () => {
  assert.equal(statSync(join(ROOT, 'dist', 'cli', 'main.js')).mode & 0o111, 0o111);
});
