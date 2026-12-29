/** What a shell leaves as it is, on every system. */
const PLAIN = /^[\w./:=-]+$/;

/** An argument as it has to be typed in a shell. The serial number of a phone over Wi-Fi can hold spaces. */
export function shellArgument(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (PLAIN.test(arg)) return arg;
  return platform === 'win32' ? quoteForWindows(arg) : quoteForPosix(arg);
}

/** Also protects one argument of a command given to "adb shell". */
export function quoteForPosix(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** The Command Prompt only knows double quotes, between which PowerShell replaces what starts with a dollar sign. */
function quoteForWindows(arg: string): string {
  if (/["$`]/.test(arg)) return `'${arg.replaceAll("'", "''")}'`;
  return `"${arg.replace(/\\+$/, '$&$&')}"`;
}
