'use strict';

/** 插件运行期的账号级 FIFO 队列；模型、图片、积分、签到共用。 */
const tails = new Map();

async function acquire(uid) {
  const key = String(uid || '');
  if (!key) return () => {};
  const previous = tails.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const tail = previous.catch(() => {}).then(() => current);
  tails.set(key, tail);
  await previous.catch(() => {});
  return () => {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  };
}

async function run(uid, operation) {
  const release = await acquire(uid);
  try {
    return await operation();
  } finally {
    release();
  }
}

module.exports = { acquire, run };
