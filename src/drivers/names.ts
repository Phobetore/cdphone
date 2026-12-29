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

/** The message for a target that nobody knows. The commands recognize it, to add what they know about its name. */
export const noTarget = (name: string) => `There is no target "${name}"`;

/** Whether this is the id of a page inside an application. It shows the page that the application chose, and no tab. */
export function isWebView(id: string): boolean {
  return id.includes(':webview:');
}

/** The application that this part of an id stands for, without what tells that it only has a WebView. */
export function appIn(slug: string): string {
  return slug.replace(/^webview:/, '');
}

/**
 * Whether an id is that of a device, or of a target there. It cannot be cut at its first colon: a serial number can
 * hold one, as 192.168.1.5:5555 does.
 */
export function isOn(id: string, serial: string): boolean {
  return id === serial || id.startsWith(`${serial}:`);
}

/** What follows the serial number in the id of a target. Empty when it is not one of this device. */
export function slugIn(id: string, serial: string): string {
  return id.startsWith(`${serial}:`) ? id.slice(serial.length + 1) : '';
}
