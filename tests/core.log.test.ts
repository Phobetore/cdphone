import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { forLog } from '../src/core/log.js';

test('forLog keeps the origin and the path of an address only', () => {
  for (const [text, expected] of [
    ['http://localhost:4780/a/b.html', 'http://localhost:4780/a/b.html'],
    ['https://user:secret@example.com/reset?token=secret#secret', 'https://example.com/reset'],
    ['https://example.com?token=secret', 'https://example.com'],
    ['file:///C:/a.html#secret', 'file:///C:/a.html'],
    ['data:text/html,<title>secret</title> secret', 'data:...'],
    ['data:,secret', 'data:...'],
    ['about:blank', 'about:blank'],
    ['A did not open http://h/a?t=secret: Error: no app for { dat=http://h/a?t=secret flg=0x1 }',
      'A did not open http://h/a Error: no app for { dat=http://h/a flg=0x1 }'],
    ["adb shell am start -d 'http://h/a?t=secret&b=1' -p com.example did not finish",
      "adb shell am start -d 'http://h/a -p com.example did not finish"],
    ['connect ECONNREFUSED 127.0.0.1:9222', 'connect ECONNREFUSED 127.0.0.1:9222'],
  ] as const) {
    assert.equal(forLog(text), expected);
  }
});

test('forLog takes no time on a very long address, which any site can give to its page', () => {
  for (const [address, expected] of [
    [`data:text/html;base64,${'a'.repeat(1_000_000)}`, /^data:\.\.\.$/],
    [`https://h/${'data:'.repeat(200_000)}`, /^https:\/\/h\/data:/],
  ] as const) {
    // Nothing else can stop a regular expression that is running.
    assert.match(runInNewContext('forLog(address)', { forLog, address }, { timeout: 2000 }), expected);
  }
});
