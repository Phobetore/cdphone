import { promisify } from 'node:util';
import { deflate, inflate, inflateSync, type ZlibOptions } from 'node:zlib';
import { ToolError } from './errors.js';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// The IHDR chunk always comes first, which puts width and height at fixed offsets.
const WIDTH_OFFSET = 16;
const HEIGHT_OFFSET = 20;
const FORMAT_OFFSET = 24;

/** The number of samples of a pixel, by type of colour. */
const SAMPLES: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PALETTE = 3;

const inflateAsync = promisify<Buffer, ZlibOptions, Buffer>(inflate);
const deflateAsync = promisify<Buffer, Buffer>(deflate);

const CHECKSUMS = Int32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});

interface Chunk { type: string; data: Buffer }

export interface Image {
  width: number;
  height: number;
  /** Four bytes per pixel, row by row. */
  rgba: Buffer;
}

export function pngSize(buf: Buffer): { width: number; height: number } {
  if (!buf.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    throw new ToolError('internal', `Expected a PNG image, got ${buf.length} bytes without a PNG signature`);
  }
  if (buf.length < HEIGHT_OFFSET + 4) {
    throw new ToolError('internal', `PNG image truncated after ${buf.length} bytes`);
  }
  return { width: buf.readUInt32BE(WIDTH_OFFSET), height: buf.readUInt32BE(HEIGHT_OFFSET) };
}

/**
 * The same image with only its first rows, which stay the same to the bit. An image that is not higher than that, or
 * that cannot be cut, is given back as it is.
 */
export async function cropPng(image: Buffer, height: number): Promise<Buffer> {
  const { width, height: whole } = pngSize(image);
  const [depth = 0, type = 0, , , interlacing] = image.subarray(FORMAT_OFFSET);
  const samples = SAMPLES[type];
  if (!(height >= 1 && height < whole) || !samples || interlacing !== 0) return image;
  // Each row starts with the number of its filter, and only refers to the row above it.
  const rowLength = 1 + Math.ceil(width * samples * depth / 8);
  const chunks = [...chunksOf(image)];
  const isData = (chunk: Chunk) => chunk.type === 'IDAT';
  const data = Buffer.concat(chunks.filter(isData).map((chunk) => chunk.data));
  const size = whole * rowLength;
  const rows = await inflateAsync(data, { maxOutputLength: size }).catch(() => undefined);
  if (rows?.length !== size) return image;

  const header = Buffer.from(chunks[0]!.data);
  header.writeUInt32BE(height, 4);
  const start = chunks.findIndex(isData);
  return Buffer.concat([
    PNG_SIGNATURE,
    ...[
      { type: 'IHDR', data: header },
      ...chunks.slice(1, start),
      { type: 'IDAT', data: await deflateAsync(rows.subarray(0, height * rowLength)) },
      ...chunks.slice(start).filter((chunk) => !isData(chunk)),
      { type: 'IEND', data: Buffer.alloc(0) },
    ].map(toBytes),
  ]);
}

function toBytes({ type, data }: Chunk): Buffer {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(type, 4, 'latin1');
  data.copy(bytes, 8);
  // node:zlib has its own only since Node.js 22.2.
  let checksum = -1;
  for (const byte of bytes.subarray(4, -4)) checksum = CHECKSUMS[(checksum ^ byte) & 0xff]! ^ (checksum >>> 8);
  bytes.writeInt32BE(~checksum, data.length + 8);
  return bytes;
}

