let segmenter: Intl.Segmenter | undefined;

/** What looks like one character can be made of several. */
export function charactersOf(text: string): Intl.Segments {
  // The first one takes a while to create, and few texts need it.
  segmenter ??= new Intl.Segmenter();
  return segmenter.segment(text);
}

/** How many characters a text has for the one who reads it, such as one for an emoji. */
export function lengthOf(text: string): number {
  if (/^[\n -~]*$/.test(text)) return text.length;
  let length = 0;
  for (const _ of charactersOf(text)) length++;
  return length;
}

/** What comes before the "@" in an address. A quote ends the address, unless it is an apostrophe in a password. */
const LOGIN = /(?<=:\/\/)(?:[^\s/?#"'<>\\]|'(?=\w))*@/g;
/** The same when the text ends before the "@". */
const CUT_LOGIN = /(?<=:\/\/)(?:[^\s/?#"'<>\\]|'(?=\w))*$/;
/** What an address can start with, for a browser to understand it. */
const KNOWN_START = /^(?:https?|data|about|blob|file):/i;
/** What comes before a name and a password, or before the path of a file on Windows. */
const START = /^(?:[a-z][a-z\d+.-]*:\/\/|[a-z]:[\\/])/i;
/**
 * An address such as "http://name:12#34@example.com". A browser takes the name for a site and "12" for its port, but
 * few sites have a name without any dot.
 */
const LIKE_LOGIN = /^https?:[\\/]*(?!localhost:)[^.:[\\/?#]+:\d*[\\/?#].*@/is;
const EXCERPT_LENGTH = 200;

/** What to say of an address whose beginning is left out. Nothing tells whether it holds a password, or only a port. */
export const ENCODE_LOGIN = 'What comes before the "@" is left out here, as it can hold a password. If so, its special '
  + 'characters must be encoded, such as %23 for #.';

/**
 * A text without the names and the passwords of its addresses, such as "https://name:password@example.com". With
 * "isCut", it goes on after its end, where the "@" can be.
 */
export function withoutLogins(text: string, { isCut = false } = {}): string {
  const rest = text.replace(LOGIN, '');
  return isCut ? rest.replace(CUT_LOGIN, '') : rest;
}

/** The beginning of a text, for a message. Its logins are left out first: nothing would tell one that is cut. */
export function excerptOf(text: string, length = EXCERPT_LENGTH): string {
  const rest = withoutLogins(text);
  return rest.length > length ? `${rest.slice(0, length)}...` : rest;
}

/** Whether what somebody has typed can hold a password. An "@" is not enough: many paths have one. */
export function canHoldPassword(text: string): boolean {
  const rest = text.replace(START, '');
  const colon = rest.indexOf(':');
  return colon >= 0 && colon < rest.lastIndexOf('@');
}

/**
 * An address that somebody has typed, for a message. When it makes no sense, or "isWrong", its password can hold any
 * character, such as a "#" that is not encoded. So all that comes before the last "@" is left out. "start" is what
 * comes before it on the command line, where a space can cut a password.
 */
export function addressForMessage(address: string, { isWrong = false, start = '' } = {}): string {
  if (!address.includes('@')) return excerptOf(address);
  const isKnown = KNOWN_START.test(address) && URL.canParse(address);
  if ((isWrong || !isKnown || LIKE_LOGIN.test(address)) && canHoldPassword(start + address)) {
    return excerptOf(`...${address.slice(address.lastIndexOf('@'))}`);
  }
  if (!isKnown) return excerptOf(address);
  const url = new URL(address);
  // A browser also understands "http:name:password@example.com".
  return excerptOf(url.username || url.password ? Object.assign(url, { username: '', password: '' }).href : address);
}
