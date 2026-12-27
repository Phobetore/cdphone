import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  fstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { createServer, request, type IncomingMessage } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { withTimeout, type ToolError } from '../src/core/errors.js';
import { startStaticServer } from '../src/serve/static.js';
import { cleanUp } from './helpers/cleanup.js';
import { failsWith } from './helpers/errors.js';
import { connects, hasIpv6, send } from './helpers/network.js';
import { openPage, serve as servePages } from './helpers/page.js';

const timeoutMs = 10_000;

/** Serves the "site" directory of a temporary directory. The files are named from that directory. */
async function serve(t: TestContext, files: Record<string, string | Buffer> = {}) {
  const root = join(mkdtempSync(join(tmpdir(), 'cdphone-serve-')), 'site');
  cleanUp(t, () => rmSync(dirname(root), { recursive: true, force: true, maxRetries: 10 }));
  mkdirSync(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  const server = await startStaticServer({ root, port: 0 });
  cleanUp(t, () => server.close());
  return { root, server, base: `http://localhost:${server.port}` };
}

/** The name that Windows also gives to a long one, such as RUNNER~1, or the same name when it gives none. */
function shortName(path: string): string {
  const command = `for %I in ("${path}") do @echo %~snxI`;
  return spawnSync('cmd.exe', ['/d', '/c', command], { encoding: 'utf8', windowsVerbatimArguments: true }).stdout.trim();
}

const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(timeoutMs) });

/** Starts a server that should refuse to start. One that starts all the same is closed at the end of the test. */
function startRefused(t: TestContext, opts: { root: string; port: number }) {
  const started = startStaticServer(opts);
  cleanUp(t, () => started.then((server) => server.close(), () => {}));
  return started;
}

test('serves a file with no-store and the right content type', async (t) => {
  const types = {
    'page.html': 'text/html; charset=utf-8',
    'old.htm': 'text/html; charset=utf-8',
    'app.js': 'text/javascript; charset=utf-8',
    'module.mjs': 'text/javascript; charset=utf-8',
    'style.css': 'text/css; charset=utf-8',
    'data.json': 'application/json',
    'image.png': 'image/png',
    'photo.jpg': 'image/jpeg',
    'photo.jpeg': 'image/jpeg',
    'anim.gif': 'image/gif',
    'photo.webp': 'image/webp',
    'photo.avif': 'image/avif',
    'favicon.ico': 'image/x-icon',
    'texture.ktx2': 'image/ktx2',
    'clip.mp4': 'video/mp4',
    'clip.webm': 'video/webm',
    'letters.woff2': 'font/woff2',
    'model.glb': 'model/gltf-binary',
    'model.gltf': 'model/gltf+json',
    'drawing.svg': 'image/svg+xml',
    'code.wasm': 'application/wasm',
    'notes.txt': 'text/plain; charset=utf-8',
    'scene.glsl': 'text/plain; charset=utf-8',
    'scene.frag': 'text/plain; charset=utf-8',
    'scene.vert': 'text/plain; charset=utf-8',
    'UPPER.PNG': 'image/png',
    'model.bin': 'application/octet-stream',
    'LICENSE': 'application/octet-stream',
  };
  const names = Object.keys(types);
  const { base } = await serve(t, Object.fromEntries(names.map((name) => [name, `content of ${name}`])));
  for (const [name, type] of Object.entries(types)) {
    const res = await get(`${base}/${name}?v=1`);
    assert.equal(res.status, 200, name);
    assert.equal(res.headers.get('content-type'), type, name);
    assert.equal(res.headers.get('cache-control'), 'no-store', name);
    assert.equal(await res.text(), `content of ${name}`);
  }
});

test('serves the exact bytes of a file, even a large or an empty one', async (t) => {
  const large = Buffer.alloc(3_000_000, Uint8Array.from({ length: 251 }, (_, i) => i));
  const { base } = await serve(t, { 'large.bin': large, 'empty.txt': '' });
  for (const [name, content] of [['large.bin', large], ['empty.txt', Buffer.alloc(0)]] as const) {
    const res = await get(`${base}/${name}`);
    assert.equal(res.headers.get('content-length'), String(content.length), name);
    assert.ok(content.equals(Buffer.from(await res.arrayBuffer())), name);
  }
});

