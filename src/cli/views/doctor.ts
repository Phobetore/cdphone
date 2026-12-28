import { BROWSER_HERE, type CheckResult } from '../../doctor/checks.js';
import { advice, paragraph, suggestion } from '../ui/layout.js';
import type { Style } from '../ui/style.js';
import { onOneLine, screenWords, widthOf } from '../ui/text.js';

/** What a check has made sure of when it succeeds, what it is about otherwise, and what it does meanwhile. */
type Names = readonly [success: string, subject: string, activity: string];

const CHECKS: Record<string, Names> = {
  node: ['Node.js is recent enough', 'Version of Node.js', 'Checking the version of Node.js'],
  adb: ['adb is installed', 'adb', 'Looking for adb'],
  devices: ['A phone is connected', 'Phone connection', 'Looking for phones'],
  authorization: ['The phone trusts this computer', 'Phone authorization', 'Checking the authorization of the phone'],
  screen: ['The phone is unlocked', 'Phone screen', 'Checking whether the phone is locked'],
  browsers: ['A browser is open on the phone', 'Browser of the phone', 'Looking for a browser on the phone'],
  service: ['The service is running', 'Service', 'Asking the service'],
  ports: ['Each browser has its port', 'Ports of the browsers', 'Checking the ports of the browsers'],
  page_eval: ['JavaScript runs in the page', 'JavaScript in the page', 'Running JavaScript in the page'],
  serve_reachable: ['The served files can be loaded', 'Served files', 'Loading a served file'],
};
const NAME_WIDTH = Math.max(...Object.values(CHECKS).flatMap(([success, subject]) => [success, subject]).map(widthOf));

/** The least room for a detail beside the name of its check. */
const DETAIL_WIDTH = 40;

const namesOf = (id: string): Names => CHECKS[id] ?? [id, id, `Checking ${id}`];

/** What to say while a check is running, when nothing is known yet. */
export const activityOf = (id: string) => namesOf(id)[2];

export function checkLines(result: CheckResult, style: Style): string[] {
  const { id, ok, skipped, hint } = result;
  const { columns, green, red, dim, signs } = style;
  const sign = ok ? green(signs.ok) : skipped ? dim(signs.none) : red(signs.fail);
  const [success, subject] = namesOf(id);
  const name = ok ? success : skipped ? dim(subject) : subject;
  // The same for every check: they are printed one by one, and still have to line up.
  const beside = 2 + NAME_WIDTH + 3;
  const isBeside = columns - beside >= DETAIL_WIDTH;
  const start = isBeside ? beside : 4;

  // What is as expected matters less.
  const paint = ok || skipped ? dim : (line: string) => line;
  const [first = '', ...others] = paragraph(screenWords(detailOf(result)), columns, start);
  const title = `${sign} ${name}`;
  return [
    ...(isBeside ? [title + ' '.repeat(start - widthOf(title)) + paint(first.trimStart())] : [title, paint(first)]),
    ...others.map(paint),
    ...(hint ? advice(screenWords(withCommand(onOneLine(hint))), style, start) : []),
  ];
}

/** A whole command is easier to copy than an option to add to the last one. */
function withCommand(hint: string): string {
  return hint.replace(/, use --target (\S+)\.$/, ': "cdphone doctor -t $1".');
}

function detailOf({ id, ok, skipped, detail }: CheckResult): string {
  const text = onOneLine(detail);
  // The checks that this one needs come before it.
  const shown = text.replace(/ because of the problem with "\w+"/, ' because of the problem above');
  // This one is about the browser of this computer.
  const isElsewhere = skipped && detail.startsWith('Not needed');
  if (id !== 'browsers' || isElsewhere || !(ok || skipped)) return shown;
  // The names of the sockets of Android, and the browser that a phone does not use, only help with a problem here.
  return shown.split(BROWSER_HERE)[0]!.replace(/: [^;]*_devtools_remote[^;]*/g, '');
}

/** The end of "doctor": how many problems there are, or what to do now. */
export function verdictLines(checks: CheckResult[], target: string | undefined, style: Style): string[] {
  const { columns, green, red } = style;
  const count = checks.filter(({ ok, skipped }) => !ok && !skipped).length;
  if (count > 0) return ['', red(`${count} ${count === 1 ? 'problem' : 'problems'} to fix`)];
  const command = `cdphone open https://example.com${target === undefined ? '' : ` -t ${onOneLine(target)}`}`;
  const lines = suggestion(command, style);
  // Without the service, or a browser, nothing has run in a page yet.
  const hasRun = !checks.some(({ id, skipped }) => id === 'page_eval' && skipped);
  const conclusion = green(hasRun ? 'Everything works.' : 'Everything is ready.');
  const whole = `${conclusion} ${lines[0]}`;
  return ['', ...(lines.length === 1 && widthOf(whole) <= columns ? [whole] : [conclusion, ...lines])];
}
