import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ToolError } from '../src/core/errors.js';
import { pngSize } from '../src/core/png.js';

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
