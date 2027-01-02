import { version } from '../core/version.js';
import { KEY_NAMES } from '../pages/keys.js';
import { COMMANDS, COMMON, withTarget, type CommandName, type Option, type Question } from './args.js';
import { definitions, hasRoomBeside, paragraph, TEXT_WIDTH } from './ui/layout.js';
import type { Style } from './ui/style.js';
import { widthOf, wrap } from './ui/text.js';

const TAGLINE = 'Drive the browser of a real Android phone from your terminal.';

const GROUPS: { title: string; names: CommandName[] }[] = [
  { title: 'Page', names: ['open', 'eval', 'shot', 'console', 'touch', 'type', 'key', 'info'] },
  { title: 'Phones', names: ['devices', 'doctor'] },
  { title: 'Service', names: ['up', 'down', 'status'] },
];

interface Guide {
  summary: string;
  /** What follows the summary in the help of the command. */
  more?: string;
  examples: [string, string];
}

export const GUIDES: Record<CommandName, Guide> = {
  open: {
    summary: 'Open an address, or a file of this computer',
    more: 'The page stays open, and the next commands act on it. On a phone, this also opens the browser if needed. '
      + 'A port stands for the server of this computer that uses it: 5173 opens http://localhost:5173, and :5173/admin '
      + 'one of its pages.',
    examples: ['open 5173', 'open site/index.html -t local'],
  },
  eval: {
    summary: 'Run JavaScript in the page and show its value',
    more: 'If this value is a promise, the command waits for its result.',
    examples: ['eval "document.title"', 'eval --file measure.js --timeout 2m'],
  },
  shot: {
    summary: 'Save an image of the page, or of the screen',
    more: 'The image is also drawn in the terminal, if it has enough colours. It never takes the place of a file that '
      + 'is not a PNG.',
    examples: ['shot', 'shot --source screen --out screen.png'],
  },
  console: {
    summary: 'Show what the page logs, and its errors',
    examples: ['console', 'console --follow'],
  },
  touch: {
    summary: 'Tap, hold, swipe or pinch, like a finger',
    more: 'The coordinates and the distances are in CSS pixels, and not in those of an image of the phone. The two '
      + 'fingers of a pinch go from a distance of d0 to one of d1. An element given by its selector or its words is '
      + 'scrolled into view, and touched once it no longer moves. The command fails if the page did not get a tap or a '
      + 'hold, but only warns of a place that is out of the page.',
    examples: ['touch tap --text "Sign in"', 'touch swipe 200 600 200 100 --ms 250'],
  },
  type: {
    summary: 'Type a text in a field of the page',
    more: 'The text goes where the cursor is, all at once. --into touches the field first, which opens the keyboard of '
      + 'the phone, and puts the text at the end of the field.',
    examples: ['type "me@example.com" --into "#email"', 'type --file notes.txt --clear'],
  },
  key: {
    summary: 'Press a key of the page, or of Android',
    more: `The keys of the page are ${KEY_NAMES.join(', ')} and any character, alone or as in ctrl+a or shift+tab. `
      + 'Those of Android are back, home-screen and recents: one back closes the keyboard if it is open, and '
      + 'otherwise goes back in the browser.',
    examples: ['key enter', 'key back'],
  },
  info: {
    summary: 'Describe the device, the browser and WebGL',
    examples: ['info', 'info -t local'],
  },
  devices: {
    summary: 'List the phones, and what to give to -t',
    more: 'Each browser also has a port, where the scripts made for the DevTools of Chrome can connect.',
    examples: ['devices', 'devices --json'],
  },
  doctor: {
    summary: 'Find what prevents cdphone from working',
    more: 'It changes no setting, and does not start the service.',
    examples: ['doctor', 'doctor -t local'],
  },
  up: {
    summary: 'Start the service in the background',
    more: 'It keeps the connection to the browsers between two commands. The commands about the page and the phones '
      + 'start it too, except doctor. Use this one to choose its options.',
    examples: ['up', 'up --serve site --no-android'],
  },
  down: {
    summary: 'Stop the service, and give the phones back as they were',
    examples: ['down', 'down --timeout 90s'],
  },
  status: {
    summary: 'Show whether the service runs, and what it has found',
    examples: ['status', 'status --json'],
  },
};

type KnownOption = Exclude<Option, 'help' | 'version'>;
type Meaning = [form: string, meaning: string];

