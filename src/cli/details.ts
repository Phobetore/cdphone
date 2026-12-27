import { readFile } from 'node:fs/promises';
import { decodePng } from '../core/png.js';
import { callService } from '../service/client.js';
import type { ServiceStatus } from '../service/server.js';
import type { Parsed } from './args.js';
import { gestureOf } from './commands.js';
import { drawImage } from './ui/preview.js';
import type { Style } from './ui/style.js';
import { neededSelector, placeOf } from './views/devices.js';
import type { Details } from './views/result.js';

const ANSWER_LIMIT_MS = 2000;
const PREVIEW_COLUMNS = 40;
const PREVIEW_ROWS = 20;
/** The lines that stay visible around the image: the command, its answer and the next prompt. */
const OTHER_ROWS = 6;

/** Gets what the terminal shows of a result that succeeded besides its data. */
export async function detailsOf(
  { command, positionals, flags }: Parsed,
  { target, data }: { target?: string; data: any },
  style: Style,
): Promise<Details> {
  switch (command) {
    case 'open':
      return { place: await findPlace(target) };
    case 'touch':
      return { gesture: gestureOf(positionals, flags.ms), place: await findPlace(target) };
    case 'shot':
      return flags.noPreview || !style.hasImages ? {} : { preview: await preview(data.path, style) };
    case 'up':
    case 'status':
    case 'devices': {
      const { devices, drivers } = await askStatus();
      return { devices, drivers };
    }
    default:
      return {};
  }
}

async function findPlace(id: string | undefined): Promise<string | undefined> {
  const { targets, devices = [] } = await askStatus();
  const target = targets.find((listed) => listed.id === id);
  return target ? placeOf(target, devices) : id;
}

/** What a command to try has to give to -t, if anything. */
export async function findSelector(): Promise<string | undefined> {
  const { targets, devices = [] } = await askStatus();
  return neededSelector(targets, devices);
}

async function askStatus(): Promise<ServiceStatus> {
  const answer = await callService<ServiceStatus>('status', { devices: true }, { timeoutMs: ANSWER_LIMIT_MS });
  if (answer.ok) return answer.data;
  throw new Error(answer.error.message);
}

async function preview(path: string, { columns, rows }: Style): Promise<string[]> {
  const image = decodePng(await readFile(path));
  // Its first two columns stay free.
  const room = { columns: Math.min(PREVIEW_COLUMNS, columns - 2), rows: Math.min(PREVIEW_ROWS, rows - OTHER_ROWS) };
  return drawImage(image, room.columns, Math.max(1, room.rows));
}
