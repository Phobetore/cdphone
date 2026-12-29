import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isOn, slugIn } from '../src/drivers/names.js';
import { nameAmong } from '../src/drivers/phones.js';

test('an id is cut after the whole serial number, even one that holds a colon', () => {
  const serial = '192.168.1.5:5555';
  for (const [id, isThere, slug] of [
    [serial, true, ''],
    [`${serial}:chrome`, true, 'chrome'],
    [`${serial}:webview:com.example.shop`, true, 'webview:com.example.shop'],
    ['192.168.1.5:55555:chrome', false, ''],
    ['192.168.1.5', false, ''],
  ] as const) assert.deepEqual([isOn(id, serial), slugIn(id, serial)], [isThere, slug], id);
});

test('only phones that have the same name are called with their serial number too', () => {
  const names = new Map([['A', 'Pixel 8'], ['B', 'Pixel 8'], ['C', 'Redmi A5'], ['D', 'D']]);
  assert.deepEqual(['A', 'B', 'C', 'D', 'E'].map((serial) => nameAmong(names, serial)), [
    'Pixel 8 (A)', 'Pixel 8 (B)', 'Redmi A5', 'D', 'E',
  ]);
});
