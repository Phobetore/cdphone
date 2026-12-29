import { inspect } from 'node:util';

export type ErrorCode =
  | 'bad_usage' | 'config_invalid'
  | 'adb_not_found' | 'chrome_not_found' | 'service_not_running' | 'port_in_use'
  | 'no_device' | 'device_unauthorized' | 'device_offline' | 'device_locked'
  | 'device_port_unavailable' | 'browser_not_running' | 'target_not_found' | 'target_ambiguous'
  | 'timeout'
  | 'page_exception' | 'page_crashed' | 'navigation_failed'
  | 'unsupported_on_target' | 'internal';

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  hint: string;
  retryable: boolean;
  details?: unknown;
}

const INSTALL_ADB: { [platform in NodeJS.Platform]?: string } = {
  win32: 'winget install Google.PlatformTools',
  darwin: 'brew install android-platform-tools',
};

const catalogue: Record<ErrorCode, { exitCode: number; hint: string }> = {
  bad_usage: {
    exitCode: 2,
    hint: 'Check the command name, its arguments and its options.',
  },
  config_invalid: {
    exitCode: 2,
    hint: 'Fix cdphone.config.json, or remove it to use the default settings.',
  },

  adb_not_found: {
    exitCode: 3,
    hint: `Install adb with "${INSTALL_ADB[process.platform] ?? 'sudo apt install adb'}", then open a new terminal. `
      + 'If it is already installed, add it to PATH, or set CDPHONE_ADB to its path.',
  },
  chrome_not_found: {
    exitCode: 3,
    hint: 'Install Chrome. Or set CDPHONE_CHROME to the path of a Chromium-based browser, then run "cdphone down" and '
      + '"cdphone up".',
  },
  service_not_running: {
    exitCode: 3,
    hint: 'Start the service with "cdphone up".',
  },
  port_in_use: {
    exitCode: 3,
    hint: 'Stop the program that uses this port, or choose another port in cdphone.config.json.',
  },

  no_device: {
    exitCode: 4,
    hint: 'Connect a phone with a data cable and enable USB debugging.',
  },
  device_unauthorized: {
    exitCode: 4,
    hint: 'Unlock the phone and accept the USB debugging request. If you have accepted it and nothing changes, unplug '
      + 'the phone and plug it back in, or run "adb kill-server".',
  },
  device_offline: {
    exitCode: 4,
    hint: 'Unplug the phone and plug it back in, then run the command again.',
  },
  device_locked: {
    exitCode: 4,
    hint: 'Unlock the phone, then run the command again.',
  },
  device_port_unavailable: {
    exitCode: 4,
    hint: 'Free this port on the phone, or use another one.',
  },
  browser_not_running: {
    exitCode: 4,
    hint: 'Run "cdphone open <url>", which also opens the browser of the phone.',
  },
  target_not_found: {
    exitCode: 4,
    hint: 'List the available targets with "cdphone devices".',
  },
  target_ambiguous: {
    exitCode: 4,
    hint: 'Choose one target with -t. "cdphone devices" lists them.',
  },

  timeout: {
    exitCode: 5,
    hint: 'Allow more time with --timeout, and check that the page still responds. If it is on a phone, check that the '
      + 'screen is on.',
  },

  page_exception: {
    exitCode: 6,
    hint: 'Fix the script error reported by the page. "cdphone console" shows what the page logged.',
  },
  page_crashed: {
    exitCode: 6,
    hint: 'Open the page again with "cdphone open <url>". If it keeps crashing, it may be running out of memory.',
  },
  navigation_failed: {
    exitCode: 6,
    hint: 'Check the address, and that the device can reach it.',
  },

  unsupported_on_target: {
    exitCode: 7,
    hint: 'Run the command on another target. "cdphone devices" lists them.',
  },

  // Outside the 0-7 range so that scripts never mistake a bug in cdphone for a result.
  internal: {
    exitCode: 70,
    hint: 'This is probably a bug in cdphone. Report it at https://github.com/Phobetore/cdphone/issues.',
  },
};

interface ErrorFields { hint?: string; retryable?: boolean; details?: unknown; target?: string }

export class ToolError extends Error {
  override readonly name = 'ToolError';
  readonly code: ErrorCode;
  readonly hint: string;
  readonly retryable: boolean;
  readonly details?: unknown;
  /** The phone or the browser that it is about, by its serial number or its id, when no target could be used. */
  readonly target?: string;

  constructor(code: ErrorCode, message: string, opts: ErrorFields = {}) {
    super(message);
    this.code = code;
    this.hint = opts.hint || catalogue[code].hint;
    this.retryable = opts.retryable ?? false;
    this.details = opts.details;
    this.target = opts.target;
  }

  /** The error that another process has given as this. */
  static from(body: ErrorBody): ToolError {
    return new ToolError(body.code, body.message, body);
  }

  /** The same error, except for what is given. */
  with({ message = this.message, ...changes }: ErrorFields & { message?: string }): ToolError {
    const { code, hint, retryable, details, target, cause } = this;
    const error = new ToolError(code, message, { hint, retryable, details, target, ...changes });
    if (cause !== undefined) error.cause = cause;
    return error;
  }

  toBody(): ErrorBody {
    const body: ErrorBody = {
      code: this.code,
      message: this.message,
      hint: this.hint,
      retryable: this.retryable,
    };
    if (this.details !== undefined) body.details = this.details;
    return body;
  }
}

/** The hint for a result that is too long. */
export const LESS_DATA = 'Return less data at a time, for example one part of an array per call.';

export function exitCodeFor(code: ErrorCode): number {
  return catalogue[code].exitCode;
}

export function hintFor(code: ErrorCode): string {
  return catalogue[code].hint;
}

export function toToolError(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  const wrapped = new ToolError('internal', describe(e));
  wrapped.cause = e;
  return wrapped;
}

/** What has failed, and what to do about it. */
export function explain({ message, hint }: { message: string; hint: string }): string {
  return `${message}. ${hint}`;
}

/** Whether the time was up. */
export function isTimeout(e: unknown): boolean {
  return e instanceof ToolError && e.code === 'timeout';
}

function describe(e: unknown): string {
  if (!(e instanceof Error)) return typeof e === 'string' ? e : inspect(e);
  if (e.message) return e.message;
  // Node reports a refused connection this way, without a message, when the host name has several addresses.
  const attempts = e instanceof AggregateError ? e.errors.map(describe).join('; ') : '';
  return attempts || (e as NodeJS.ErrnoException).code || e.name;
}

// setTimeout fires at once when given a longer delay.
export const MAX_DELAY_MS = 2 ** 31 - 1;

/** Once the signal is aborted, rejects with its reason. */
export async function withTimeout<T>(p: Promise<T>, ms: number, what: string, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let giveUp = () => {};
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new ToolError('timeout', `${what} did not finish within ${ms} ms`)),
      Math.min(ms, MAX_DELAY_MS),
    );
    giveUp = () => reject(signal?.reason);
    signal?.addEventListener('abort', giveUp);
    if (signal?.aborted) giveUp();
  });
  try {
    return await Promise.race([limit, p]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', giveUp);
  }
}

/** For a wait whose end does not matter: whether it is over by then, even with a failure. */
export function settlesWithin(p: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<boolean> {
  return withTimeout(p, ms, '', signal).then(() => true, () => false);
}
