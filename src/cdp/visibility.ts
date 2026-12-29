type Send = <T>(method: string, params?: object) => Promise<T>;

/** What a page says of itself: "hidden" once its tab, or its whole application, is behind another one. */
export const VISIBILITY = 'document.visibilityState';

/** Without a name, each question would leave one more world in the memory of the page. */
const WORLD = 'cdphone';
/** Long enough for a page that draws a few images per second. */
const IMAGE_LIMIT_MS = 300;

/** "still" when the page says that it is visible, but has not drawn anything since. */
export type Display = 'shown' | 'hidden' | 'still';

/** How many times Chrome notes that a page has become visible or hidden. It does not count any further. */
const MAX_CHANGES = 50;

/**
 * A page can say that it is visible without being on the screen: a browser that is asked to show a tab while another
 * application of the phone is in front tells so to its page, even when Android leaves it behind. The page then draws
 * nothing. So an image is waited for, but only once since the last time that the page has become visible, as long as
 * the browser counts these times.
 */
const DISPLAY = `(() => {
  if (document.hidden) return 'hidden';
  const changes = performance.getEntriesByType('visibility-state').length;
  const known = globalThis.__cdphoneImage;
  const isCurrent = known?.changes === changes && changes > 0 && changes < ${MAX_CHANGES};
  const image = isCurrent ? known : { changes, drawn: new Promise(requestAnimationFrame) };
  globalThis.__cdphoneImage = image;
  const late = new Promise((resolve) => setTimeout(resolve, ${IMAGE_LIMIT_MS}, 'still'));
  return Promise.race([image.drawn.then(() => 'shown'), late]);
})()`;

/** Whether a page draws an image now. It leaves nothing behind, so that it can be asked in the world of the page. */
export const DRAWS = `!document.hidden && Promise.race([
  new Promise((resolve) => requestAnimationFrame(() => resolve(true))),
  new Promise((resolve) => setTimeout(resolve, ${IMAGE_LIMIT_MS}, false)),
])`;

/** Whether a page is shown, as far as it knows. */
export async function isVisible(send: Send): Promise<boolean> {
  return await askPage(send, VISIBILITY) === 'visible';
}

/** Whether a page is on the screen, which is the only place where it draws. */
export async function displayOf(send: Send): Promise<Display> {
  return askPage<Display>(send, DISPLAY);
}

/**
 * Asks it in a world of its own: a page can replace what its scripts read, for example to look visible at all times.
 * Gives nothing for an expression that fails.
 */
export async function askPage<T>(send: Send, expression: string): Promise<T> {
  const { frameTree: { frame } } = await send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
  const { executionContextId } = await send<{ executionContextId: number }>('Page.createIsolatedWorld', {
    frameId: frame.id, worldName: WORLD,
  });
  const { result } = await send<{ result: { value: T } }>('Runtime.evaluate', {
    expression, contextId: executionContextId, awaitPromise: true, returnByValue: true,
  });
  return result.value;
}
