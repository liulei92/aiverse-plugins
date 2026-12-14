import assert from 'node:assert/strict';
import pointsModule from '../lib/points.js';

const { applySnapshot } = pointsModule;
const baseline = {
  credit: 100,
  packCount: 2,
  packSignature: '[{"totalPoints":100,"expireDate":2000}]',
  expiringAt: 2_000_000,
  expiringPoints: 100,
};

function account() {
  return { uid: 'user-1234' };
}

function snapshot(overrides = {}) {
  return { ...baseline, ...overrides };
}

{
  const value = account();
  const event = applySnapshot(value, snapshot(), 1_000_000);
  assert.deepEqual(event, {
    kind: 'points',
    account: '1234',
    from: null,
    to: 100,
    delta: 0,
    sinceAt: 1_000_000,
    packs: 2,
  });
  assert.equal(value.consumed, 0);
  assert.equal(value.consumedSince, 1_000_000);
  assert.equal(value.lastCredit, 100);
  assert.equal(value.credit, undefined);
}

{
  const value = account();
  applySnapshot(value, snapshot(), 1_000_000);
  const first = applySnapshot(value, snapshot({ credit: 99.9 }), 1_100_000);
  const second = applySnapshot(value, snapshot({ credit: 99.8 }), 1_200_000);
  assert.equal(first.delta, 0.1);
  assert.equal(second.delta, 0.1);
  assert.equal(value.consumed, 0.2);
  assert.equal(value.lastCredit, 99.8);
}

{
  const value = account();
  applySnapshot(value, snapshot(), 1_000_000);
  applySnapshot(value, snapshot({ credit: 99 }), 1_100_000);
  const rise = applySnapshot(value, snapshot({ credit: 120 }), 1_200_000);
  const decline = applySnapshot(value, snapshot({ credit: 119 }), 1_300_000);
  assert.equal(rise.delta, 0);
  assert.equal(decline.delta, 1);
  assert.equal(value.consumed, 2);
}

{
  const value = account();
  applySnapshot(value, snapshot(), 1_000_000);
  const changedCount = applySnapshot(value, snapshot({ credit: 90, packCount: 3 }), 1_100_000);
  const next = applySnapshot(value, snapshot({ credit: 89, packCount: 3 }), 1_200_000);
  assert.equal(changedCount.delta, 0);
  assert.equal(next.delta, 1);
}

{
  const value = account();
  applySnapshot(value, snapshot(), 1_000_000);
  const exchanged = applySnapshot(
    value,
    snapshot({ credit: 90, packSignature: '[{"totalPoints":120,"expireDate":2100}]' }),
    1_100_000,
  );
  const next = applySnapshot(
    value,
    snapshot({ credit: 89, packSignature: '[{"totalPoints":120,"expireDate":2100}]' }),
    1_200_000,
  );
  assert.equal(exchanged.delta, 0);
  assert.equal(next.delta, 1);
}

{
  const value = account();
  applySnapshot(value, snapshot(), 1_000_000);
  const crossed = applySnapshot(value, snapshot({ credit: 90 }), 2_000_000);
  const stillExpired = applySnapshot(value, snapshot({ credit: 89 }), 2_100_000);
  assert.equal(crossed.delta, 0);
  assert.equal(stillExpired.delta, 0);
}

{
  const value = account();
  applySnapshot(value, snapshot(), 1_000_000);
  const noExpiringBalance = applySnapshot(
    value,
    snapshot({ credit: 90, expiringPoints: 0 }),
    1_100_000,
  );
  assert.equal(noExpiringBalance.delta, 0);
  assert.equal(applySnapshot(value, snapshot({ credit: 89 }), 1_200_000).delta, 1);
}

{
  const value = account();
  applySnapshot(value, snapshot(), 1_000_000);
  const before = structuredClone(value);
  for (const invalid of [null, NaN, -1, Infinity, 'bad']) {
    assert.equal(applySnapshot(value, snapshot({ credit: invalid }), 1_100_000), null);
    assert.deepEqual(value, before);
  }
  for (const key of ['packCount', 'expiringAt', 'expiringPoints']) {
    assert.equal(applySnapshot(value, snapshot({ [key]: NaN }), 1_100_000), null);
    assert.deepEqual(value, before);
  }
  assert.equal(applySnapshot(value, snapshot({ packSignature: null }), 1_100_000), null);
  assert.deepEqual(value, before);
}

{
  const value = account();
  const first = applySnapshot(value, { credit: 50 }, 1_000_000);
  assert.equal(first.delta, 0);
  assert.equal(first.packs, 0);
  assert.equal(value.lastPackSignature, null);
  const second = applySnapshot(value, snapshot({ credit: 49 }), 1_100_000);
  assert.equal(second.delta, 0);
  assert.equal(value.consumed, 0);
}

{
  const value = account();
  const start = 1_000_000;
  applySnapshot(value, snapshot(), start);
  applySnapshot(value, snapshot({ credit: 99 }), start + 1);
  applySnapshot(value, snapshot({ credit: 97 }), start + 2);
  const event = applySnapshot(value, snapshot({ credit: 96 }), start + 3);
  assert.equal(value.consumed, 4);
  assert.equal(value.consumedSince, start);
  assert.equal(event.sinceAt, start);
}

console.log('points tests passed');
