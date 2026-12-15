'use strict';

const chains = new Map();

async function acquire(uid) {
  const key = String(uid);
  const previous = chains.get(key) || Promise.resolve();
  let releaseGate;
  const current = new Promise((resolve) => { releaseGate = resolve; });
  const tail = previous.catch(() => {}).then(() => current);
  chains.set(key, tail);
  await previous.catch(() => {});
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    if (chains.get(key) === tail) chains.delete(key);
  };
}

module.exports = { acquire };
