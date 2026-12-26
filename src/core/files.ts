import { fstatSync, statSync } from 'node:fs';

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
