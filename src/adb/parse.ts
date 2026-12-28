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

/**
 * Where each port of the phone leads, such as "tcp:4780" for that port of this computer. Reads "adb reverse --list".
 */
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

/** What to ask "dumpsys activity activities" for. The last two are for the versions of Android that lack the first. */
export const VISIBLE_APPS = 'VisibleActivityProcess|topResumedActivity=|mResumedActivity';

/**
 * The packages of the applications that can be seen, two of them when the screen is split, or undefined when this
 * version of Android does not say. A panel or a dialog box of Android in front of them changes nothing.
 */
export function parseVisibleApps(dumpsysActivities: string): string[] | undefined {
  // The list is empty while the screen is off or locked.
  const [, processes] = /\bVisibleActivityProcess:\[(.*)/.exec(dumpsysActivities) ?? [];
  const resumed = /\b(?:top|m)ResumedActivity[=:] ?ActivityRecord\{\S+ \S+ ([\w.]+)\//g;
  const apps = [
    // The name of a process starts with the package, as in "com.example.app:web".
    ...(processes ?? '').matchAll(/ \d+:([\w.]+)[^/ ]*\//g), ...dumpsysActivities.matchAll(resumed),
  ].map(([, app = '']) => app);
  return processes === undefined && apps.length === 0 ? undefined : [...new Set(apps)];
}

/** Reads the output of "getprop": one "[name]: [value]" per line. */
export function parseProperties(getprop: string): Map<string, string> {
  return new Map([...getprop.matchAll(/^\[(.+?)\]: \[(.*)\]\r?$/gm)].map(([, name = '', value = '']) => [name, value]));
}

/** Where the makers write the name that a phone is sold under. Its model can be as obscure as "23129RAA4G". */
const NAME_PROPERTIES = [
  // Xiaomi, then OPPO, OnePlus and realme, then Huawei and Honor, vivo, Motorola and Sony.
  'ro.product.marketname', 'ro.vendor.oplus.market.name', 'ro.oppo.market.name', 'ro.config.marketing_name',
  'ro.vivo.market.name', 'ro.vendor.product.display', 'ro.semc.product.name',
];

/** The name of a phone, or else its model. */
export function parseDeviceName(properties: Map<string, string>): string | undefined {
  return [...NAME_PROPERTIES, 'ro.product.model'].map((name) => properties.get(name)?.trim()).find(Boolean);
}

/** Reads the answer of "cmd package resolve-activity --brief", where the activity, if there is one, comes last. */
export function parseActivity(output: string): { package: string; activity: string } | undefined {
  const [activity, pkg] = /^([\w.]+)\/[\w.$]+$/.exec(output.trim().split(/\r?\n/).at(-1) ?? '') ?? [];
  return activity && pkg ? { package: pkg, activity } : undefined;
}

/** Protects one argument of a command given to "adb shell". */
export function quoteForDeviceShell(s: string): string {
  return `'${s.replaceAll("'", "'\\''")}'`;
}
