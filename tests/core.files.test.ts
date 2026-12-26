import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { folderOf, holds } from '../src/core/files.js';
import { tempDir } from './helpers/system.js';

test('a file is in its directory and in those above, however they are written', (t) => {
  const root = tempDir(t);
  const [site, away] = [join(root, 'site'), join(root, 'away')];
  for (const dir of [join(site, 'a'), away]) mkdirSync(dir, { recursive: true });
  const page = join(site, 'a', 'page.html');
  writeFileSync(page, '');
  writeFileSync(join(away, 'page.html'), '');
  // A junction: Windows needs no special right to create it.
  symlinkSync(site, join(root, 'link'), 'junction');
  symlinkSync(away, join(site, 'out'), 'junction');

  for (const dir of [join(site, 'a'), site, join(root, 'link'), join(site, 'a', '..')]) assert.ok(holds(dir, page), dir);
  for (const dir of [away, join(root, 'sit'), join(root, 'missing')]) assert.equal(holds(dir, page), false, dir);
  assert.equal(holds(site, join(site, 'out', 'page.html')), false, 'the link leads out of it');
  assert.equal(folderOf(join(site, 'out', 'page.html')), join(site, 'out'));
  assert.equal(folderOf(join(root, 'link', 'a', 'page.html')), join(root, 'link', 'a'));
});

test('the directory of a link to a file is where it leads, when this is elsewhere', (t) => {
  const root = tempDir(t);
  const [site, desk] = [join(root, 'site'), join(root, 'desk')];
  for (const dir of [join(site, 'a'), desk]) mkdirSync(dir, { recursive: true });
  const page = join(site, 'a', 'page.html');
  writeFileSync(page, '');
  const [below, elsewhere] = [join(site, 'link.html'), join(desk, 'link.html')];
  try {
    for (const link of [below, elsewhere]) symlinkSync(page, link, 'file');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    return t.skip('Windows only lets administrators and developers create this link');
  }
  assert.equal(folderOf(below), site);
  // The file server does not follow a link that leaves its directory.
  assert.equal(folderOf(elsewhere), folderOf(realpathSync.native(page)));
});
