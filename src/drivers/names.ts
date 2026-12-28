import type { TargetHandle } from './types.js';

/**
 * What to call a target in a sentence, such as "Chrome on Pixel 8". Its id starts with the serial number of the phone,
 * which can be long and means nothing to anyone: the answers of the service have it apart, as their target.
 */
export function placeOf({ descriptor, deviceName }: Pick<TargetHandle, 'descriptor' | 'deviceName'>): string {
  const { id, browser } = descriptor;
  if (deviceName === undefined) return id;
  return `${isWebView(id) ? appIn(browser.slug) : browser.name} on ${deviceName}`;
}

/** Whether this is the id of a page inside an application. It shows the page that the application chose, and no tab. */
export function isWebView(id: string): boolean {
  return id.includes(':webview:');
}

/** The application that this part of an id stands for, without what tells that it only has a WebView. */
export function appIn(slug: string): string {
  return slug.replace(/^webview:/, '');
}
