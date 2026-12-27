export interface AdbDevice { serial: string; state: string; model?: string }

// Looking for a known state leaves out the messages adb prints around the list. It also allows for a space in a
// serial number: a phone found over Wi-Fi can be named "adb-R5CT1234 (2)._adb-tls-connect._tcp".
// The semicolon is for "no permissions; see [...]", which adb prints on Linux when it cannot tell the reason.
const DEVICE_ROW = new RegExp(
  '^(\\S.*?)[ \\t]+(device|unauthorized|offline|authorizing|connecting|no permissions'
  + '|recovery|rescue|sideload|bootloader|host|detached|unknown)(?=[\\s;]|$)(.*)$',
  'gm',
);

/** Reads the output of "adb devices", with or without -l. */
export function parseDevices(out: string): AdbDevice[] {
  return [...out.matchAll(DEVICE_ROW)].map(([, serial = '', state = '', details = '']) => {
    const device: AdbDevice = { serial, state };
    const model = / model:(\S+)/.exec(details)?.[1];
    if (model) device.model = model;
    return device;
  });
}

// The columns are: Num RefCount Protocol Flags Type St Inode Path. These values of Flags and St are those of a socket
// that accepts connections. Each connection has a row with the same name, which can outlive the browser.
const DEVTOOLS_ROW = /^\S+ \S+ \S+ 00010000 \S+ 01 +(\d+) @(\S*_devtools_remote(?:_\d+)?)$/gm;

/**
 * The inode of each DevTools socket open on the phone, by name without the "@", read from /proc/net/unix. A socket
 * closed, then opened again by any browser, has another one.
 */
export function parseDevtoolsInodes(procNetUnix: string): Map<string, string> {
  return new Map([...procNetUnix.matchAll(DEVTOOLS_ROW)].map(([, inode = '', name = '']) => [name, inode]));
}

/** Where each port of the phone leads, such as "tcp:4780" for that port of this PC. Reads "adb reverse --list". */
export function parseReverses(list: string): Map<number, string> {
  // The first word stands for the connection, and depends on the version of Android.
  return new Map([...list.matchAll(/ tcp:(\d+) (\S+)\r?$/gm)].map(([, port, to = '']) => [Number(port), to]));
}

// The vendor can be "Samsung Electronics Co., Ltd." and the renderer of ANGLE can hold commas.
const GLES_LINE = /GLES: ([^,]+(?:, Ltd\.\)?)?), (.+), (OpenGL ES .*)/;

export function parseGlesLine(surfaceFlinger: string): { vendor: string; renderer: string; version: string } | null {
  const [, vendor, renderer, version] = GLES_LINE.exec(surfaceFlinger) ?? [];
  return vendor && renderer && version ? { vendor, renderer, version: version.trimEnd() } : null;
}

// The last name also stands for isKeyguardShowing. Which of them are printed depends on the version of Android.
const LOCK_MARKER = /(?:mDreamingLockscreen|mShowingLockscreen|KeyguardShowing)=(true|false)/g;

/** Whether the lock screen is showing, or null if this version of Android does not say. */
export function parseKeyguard(dumpsysWindow: string): boolean | null {
  const values = [...dumpsysWindow.matchAll(LOCK_MARKER)].map(([, value]) => value);
  return values.length === 0 ? null : values.includes('true');
}

/** Whether the screen is on, or null if this version of Android does not say. */
export function parseAwake(dumpsysWindow: string): boolean | null {
  const [, value] = /\bmAwake=(true|false)/.exec(dumpsysWindow) ?? [];
  return value === undefined ? null : value === 'true';
}

/** Reads the output of "getprop": one "[name]: [value]" per line. */
export function parseProperties(getprop: string): Map<string, string> {
  return new Map([...getprop.matchAll(/^\[(.+?)\]: \[(.*)\]\r?$/gm)].map(([, name = '', value = '']) => [name, value]));
}

/** Protects one argument of a command given to "adb shell". */
export function quoteForDeviceShell(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}

const SLUGS = new Map([
  ['com.android.chrome', 'chrome'],
  ['com.brave.browser', 'brave'],
  ['com.sec.android.app.sbrowser', 'samsung'],
  ['com.microsoft.emmx', 'edge'],
]);

export function slugForPackage(pkg: string): string {
  return SLUGS.get(pkg) ?? pkg;
}
