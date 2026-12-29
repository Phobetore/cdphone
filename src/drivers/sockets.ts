import type { Adb } from '../adb/adb.js';
import { getVersion, type CdpVersion } from '../cdp/http.js';
import { nameForSlug, slugForPackage } from './browsers.js';
import { appIn, isWebView } from './names.js';
import type { Capabilities, TargetDescriptor } from './types.js';

const CAPABILITIES: Capabilities = {
  cdp: true, eval: true, screenshot: ['page', 'screen'], touch: 'real',
};
/** A browser that Android has frozen never answers, and its name is not worth more. */
const NAME_LIMIT_MS = 2000;

/** Whether this DevTools socket is that of a page inside an application, and not of a browser. */
export function isWebViewSocket(name: string): boolean {
  return name.startsWith('webview_devtools_remote');
}

/** The process that has opened a DevTools socket, when the name of the socket tells it. */
export function pidOf(socket: string): string | undefined {
  return /_(\d+)$/.exec(socket)?.[1];
}

/** Describes what answers on a DevTools socket of a phone, to which "base" leads. */
export async function identify(
  adb: Adb,
  serial: string,
  socket: string,
  base: string,
  timeoutMs: number,
): Promise<TargetDescriptor> {
  const version = await getVersion(base, timeoutMs);
  return describe(serial, socket, version, await packageOf(adb, serial, socket, version));
}

/**
 * What to call it in a sentence, for whoever does not know the phone yet. The port that leads there is closed at the
 * end, which has to be waited for even once the name is of no use. Never rejects.
 */
export async function nameBehind(
  adb: Adb,
  serial: string,
  socket: string,
  timeoutMs = NAME_LIMIT_MS,
): Promise<string> {
  try {
    const port = await adb.forward(serial, 0, socket);
    try {
      const base = `http://127.0.0.1:${port}`;
      const { id, browser } = await identify(adb, serial, socket, base, Math.min(NAME_LIMIT_MS, timeoutMs));
      return isWebView(id) ? `WebView of ${appIn(browser.slug)}` : browser.name;
    } finally {
      await adb.removeForward(serial, port);
    }
  } catch {
    return `a ${isWebViewSocket(socket) ? 'WebView' : 'browser'} that does not answer`;
  }
}

async function packageOf(
  adb: Adb,
  serial: string,
  socket: string,
  version: CdpVersion,
): Promise<string | undefined> {
  const pid = pidOf(socket);
  const name = version['Android-Package']
    ?? (pid && await adb.shell(serial, `cat /proc/${pid}/cmdline`))
    ?? (socket === 'chrome_devtools_remote' ? 'com.android.chrome' : '');
  // Leaves out the name of a process, as in "com.example.app:web", and whatever a shell could take for a command.
  return /^[\w.]+/.exec(name)?.[0];
}

function describe(serial: string, socket: string, { Browser }: CdpVersion, app: string | undefined): TargetDescriptor {
  const isInApp = isWebViewSocket(socket);
  const prefix = socket.replace(/_devtools_remote.*$/, '');
  const slug = isInApp ? `webview:${app ?? prefix}` : slugForPackage(app ?? prefix);
  const [product = '', version = ''] = Browser.split('/');
  const name = isInApp ? 'WebView' : nameForSlug(slug) ?? product;
  return {
    id: `${serial}:${slug}`,
    driver: 'android',
    serial,
    browser: { slug, name, version, ...(app !== undefined && { package: app }) },
    capabilities: CAPABILITIES,
  };
}
