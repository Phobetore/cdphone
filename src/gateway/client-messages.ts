/** What to do with a message that sets the size of the page, when the page is on a real screen. */
export type MetricsPolicy = 'ignore' | 'pass' | 'refuse';

const METRICS_METHOD = 'Emulation.setDeviceMetricsOverride';
/** What only works on a page that is shown. */
const NEEDS_SHOWN = new RegExp('"(?:Page\\.(?:bringToFront|captureScreenshot|startScreencast)'
  + '|Input\\.(?:dispatch(?:Touch|Mouse)Event|emulateTouchFromMouseEvent|synthesize\\w+Gesture))"');
/** What shows a tab without a word to its page, which then says that it is visible wherever the browser is. */
export const SHOWS_TAB = /"Target\.(?:activateTarget|createTarget)"/;
/** The types of the events that begin a gesture. The page is then shown for the next ones. */
const BEGINNINGS = [undefined, 'touchStart', 'mousePressed'];
/** Those that also do, unless a button is pressed: a click of Puppeteer or Playwright starts with a move. */
const HOVERS = ['mouseMoved', 'mouseWheel'];
/** That of the browser, or of a page, which does the same. */
const DOWNLOADS_METHOD = '.setDownloadBehavior';
/** Longer than any of these messages, which would take a while to look for in a long one. */
const SHORT_LENGTH = 10_000;

export interface PageMessage {
  id: number;
  method: string;
  sessionId?: string;
  /** Whether it only moves the mouse over the page, or turns its wheel. */
  isHover: boolean;
}

interface MouseParams { type?: string; button?: string; buttons?: number }

/** This message, if its page has to be shown for it to be of any use. */
export function pageToShow(raw: string): PageMessage | undefined {
  if (raw.length > SHORT_LENGTH || !NEEDS_SHOWN.test(raw)) return undefined;
  try {
    const { id, method, params, sessionId } = JSON.parse(raw) as PageMessage & { params?: MouseParams };
    const { type, button = 'none', buttons = 0 } = params ?? {};
    const isHover = HOVERS.includes(type ?? '') && button === 'none' && buttons === 0;
    const isBeginning = isHover || BEGINNINGS.includes(type);
    return isBeginning && NEEDS_SHOWN.test(`"${method}"`) ? { id, method, sessionId, isHover } : undefined;
  } catch {
    return undefined;
  }
}

export function interceptClientMessage(
  raw: string,
  policy: MetricsPolicy,
): { forward: true } | { forward: false; reply: string; warn: string } {
  // Some messages are too large to be parsed for nothing.
  if (policy === 'pass' || !raw.includes(METRICS_METHOD)) return { forward: true };
  let message: { id?: unknown; method?: unknown; sessionId?: unknown } | null;
  try {
    message = JSON.parse(raw);
  } catch {
    return { forward: true };
  }
  if (message?.method !== METRICS_METHOD || typeof message.id !== 'number') return { forward: true };

  const { id, sessionId } = message;
  const advice = 'Set gateway.metricsOverride to "pass" in cdphone.config.json to change the size of the page.';
  if (policy === 'ignore') {
    return {
      forward: false,
      reply: JSON.stringify({ id, result: {}, sessionId }),
      warn: `${METRICS_METHOD} was ignored: the page keeps the size of the real screen. ${advice}`,
    };
  }
  const error = { code: -32_000, message: `cdphone keeps the size of the real screen. ${advice}` };
  return {
    forward: false,
    reply: JSON.stringify({ id, error, sessionId }),
    warn: `${METRICS_METHOD} was refused: the page keeps the size of the real screen. ${advice}`,
  };
}

/**
 * What to send in place of a message that chooses where the downloads go, if this is one. On a phone, it counts for
 * the whole browser: those of the user would be lost, in a directory that only exists on the computer.
 */
export function withoutDownloadDir(raw: string): object | undefined {
  if (!raw.includes(DOWNLOADS_METHOD)) return undefined;
  try {
    const message = JSON.parse(raw) as { method?: string; params?: { behavior?: string } };
    if (!message.method?.endsWith(DOWNLOADS_METHOD) || message.params?.behavior === 'default') return undefined;
    // The events stay, if the script has asked for them.
    return { ...message, params: { ...message.params, behavior: 'default', downloadPath: undefined } };
  } catch {
    return undefined;
  }
}
