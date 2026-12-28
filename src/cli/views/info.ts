import type { ListedTarget } from '../../service/registry.js';
import { paragraph } from '../ui/layout.js';
import type { Style } from '../ui/style.js';
import { onOneLine, widthOf } from '../ui/text.js';
import { valueText } from './values.js';

interface Size { width: number; height: number }
interface Floats { precision: number }

/** The page can change what its browser tells: it can put anything in place of a number or of a list. */
export interface Info {
  target: ListedTarget;
  device: Record<string, unknown>;
  page: {
    userAgent: string;
    devicePixelRatio: number;
    screen: Size;
    viewport: Size;
    webgl2: {
      supported: boolean;
      vendor?: string;
      renderer?: string;
      unmaskedVendor?: string | null;
      unmaskedRenderer?: string | null;
      version?: string;
      maxTextureSize?: number;
      extensions?: string[];
      precision?: { fragment: { highp: Floats; mediump: Floats } };
    };
    webgl1: { supported: boolean };
    diagnostics: unknown;
  };
}

/** The sign comes before the value. */
type Fact = [label: string, value: string, sign?: string];

/** Leaves out what the device or the browser has not told. */
export function infoLines({ target, device, page }: Info, style: Style): string[] {
  const { columns, bold, dim } = style;
  const { browser: { name, version }, gatewayPort } = target;
  const groups: [title: string, facts: Fact[]][] = [
    target.driver === 'local' ? ['Computer', aboutComputer(device)] : ['Phone', aboutPhone(target, device)],
    ['Browser', [
      ['Version', `${text(name)} ${text(version)}`],
      ['Target', text(target.id)],
      ['DevTools', gatewayPort === null ? '' : `http://127.0.0.1:${gatewayPort}`],
      ['User agent', text(page.userAgent)],
    ]],
    ['Screen', [
      ['Pixels', device.size ? `${text(device.size).replace('x', ' x ')}, ${text(device.density)} dpi` : ''],
      ['Page', `${sizeOf(page.viewport)} in CSS pixels, on a screen of ${sizeOf(page.screen)}`],
      ['Pixel ratio', ratioText(page.devicePixelRatio)],
    ]],
    ['Graphics', aboutGraphics(page, device, style)],
  ];
  const start = 4 + Math.max(...groups.flatMap(([, facts]) => facts.map(([label]) => label.length))) + 3;
  const describe = ([label, value, sign = '']: Fact) => {
    if (!value) return [];
    const [first = '', ...others] = paragraph(value, columns, start + widthOf(sign));
    return [`    ${dim(label.padEnd(start - 4))}${sign}${first.trimStart()}`, ...others];
  };
  const lines = groups.flatMap(([title, facts]) => ['', `  ${bold(title)}`, ...facts.flatMap(describe)]);
  if (page.diagnostics !== null) {
    const own = valueText('object', page.diagnostics, { ...style, columns: columns - 4 });
    lines.push('', `  ${bold('Diagnostics')} ${dim('given by the page')}`);
    lines.push(...own.split('\n').map((line) => `    ${line}`));
  }
  return [...lines, ''];
}

function aboutPhone({ serial }: ListedTarget, device: Info['device']): Fact[] {
  const { name, manufacturer, model, androidVersion, sdk, soc } = device;
  return [
    ['Name', name === model ? '' : text(name)],
    ['Model', [text(manufacturer), text(model)].join(' ').trim()],
    ['Android', androidVersion ? `${text(androidVersion)}, API level ${text(sdk)}` : ''],
    ['Chip', text(soc)],
    ['Serial', text(serial)],
  ];
}

function aboutComputer({ os, release, arch, cpu }: Info['device']): Fact[] {
  return [
    ['System', [os, release, arch].map(text).filter(Boolean).join(', ')],
    ['Processor', text(cpu)],
  ];
}

function aboutGraphics({ webgl2, webgl1 }: Info['page'], { gles }: Info['device'], style: Style): Fact[] {
  const { green, red, signs } = style;
  const signOf = (isThere: boolean) => `${isThere ? green(signs.ok) : red(signs.fail)} `;
  const driver: Fact = ['Driver', gles ? Object.values(gles).map(text).join(', ') : ''];
  if (!webgl2.supported) {
    return [
      ['WebGL2', 'Not available in this browser', signOf(false)],
      ['WebGL1', webgl1.supported ? 'Available' : 'Not available either', signOf(webgl1.supported)],
      driver,
    ];
  }
  const { version, extensions, maxTextureSize, precision } = webgl2;
  const { highp, mediump } = precision?.fragment ?? {};
  const [high, medium] = [text(highp?.precision), text(mediump?.precision)];
  return [
    ['WebGL2', text(version), signOf(true)],
    // The others are often the same for every device.
    ['Renderer', text(webgl2.unmaskedRenderer ?? webgl2.renderer)],
    ['Vendor', text(webgl2.unmaskedVendor ?? webgl2.vendor)],
    driver,
    ['Textures', maxTextureSize ? `Up to ${text(maxTextureSize)} pixels wide` : ''],
    ['Precision', high && medium ? `highp ${high} bits, mediump ${medium} bits, in fragment shaders` : ''],
    ['Extensions', Array.isArray(extensions) ? `${extensions.length} extensions, --json lists them` : ''],
  ];
}

/** Chrome gives 1.7000000476837158 for a ratio of 1.7. */
function ratioText(ratio: unknown): string {
  return text(typeof ratio === 'number' ? Number(ratio.toFixed(3)) : ratio);
}

const sizeOf = ({ width, height }: Size) => `${text(width) || '?'} x ${text(height) || '?'}`;

function text(value: unknown): string {
  if (value === undefined || value === null || Number.isNaN(value)) return '';
  // A page can give an object that has no way to become a text.
  return onOneLine(typeof value === 'object' ? JSON.stringify(value) : String(value));
}