const OPTIONS: Record<KnownOption, Meaning> = {
  target: [
    '-t, --target <browser>',
    'The browser to use, as "cdphone devices" names it, or a part of the name of its phone. local is this computer. '
      + 'Not needed with CDPHONE_TARGET, or with a single phone and a single browser ready.',
  ],
  'current-tab': [
    '--current-tab',
    'Use the tab that the browser shows now, even one of yours, and not that of "cdphone open".',
  ],
  dialogs: [
    '--dialogs accept|dismiss',
    'What to answer to the questions of the page: yes with accept, no with dismiss. No by default, except with '
      + '--current-tab on a phone, where they wait for you.',
  ],
  serve: ['--serve <dir>', 'A directory whose files the browsers can load, from http://localhost:4780/ by default.'],
  foreground: ['--foreground', 'Keep the service in this terminal, until Ctrl+C.'],
  'no-local': ['--no-local', 'Leave out the browser of this computer.'],
  'no-android': ['--no-android', 'Leave out the phones.'],
  wait: ['--wait', 'Also wait until the page says that it is ready, with window.__cdphone.ready.'],
  'wait-for': ['--wait-for <expr>', 'Also wait until this JavaScript expression is true.'],
  file: ['--file <script.js>', 'Read the JavaScript from this file.'],
  'no-await': ['--no-await', 'Do not wait for the result of a promise.'],
  background: ['--background', 'Do not bring the page to the front, for one that was left behind another application.'],
  out: ['--out <file.png>', 'Where to save the image. By default, in a new file of the directory cdphone-out.'],
  source: ['--source page|screen', 'What to save: the page, or the whole screen of a phone. The page by default.'],
  'no-preview': ['--no-preview', 'Do not draw the image in the terminal.'],
  since: ['--since <seq>', 'Only show what follows this number, which --json gives as "cursor".'],
  follow: ['--follow', 'Go on with what the page writes next, until Ctrl+C.'],
  ms: ['--ms <n>', 'How long the gesture lasts, in milliseconds.'],
  selector: ['--selector <css>', 'Touch the centre of the first element shown that matches this CSS selector.'],
  text: [
    '--text <words>',
    'Touch the element that shows these whole words, whatever their capitals. If there are several, the only button or '
      + 'link among them.',
  ],
  into: ['--into <css>', 'Touch the field that matches this CSS selector first.'],
  clear: ['--clear', 'Remove what the field holds first. Without any text, only do this.'],
  times: ['--times <n>', 'How many times to press the key.'],
  timeout: ['--timeout <duration>', 'How long to wait at most: 500 for milliseconds, 30s or 2m.'],
  json: ['--json', 'Print one line of JSON, as when the output is not a terminal.'],
};

/** The options that have another meaning in one of the commands. */
const OWN_OPTIONS: { [name in CommandName]?: { [option in KnownOption]?: Meaning } } = {
  // The only command that can do without it whatever is open on the phones.
  doctor: {
    target: [
      OPTIONS.target[0],
      'Only check this browser, as "cdphone devices" names it: local is this computer. By default, all those of the '
        + 'phones.',
    ],
  },
  type: { file: ['--file <path|->', 'Read the text from this file, or from the standard input with -.'] },
};

/** The answer to a request for help, in a terminal. */
export function helpText(question: Question, style: Style): string {
  switch (question.about) {
    case 'version': return version;
    case 'start':
      return ['', ...introduction(style), '', ...shortList(style), '', ...closing(style), ''].join('\n');
    case 'everything':
      return ['', ...introduction(style), ...longList(style), '', ...closing(style), ''].join('\n');
    case 'command': return ['', ...aboutCommand(question.name, style), ''].join('\n');
  }
}

function introduction(style: Style): string[] {
  return [
    ...title(style),
    '',
    `  ${style.bold('Try')}`,
    `    ${style.cyan('cdphone open https://example.com')}`,
    `    ${style.cyan('cdphone shot')}`,
    // The browser of this computer starts on an empty page: only "open" has something to show there.
    ...withNote('    ', 'cdphone open https://example.com -t local', '   ', 'on this computer, without a phone', style),
  ];
}

/** A command, then what to know about it, below when there is no room. */
function withNote(margin: string, command: string, gap: string, note: string, style: Style): string[] {
  const { columns, dim, cyan } = style;
  const line = margin + cyan(command);
  const whole = line + gap + dim(note);
  return widthOf(whole) <= columns ? [whole] : [line, ...paragraph(note, columns, margin.length + 2).map(dim)];
}