test('directory serves index.html; missing file → 404', async (t) => {
  const { base, root } = await serve(t, { 'index.html': 'home', 'demo/index.html': 'demo', 'empty/note.txt': '' });
  mkdirSync(join(root, 'odd', 'index.html'), { recursive: true });
  for (const [path, content] of [['/', 'home'], ['/demo/', 'demo'], ['/demo', 'demo']] as const) {
    const res = await get(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/, path);
    assert.equal(await res.text(), content);
  }
  for (const path of [
    '/missing.html', '/missing/', '/index.html/x', '/index.html/', '/index.html%5c', '/demo/index.html/', '/empty/',
    '/odd/', '/demo/favicon.ico', `/${'x'.repeat(5000)}`,
  ]) {
    const res = await get(base + path);
    assert.equal(res.status, 404, path.slice(0, 20));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.match(await res.text(), /Not Found/);
  }
});

test('a directory without its final slash is redirected, so that its relative links work', async (t) => {
  const { base, server } = await serve(t, { "l'été & co/index.html": 'summer', 'host/index.html': '' });
  const res = await get(`${base}/${encodeURIComponent("l'été & co")}?quality=low&next=/a?b`);
  assert.equal(res.url, `${base}/${encodeURIComponent("l'été & co")}/?quality=low&next=/a?b`);
  assert.equal(await res.text(), 'summer');

  // "//host/" would be the address of another server.
  const { status, headers } = await send(server.port, '//host');
  assert.equal(status, 302);
  assert.equal(headers.location, '/host/');
});

test('the icon that browsers ask for on their own is not an error when it is missing', async (t) => {
  const { server, root } = await serve(t);
  for (const method of ['GET', 'HEAD']) {
    const { status, body, headers } = await send(server.port, '/favicon.ico', method);
    assert.deepEqual([status, body, headers['cache-control']], [204, '', 'no-store'], method);
  }
  writeFileSync(join(root, 'favicon.ico'), 'icon');
  assert.equal((await send(server.port, '/favicon.ico')).body, 'icon');
});

