import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { addressForMessage, excerptOf, withoutLogins } from '../src/core/text.js';

test('withoutLogins takes the name and the password out of each address, and nothing else', () => {
  for (const [text, expected] of [
    ['http://ann:hunter2@example.com/a?b=c@d#e', 'http://example.com/a?b=c@d#e'],
    ['Error: late\n    at http://ann:p%27w%40d@h:80/a.js:1:2\n    at wss://token@h/', (
      'Error: late\n    at http://h:80/a.js:1:2\n    at wss://h/'
    )],
    ["http://ann:it's@me@example.com", 'http://example.com'],
    [
      '{"site":"http://example.com","mail":"ann@example.com"}',
      '{"site":"http://example.com","mail":"ann@example.com"}',
    ],
    ["['http://example.com','ann@example.com']", "['http://example.com','ann@example.com']"],
    ['https://example.com/@ann, or ann@example.com', 'https://example.com/@ann, or ann@example.com'],
  ] as const) assert.equal(withoutLogins(text), expected);
});

test('withoutLogins takes no time on a long text', () => {
  for (const text of ['http://'.repeat(100_000), `http://${'a'.repeat(100_000)}`, "'a://'b".repeat(100_000)]) {
    // Nothing else can stop a regular expression that is running.
    assert.equal(runInNewContext('withoutLogins(text)', { withoutLogins, text }, { timeout: 2000 }), text);
  }
});

test('a login is left out of a text that is cut before its end', () => {
  const token = 'S3cret'.repeat(100);
  assert.equal(excerptOf(`Loading http://ann:${token}@h/a`), 'Loading http://h/a');
  assert.equal(excerptOf(`http://ann:${token}@h/${'a'.repeat(300)}`), `http://h/${'a'.repeat(191)}...`);
  assert.equal(excerptOf(`Leave http://ann:${token}@h/?`, 12), 'Leave http:/...');
  // What follows is known to be missing.
  assert.equal(withoutLogins(`at http://h/a and http://ann:${token}`, { isCut: true }), 'at http://h/a and http://');
  assert.equal(withoutLogins('at http://h/a', { isCut: true }), 'at http://h/a');
});

test('addressForMessage leaves out all that can be a login when the address makes no sense', () => {
  for (const [address, expected] of [
    ['http://ann:hunter2@h/a', 'http://h/a'],
    ['http:ann:hunter2@h:1/a', 'http://h:1/a'],
    ['http://ann:hun#ter2@h/a', '...@h/a'],
    ['http://ann:hun/ter2@h/a', '...@h/a'],
    ['http://ann:hun?ter2@h/a', '...@h/a'],
    ['http://ann:hun\\ter2@h/a', '...@h/a'],
    ['ann:hunter2@h:5199', '...@h:5199'],
    ['ftp://ann:hunter2@h/', '...@h/'],
    // These ones are fine as they are.
    ['http://localhost:5173/@vite/client?mail=ann@a.com', 'http://localhost:5173/@vite/client?mail=ann@a.com'],
    ['http://[::1]:5173/@vite/client', 'http://[::1]:5173/@vite/client'],
    ['node_modules/@scope/demo/index.html', 'node_modules/@scope/demo/index.html'],
    ['D:\\work\\me@corp\\page.html', 'D:\\work\\me@corp\\page.html'],
    ['logo@2x.html', 'logo@2x.html'],
    ['//ann@example.com', '//ann@example.com'],
    ['data:text/html,ann@example.com', 'data:text/html,ann@example.com'],
    ['index.html', 'index.html'],
    [`http://h/${'a'.repeat(300)}`, `http://h/${'a'.repeat(191)}...`],
  ] as const) assert.equal(addressForMessage(address), expected);
  // It can also look right, with a site and its port in place of the name and the password.
  for (const address of ['http://ann:12#34@h/a', 'http://ann:80?34@h/a', 'http:ann:/34@h/a', 'http://ann:12\\34@h/a']) {
    assert.equal(addressForMessage(address), '...@h/a');
  }
  assert.equal(addressForMessage('http://ann.b:12#34@h/a'), 'http://ann.b:12#34@h/a');
  assert.equal(addressForMessage('http://ann.b:12#34@h/a', { isWrong: true }), '...@h/a');
  for (const address of ['http://exmaple.com/a', 'http://medium.invalid/@ann/a', 'https://h/a?mail=ann@b.com']) {
    assert.equal(addressForMessage(address, { isWrong: true }), address);
  }
  // On a command line, a space can cut it.
  assert.equal(addressForMessage('ter2@h', { start: 'ann:hun' }), '...@h');
  assert.equal(addressForMessage('logo@2x.html', { start: 'C:\\a.html' }), 'logo@2x.html');
});
