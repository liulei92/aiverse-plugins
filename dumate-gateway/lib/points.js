'use strict';

function cents(value) {
  return Math.round(value * 100);
}

function readAmount(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function applySnapshot(account, points, now = Date.now()) {
  if (!account || typeof account !== 'object' || !points || typeof points !== 'object') return null;

  const creditValue = readAmount(points.credit);
  if (creditValue === null) return null;

  const hasPackCount = Object.prototype.hasOwnProperty.call(points, 'packCount');
  const hasSignature = Object.prototype.hasOwnProperty.call(points, 'packSignature');
  const hasExpiringAt = Object.prototype.hasOwnProperty.call(points, 'expiringAt');
  const hasExpiringPoints = Object.prototype.hasOwnProperty.call(points, 'expiringPoints');
  const packCountValue = hasPackCount ? readAmount(points.packCount) : null;
  const expiringAtValue = hasExpiringAt ? readAmount(points.expiringAt) : null;
  const expiringPointsValue = hasExpiringPoints ? readAmount(points.expiringPoints) : null;

  if (
    (hasPackCount && (packCountValue === null || !Number.isInteger(packCountValue))) ||
    (hasSignature && typeof points.packSignature !== 'string') ||
    (hasExpiringAt && expiringAtValue === null) ||
    (hasExpiringPoints && expiringPointsValue === null)
  ) {
    return null;
  }

  const timestamp = Number.isFinite(now) && now >= 0 ? now : Date.now();
  const creditCents = cents(creditValue);
  const previousCreditCents = readAmount(account.lastCredit);
  const previousPackCount = readAmount(account.packCount);
  const previousExpiringAt = readAmount(account.lastExpiringAt);
  const previousExpiringPoints = readAmount(account.lastExpiringPoints);
  const hasContinuity =
    previousCreditCents !== null &&
    previousPackCount !== null &&
    previousExpiringAt !== null &&
    previousExpiringPoints !== null &&
    typeof account.lastPackSignature === 'string' &&
    hasPackCount &&
    hasSignature &&
    hasExpiringAt &&
    hasExpiringPoints &&
    account.lastPackSignature === points.packSignature &&
    previousPackCount === packCountValue &&
    previousExpiringAt === expiringAtValue &&
    timestamp < previousExpiringAt &&
    expiringPointsValue > 0;

  const previousCents = previousCreditCents === null ? null : cents(previousCreditCents);
  const isRise = previousCents !== null && creditCents > previousCents;
  let deltaCents = 0;
  if (hasContinuity && !isRise && previousCents > creditCents) {
    deltaCents = previousCents - creditCents;
  }

  const consumedValue = readAmount(account.consumed);
  const consumedCents = (consumedValue === null ? 0 : cents(consumedValue)) + deltaCents;
  const firstSnapshot = !(Number(account.consumedSince) > 0);
  const sinceAt = firstSnapshot ? timestamp : account.consumedSince;

  account.consumed = consumedCents / 100;
  account.consumedSince = sinceAt;
  account.lastCredit = creditCents / 100;
  account.packCount = hasPackCount ? packCountValue : 0;
  account.lastPackSignature = hasSignature ? points.packSignature : null;
  account.lastExpiringAt = hasExpiringAt ? expiringAtValue : null;
  account.lastExpiringPoints = hasExpiringPoints ? cents(expiringPointsValue) / 100 : null;

  return {
    kind: 'points',
    account: String(account.uid || '').slice(-4),
    from: previousCents === null ? null : previousCents / 100,
    to: creditCents / 100,
    delta: deltaCents / 100,
    sinceAt,
    packs: account.packCount,
  };
}

module.exports = { applySnapshot };
