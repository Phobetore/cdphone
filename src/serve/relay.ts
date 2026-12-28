import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { listenOnLocalhost } from '../core/ports.js';

export interface Relay { readonly port: number; close(): Promise<void> }

/** In the order that a browser of this computer follows. */
const LOCALHOST = [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }];

/**
 * A port of this computer that leads to the one given, whichever address of localhost the server behind it uses. Many
 * development servers only listen on ::1, which adb for Windows never tries.
 */
export async function startRelay(target: number): Promise<Relay> {
  // Without noDelay, a small message can wait until the one before it is acknowledged.
  const options = { allowHalfOpen: true, noDelay: true };
  const clients = new Set<Socket>();
  const server = createServer(options, async (client) => {
    clients.add(client);
    client.on('error', () => {}).on('close', () => clients.delete(client));
    const upstream = connect({
      ...options,
      host: 'localhost',
      port: target,
      autoSelectFamily: true,
      lookup: (_host, _options, done) => done(null, LOCALHOST),
    });
    try {
      // When the first address fails, Node loses the end of what was sent before the second one has answered.
      await once(upstream, 'connect');
      // Fails when one side breaks the connection. The other one is then disconnected too.
      await pipeline(client, upstream, client);
    } catch {
      client.destroy();
    }
  });
  const port = await listenOnLocalhost(server, 0);
  return {
    port,
    close: async () => {
      const closed = new Promise<void>((done) => { server.close(() => done()); });
      for (const client of clients) client.destroy();
      await closed;
    },
  };
}
