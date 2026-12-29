import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32, inflateSync } from 'node:zlib';
import { ToolError } from '../src/core/errors.js';
import { cropPng, decodePng, pngSize } from '../src/core/png.js';
import { chunk, png } from './helpers/png.js';

const png3x2 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=', 'base64',
);

const isInternal = (e: unknown) => e instanceof ToolError && e.code === 'internal';

test('reads the size of a 3x2 PNG', () => {
  assert.deepEqual(pngSize(png3x2), { width: 3, height: 2 });
});

test('rejects data without a PNG signature', () => {
  assert.throws(() => pngSize(Buffer.from('abc')), isInternal);
  assert.throws(() => pngSize(Buffer.alloc(64)), isInternal);
});

test('rejects a PNG cut before its dimensions', () => {
  assert.throws(() => pngSize(png3x2.subarray(0, 20)), isInternal);
});

const pixels = (image: Buffer) => {
  const { width, height, rgba } = decodePng(image);
  assert.equal(rgba.length, width * height * 4);
  return Array.from({ length: width * height }, (_, i) => [...rgba.subarray(i * 4, i * 4 + 4)]);
};

test('decodes each type of colour', () => {
  assert.deepEqual(pixels(png3x2), Array.from({ length: 6 }, () => [0, 0, 0, 255]));
  assert.deepEqual(pixels(png(2, 1, [[0, 7, 200]], { colorType: 0 })), [[7, 7, 7, 255], [200, 200, 200, 255]]);
  assert.deepEqual(pixels(png(1, 2, [[0, 1, 2, 3], [0, 4, 5, 6]], { colorType: 2 })), [[1, 2, 3, 255], [4, 5, 6, 255]]);
  assert.deepEqual(pixels(png(2, 1, [[0, 9, 128, 8, 0]], { colorType: 4 })), [[9, 9, 9, 128], [8, 8, 8, 0]]);
  assert.deepEqual(pixels(png(1, 1, [[0, 1, 2, 3, 4]], { colorType: 6 })), [[1, 2, 3, 4]]);
  const palette = chunk('PLTE', Buffer.from([10, 11, 12, 20, 21, 22]));
  const alphas = chunk('tRNS', Buffer.from([64]));
  // The colours without an alpha of their own are opaque.
  assert.deepEqual(pixels(png(3, 1, [[0, 1, 0, 1]], { colorType: 3, extra: [palette, alphas] })), [
    [20, 21, 22, 255], [10, 11, 12, 64], [20, 21, 22, 255],
  ]);
});

test('decodes each filter, and data cut into several chunks', () => {
  // The same two rows of two pixels, written with every filter after a first row without any.
  const above = [10, 20, 30, 40, 50, 60];
  const row = [15, 25, 200, 5, 255, 0];
  const encode = (filter: number) => row.map((value, i) => {
    const [left, up, corner] = [row[i - 3] ?? 0, above[i]!, above[i - 3] ?? 0];
    const estimate = left + up - corner;
    const nearest = [left, up, corner].reduce((best, other) => (
      Math.abs(estimate - other) < Math.abs(estimate - best) ? other : best
    ));
    return (value - [0, left, up, (left + up) >> 1, nearest][filter]!) & 0xff;
  });
  for (const filter of [0, 1, 2, 3, 4]) {
    const image = png(2, 2, [[0, ...above], [filter, ...encode(filter)]], { colorType: 2, idatParts: 3 });
    assert.deepEqual(pixels(image).slice(2), [[15, 25, 200, 255], [5, 255, 0, 255]], `filter ${filter}`);
  }
});

test('reads an image in a time that does not depend on what surrounds its data', () => {
  const startedAt = performance.now();
  // Zeros read as empty chunks: these are tens of thousands.
  const zeros = Buffer.alloc(600_000);
  const image = png(1, 1, [[0, 0]], { colorType: 3, extra: [chunk('PLTE', Buffer.from([1, 2, 3])), zeros] });
  assert.deepEqual(pixels(image), [[1, 2, 3, 255]]);
  // Nothing counts after the end of the image.
  assert.deepEqual(pixels(Buffer.concat([image, chunk('tRNS', Buffer.from([0])), zeros])), [[1, 2, 3, 255]]);
  assert.ok(performance.now() - startedAt < 5000);
});

