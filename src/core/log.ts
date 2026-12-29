import { withoutLogins } from './text.js';

/** The rest of a text is left out: the time that these expressions take grows with the square of its length. */
const LENGTH = 4000;

/**
 * A text for the log, without what comes after the path in its addresses, nor the content of the data: ones. It can
 * hold a password or a token, and people share the log to ask for help.
 */
export function forLog(text: string): string {
  return withoutLogins(text).slice(0, LENGTH)
    .replace(/([a-z][\w+.-]*:\/\/[^\s?#]*)(?:[?#]\S*)?/gi, '$1')
    .replace(/\bdata:[^\s,]*,.*/gi, 'data:...');
}
