import { existsSync, realpathSync, type Stats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ToolError } from '../core/errors.js';
import { listenOnLocalhost } from '../core/ports.js';

export interface StaticServer { port: number; root: string; urlFor(filePath: string): string; close(): Promise<void> }

const LOCAL_NAME = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;
const PING_PATH = '/__cdphone/ping';
const ICON_PATH = '/favicon.ico';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.ktx2': 'image/ktx2',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
};

const STATUS_OF_ERROR: Record<string, number> = {
  ENOENT: 404, ENOTDIR: 404, ENAMETOOLONG: 404, ELOOP: 404, EACCES: 403, EPERM: 403,
};

class Refusal extends Error {
  constructor(readonly status: number) {
    super(STATUS_CODES[status]);
  }
}

/** Serves the files of a directory to this PC only. Port 0 lets the system choose a free port. */
export async function startStaticServer(opts: { root: string; port: number }): Promise<StaticServer> {
  const root = resolve(opts.root);
  const stats = await stat(root).catch(() => undefined);
  if (!stats?.isDirectory()) {
    throw new ToolError('bad_usage', `There is no directory at ${root}`, {
      hint: 'Give an existing directory to "cdphone up --serve", or correct serve.dir in cdphone.config.json.',
    });
  }

  const server = createServer((req, res) => {
    answer(root, req, res).catch((e: unknown) => fail(res, e));
  });
  const port = await listenOnLocalhost(server, opts.port);
  return {
    port,
    root,
    urlFor: (filePath) => `http://localhost:${port}/${encodePath(servedPath(root, filePath))}`,
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

async function answer(root: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  res.setHeader('cache-control', 'no-store');
  // Any page can otherwise load a script from here, and read what it holds. The pages of localhost are the same site.
  res.setHeader('cross-origin-resource-policy', 'same-site');
  // A web site can make its own name lead to this PC. The browser would then let its pages read the files.
  if (!LOCAL_NAME.test(req.headers.host ?? '')) throw new Refusal(403);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('allow', 'GET, HEAD');
    throw new Refusal(405);
  }

  const [, address = '', query = ''] = /^([^?]*)(.*)$/.exec(req.url ?? '') ?? [];
  if (address === PING_PATH) {
    send(res, 200, 'application/json', '{"ok":true}');
    return;
  }

  let path = join(root, decode(address));
  let found = await locate(root, path);
  if (found.stats.isDirectory()) {
    const name = relative(root, path);
    if (name !== '' && !address.endsWith('/')) {
      res.writeHead(302, { location: `/${encodePath(name)}/${query}` }).end();
      return;
    }
    path = join(path, 'index.html');
    found = await locate(root, path);
  }
  // Windows finds a file even when its address ends with a slash, and the relative links of the page would then fail.
  if (!found.stats.isFile() || path.endsWith(sep)) throw new Refusal(404);
  await sendFile(res, found.file, TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream');
}

function decode(address: string): string {
  let path: string;
  try {
    path = decodeURIComponent(address);
  } catch {
    throw new Refusal(400);
  }
  if (path.includes('\0')) throw new Refusal(400);
  return path;
}

/** Follows the links of a path, and refuses to leave the root. */
async function locate(root: string, path: string): Promise<{ file: string; stats: Stats }> {
  if (!isInside(root, path)) throw new Refusal(403);
  const [realRoot, file] = await Promise.all([realpath(root), realpath(path)]);
  if (!isInside(realRoot, file)) throw new Refusal(403);
  return { file, stats: await stat(file) };
}

async function sendFile(res: ServerResponse, file: string, type: string): Promise<void> {
  const handle = await open(file);
  try {
    const { size } = await handle.stat();
    res.setHeader('content-type', type);
    res.setHeader('content-length', size);
    if (size === 0 || res.req.method === 'HEAD') {
      res.end();
      return;
    }
    const content = handle.createReadStream({ end: size - 1 });
    await pipeline(content, res, { end: false });
    // The file may have become shorter. A client that was promised more would wait for the rest.
    if (content.bytesRead < size) res.destroy();
    else res.end();
  } finally {
    await handle.close();
  }
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body) }).end(body);
}

function fail(res: ServerResponse, e: unknown): void {
  if (res.headersSent || res.destroyed) {
    res.destroy();
    return;
  }
  const code = (e as NodeJS.ErrnoException).code ?? '';
  const status = e instanceof Refusal ? e.status : STATUS_OF_ERROR[code] ?? 500;
  // Browsers ask for this file on their own, and report a 404 in the console of the page.
  if (status === 404 && res.req.url === ICON_PATH) {
    res.writeHead(204).end();
    return;
  }
  const reason = status === 500 && code ? ` (${code})` : '';
  send(res, status, 'text/plain; charset=utf-8', `${status} ${STATUS_CODES[status]}${reason}`);
}

/** The path of a file from the root, even when the two are written differently, for example through a link. */
function servedPath(root: string, filePath: string): string {
  const file = resolve(filePath);
  const realFile = realPathOf(file);
  const realRoot = realPathOf(root);
  if (!isInside(realRoot, realFile)) {
    throw new ToolError('bad_usage', `${realFile} is outside the served directory ${root}`, {
      hint: 'Run "cdphone down", then "cdphone up --serve <dir>" with a parent directory that contains this file.',
    });
  }
  if (!existsSync(file)) {
    throw new ToolError('bad_usage', `File not found: ${file}`, { hint: 'Check the path of this file.' });
  }
  return isInside(root, file) ? relative(root, file) : relative(realRoot, realFile);
}

/**
 * The real path of a file, without links or the short names of Windows, such as RUNNER~1. The part that does not exist
 * stays as it is.
 */
function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathOf(parent), basename(path));
  }
}

function isInside(dir: string, path: string): boolean {
  const way = relative(dir, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

function encodePath(path: string): string {
  return path.split(sep).map(encodeURIComponent).join('/');
}
