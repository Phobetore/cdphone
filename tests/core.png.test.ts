import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolError } from '../src/core/errors.js';
import { decodePng, pngSize } from '../src/core/png.js';
import { chunk, png } from './helpers/png.js';

const png3x2 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAC0lEQVR4nGNgwAQAABQAAX3+Hu4AAAAASUVORK5CYII=', 'base64');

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