test('ping endpoint', async (t) => {
  const { base } = await serve(t);
  const res = await get(`${base}/__cdphone/ping`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/json');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(await res.text(), '{"ok":true}');
});

test('a request for another host name → 403, so that no web site can read the files', async (t) => {
  const { server } = await serve(t, { 'index.html': 'home', '.env': 'SECRET' });
  const { port } = server;
  // The phone can reach this server on another port.
  for (const host of ['localhost', 'LocalHost:80', `127.0.0.1:${port}`, 'localhost:9000']) {
    assert.equal((await send(port, '/.env', 'GET', { host })).status, 200, host);
  }
  for (const host of [
    `attacker.example:${port}`, 'attacker.example', `localhost.attacker.example:${port}`, '127.0.0.1.attacker.example',
    'attacker.example:localhost', 'localhost@attacker.example', '127.0.0.2', `[::1]:${port}`,
  ]) {
    for (const path of ['/.env', '/', '/missing', '/__cdphone/ping']) {
      const { status, body } = await send(port, path, 'GET', { host });
      assert.equal(status, 403, `${path} for ${host}`);
      assert.doesNotMatch(body, /SECRET|home/);
    }
  }

  // Node itself would fill in an empty name, or one left out, which the first version of HTTP allows.
  for (const start of ['GET /.env HTTP/1.1\r\nhost:\r\nconnection: close', 'GET /.env HTTP/1.0']) {
    const socket = connect({ host: '127.0.0.1', port });
    cleanUp(t, () => socket.destroy());
    socket.end(`${start}\r\n\r\n`);
    assert.match(await withTimeout(text(socket), timeoutMs, start), /^HTTP\/1\.1 403 /, start);
  }
});

test('a page of another site cannot load the files, and one on another port of localhost can', async (t) => {
  const { server, base } = await serve(t, { 'app.js': 'window.secret = 42;', 'dir/index.html': '' });
  for (const [method, path, status] of [
    ['GET', '/app.js', 200], ['HEAD', '/app.js', 200], ['GET', '/dir', 302], ['GET', '/missing', 404],
    ['GET', '/favicon.ico', 204], ['POST', '/app.js', 405], ['GET', '/__cdphone/ping', 200],
  ] as const) {
    const answer = await send(server.port, path, method);
    assert.deepEqual([answer.status, answer.headers['cross-origin-resource-policy']], [status, 'same-site'], path);
  }

  const opened = await openPage(t);
  if (!opened) return;
  const site = await servePages(t, { '/': '<title>site</title>' });
  const load = `new Promise((done) => {
    const script = document.createElement('script');
    script.onload = () => done(window.secret);
    script.onerror = () => done('blocked');
    script.src = '${base}/app.js';
    document.head.append(script);
  })`;
  for (const [address, outcome] of [[site, 'blocked'], [site.replace('127.0.0.1', 'localhost'), 42]] as const) {
    await opened.page.navigate(`${address}/`, { timeoutMs });
    assert.equal(await opened.valueOf(load), outcome, address);
  }
});

test('path traversal is refused', async (t) => {
  const { server, root } = await serve(t, {
    'index.html': 'home',
    '..name.txt': 'inside',
    '../secret': 'SECRET',
    '../site-private/secret': 'SECRET',
  });
  const paths = [
    '/../secret', '/..%2fsecret', '/%2e%2e/secret', '/%2e%2e%2fsecret', '/..%5csecret', '/a/../../secret',
    '/..%2f..%2fsecret', `/..%2f..%2f${basename(dirname(root))}%2fsecret`,
    '/../site-private/secret', '/..%2fsite-private%2fsecret',
    `/${encodeURIComponent(join(root, '..', 'secret'))}`, `//${join(root, '..', 'secret').replaceAll('\\', '/')}`,
  ];
  for (const path of paths) {
    const { status, body } = await send(server.port, path);
    assert.ok(status === 403 || status === 404, `${path} answered ${status}`);
    assert.doesNotMatch(body, /SECRET/, path);
  }
  // The answer does not tell which files exist out there.
  assert.equal((await send(server.port, '/..%2fsecret')).status, 403);
  assert.equal((await send(server.port, '/..%2fmissing')).status, 403);
  assert.equal((await send(server.port, '/..name.txt')).body, 'inside');
});

test('a directory that nobody has named keeps what is hidden in it, except the file that is opened', async (t) => {
  const { root, server: named } = await serve(t, {
    'index.html': 'home',
    'file.name.txt': 'plain',
    '.env': 'SECRET',
    '.git/config': 'SECRET',
    'a/.cache/index.html': 'SECRET',
    '.draft.html': 'draft',
    '.store/lib/lib.js': 'lib',
  });
  // As some package managers do it.
  symlinkSync(join(root, '.store', 'lib'), join(root, 'lib'), 'junction');
  const server = await startStaticServer({ root, port: 0, isImplicit: true });
  cleanUp(t, () => server.close());

  const secrets = [
    '/.env', '/%2eenv', '/a/../.env', '/a/..%5c.env', '/.git/config', '/.git', '/a/.cache/', '/a/.cache', '/.missing',
    ...(process.platform === 'win32' ? ['/.env::$DATA'] : []),
  ];
  for (const path of [...secrets, '/.draft.html']) {
    const { status, body } = await send(server.port, path);
    assert.equal(status, 403, path);
    assert.doesNotMatch(body, /SECRET|draft/, path);
  }
  for (const [path, content] of [
    ['/', 'home'], ['/a/../index.html', 'home'], ['/file.name.txt', 'plain'], ['/lib/lib.js', 'lib'],
  ] as const) {
    assert.equal((await send(server.port, path)).body, content, path);
  }

  const url = server.urlFor(join(root, '.draft.html'));
  assert.equal(await (await get(url)).text(), 'draft');
  // What this page needs is beside it, and would be refused.
  assert.throws(() => server.urlFor(join(root, 'a', '.cache', 'index.html')), (e) => {
    assert.deepEqual((e as ToolError).details, { served: root });
    return failsWith('bad_usage', /hidden/)(e);
  });
  assert.equal((await send(server.port, '/.env')).status, 403);
  // Whoever names a directory gets all of it.
  assert.equal((await send(named.port, '/.env')).body, 'SECRET');
});

test('a name with a tilde is only refused when it is the short one that Windows gives to a hidden name', async (t) => {
  const { root } = await serve(t, {
    'chunk~1.js': 'chunk',
    'backup~2/page.html': 'page',
    'backup~2/.env': 'SECRET',
    '.env': 'SECRET',
    '.git/config': 'SECRET',
    '.git/objects/pack': 'SECRET',
    'node_modules/.pnpm/foo@1.0.0/node_modules/foo/dist/main.js': 'main',
    'node_modules/.pnpm/foo@1.0.0/node_modules/foo/dist/chunk~1.js': 'linked chunk',
    'a/.cache/index.html': 'SECRET',
  });
  // The way in which pnpm lays out the packages.
  symlinkSync(join(root, 'node_modules/.pnpm/foo@1.0.0/node_modules/foo'), join(root, 'node_modules/foo'), 'junction');
  const server = await startStaticServer({ root, port: 0, isImplicit: true });
  cleanUp(t, () => server.close());
  for (const [path, status, body] of [
    ['/chunk~1.js', 200, 'chunk'], ['/backup~2/page.html', 200, 'page'], ['/missing~1.js', 404, '404 Not Found'],
    ['/node_modules/foo/dist/main.js', 200, 'main'], ['/node_modules/foo/dist/chunk~1.js', 200, 'linked chunk'],
  ] as const) {
    const answer = await send(server.port, path);
    assert.deepEqual([answer.status, answer.body], [status, body], path);
  }
  assert.equal(server.urlFor(join(root, 'chunk~1.js')), `http://localhost:${server.port}/chunk~1.js`);

  for (const [name, rest] of [
    ['.env', ''], ['backup~2/.env', ''], ['.git', '/config'], ['a/.cache', '/index.html'], ['a/.cache', '/'],
  ] as const) {
    // It stays the same on another system, and on a drive that gives no short names.
    const short = process.platform === 'win32' ? shortName(join(root, name)) : basename(name);
    const path = `/${join(dirname(name), short).replaceAll('\\', '/')}${rest}`;
    const { status, body } = await send(server.port, path);
    assert.deepEqual([status, body], [403, '403 Forbidden'], path);
  }

  // What such a drive cannot show.
  if (process.platform !== 'win32') return;
  const { native } = realpathSync;
  const names: Record<string, string> = { 'GITHUB~1': '.git', 'LINKED~1': '.linked' };
  const longName = (path: string) => path.replace(/[A-Z]+~1/g, (name) => names[name] ?? name);
  t.mock.method(realpathSync, 'native', (path: string) => native(longName(path)));
  assert.equal((await send(server.port, '/GITHUB~1/config')).status, 403);
  assert.equal((await send(server.port, '/chunk~1.js')).status, 200);
  // A hidden name can lead to a name that is not hidden itself, in a hidden directory.
  symlinkSync(join(root, '.git', 'objects'), join(root, '.linked'), 'junction');
  assert.equal((await send(server.port, '/.linked/pack')).status, 403);
  assert.equal((await send(server.port, '/LINKED~1/pack')).status, 403);
});

test('a link is followed inside the directory, and refused when it leads out of it', async (t) => {
  const { server, root } = await serve(t, {
    'v2/page.html': 'v2',
    '../private/secret': 'SECRET',
    '../private/index.html': 'SECRET',
  });
  // A junction: Windows needs no special right to create it.
  symlinkSync(join(root, 'v2'), join(root, 'latest'), 'junction');
  symlinkSync(join(root, '..', 'private'), join(root, 'out'), 'junction');

  assert.equal((await send(server.port, '/latest/page.html')).body, 'v2');
  assert.equal(server.urlFor(join(root, 'latest', 'page.html')), `http://localhost:${server.port}/latest/page.html`);

  for (const path of ['/out/secret', '/out/', '/out']) {
    const { status, body } = await send(server.port, path);
    assert.equal(status, 403, path);
    assert.doesNotMatch(body, /SECRET/, path);
  }
  assert.throws(() => server.urlFor(join(root, 'out', 'secret')), failsWith('bad_usage', /private/));
});

test('a directory served through a link works', async (t) => {
  const { root } = await serve(t, { 'page.html': 'page' });
  const link = join(root, '..', 'link');
  symlinkSync(root, link, 'junction');
  const server = await startStaticServer({ root: link, port: 0 });
  cleanUp(t, () => server.close());
  assert.equal(server.root, link);
  for (const dir of [link, root]) {
    const url = server.urlFor(join(dir, 'page.html'));
    assert.equal(url, `http://localhost:${server.port}/page.html`);
    assert.equal(await (await get(url)).text(), 'page');
    const missing = () => server.urlFor(join(dir, 'missing.html'));
    assert.throws(missing, failsWith('bad_usage', /^File not found: .*missing\.html/));
  }
});

test('a missing file is told from one outside the directory, whichever way the two are named', async (t) => {
  const { root } = await serve(t, { 'page.html': 'page', '../private/secret': 'SECRET' });
  const top = dirname(root);
  const [first, second] = [join(top, 'first'), join(top, 'second')];
  for (const link of [first, second]) symlinkSync(top, link, 'junction');
  symlinkSync(join(top, 'private'), join(root, 'out'), 'junction');
  const server = await startStaticServer({ root: join(first, 'site'), port: 0 });
  cleanUp(t, () => server.close());

  for (const way of [second, first, top]) {
    assert.equal(server.urlFor(join(way, 'site', 'page.html')), `http://localhost:${server.port}/page.html`);
    for (const name of ['missing.html', join('missing', 'page.html')]) {
      const path = join(way, 'site', name);
      assert.throws(() => server.urlFor(path), (e) => failsWith('bad_usage', /^File not found/)(e)
        && (e as ToolError).message.includes(path));
    }
    for (const name of [join('private', 'missing'), join('missing', 'page.html'), join('site', 'out', 'missing')]) {
      assert.throws(() => server.urlFor(join(way, name)), failsWith('bad_usage', /is outside the served directory/));
    }
  }
});

test('a directory and its files can be named with their short names', {
  skip: process.platform !== 'win32' && 'only Windows gives short names',
}, async (t) => {
  const { root } = await serve(t, { 'a long name/page.html': 'page' });
  const long = join(root, 'a long name');
  const short = join(root, shortName(long));
  if (short === long) return t.skip('this disk gives no short names');
  for (const [served, named] of [[short, long], [long, short]] as const) {
    const server = await startStaticServer({ root: served, port: 0 });
    cleanUp(t, () => server.close());
    const url = server.urlFor(join(named, 'page.html'));
    assert.equal(url, `http://localhost:${server.port}/page.html`);
    assert.equal(await (await get(url)).text(), 'page');
    assert.throws(() => server.urlFor(join(named, 'missing.html')), failsWith('bad_usage', /^File not found/));
    assert.throws(() => server.urlFor(join(root, 'missing.html')), failsWith('bad_usage', /outside/));
  }
});

test('a malformed path → 400, and the server goes on', async (t) => {
  const { server } = await serve(t, { 'index.html': 'home' });
  for (const path of ['/%', '/%zz', '/%ff', '/%c3%28', '/a%00.html', '/%00', '/..%2f%00']) {
    const { status, headers } = await send(server.port, path);
    assert.equal(status, 400, path);
    assert.equal(headers['cache-control'], 'no-store');
  }
  assert.equal((await send(server.port, '/')).body, 'home');
});

test('HEAD answers like GET without the content, other methods → 405', async (t) => {
  const { server } = await serve(t, { 'page.html': 'content' });
  for (const path of ['/page.html', '/__cdphone/ping', '/missing']) {
    const full = await send(server.port, path);
    const head = await send(server.port, path, 'HEAD');
    assert.equal(head.status, full.status, path);
    assert.equal(head.body, '');
    for (const name of ['content-type', 'content-length', 'cache-control']) {
      assert.ok(full.headers[name], name);
      assert.equal(head.headers[name], full.headers[name], `${name} of ${path}`);
    }
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
    for (const path of ['/page.html', '/__cdphone/ping']) {
      const { status, headers } = await send(server.port, path, method);
      assert.equal(status, 405, `${method} ${path}`);
      assert.equal(headers.allow, 'GET, HEAD');
    }
  }
});

test('file with spaces and accents round-trips through urlFor', async (t) => {
  const names = [
    "Mes pages/scène d'été.html", '100%/#1 & more?.html', 'a+b=c;d,e.html', '日本語/🎨.html',
  ].map((name) => (process.platform === 'win32' ? name.replace('?', '') : name));
  const { server, root } = await serve(t, Object.fromEntries(names.map((name) => [name, `content of ${name}`])));
  for (const name of names) {
    const url = server.urlFor(join(root, name));
    assert.equal(new URL(url).href, url);
    const res = await get(url);
    assert.equal(res.status, 200, url);
    assert.equal(await res.text(), `content of ${name}`);
  }
  assert.equal(
    server.urlFor(join(root, names[0]!)),
    `http://localhost:${server.port}/Mes%20pages/sc%C3%A8ne%20d'%C3%A9t%C3%A9.html`,
  );
  assert.equal(server.urlFor(root), `http://localhost:${server.port}/`);
});

test('urlFor outside root → bad_usage', async (t) => {
  const { server, root } = await serve(t, { '../other.html': '', '../site-2/page.html': '' });
  const outside = [
    join(root, '..', 'other.html'), join(root, '..', 'site-2', 'page.html'), join(root, '..'),
    join(root, '..', 'missing.html'), ...(process.platform === 'win32' ? ['Z:\\page.html'] : []),
  ];
  for (const path of outside) {
    assert.throws(() => server.urlFor(path), (e) => failsWith('bad_usage', /outside/)(e)
      && (e as ToolError).message.includes(root)
      && /up --serve/.test((e as ToolError).hint) && /parent/.test((e as ToolError).hint));
  }
});

test('urlFor a missing file → bad_usage', async (t) => {
  const { server, root } = await serve(t);
  const path = join(root, 'missing.html');
  assert.throws(() => server.urlFor(path), (e) => failsWith('bad_usage', /^File not found/)(e)
    && (e as ToolError).message.includes(path));
});

test('a root that is not a directory → bad_usage', async (t) => {
  const { root } = await serve(t, { 'page.html': '' });
  for (const path of [join(root, 'missing'), join(root, 'page.html')]) {
    await assert.rejects(startRefused(t, { root: path, port: 0 }), (e) => failsWith('bad_usage')(e)
      && (e as ToolError).message.includes(path) && /--serve/.test((e as ToolError).hint));
  }
});

test('listens on 127.0.0.1 only', async (t) => {
  const { server } = await serve(t);
  assert.equal(await connects('127.0.0.1', server.port), true);
  // A server open to every address would answer on these, as well as on the network.
  for (const host of ['127.0.0.2', '::1']) assert.equal(await connects(host, server.port), false, host);
});

test('busy port → port_in_use', async (t) => {
  const { root } = await serve(t);
  // Windows lets several programs share a port when they listen on different addresses,
  // and "localhost" then leads to any of them.
  const hosts = ['127.0.0.1', '0.0.0.0', undefined, ...(hasIpv6 ? ['::1'] : [])];
  for (const host of hosts) {
    const other = createServer();
    cleanUp(t, () => other.close());
    await new Promise<void>((resolve) => other.listen(0, host, resolve));
    const { port } = other.address() as AddressInfo;
    await assert.rejects(startRefused(t, { root, port }), failsWith('port_in_use', new RegExp(`${port}`)), host);
  }
});

test('a port can be used again as soon as the server is closed', async (t) => {
  const { root, server } = await serve(t, { 'index.html': 'home' });
  await get(`http://localhost:${server.port}/`);
  await server.close();
  const again = await startStaticServer({ root, port: server.port });
  cleanUp(t, () => again.close());
  assert.equal(again.port, server.port);
});

/**
 * Starts a download and leaves it there, so that most of the file is still to be sent.
 * The connection is one that the server keeps after the answer, like those of a browser.
 */
async function startDownload(port: number, path: string): Promise<IncomingMessage> {
  const req = request({ host: '127.0.0.1', port, path, agent: false, headers: { connection: 'keep-alive' } });
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    req.on('response', resolve).on('error', reject).end();
  });
  req.on('error', () => {});
  return res;
}

