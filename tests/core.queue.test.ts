import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Queue } from '../src/core/queue.js';

test('a queue does one thing at a time in order, whatever fails, and is idle after the last one', async () => {
  const queue = new Queue();
  const done: string[] = [];
  const work = (name: string, ms: number) => async () => {
    done.push(`${name} begins`);
    await sleep(ms);
    done.push(`${name} ends`);
    if (name === 'second') throw new Error('boom');
    return name;
  };
  const results = Promise.allSettled([
    queue.add(work('first', 30)), queue.add(work('second', 10)), queue.add(work('third', 0)),
  ]);
  await queue.idle;
  assert.deepEqual(done, ['first', 'second', 'third'].flatMap((name) => [`${name} begins`, `${name} ends`]));
  assert.deepEqual((await results).map((result) => (
    result.status === 'fulfilled' ? result.value : result.reason.message
  )), ['first', 'boom', 'third']);
});
