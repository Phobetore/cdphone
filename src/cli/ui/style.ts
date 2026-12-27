import type { WriteStream } from 'node:tty';

/** What a terminal can show. */
export interface Look {
  /** Without the last one: some terminals go to the next line as soon as it is taken. */
  columns: number;
  rows: number;
  hasColors: boolean;
  /** Whether it has every colour, which an image needs. */
  hasImages: boolean;
  /** Whether its font has more than the characters of the first PCs. */
  hasUnicode: boolean;
}

// Those of the theme that the user has chosen: a colour of our own could be unreadable on the background.
const COLOURS = {
  bold: [1, 22], dim: [2, 22], red: [31, 39], green: [32, 39], yellow: [33, 39], magenta: [35, 39], cyan: [36, 39],
} as const;

const SIGNS = {
  ok: '\u2713', fail: '\u2717', none: '\u2013', warn: '!', arrow: '\u2192', on: '\u25cf', off: '\u25cb', cut: '\u2026',
  line: '\u2500', side: '\u2502', fork: '\u251c', last: '\u2514',
  corners: ['\u256d', '\u256e', '\u2570', '\u256f'],
  frames: ['\u280b', '\u2819', '\u2839', '\u2838', '\u283c', '\u2834', '\u2826', '\u2827', '\u2807', '\u280f'],
};

const SAFE_SIGNS: typeof SIGNS = {
  ok: '\u221a', fail: '\u00d7', none: '-', warn: '!', arrow: '->', on: '*', off: 'o', cut: '...',
  line: '-', side: '|', fork: '+', last: '+',
  corners: ['+', '+', '+', '+'],
  frames: ['|', '/', '-', '\\'],
};

export type Paint = (text: string) => string;
export type Style = Look & Record<keyof typeof COLOURS, Paint> & { signs: typeof SIGNS };

export function createStyle(look: Look): Style {
  const paints = Object.entries(COLOURS).map(([name, [start, end]]) => {
    const paint: Paint = (text) => (look.hasColors && text ? `\u001b[${start}m${text}\u001b[${end}m` : text);
    return [name, paint];
  });
  return {
    ...look,
    ...Object.fromEntries(paints) as Record<keyof typeof COLOURS, Paint>,
    signs: look.hasUnicode ? SIGNS : SAFE_SIGNS,
  };
}

export function lookOf(
  stream: WriteStream,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Look {
  return {
    // Some pseudo-terminals have no size.
    columns: Math.max(20, (stream.columns || 80) - 1),
    rows: stream.rows || 24,
    // This follows NO_COLOR, FORCE_COLOR and TERM.
    hasColors: stream.hasColors(),
    hasImages: stream.hasColors(2 ** 24),
    hasUnicode: hasUnicode(env, platform),
  };
}

function hasUnicode(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  const { TERM: term } = env;
  if (platform === 'win32') {
    // The old console sets none of these, and its fonts lack most of our signs.
    const isRecent = env.WT_SESSION || env.TERM_PROGRAM || env.ConEmuANSI || env.TERMINAL_EMULATOR;
    return Boolean(isRecent || (term && !['cygwin', 'dumb'].includes(term)));
  }
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
  return term !== 'linux' && (!locale || /utf-?8/i.test(locale));
}
