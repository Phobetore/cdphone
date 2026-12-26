// tsc only emits the .ts sources; the built-in page scripts are plain .js files.
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const from = join(root, 'src', 'trial', 'builtin');
const to = join(root, 'dist', 'trial', 'builtin');

if (existsSync(from)) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (name.endsWith('.js')) cpSync(join(from, name), join(to, name));
  }
}
// npm only makes the command executable when it links it, and each build replaces the file that the link leads to.
chmodSync(join(root, 'dist', 'cli', 'main.js'), 0o755);
