import { existsSync, type Stats } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ToolError, toToolError } from '../core/errors.js';
import { isInside, realPathOf } from '../core/files.js';
import { createServer, STATUS_CODES } from '../core/http.js';
import { listenOnLocalhost } from '../core/ports.js';
import { stateDir } from '../core/state.js';

export interface StaticServer {
  port: number;
  root: string;
  isImplicit: boolean;
  urlFor(filePath: string): string;
  close(): Promise<void>;
}

interface StaticOptions {
  root: string;
  /** 0 lets the system choose a free port. */
  port: number;
  /**
   * Whether the directory is only that of a file to open. The user may not think of what else it holds, so what is
   * hidden there, such as .env or .git, is refused.
   */
  isImplicit?: boolean;
}

const LOCAL_NAME = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;
const PING_PATH = '/__cdphone/ping';
const ICON_PATH = '/favicon.ico';
/** A name that starts with a dot. */
const HIDDEN = /^\.(?!\.?$)/;
/** A name that can be the short one that Windows gives to another, as ENV~1 to .env. */
const SHORT = /~\d/;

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

/** Serves the files of a directory to this computer only. */
export async function startStaticServer({ isImplicit = false, ...opts }: StaticOptions): Promise<StaticServer> {
  const root = resolve(opts.root);
  const stats = await stat(root).catch(() => undefined);
  if (!stats?.isDirectory()) {
    throw new ToolError('bad_usage', `There is no directory at ${root}`, {
      hint: 'Give an existing directory to "cdphone up --serve", or correct serve.dir in the cdphone.config.json that '
        + `names this one: that of the project, or yours, in ${stateDir()}.`,
    });
  }

  /** What the user has opened by name, which is no secret. */
  const opened = new Set<string>();
  const isSecret = (path: string) => isImplicit && isHidden(root, path) && !opened.has(path);
  const server = createServer((req, res) => {
    answer(root, isSecret, req, res).catch((e: unknown) => fail(res, e));
  });
  const port = await listenOnLocalhost(server, opts.port).catch((e: unknown) => { throw withoutPort(e); });
  return {
    port,
    root,
    isImplicit,
    urlFor: (filePath) => {
      const path = servedPath(root, filePath);
      // The page would open without the files that are beside it.
      if (isSecret(dirname(path))) throw notServed(`${filePath} is in a hidden part of the served directory`, root);
      opened.add(path);
      return `http://localhost:${port}/${encodePath(path)}`;
    },
    close: () => new Promise((done) => {
      server.close(() => done());
      server.closeAllConnections();
    }),
  };
}

/** What this port is for, and where to change it: whoever opens a file has chosen none. */
function withoutPort(e: unknown): ToolError {
  const error = toToolError(e);
  const { code, message } = error;
  if (code !== 'port_in_use') return error;
  return error.with({
    message: `The files cannot be served: ${message.charAt(0).toLowerCase()}${message.slice(1)}`,
    hint: 'Stop the program that uses this port, or set serve.port to another port in cdphone.config.json: '
      + '{ "serve": { "port": 4781 } }',
  });
}

async function answer(
  root: string,
  isSecret: (path: string) => boolean,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  res.setHeader('cache-control', 'no-store');
  // Any page can otherwise load a script from here, and read what it holds. The pages of localhost are the same site.
  res.setHeader('cross-origin-resource-policy', 'same-site');
  // A web site can make its own name lead to this computer. The browser would then let its pages read the files.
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
  // Only as it is asked for: a link can lead to a hidden directory, as those of some package managers do.
  if (isSecret(relative(root, path))) throw new Refusal(403);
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
  if (!isInside(realRoot, realFile)) throw notServed(`${realFile} is outside the served directory`, root);
  if (!existsSync(file)) {
    throw new ToolError('bad_usage', `File not found: ${file}`, { hint: 'Check the path of this file.' });
  }
  return isInside(root, file) ? relative(root, file) : relative(realRoot, realFile);
}

function notServed(problem: string, root: string): ToolError {
  return new ToolError('bad_usage', `${problem} ${root}`, {
    hint: 'Run "cdphone down", then "cdphone up --serve <dir>" with a parent directory that contains this file.',
    details: { served: root },
  });
}

/** Whether a path, which starts from the served directory, goes through a hidden name, or the short one of it. */
function isHidden(root: string, path: string): boolean {
  const names = path.split(sep);
  if (names.some((name) => HIDDEN.test(name))) return true;
  return process.platform === 'win32' && names.some((name, i) => {
    if (!SHORT.test(name)) return false;
    // The hidden name can itself be a link to a plain name in a hidden directory, so the whole way there counts. The
    // names before this one do not: they can be links into such a directory too.
    const parent = join(root, ...names.slice(0, i));
    const way = relative(realPathOf(parent), realPathOf(join(parent, name)));
    return way.split(sep).some((part) => HIDDEN.test(part));
  });
}

function encodePath(path: string): string {
  return path.split(sep).map(encodeURIComponent).join('/');
}
