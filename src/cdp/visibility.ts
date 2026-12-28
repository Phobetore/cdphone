type Send = <T>(method: string, params?: object) => Promise<T>;

/** What a page says of itself: "hidden" once its tab, or its whole application, is behind another one. */
export const VISIBILITY = 'document.visibilityState';

/** Without a name, each question would leave one more world in the memory of the page. */
const WORLD = 'cdphone';

/**
 * Whether a page is shown. It is asked in a world of its own: a page can replace what its scripts read, for example to
 * look visible at all times.
 */
export async function isVisible(send: Send): Promise<boolean> {
  const { frameTree: { frame } } = await send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
  const { executionContextId } = await send<{ executionContextId: number }>('Page.createIsolatedWorld', {
    frameId: frame.id, worldName: WORLD,
  });
  const { result } = await send<{ result: { value: unknown } }>('Runtime.evaluate', {
    expression: VISIBILITY, contextId: executionContextId,
  });
  return result.value === 'visible';
}
