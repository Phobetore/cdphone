import assert from 'node:assert/strict';
import { ToolError, type ErrorCode } from '../../src/core/errors.js';

/** A check for assert.throws and assert.rejects. */
export const failsWith = (code: ErrorCode, message = /./) => (e: unknown) => {
  assert.ok(e instanceof ToolError, String(e));
  assert.equal(e.code, code);
  assert.match(e.message, message);
  return true;
};
