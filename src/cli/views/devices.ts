import { hintFor } from '../../core/errors.js';
import { shellArgument } from '../../core/shell.js';
import { isWebView } from '../../drivers/names.js';
import type { DeviceStatus } from '../../drivers/types.js';
import type { ListedTarget } from '../../service/registry.js';
import { CHOOSE_PHONE } from '../../service/selector.js';
import type { ServiceStatus } from '../../service/server.js';
import { advice, paragraph, suggestion } from '../ui/layout.js';
import type { Style } from '../ui/style.js';
import { alignColumns } from '../ui/table.js';
import { cutMiddle, onOneLine, widthOf } from '../ui/text.js';

interface Found {
  devices: DeviceStatus[];
  targets: ListedTarget[];
  drivers?: ServiceStatus['drivers'];
  /** What the commands use without -t, when the user has chosen it, and why none can use it, if so. */
  usual?: string;
  usualProblem?: string;
}

/** Below a browser, "side" links it to the next one. */
interface Row { name: string; selector: string; port: number | string; side?: string }

/** The devices, each with its browsers and what to give to -t. */
export function deviceLines(all: Found, style: Style): string[] {
  const { devices: found, targets, drivers } = all;
  const { columns, dim, signs } = style;
  // The phones first: this computer is always there.
  const devices = [...found].sort((a, b) => Number(a.driver === 'local') - Number(b.driver === 'local'));
  const rows = devices.map((device) => rowsOf(device, targets, style));
  const lines = layOut(rows.flat(), style);

  const text = devices.flatMap((device, i) => {
    const own = lines.splice(0, rows[i]!.length).flat().map((line) => `  ${line}`);
    const { error, hint } = device;
    const problem = onOneLine([error && `${error.message}.`, hint].filter(Boolean).join(' '));
    return problem ? [...own, ...advice(problem, style, 4)] : own;
  });
  if (drivers?.includes('android') && !devices.some(({ driver }) => driver === 'android')) {
    text.unshift(`  ${dim(signs.off)} No phone is connected`, ...advice(hintFor('no_device'), style, 4));
  }
  if (text.length === 0) {
    return paragraph('The service was started without the phones and without this computer.', columns, 2).map(dim);
  }
  const next = nextStep({ ...all, devices }, style);
  return next.length > 0 ? [...text, '', ...next] : text;
}

function rowsOf(device: DeviceStatus, targets: ListedTarget[], style: Style): Row[] {
  const { columns, green, yellow, dim, bold, cyan, signs } = style;
  const { serial, state } = device;
  // Leaves room for the state or the port.
  const cut = (text: string) => cutMiddle(text, columns - 20, signs.cut);
  const isReady = state === 'ready';
  const problem = isReady ? '' : yellow(state.replace('_', ' '));
  const name = `${isReady ? green(signs.on) : yellow(signs.off)} ${bold(cut(labelOf(device)))}`;
  const browsers = targets.filter((target) => target.serial === serial);
  const others = device.otherBrowsers ?? [];
  const branch = (i: number) => {
    const isLast = i === browsers.length + others.length - 1;
    return { sign: dim(isLast ? signs.last : signs.fork), side: isLast ? ' ' : dim(signs.side) };
  };
  return [
    // One status stands for all the phones when none can be looked at.
    serial === 'android'
      ? { name, selector: problem, port: '' }
      : { name, selector: dim(onOneLine(serial)), port: problem },
    ...browsers.map((target, i) => {
      const { sign, side } = branch(i);
      return {
        name: `  ${sign} ${cut(browserName(target))}`,
        selector: cyan(`-t ${shellArgument(onOneLine(selectorOf(target, targets, device)))}`),
        port: target.gatewayPort ?? yellow('no port yet'),
        side,
      };
    }),
    ...others.map((other, i) => {
      const { sign, side } = branch(browsers.length + i);
      return { name: `  ${sign} ${cut(onOneLine(other))}`, selector: dim('not supported yet'), port: '', side };
    }),
  ];
}

