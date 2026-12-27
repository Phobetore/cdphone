import { request, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { text } from 'node:stream/consumers';
import { withTimeout } from '../../src/core/errors.js';
import { firstFreePort } from '../../src/core/ports.js';

const timeoutMs = 10_000;

/** Some systems have no ::1, such as many containers. */
export const hasIpv6 = Object.values(networkInterfaces()).flat().some((known) => known?.address === '::1');

/** A free port. Test files run at the same time, and would find the same one if they all looked from the same place. */
export const freePort = () => firstFreePort(20_000 + Math.floor(Math.random() * 20_000));

/** Sends the path and the headers as they are, where fetch would resolve the dots and choose some of the headers. */
export async function send(
  port: number,
  path: string,
  method = 'GET',
  headers: Record<string, string> = {},
  body?: string,
) {
  const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false });
  const res = await withTimeout(new Promise<IncomingMessage>((resolve, reject) => {
    req.on('response', resolve).on('error', reject).end(body);
  }), timeoutMs, path);
  return { status: res.statusCode, headers: res.headers, body: await withTimeout(text(res), timeoutMs, path) };
}

export const connects = (host: string, port: number) => new Promise<boolean>((resolve) => {
  const socket = connect({ host, port, timeout: 1000 });
  const settle = (connected: boolean) => () => {
    socket.destroy();
    resolve(connected);
  };
  socket.on('connect', settle(true)).on('error', settle(false)).on('timeout', settle(false));
});