test('refuses to decode what it does not know, or what is damaged', () => {
  const rows = [[0, 1, 2, 3]];
  const valid = png(1, 1, rows, { colorType: 2 });
  for (const [what, image] of Object.entries({
    'not a PNG': Buffer.alloc(64),
    '16 bits': png(1, 1, [[0, 1, 2, 3, 4, 5, 6]], { colorType: 2, depth: 16 }),
    'interlaced': png(1, 1, rows, { colorType: 2, interlace: 1 }),
    'unknown type of colour': png(1, 1, rows, { colorType: 5 }),
    'palette missing': png(1, 1, [[0, 0]], { colorType: 3 }),
    'colour outside the palette': png(1, 1, [[0, 9]], { colorType: 3, extra: [chunk('PLTE', Buffer.from([1, 2, 3]))] }),
    'unknown filter': png(1, 1, [[7, 1, 2, 3]], { colorType: 2 }),
    'too few rows': png(1, 2, rows, { colorType: 2 }),
    'too many rows': png(1, 1, [...rows, ...rows], { colorType: 2 }),
    'no pixel': png(0, 0, [], { colorType: 2 }),
    'cut': valid.subarray(0, valid.length - 20),
  })) assert.throws(() => decodePng(image), isInternal, what);
});

/** The chunks of an image, after a check of their checksums. */
const chunksOf = (image: Buffer) => {
  const chunks: { type: string; data: Buffer }[] = [];
  for (let at = 8; at < image.length;) {
    const end = at + 8 + image.readUInt32BE(at);
    const type = image.toString('latin1', at + 4, at + 8);
    assert.equal(image.readUInt32BE(end), crc32(image.subarray(at + 4, end)), `the checksum of ${type}`);
    chunks.push({ type, data: image.subarray(at + 8, end) });
    at = end + 4;
  }
  return chunks;
};

test('cropPng keeps the first rows to the bit, whatever their filter, and what else the image says', async () => {
  // One row for each filter, and two to leave out.
  const rows = [0, 1, 2, 3, 4, 4, 0].map((filter, y) => [filter, ...Array.from({ length: 6 }, (_, x) => (
    (y * 41 + x * 17) & 0xff
  ))]);
  const extra = [chunk('pHYs', Buffer.from([0, 0, 11, 19, 0, 0, 11, 19, 1])), chunk('tEXt', Buffer.from('a\0b'))];
  const whole = png(2, 7, rows, { colorType: 2, extra, idatParts: 3 });
  const cropped = await cropPng(whole, 5);
  assert.deepEqual(pngSize(cropped), { width: 2, height: 5 });
  assert.deepEqual(pixels(cropped), pixels(whole).slice(0, 10));

  const chunks = chunksOf(cropped);
  assert.deepEqual(chunks.map(({ type }) => type), ['IHDR', 'pHYs', 'tEXt', 'IDAT', 'IEND']);
  const dataOf = (name: string) => chunks.find(({ type }) => type === name)!.data;
  assert.deepEqual([...inflateSync(dataOf('IDAT'))], rows.slice(0, 5).flat());
  assert.deepEqual([...dataOf('IHDR').subarray(8)], [8, 2, 0, 0, 0]);
  assert.equal(dataOf('tEXt').toString(), 'a\0b');
});

test('cropPng also cuts the images whose pixels do not take whole bytes, or take more of them', async () => {
  for (const [colorType, depth, rowLength] of [[0, 1, 2], [3, 4, 5], [2, 16, 54], [6, 8, 36]] as const) {
    const rows = Array.from({ length: 3 }, (_, y) => [0, ...Array.from({ length: rowLength }, (_, x) => y * 60 + x)]);
    const cropped = await cropPng(png(9, 3, rows, { colorType, depth }), 2);
    const { data } = chunksOf(cropped).find(({ type }) => type === 'IDAT')!;
    assert.deepEqual([...inflateSync(data)], rows.slice(0, 2).flat(), `type ${colorType}, ${depth} bits`);
  }
});

test('cropPng gives back as it is an image that is not higher, or that it cannot cut', async () => {
  const rows = [[0, 1, 2, 3], [0, 4, 5, 6]];
  const valid = png(1, 2, rows, { colorType: 2 });
  for (const [what, image, height] of [
    ['as high', valid, 2],
    ['less high', valid, 3],
    ['no height', valid, 0],
    ['an unknown height', valid, NaN],
    ['interlaced', png(1, 2, rows, { colorType: 2, interlace: 1 }), 1],
    ['unknown type of colour', png(1, 2, rows, { colorType: 5 }), 1],
    ['too few rows', png(1, 3, rows, { colorType: 2 }), 1],
    ['too many rows', png(1, 2, [...rows, ...rows], { colorType: 2 }), 1],
    ['cut', valid.subarray(0, valid.length - 20), 1],
  ] as const) assert.equal(await cropPng(image, height), image, what);
});
