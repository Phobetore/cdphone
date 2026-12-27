import { hintFor } from '../../core/errors.js';
import { isWebView } from '../../drivers/android.js';
import type { DeviceStatus } from '../../drivers/types.js';
import type { ListedTarget } from '../../service/registry.js';
import type { ServiceStatus } from '../../service/server.js';
import { advice, paragraph } from '../ui/layout.js';
import type { Style } from '../ui/style.js';
import { alignColumns } from '../ui/table.js';
import { cutMiddle, onOneLine, widthOf } from '../ui/text.js';

interface Found { devices: DeviceStatus[]; targets: ListedTarget[]; drivers?: ServiceStatus['drivers'] }

interface Row { name: string; selector: string; port: number | string }

/** The devices, each with its browsers and what to give to -t. */
export function deviceLines({ devices: found, targets, drivers }: Found, style: Style): string[] {
  const { dim, signs } = style;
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
  if (text.length === 0) return [`  ${dim('The service was started without the phones and without this computer.')}`];
  const next = nextStep(targets, devices, style);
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
  return [
    // One status stands for all the phones when none can be looked at.
    serial === 'android'
      ? { name, selector: problem, port: '' }
      : { name, selector: dim(onOneLine(serial)), port: problem },
    ...browsers.map((target, i) => ({
      name: `  ${dim(i === browsers.length - 1 ? signs.last : signs.fork)} ${cut(browserName(target))}`,
      selector: cyan(`-t ${onOneLine(selectorOf(target, targets, device))}`),
      port: target.gatewayPort ?? yellow('no port yet'),
    })),
  ];
}

/** Gives the lines of each row, with as much as the terminal has room for. */
function layOut(rows: Row[], { columns, dim }: Style): string[][] {
  const cellsOf = ({ name, selector, port }: Row, host: string) => (
    [name, selector, typeof port === 'number' ? dim(`${host}:${port}`) : port]
  );
  const fits = (line: string) => widthOf(line) + 2 <= columns;
  const wide = alignColumns(rows.map((row) => cellsOf(row, '127.0.0.1')));
  if (wide.every(fits)) return wide.map((line) => [line]);
  const aligned = alignColumns(rows.map((row) => cellsOf(row, '')), 2);
  if (aligned.every(fits)) return aligned.map((line) => [line]);
  return rows.map((row) => {
    const [name = '', selector = '', port = ''] = cellsOf(row, '');
    const line = [name, selector, port].filter(Boolean).join('  ');
    // What designates a browser is never cut: it is there to be copied.
    return fits(line) ? [line] : [[name, port].filter(Boolean).join('  '), `    ${selector}`];
  });
}

/** What to type now, or what a command does without -t. */
function nextStep(targets: ListedTarget[], devices: DeviceStatus[], { columns, dim, cyan }: Style): string[] {
  const onPhones = targets.filter(({ driver }) => driver !== 'local');
  const [target] = onPhones;
  if (target) {
    const text = onPhones.length === 1
      ? `Without -t, the commands go to ${placeOf(target, devices)}.`
      : 'Several browsers are ready on phones: choose one with -t in each command.';
    return paragraph(text, columns, 2).map(dim);
  }
  const [local] = targets;
  if (!local) return [];
  const selector = selectorOf(local, targets, devices.find(({ serial }) => serial === local.serial));
  return [`  ${dim('Try:')} ${cyan(`cdphone open https://example.com -t ${selector}`)}`];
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
