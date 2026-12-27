import { ToolError } from './errors.js';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The IHDR chunk always comes first, which puts width and height at fixed offsets.
const WIDTH_OFFSET = 16;
const HEIGHT_OFFSET = 20;

export function pngSize(buf: Buffer): { width: number; height: number } {
  if (!buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new ToolError('internal', `Expected a PNG image, got ${buf.length} bytes without a PNG signature`);
  }
  if (buf.length < HEIGHT_OFFSET + 4) {
    throw new ToolError('internal', `PNG image truncated after ${buf.length} bytes`);
  }
  return { width: buf.readUInt32BE(WIDTH_OFFSET), height: buf.readUInt32BE(HEIGHT_OFFSET) };
}
