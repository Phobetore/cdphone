import type { ToolError } from '../core/errors.js';
import { answeringHosts } from '../core/ports.js';
import { missedByAdb } from '../drivers/reverse-ports.js';

/** The port of the localhost of the device that this address leads to, if any. */
export function localPortOf(address: string): number | undefined {
  if (!URL.canParse(address)) return undefined;
  const { protocol, hostname, port } = new URL(address);
  if (!/^https?:$/.test(protocol) || !/^(?:(?:.+\.)?localhost|127\.0\.0\.1|\[::1\])$/.test(hostname)) return undefined;
  return Number(port || (protocol === 'https:' ? 443 : 80)) || undefined;
}

/** The address for a phone, where the port is only open on 127.0.0.1. */
export function withoutIpv6(url: string): string {
  const address = new URL(url);
  if (address.hostname !== '[::1]') return url;
  address.hostname = 'localhost';
  return address.href;
}

/**
 * The browser only tells that the connection has failed. Through adb, it even looks as if a server had accepted it.
 * "serial" is that of the phone when adb connects to the server itself, because another tool has opened the port.
 * "filesPort" is where cdphone serves its files, once it has a directory to serve.
 */
export async function explainLocal(
  error: ToolError,
  port: number,
  serial: string | undefined,
  filesPort: number,
): Promise<ToolError> {
  const { code, message } = error;
  if (code !== 'navigation_failed') return error;
  const hosts = await answeringHosts(port);
  if (hosts.length === 0) {
    return error.with({
      message: `${message}, as nothing answers on port ${port} of this computer`,
      // The address can come from cdphone itself, before it was stopped.
      hint: port === filesPort
        ? 'cdphone serves its files on this port, but none yet. Open the file by its path, or run "cdphone down", then '
          + '"cdphone up --serve <dir>".'
        : 'Start the server that this page comes from, then run the command again. If it is already running, check '
          + 'the port in the address.',
    });
  }
  const missed = serial === undefined ? undefined : missedByAdb(serial, port, hosts);
  return missed ? error.with({ message: `${message}, as ${missed.reason}`, hint: missed.hint }) : error;
}
