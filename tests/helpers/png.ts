import { deflateSync } from 'node:zlib';
import { PNG_SIGNATURE } from '../../src/core/png.js';

export function chunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  // Nothing reads the checksum at the end.
  return Buffer.concat([length, Buffer.from(type), data, Buffer.alloc(4)]);
}

interface Format { depth?: number; colorType: number; interlace?: number; extra?: Buffer[]; idatParts?: number }

/** A PNG image made of these rows, each of which starts with the number of its filter. */
export function png(width: number, height: number, rows: number[][], format: Format): Buffer {
  const { depth = 8, colorType, interlace = 0, extra = [], idatParts = 1 } = format;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([depth, colorType, 0, 0, interlace], 8);
  const data = deflateSync(Buffer.from(rows.flat()));
  const size = Math.ceil(data.length / idatParts);
  const parts = Array.from({ length: idatParts }, (_, i) => chunk('IDAT', data.subarray(i * size, (i + 1) * size)));
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), ...extra, ...parts, chunk('IEND', Buffer.alloc(0))]);
}