const heavy = { 'heavy.bin': Buffer.alloc(30_000_000) };

test('close ends the connections that are still open, and can be called twice', async (t) => {
  const { server } = await serve(t, heavy);
  const idle = connect({ host: '127.0.0.1', port: server.port });
  const idleClosed = new Promise((resolve) => idle.on('error', () => {}).on('close', resolve).resume());
  cleanUp(t, () => idle.destroy());
  await new Promise((resolve) => idle.on('connect', resolve));
  const download = await startDownload(server.port, '/heavy.bin');
  cleanUp(t, () => download.destroy());
  await withTimeout(Promise.all([server.close(), server.close()]), 2000, 'close');
  await withTimeout(idleClosed, 2000, 'the idle connection');
  await assert.rejects(text(download));
  assert.equal(await connects('127.0.0.1', server.port), false);
});

test('a client that leaves during a download does not disturb the server', async (t) => {
  const { server } = await serve(t, { ...heavy, 'index.html': 'home' });
  for (let i = 0; i < 5; i++) (await startDownload(server.port, '/heavy.bin')).destroy();
  assert.equal((await send(server.port, '/')).body, 'home');
});

/** Whether this process has the file open. */
function isOpen(file: string): boolean {
  const { ino } = statSync(file, { bigint: true });
  return Array.from({ length: 200 }).some((_, descriptor) => {
    try {
      return fstatSync(descriptor, { bigint: true }).ino === ino;
    } catch {
      return false;
    }
  });
}

