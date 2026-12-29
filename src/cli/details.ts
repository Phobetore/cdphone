import { readFile } from 'node:fs/promises';
import { loadConfig } from '../core/config.js';
import { decodePng } from '../core/png.js';
import type { Answers } from '../service/answers.js';
import { callService } from '../service/client.js';
import { isNewAlias, KNOW_ALIAS } from '../service/selector.js';
import type { Parsed } from './args.js';
import { gestureOf } from './commands.js';
import { drawImage } from './ui/preview.js';
import type { Style } from './ui/style.js';
import { neededSelector, placeOf, selectorOf } from './views/devices.js';
import type { Details } from './views/result.js';

const ANSWER_LIMIT_MS = 2000;
const PREVIEW_COLUMNS = 40;
const PREVIEW_ROWS = 20;
/** The lines that stay visible around the image: the command, its answer and the next prompt. */
const OTHER_ROWS = 6;

/** Gets what the terminal shows of a result that succeeded besides its data. */
export async function detailsOf({ command, positionals, flags }: Parsed, target?: string): Promise<Details> {
  switch (command) {
    case 'open': {
      const { targets, devices = [] } = await askStatus();
      const opened = targets.find(({ id }) => id === target);
      if (!opened) return { place: target };
      const device = devices.find(({ serial }) => serial === opened.serial);
      return {
        place: placeOf(opened, devices), unseen: opened.headless && selectorOf(opened, targets, device),
      };
    }
    case 'type':
      return { hasText: Boolean(positionals[0] || flags.file), place: await findPlace(target) };
    case 'key':
      return { key: positionals[0], times: flags.times, place: await findPlace(target) };
    case 'touch':
      return { gesture: gestureOf(positionals, flags.ms), place: await findPlace(target) };
    case 'up':
    case 'status':
    case 'devices': {
      const config = await loadConfig(process.cwd());
      const usual = config.target ?? undefined;
      const { devices, drivers, usualProblem: problem } = await askStatus(usual);
      const usualProblem = problem && [`${problem}.`, isNewAlias(usual, problem, config) && KNOW_ALIAS]
        .filter(Boolean).join(' ');
      return { devices, drivers, usual, usualProblem };
    }
    default:
      return {};
  }
}

/** Where the command took place, or the id of the target when the service does not say more in time. */
async function findPlace(id: string | undefined): Promise<string | undefined> {
  const { targets, devices = [] } = await askStatus().catch(() => ({ targets: [], devices: [] }));
  const target = targets.find((listed) => listed.id === id);
  return target ? placeOf(target, devices) : id;
}

/** What a command to try has to give to -t, if anything, when the user has chosen no target for all of them. */
export async function findSelector(): Promise<string | undefined> {
  const { targets, devices = [] } = await askStatus();
  return neededSelector(targets, devices);
}

async function askStatus(usual?: string): Promise<Answers['status']> {
  const answer = await callService<Answers['status']>(
    'status', { devices: true, usual }, { timeoutMs: ANSWER_LIMIT_MS },
  );
  if (answer.ok) return answer.data;
  throw new Error(answer.error.message);
}

/** Draws an image for a terminal that has every colour. */
export async function drawingOf(path: string, { columns, rows }: Style): Promise<string> {
  const image = decodePng(await readFile(path));
  // Its first two columns stay free.
  const room = { columns: Math.min(PREVIEW_COLUMNS, columns - 2), rows: Math.min(PREVIEW_ROWS, rows - OTHER_ROWS) };
  const lines = drawImage(image, room.columns, Math.max(1, room.rows));
  return ['', ...lines.map((line) => `  ${line}`), ''].join('\n');
}
