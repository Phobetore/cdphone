import type { CheckResult } from '../../doctor/checks.js';
import { advice, paragraph } from '../ui/layout.js';
import type { Style } from '../ui/style.js';
import { onOneLine, widthOf } from '../ui/text.js';

/** What each check has made sure of when it succeeds. */
const CHECKS: Record<string, string> = {
  node: 'Node.js is recent enough',
  adb: 'adb is installed',
  devices: 'A phone is connected',
  authorization: 'The phone trusts this computer',
  screen: 'The phone is unlocked',
  browsers: 'A browser is open on the phone',
  service: 'The service is running',
  ports: 'Each browser has its port',
  page_eval: 'JavaScript runs in the page',
  serve_reachable: 'The served files can be loaded',
};
const NAME_WIDTH = Math.max(...Object.values(CHECKS).map(widthOf));

/** The least room for a detail beside the name of its check. */
const DETAIL_WIDTH = 40;

export const checkName = (id: string) => CHECKS[id] ?? id;

export function checkLines({ id, ok, skipped, detail, hint = '' }: CheckResult, style: Style): string[] {
  const { columns, green, red, dim, signs } = style;
  const sign = ok ? green(signs.ok) : skipped ? dim(signs.none) : red(signs.fail);
  const name = checkName(id);
  // The checks that this one needs come before it.
  const text = onOneLine(detail).replace(/ because of the problem with "\w+"/, ' because of the problem above');
  const longestWord = Math.max(...`${text} ${hint}`.split(/\s+/).map(widthOf));
  const beside = 2 + NAME_WIDTH + 3;
  // A path has more room below.
  const isBeside = columns - beside >= Math.max(DETAIL_WIDTH, longestWord + 3);
  const start = isBeside ? beside : 4;

  // What is as expected matters less.
  const paint = ok || skipped ? dim : (line: string) => line;
  const [first = '', ...others] = paragraph(text, columns, start);
  const title = `${sign} ${skipped ? dim(name) : name}`;
  return [
    ...(isBeside ? [title + ' '.repeat(start - widthOf(title)) + paint(first.trimStart())] : [title, paint(first)]),
    ...others.map(paint),
    ...(hint ? advice(onOneLine(hint), style, start) : []),
  ];
}

/** The end of "doctor": how many problems there are, or what to do now. */
export function verdictLines(checks: CheckResult[], target: string | undefined, style: Style): string[] {
  const { green, red, dim, cyan } = style;
  const count = checks.filter(({ ok, skipped }) => !ok && !skipped).length;
  if (count > 0) return ['', red(`${count} ${count === 1 ? 'problem' : 'problems'} to fix`)];
  const command = `cdphone open https://example.com${target === undefined ? '' : ` -t ${onOneLine(target)}`}`;
  return ['', `${green('Everything works.')} ${dim('Try:')} ${cyan(command)}`];
}
