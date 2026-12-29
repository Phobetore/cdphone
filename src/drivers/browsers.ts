import type { Adb } from '../adb/adb.js';
import { parseActivity } from '../adb/parse.js';
import { ToolError, toToolError } from '../core/errors.js';
import { shellArgument } from '../core/shell.js';
import { appIn } from './names.js';

interface BrowserApp { package: string; slug: string; name: string }

const named = (pkg: string, name: string): BrowserApp => ({ package: pkg, slug: pkg, name });

/** The browsers of Android that open a DevTools socket, in the order in which one is chosen for a phone. */
const BROWSERS: readonly BrowserApp[] = [
  { package: 'com.android.chrome', slug: 'chrome', name: 'Chrome' },
  { package: 'com.brave.browser', slug: 'brave', name: 'Brave' },
  { package: 'com.sec.android.app.sbrowser', slug: 'samsung', name: 'Samsung Internet' },
  { package: 'com.microsoft.emmx', slug: 'edge', name: 'Edge' },
  named('com.chrome.beta', 'Chrome Beta'),
  named('com.chrome.dev', 'Chrome Dev'),
  named('com.chrome.canary', 'Chrome Canary'),
  named('org.chromium.chrome', 'Chromium'),
  named('com.vivaldi.browser', 'Vivaldi'),
];

export function slugForPackage(pkg: string): string {
  return BROWSERS.find((browser) => browser.package === pkg)?.slug ?? pkg;
}

/** The name of a browser, when it is more precise than what its version says. */
export function nameForSlug(slug: string): string | undefined {
  return BROWSERS.find((browser) => browser.slug === slug)?.name;
}

export function slugForName(name: string): string | undefined {
  return BROWSERS.find((browser) => browser.name === name)?.slug;
}

/** The browser that this part of a target id stands for, even an unknown one, whose slug is its package. */
export function browserFor(slug: string): BrowserApp | undefined {
  const known = BROWSERS.find((browser) => browser.slug === slug);
  return known ?? (/^\w+(?:\.\w+)+$/.test(slug) ? named(slug, slug) : undefined);
}

/**
 * The browser to open on a phone where none is running, with the activity that opens it. It is the one asked for, or
 * else the one that opens the links of the user, or else the first one that is installed and not disabled.
 */
export async function findInstalled(
  adb: Adb,
  serial: string,
  wanted?: BrowserApp,
): Promise<{ browser: BrowserApp; activity: string } | undefined> {
  const isDefault = wanted ? undefined : await resolveActivity(
    adb, serial, '-a android.intent.action.VIEW -d https://example.com',
  );
  const usual = BROWSERS.filter((browser) => browser.package === isDefault?.package);
  for (const browser of wanted ? [wanted] : new Set([...usual, ...BROWSERS])) {
    const activity = await launcherOf(adb, serial, browser.package);
    if (activity) return { browser, activity };
  }
  return undefined;
}

/** Whether Firefox is installed on a phone and not disabled. cdphone only says so: it has another protocol. */
export async function hasFirefox(adb: Adb, serial: string): Promise<boolean> {
  const found = await listPackages(adb, serial, 'org.mozilla');
  return ['firefox', 'firefox_beta', 'fenix'].some((name) => found?.includes(`org.mozilla.${name}`));
}

/** Whether "open" can open a browser on a phone. True when the phone does not tell. */
export async function hasBrowser(adb: Adb, serial: string): Promise<boolean> {
  const found = await listPackages(adb, serial);
  return !found || BROWSERS.some((browser) => found.includes(browser.package));
}

/** The applications that are installed and not disabled, all of them or those whose package has this text. */
async function listPackages(adb: Adb, serial: string, text?: string): Promise<string[] | undefined> {
  try {
    const list = await adb.shell(serial, ['cmd package list packages -e', ...text ? [text] : []].join(' '));
    return [...list.matchAll(/^package:([\w.]+)\r?$/gm)].map(([, pkg]) => pkg!);
  } catch (e) {
    // The oldest versions of Android do not have this command either.
    if (toToolError(e).code === 'internal') return undefined;
    throw e;
  }
}

/** What opens an application, or brings it back to the front, as its icon does. */
export async function launcherOf(adb: Adb, serial: string, pkg: string): Promise<string | undefined> {
  return (await resolveActivity(adb, serial, `-c android.intent.category.LAUNCHER ${pkg}`))?.activity;
}

async function resolveActivity(
  adb: Adb,
  serial: string,
  query: string,
): Promise<{ package: string; activity: string } | undefined> {
  try {
    return parseActivity(await adb.shell(serial, `cmd package resolve-activity --brief ${query}`));
  } catch (e) {
    // The oldest versions of Android do not have this command.
    if (toToolError(e).code === 'internal') return undefined;
    throw e;
  }
}

/** What to say of a target that is not there, on a phone that can be used. "slug" is what follows the serial number. */
export function notOpen(serial: string, slug: string, phone = serial): ToolError {
  const id = slug ? `${serial}:${slug}` : serial;
  const what = slug ? browserFor(slug)?.name ?? appIn(slug) : 'The browser';
  return new ToolError('browser_not_running', `${what} is not open on ${phone}`, {
    target: id,
    hint: !slug || browserFor(slug)
      ? `Run "cdphone open <url> -t ${shellArgument(id)}", which also opens this browser.`
      : 'cdphone cannot open this one: show it on the phone yourself, then run the command again.',
  });
}

/** What to say when no browser can be opened on this phone, or not the one asked for. */
export function noneInstalled(phone: string, wanted?: BrowserApp): ToolError {
  const message = wanted
    ? `${wanted.name} is not installed on ${phone}, or it is disabled`
    : `No browser that cdphone can use is installed and enabled on ${phone}`;
  const names = wanted?.name ?? 'Chrome, Brave, Edge or Samsung Internet';
  return new ToolError('browser_not_running', message, {
    hint: `Install ${names} on the phone, or enable it in the settings of Android. If it is there already, open it by `
      + 'hand. Then run the command again.',
  });
}
