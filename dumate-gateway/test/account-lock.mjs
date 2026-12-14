import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { acquire, size } = require('../lib/account-lock.js');

async function rejected(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('预期 Promise 拒绝');
}

async function test(name, fn) {
  await fn();
  console.log(`PASS ${name}`);
}

await test('同账号按 FIFO 顺序获得锁', async () => {
  const releaseFirst = await acquire('fifo');
  const order = [];
  const second = acquire('fifo').then((release) => {
    order.push('second');
    return release;
  });
  const third = acquire('fifo').then((release) => {
    order.push('third');
    return release;
  });

  releaseFirst();
  const releaseSecond = await second;
  assert.deepEqual(order, ['second']);
  releaseSecond();
  const releaseThird = await third;
  assert.deepEqual(order, ['second', 'third']);
  releaseThird();
});

await test('不同账号可并行持锁', async () => {
  const releaseA = await acquire('parallel-a');
  const releaseB = await acquire('parallel-b');
  releaseA();
  releaseB();
});

await test('排队取消会跳过该等待者', async () => {
  const releaseFirst = await acquire('cancel');
  const controller = new AbortController();
  const canceled = acquire('cancel', { signal: controller.signal });
  const next = acquire('cancel');

  controller.abort();
  const error = await rejected(canceled);
  assert.equal(error.name, 'AbortError');
  releaseFirst();
  const releaseNext = await next;
  releaseNext();
});

await test('等待超时会跳过等待者且不释放 active 锁', async () => {
  const releaseActive = await acquire('timeout');
  const timedOut = acquire('timeout', { timeoutMs: 10 });
  const afterTimeout = acquire('timeout');

  const error = await rejected(timedOut);
  assert.equal(error.message, '等待账号空闲超时');
  assert.equal(error.code, 'ACCOUNT_QUEUE_TIMEOUT');

  let obtained = false;
  const observed = afterTimeout.then((release) => {
    obtained = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(obtained, false);

  releaseActive();
  const releaseNext = await observed;
  releaseNext();
});

await test('重复 release 安全且不会越过当前 active 锁', async () => {
  const releaseFirst = await acquire('idempotent');
  const second = acquire('idempotent');
  const third = acquire('idempotent');

  releaseFirst();
  releaseFirst();
  const releaseSecond = await second;
  let thirdObtained = false;
  const observedThird = third.then((release) => {
    thirdObtained = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(thirdObtained, false);
  releaseSecond();
  const releaseThird = await observedThird;
  releaseThird();
});

await test('预先中断的 signal 立即拒绝且不入队', async () => {
  const releaseActive = await acquire('pre-aborted');
  const controller = new AbortController();
  const reason = new Error('caller canceled');
  controller.abort(reason);

  assert.equal(await rejected(acquire('pre-aborted', { signal: controller.signal })), reason);
  releaseActive();
});

await test('队尾取消后重新入队不会提前获得锁', async () => {
  const releaseActive = await acquire('tail-cancel');
  const releaseMiddlePromise = acquire('tail-cancel');
  const controller = new AbortController();
  const canceledTail = acquire('tail-cancel', { signal: controller.signal });
  controller.abort();
  assert.equal((await rejected(canceledTail)).name, 'AbortError');

  let reentered = false;
  const releaseReenteredPromise = acquire('tail-cancel').then((release) => {
    reentered = true;
    return release;
  });
  releaseActive();
  const releaseMiddle = await releaseMiddlePromise;
  await Promise.resolve();
  assert.equal(reentered, false);
  releaseMiddle();
  const releaseReentered = await releaseReenteredPromise;
  releaseReentered();
});

await test('大量不同账号释放后回收所有队列条目', async () => {
  for (let index = 0; index < 1000; index += 1) {
    const release = await acquire(`many-${index}`);
    release();
  }
  assert.equal(size(), 0);
});

assert.equal(size(), 0);
console.log('全部账号锁测试通过');