test('no file stays open once the answer has ended', async (t) => {
  // Node closes a forgotten file in the end, with a warning.
  const warnings: Error[] = [];
  const note = (warning: Error) => { warnings.push(warning); };
  process.on('warning', note);
  cleanUp(t, () => process.off('warning', note));

  const files = { ...heavy, 'page.html': 'content', 'headers.html': 'content', 'empty.txt': '' };
  const { server, root } = await serve(t, files);
  const download = await startDownload(server.port, '/heavy.bin');
  assert.ok(isOpen(join(root, 'heavy.bin')));
  download.destroy();
  await send(server.port, '/page.html');
  await send(server.port, '/headers.html', 'HEAD');
  await send(server.port, '/empty.txt');

  for (const name of Object.keys(files)) {
    for (const deadline = Date.now() + 2000; isOpen(join(root, name)); await sleep(20)) {
      assert.ok(Date.now() < deadline, `${name} is still open`);
    }
  }
  assert.deepEqual(warnings, []);
});

test('a file that shrinks while it is sent breaks the download instead of blocking it', async (t) => {
  const { server, root } = await serve(t, heavy);
  const download = await startDownload(server.port, '/heavy.bin');
  truncateSync(join(root, 'heavy.bin'), 1000);
  // Sooner than the 5 seconds after which the server drops a connection that does nothing.
  await assert.rejects(withTimeout(text(download), 2000, 'the download'), /aborted/);
});