/** Reads the images that browsers and phones make: 8 bits per sample, and no interlacing. */
export function decodePng(buf: Buffer): Image {
  const { width, height } = pngSize(buf);
  const [depth, type = 0, , , interlacing] = buf.subarray(FORMAT_OFFSET);
  const samples = SAMPLES[type];
  if (depth !== 8 || !samples || interlacing !== 0 || width === 0 || height === 0) {
    throw new ToolError('internal', `This kind of PNG image cannot be decoded: ${width}x${height}, ${depth} bits, `
      + `colour type ${type}, interlacing ${interlacing}`);
  }
  const chunks = readChunks(buf);
  const rows = unfilter(inflateRows(chunks.get('IDAT'), height * (width * samples + 1)), width * samples, samples);
  const colours = type === PALETTE ? readPalette(chunks) : undefined;
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const at = i * samples;
    const to = i * 4;
    if (colours) {
      const from = rows[at]! * 4;
      if (from >= colours.length) throw new ToolError('internal', 'PNG image with a colour outside its palette');
      colours.copy(rgba, to, from, from + 4);
      continue;
    }
    const isGrey = samples < 3;
    rgba[to] = rows[at]!;
    rgba[to + 1] = rows[isGrey ? at : at + 1]!;
    rgba[to + 2] = rows[isGrey ? at : at + 2]!;
    rgba[to + 3] = samples % 2 === 0 ? rows[at + samples - 1]! : 255;
  }
  return { width, height, rgba };
}

/** The data of the chunks, by type. Those of the same type follow each other. */
function readChunks(buf: Buffer): Map<string, Buffer> {
  const parts = new Map<string, Buffer[]>();
  for (const { type, data } of chunksOf(buf)) {
    const others = parts.get(type);
    if (others) others.push(data);
    else parts.set(type, [data]);
  }
  return new Map([...parts].map(([type, data]) => [type, Buffer.concat(data)]));
}

/** The chunks up to the end of the image. */
function* chunksOf(buf: Buffer): Generator<Chunk> {
  for (let at = PNG_SIGNATURE.length; at + 8 <= buf.length;) {
    const type = buf.toString('latin1', at + 4, at + 8);
    if (type === 'IEND') return;
    const start = at + 8;
    const end = start + buf.readUInt32BE(at);
    yield { type, data: buf.subarray(start, end) };
    // After a checksum of 4 bytes.
    at = end + 4;
  }
}

function inflateRows(data: Buffer = Buffer.alloc(0), size: number): Buffer {
  let rows: Buffer;
  try {
    rows = inflateSync(data, { maxOutputLength: size });
  } catch (e) {
    throw new ToolError('internal', `PNG image damaged: ${(e as Error).message}`);
  }
  if (rows.length === size) return rows;
  throw new ToolError('internal', `PNG image damaged: ${rows.length} bytes of pixels instead of ${size}`);
}

/** Gives the bytes of the pixels, without the filter that starts each row. */
function unfilter(data: Buffer, rowLength: number, samples: number): Buffer {
  const height = data.length / (rowLength + 1);
  const rows = Buffer.alloc(rowLength * height);
  for (let y = 0; y < height; y++) {
    const from = y * (rowLength + 1) + 1;
    const to = y * rowLength;
    const filter = data[from - 1]!;
    if (filter > 4) throw new ToolError('internal', `PNG image damaged: there is no filter ${filter}`);
    for (let x = 0; x < rowLength; x++) {
      const left = x >= samples ? rows[to + x - samples]! : 0;
      const up = y > 0 ? rows[to + x - rowLength]! : 0;
      const corner = x >= samples && y > 0 ? rows[to + x - rowLength - samples]! : 0;
      // Only keeps the lowest 8 bits.
      rows[to + x] = data[from + x]! + predict(filter, left, up, corner);
    }
  }
  return rows;
}

function predict(filter: number, left: number, up: number, corner: number): number {
  switch (filter) {
    case 1: return left;
    case 2: return up;
    case 3: return (left + up) >> 1;
    case 4: {
      const estimate = left + up - corner;
      const byLeft = Math.abs(estimate - left);
      const byUp = Math.abs(estimate - up);
      const byCorner = Math.abs(estimate - corner);
      if (byLeft <= byUp && byLeft <= byCorner) return left;
      return byUp <= byCorner ? up : corner;
    }
    default: return 0;
  }
}

/** The colours of a palette, on four bytes each. */
function readPalette(chunks: Map<string, Buffer>): Buffer {
  const [colours = Buffer.alloc(0), alphas = Buffer.alloc(0)] = [chunks.get('PLTE'), chunks.get('tRNS')];
  return Buffer.from(Array.from({ length: Math.floor(colours.length / 3) }, (_, i) => (
    [...colours.subarray(i * 3, i * 3 + 3), alphas[i] ?? 255]
  )).flat());
}
