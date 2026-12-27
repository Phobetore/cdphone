import { version } from '../core/version.js';
import { COMMANDS, COMMON, type CommandName, type Option, type Question } from './args.js';
import { definitions, paragraph, TEXT_WIDTH } from './ui/layout.js';
import type { Style } from './ui/style.js';
import { widthOf, wrap } from './ui/text.js';

const TAGLINE = 'Drive the browser of a real Android phone from your terminal.';

const GROUPS: { title: string; names: CommandName[] }[] = [
  { title: 'Page', names: ['open', 'eval', 'shot', 'console', 'touch', 'info'] },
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
    more: 'The page stays open, and the next commands act on it. Before localhost:<port>, http:// can be left out.',
    examples: ['open https://example.com', 'open site/index.html -t local'],
  },
  eval: {
    summary: 'Run JavaScript in the page and show its value',
    more: 'If this value is a promise, the command waits for its result.',
    examples: ['eval "document.title"', 'eval --file measure.js --timeout 2m'],
  },
  shot: {
    summary: 'Save an image of the page, or of the screen',
    more: 'The image is also drawn in the terminal, if it has enough colours.',
    examples: ['shot', 'shot --source screen --out screen.png'],
  },
  console: {
    summary: 'Show what the page logs, and its errors',
    examples: ['console', 'console --follow'],
  },
  touch: {
    summary: 'Tap, hold, swipe or pinch, like a finger',
    more: 'The coordinates and the distances are in CSS pixels. The two fingers of a pinch go from a distance of d0 to '
      + 'one of d1.',
    examples: ['touch tap 120 300', 'touch swipe 200 600 200 100 --ms 250'],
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
    more: 'The commands about the page and the phones start it too, except doctor. Use this one to choose its options.',
    examples: ['up', 'up --serve site --no-android'],
  },
  down: {
    summary: 'Stop it, and give the phones back as they were',
    examples: ['down', 'down --timeout 90s'],
  },
  status: {
    summary: 'Show whether it runs, and what it has found',
    examples: ['status', 'status --json'],
  },
};

type KnownOption = Exclude<Option, 'help' | 'version'>;

const OPTIONS: Record<KnownOption, [form: string, meaning: string]> = {
  target: [
    '-t, --target <id|alias|serial>',
    'The browser to use, as "cdphone devices" names it: local is this computer. Not needed when only one phone is '
      + 'ready.',
  ],
  serve: ['--serve <dir>', 'A directory whose files the browsers can load, from http://localhost:4780/ by default.'],
  foreground: ['--foreground', 'Keep the service in this terminal, until Ctrl+C.'],
  'no-local': ['--no-local', 'Leave out the browser of this computer.'],
  'no-android': ['--no-android', 'Leave out the phones.'],
  wait: ['--wait', 'Also wait until the page says that it is ready, with window.__cdphone.ready.'],
  'wait-for': ['--wait-for <expr>', 'Also wait until this JavaScript expression is true.'],
  file: ['--file <script.js>', 'Read the JavaScript from this file.'],
  'no-await': ['--no-await', 'Do not wait for the result of a promise.'],
  out: ['--out <file.png>', 'Where to save the image. By default, in a new file of the directory cdphone-out.'],
  source: ['--source page|screen', 'What to save: the page, or the whole screen of a phone. The page by default.'],
  'no-preview': ['--no-preview', 'Do not draw the image in the terminal.'],
  since: ['--since <seq>', 'Only show what follows this number, which --json gives as "cursor".'],
  follow: ['--follow', 'Go on with what the page writes next, until Ctrl+C.'],
  ms: ['--ms <n>', 'How long the gesture lasts, in milliseconds.'],
  timeout: ['--timeout <duration>', 'How long to wait at most: 500 for milliseconds, 30s or 2m.'],
  json: ['--json', 'Print one line of JSON, as when the output is not a terminal.'],
};

/** The answer to a request for help, in a terminal. */
export function helpText(question: Question, style: Style): string {
  switch (question.about) {
    case 'version': return version;
    case 'start': return ['', ...introduction(style), '', ...shortList(style), '', ...closing(style), ''].join('\n');
    case 'everything':
      return ['', ...introduction(style), ...longList(style), '', ...closing(style), ''].join('\n');
    case 'command': return ['', ...aboutCommand(question.name, style), ''].join('\n');
  }
}

function introduction(style: Style): string[] {
  const { columns, bold, dim, cyan } = style;
  const examples = [
    ['cdphone open https://example.com', ''],
    ['cdphone shot', ''],
    ['cdphone eval "document.title" -t local', 'on this computer, without a phone'],
  ] as const;
  const width = Math.max(...examples.map(([command]) => command.length));
  return [
    ...title(style),
    '',
    `  ${bold('Try')}`,
    ...examples.map(([command, note]) => {
      const line = `    ${cyan(command)}`;
      if (!note) return line;
      const isWide = 4 + width + 3 + note.length < columns;
      return isWide ? `${line}   ${dim(note)}` : `${line}\n      ${dim(note)}`;
    }),
  ];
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
  const usages = GROUPS.flatMap(({ names }) => names.flatMap((name) => COMMANDS[name].usage));
  // The few that are longer have their explanation below.
  const width = Math.max(...usages.map(widthOf).filter((usage) => usage <= 48));
  const list = GROUPS.flatMap((group) => [
    '',
    `  ${bold(group.title)}`,
    ...group.names.flatMap((name) => {
      const { usage } = COMMANDS[name];
      return definitions(usage.map((line, i) => [line, i === 0 ? GUIDES[name].summary : '']), style, width);
    }),
  ]);
  const options: [string, string][] = [
    ...(['target', ...COMMON] as KnownOption[]).map((option) => OPTIONS[option]),
    ['-h, --help', 'Explain a command, or all of them.'],
    ['--version', 'Print the version of cdphone.'],
  ];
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

function closing({ dim, cyan }: Style): string[] {
  return [`  ${cyan('cdphone <command> --help')} ${dim('tells more about one of them.')}`];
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
    ...definitions(usage.map((line) => [`cdphone ${line}`, '']), style),
    '',
    `  ${bold('Options')}`,
    ...definitions(known.map((option) => OPTIONS[option]), style),
    '',
    `  ${bold('Examples')}`,
    ...examples.map((example) => `    ${cyan(`cdphone ${example}`)}`),
  ];
}
