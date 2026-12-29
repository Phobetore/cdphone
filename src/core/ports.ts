import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ToolError } from './errors.js';
import { LAST_PORT } from './values.js';

const HOST = '127.0.0.1';
const PROBE_LIMIT_MS = 1000;
const TABLE_LIMIT_MS = 5000;

export function answers(host: string, port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host, port, timeout: PROBE_LIMIT_MS });
    const settle = (answered: boolean) => () => {
      socket.destroy();
      done(answered);
    };
    socket.on('connect', settle(true)).on('error', settle(false)).on('timeout', settle(false));
  });
}

/** The addresses of "localhost" where a program answers on this port. */
export async function answeringHosts(port: number): Promise<string[]> {
  const hosts = [HOST, '::1'];
  const areTaken = await Promise.all(hosts.map((host) => answers(host, port)));
  return hosts.filter((_, i) => areTaken[i]);
}

/**
 * Whether a program already answers to "localhost" on this port. Listening is not enough to know: Windows lets a
 * program listen on 127.0.0.1 while another one has the same port on ::1 or on every address, and a browser may
 * reach either of them.
 */
export async function isTaken(port: number): Promise<boolean> {
  return (await answeringHosts(port)).length > 0;
}

/**
 * The ports among these of this computer to which a program is connected, as the system tells it. None when it does not
 * say.
 */
export async function connectedPorts(ports: number[]): Promise<number[]> {
  const table = await readConnections().catch(() => '');
  const local = parseConnections(table);
  return ports.filter((port) => local.has(port));
}

/** By their full paths: Windows would first look for the program in the current directory, which can be any project. */
async function readConnections(): Promise<string> {
  if (process.platform === 'linux') return readFile('/proc/net/tcp', 'utf8');
  const [program, args] = process.platform === 'win32'
    ? [join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe'), ['-ano', '-p', 'TCP']]
    : ['/usr/sbin/netstat', ['-an', '-p', 'tcp']];
  return (await promisify(execFile)(program, args, { timeout: TABLE_LIMIT_MS, windowsHide: true })).stdout;
}

/** The local port of each connection. Windows translates their states, but only one that is over has no process. */
const CONNECTIONS = {
  linux: /^ *\d+: [0-9A-F]+:([0-9A-F]{4}) [0-9A-F]+:[0-9A-F]{4} 01 /gm,
  win32: /^ *TCP +\S+:(\d+) +\S+:(?!0 )\d+ +.*? (?!0\r?$)\d+\r?$/gm,
  darwin: /^tcp4 +\d+ +\d+ +\S+\.(\d+) +\S+ +ESTABLISHED/gm,
};

export function parseConnections(table: string, platform: NodeJS.Platform = process.platform): Set<number> {
  const row = CONNECTIONS[platform as keyof typeof CONNECTIONS] ?? CONNECTIONS.darwin;
  const base = platform === 'linux' ? 16 : 10;
  return new Set([...table.matchAll(row)].map(([, port = '']) => Number.parseInt(port, base)));
}

/** The first port, from the given one up, where a server can listen on 127.0.0.1 and be the only one on localhost. */
export async function firstFreePort(from: number): Promise<number> {
  for (let port = from; port <= LAST_PORT; port++) {
    if (!await isTaken(port) && await canListen(port)) return port;
  }
  throw new ToolError('port_in_use', `No port is free from ${from} to ${LAST_PORT}`);
}

/** Opens a server to this computer only, and returns its port. Port 0 lets the system choose a free one. */
export async function listenOnLocalhost(server: Server, port: number): Promise<number> {
  if (port !== 0 && await isTaken(port)) throw inUse(port);
  try {
    await new Promise<void>((done, reject) => {
      // Never removed: without a listener, a connection that cannot be accepted later would end the process.
      server.on('error', reject);
      server.listen(port, HOST, done);
    });
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === 'EADDRINUSE') throw inUse(port);
    if (code !== 'EACCES') throw e;
    throw new ToolError('port_in_use', `The system refuses to open port ${port}`, {
      hint: 'This port is reserved by the system or by another program. Choose another one in cdphone.config.json.',
    });
  }
  return (server.address() as AddressInfo).port;
}

function inUse(port: number): ToolError {
  return new ToolError('port_in_use', `Port ${port} is already in use`);
}

/** Windows reserves whole ranges of ports, where nothing answers. */
function canListen(port: number): Promise<boolean> {
  return new Promise((done, reject) => {
    const server = createServer();
    server.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE' || e.code === 'EACCES') done(false);
      else reject(e);
    });
    server.listen(port, HOST, () => server.close(() => done(true)));
  });
}