/** Gives the lines of each row, with as much as the terminal has room for. The browsers all get the same shape. */
function layOut(rows: Row[], { columns, dim }: Style): string[][] {
  const fits = (line: string) => widthOf(line) + 2 <= columns;
  const cellsOf = ({ name, selector, port }: Row, host: string) => (
    [name, selector, typeof port === 'number' ? dim(`${host}:${port}`) : port]
  );
  for (const [host, gap] of [['127.0.0.1', 3], ['', 2]] as const) {
    const lines = alignColumns(rows.map((row) => cellsOf(row, host)), gap);
    if (lines.every(fits)) return lines.map((line) => [line]);
  }
  // Without the ports: only scripts need them, and --json always gives them.
  const aligned = alignColumns(rows.map(({ name, selector, port }) => (
    [name, joined(selector, typeof port === 'number' ? '' : port)]
  )), 2);
  const isBrowser = ({ side }: Row) => side !== undefined;
  const areAligned = rows.every((row, i) => !isBrowser(row) || fits(aligned[i]!));
  return rows.map((row, i) => {
    const [name = '', selector = '', port = ''] = cellsOf(row, '');
    const line = areAligned ? aligned[i]! : joined(name, selector, port);
    if (fits(line) && (areAligned || !isBrowser(row))) return [line];
    // What designates a phone or a browser is never cut: it is there to be copied.
    return [joined(name, port), `  ${row.side ?? ' '} ${selector}`];
  });
}

const joined = (...cells: string[]) => cells.filter(Boolean).join('  ');

const isOnPhone = ({ driver }: { driver: string }) => driver !== 'local';

/** Whether a command has to be told which phone to use, even if a single one is ready. */
const areSeveral = (devices: DeviceStatus[]) => (
  devices.filter((device) => isOnPhone(device) && device.serial !== device.driver).length > 1
);

/** What to type now, or what a command does without -t. */
function nextStep({ targets, devices, usual, usualProblem }: Found, style: Style): string[] {
  const { columns, dim } = style;
  if (usual !== undefined) {
    const place = `${onOneLine(usual)}, which CDPHONE_TARGET or cdphone.config.json names`;
    const text = usualProblem === undefined ? `Without -t, the commands go to ${place}.`
      : `Without -t, the commands look for ${place}, and fail. ${onOneLine(usualProblem)}`;
    return paragraph(text, columns, 2).map(dim);
  }
  const onPhones = targets.filter(isOnPhone);
  const [target] = onPhones;
  if (target) {
    const text = areSeveral(devices) ? `Several phones are connected: ${CHOOSE_PHONE}.`
      : onPhones.length > 1 ? `Several browsers are ready on the phone: ${CHOOSE_PHONE}.`
        : `Without -t, the commands go to ${placeOf(target, devices)}.`;
    return paragraph(text, columns, 2).map(dim);
  }
  const selector = neededSelector(targets, devices);
  if (selector === undefined && !devices.some(canOpenBrowser)) return [];
  const option = selector === undefined ? '' : ` -t ${shellArgument(selector)}`;
  return suggestion(`cdphone open https://example.com${option}`, style, 2);
}

/** Whether "open" would open a browser there. */
const canOpenBrowser = ({ driver, state, error }: DeviceStatus) => (
  driver !== 'local' && state === 'no_browser' && !error
);

/** What to give to -t for a command to know where to go. Undefined when it knows without it, or has nowhere to go. */
export function neededSelector(targets: ListedTarget[], devices: DeviceStatus[]): string | undefined {
  const onPhones = targets.filter(isOnPhone);
  const [closed] = onPhones.length > 0 ? [] : devices.filter(canOpenBrowser);
  if (closed) return areSeveral(devices) ? onOneLine(closed.serial) : undefined;
  const [target] = onPhones.length > 0 ? onPhones : targets;
  if (!target || (onPhones.length === 1 && !areSeveral(devices))) return undefined;
  return selectorOf(target, targets, devices.find(({ serial }) => serial === target.serial));
}

function labelOf({ driver, label, serial }: DeviceStatus): string {
  if (driver === 'local') return 'This computer';
  // adb does not know the model of a phone that has not authorized it.
  return label === serial ? 'Phone' : onOneLine(label);
}

function browserName({ browser: { name, version } }: ListedTarget): string {
  return `${onOneLine(name)} ${onOneLine(version).split('.')[0]}`;
}

/** The browser and its device, such as "Chrome on Pixel 8". */
export function placeOf(target: ListedTarget, devices: DeviceStatus[]): string {
  const device = devices.find(({ serial }) => serial === target.serial);
  const where = target.driver === 'local' ? 'this computer' : onOneLine(device?.label ?? target.serial);
  return `${onOneLine(target.browser.name)} on ${where}`;
}

/** What to give to -t: the alias, or else the serial number when it is enough, or else the id. */
export function selectorOf(target: ListedTarget, targets: ListedTarget[], device?: DeviceStatus): string {
  const { id, serial, alias } = target;
  if (alias !== undefined) return alias;
  const browsers = targets.filter((other) => other.serial === serial && !isWebView(other.id));
  // A computer with an error has another browser, which can start later.
  return browsers.length === 1 && !isWebView(id) && !device?.error ? serial : id;
}
