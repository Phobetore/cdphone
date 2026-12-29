import { fstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

/** Whether this path, or this open descriptor, is that of an ordinary file. */
export function isFile(file: string | number): boolean {
  try {
    return (typeof file === 'number' ? fstatSync(file) : statSync(file)).isFile();
  } catch {
    return false;
  }
}

export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The real path of a file, without links or the short names of Windows, such as RUNNER~1. The part that does not exist
 * stays as it is.
 */
export function realPathOf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathOf(parent), basename(path));
  }
}

/** The text of a file. Windows PowerShell writes in UTF-16 what ">" and Out-File are given. */
export function textOf(content: Uint8Array): string {
  const [first, second] = content;
  const isUtf16 = (first === 0xff && second === 0xfe) || (first === 0xfe && second === 0xff);
  // This also leaves out the mark at the beginning.
  return new TextDecoder(!isUtf16 ? 'utf-8' : first === 0xff ? 'utf-16le' : 'utf-16be').decode(content);
}

/** Compares the two paths as they are written. */
export function isInside(dir: string, path: string): boolean {
  const way = relative(dir, path);
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

/** Whether a file is in this directory, even when the two are written differently, for example through a link. */
export function holds(dir: string, file: string): boolean {
  return isInside(realPathOf(dir), realPathOf(file));
}

/** Whether a directory is the root of a drive, the home directory of the user, or one of those above it. */
export function isTooWide(dir: string): boolean {
  const real = realPathOf(dir);
  return dirname(real) === real || isInside(real, realPathOf(homedir()));
}

/** The directory of a file, or where the file really is if this is only a link to it. */
export function folderOf(file: string): string {
  const dir = dirname(file);
  return holds(dir, file) ? dir : dirname(realPathOf(file));
}