/** A phone with a prompt on its screen, next to the name. */
function title({ columns, bold, dim, cyan, green, signs }: Style): string[] {
  const { corners: [topLeft, topRight, bottomLeft, bottomRight], line, side } = signs;
  const edge = line.repeat(5);
  const phone = [
    cyan(topLeft + edge + topRight),
    `${cyan(side)} ${green('>_')}  ${cyan(side)}`,
    `${cyan(side)}     ${cyan(side)}`,
    cyan(bottomLeft + edge + bottomRight),
  ];
  const name = `${bold('cdphone')} ${dim(version)}`;
  const tagline = wrap(TAGLINE, Math.min(TEXT_WIDTH, columns - 12));
  if (tagline.length > 2) return [`  ${name}`, ...paragraph(TAGLINE, columns, 2)];
  return phone.map((part, i) => `  ${part}   ${['', name, ...tagline][i] ?? ''}`.trimEnd());
}

function shortList({ columns, bold }: Style): string[] {
  const width = Math.max(...GROUPS.map((group) => group.title.length));
  return GROUPS.flatMap((group) => {
    const [first = '', ...others] = paragraph(group.names.join('  '), columns, 2 + width + 3);
    return [`  ${bold(group.title.padEnd(width))}   ${first.trimStart()}`, ...others];
  });
}

function longList(style: Style): string[] {
  const { bold } = style;
  const names = GROUPS.flatMap((group) => group.names);
  const usages = names.flatMap((name) => COMMANDS[name].usage);
  // The few that are longer have their explanation below.
  const usageWidth = Math.max(...usages.map(widthOf).filter((usage) => usage <= 48));
  // Otherwise, the list would be too long to be read at once, and each command gives its usage in its own help.
  const hasUsages = hasRoomBeside(usageWidth, style);
  const nameWidth = Math.max(...names.map(widthOf));
  const list = GROUPS.flatMap((group) => [
    '',
    `  ${bold(group.title)}`,
    ...group.names.flatMap((name) => {
      const { summary } = GUIDES[name];
      if (!hasUsages) return definitions([[name, summary]], style, nameWidth);
      return definitions(COMMANDS[name].usage.map((line, i) => [line, i === 0 ? summary : '']), style, usageWidth);
    }),
  ]);
  const [target, meaning] = OPTIONS.target;
  const options: Meaning[] = [
    [target, `${meaning} It goes with doctor and the commands about the page.`],
    ...(COMMON as KnownOption[]).map((option) => OPTIONS[option]),
    ['-h, --help', 'Explain a command, or all of them.'],
    ['--version', 'Print the version of cdphone.'],
  ];
  const width = hasUsages ? usageWidth : Math.max(...options.map(([form]) => widthOf(form)));
  return [
    ...list,
    '',
    `  ${bold('Options')}`,
    ...definitions(options, style, width),
    '',
    `  ${bold('Colours')}`,
    ...definitions([
      ['NO_COLOR=1', 'This environment variable removes them.'],
      ['FORCE_COLOR=3', 'This one asks for all of them, if cdphone finds too few in your terminal.'],
    ], style, width),
  ];
}

function closing(style: Style): string[] {
  return withNote('  ', 'cdphone <command> --help', ' ', 'tells more about one of them.', style);
}

function aboutCommand(name: CommandName, style: Style): string[] {
  const { columns, bold, cyan } = style;
  const { usage, options } = COMMANDS[name];
  const { summary, more, examples } = GUIDES[name];
  const own = options.filter((option) => option !== 'target');
  const known = [...own, ...options.filter((option) => option === 'target'), ...COMMON] as KnownOption[];
  return [
    `  ${bold(`cdphone ${name}`)}`,
    ...paragraph(more ? `${summary}. ${more}` : `${summary}.`, columns, 2),
    '',
    `  ${bold('Usage')}`,
    ...definitions(usage.map((line) => [`cdphone ${withTarget(line)}`, '']), style),
    '',
    `  ${bold('Options')}`,
    ...definitions(known.map((option) => OWN_OPTIONS[name]?.[option] ?? OPTIONS[option]), style),
    '',
    `  ${bold('Examples')}`,
    ...examples.map((example) => `    ${cyan(`cdphone ${example}`)}`),
  ];
}
