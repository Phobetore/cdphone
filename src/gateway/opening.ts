import { setTimeout as sleep } from 'node:timers/promises';
import { listTargets, type CdpTargetInfo } from '../cdp/http.js';
import { toToolError } from '../core/errors.js';
import type { TargetHandle } from '../drivers/types.js';

const SEARCH_LIMIT_MS = 5000;
const SEARCH_INTERVAL_MS = 200;

interface OpeningOptions {
  /** Whether someone still waits for the page when its turn comes. */
  isWanted?: () => boolean;
  searchTimeoutMs?: number;
}

interface Opening {
  page?: CdpTargetInfo;
  /** Whether the page is in a tab that was not there before. */
  isNew?: boolean;
  /** What to write about it in the log. */
  outcome: string;
}

/** The last opening on each target, by id. */
const openings = new Map<string, Promise<unknown>>();

/** Opens an address without the DevTools Protocol, for a browser that does not open a page itself. */
export function openOnDevice(
  handle: TargetHandle,
  address: string,
  { isWanted = () => true, searchTimeoutMs = SEARCH_LIMIT_MS }: OpeningOptions = {},
): Promise<Opening> {
  const { id } = handle.descriptor;
  // One at a time: the new page is the one that was not there before, so two openings would both find the same one.
  const opening = (openings.get(id) ?? Promise.resolve()).then(() => (
    isWanted()
      ? openAndFind(handle, address, searchTimeoutMs)
      : { outcome: 'the client has left before the device was told to open it' }
  ));
  openings.set(id, opening.catch(() => {}));
  return opening;
}

async function openAndFind(handle: TargetHandle, address: string, searchTimeoutMs: number): Promise<Opening> {
  const { href } = new URL(address);
  const list = async () => {
    const targets = await listTargets(await handle.cdpBase(), searchTimeoutMs);
    return targets.filter(({ type }) => type === 'page');
  };
  const urlsOf = (tabs: CdpTargetInfo[]) => new Map(tabs.map(({ id, url }) => [id, url]));
  // A tab left open at the same address would otherwise be taken for the new one.
  let known = await list().then(urlsOf, () => undefined);
  // As the browser writes it: a failure goes in the log, where the secrets of an unusual form would be missed.
  await handle.openUrl(href);

  let pages: CdpTargetInfo[] | undefined;
  let failure: unknown;
  const deadline = Date.now() + searchTimeoutMs;
  do {
    await sleep(SEARCH_INTERVAL_MS);
    let tabs: CdpTargetInfo[];
    try {
      tabs = await list();
    } catch (e) {
      failure = e;
      continue;
    }
    pages = pagesAt(tabs, href);
    // A browser that did not answer until now can show its old tabs before the new one.
    const before = known ??= urlsOf(tabs);
    // A page often changes the end of its own address. One that comes to the exact address was sent there.
    const page = pages.find(({ id, url }) => {
      const last = before.get(id);
      return !last?.startsWith(href) || (url === href && last !== href);
    });
    if (page) return { page, isNew: !before.has(page.id), outcome: 'the device opened it instead' };
  } while (Date.now() < deadline);

  if (!pages) return { outcome: `the device was told to open it, but ${explain(failure)}` };
  const [page] = pages;
  if (!page) return { outcome: 'the page did not appear once the device was told to open it' };
  // Some browsers load the address again in the tab that already has it.
  const outcome = 'the device was told to open it, but no new tab was seen. '
    + 'The tab given instead may have been open before, and show old content';
  return { page, outcome };
}

/** The pages whose address starts with this one. Those that have exactly this one come first, then the most recent. */
function pagesAt(tabs: CdpTargetInfo[], address: string): CdpTargetInfo[] {
  const isExact = ({ url }: CdpTargetInfo) => url === address;
  return tabs
    .filter(({ url }) => url.startsWith(address))
    // Chrome gives the most recent tab first, and the sort keeps this order.
    .sort((a, b) => Number(isExact(b)) - Number(isExact(a)));
}

/** What has failed, and what to do about it. */
export function explain(e: unknown): string {
  const { message, hint } = toToolError(e);
  return `${message}. ${hint}`;
}
