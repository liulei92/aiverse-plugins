'use strict';

const { CODES, fail } = require('./errors');

function requireString(args, key) {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw fail(CODES.PARAM_INVALID, `缺少参数 ${key}`);
  }
  return value.trim();
}

function optionalString(args, key) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw fail(CODES.PARAM_INVALID, `参数 ${key} 必须是字符串`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalInteger(args, key, min, max) {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw fail(CODES.PARAM_INVALID, `参数 ${key} 必须是整数`);
  }
  if (value < min || value > max) {
    throw fail(CODES.PARAM_INVALID, `参数 ${key} 超出范围 ${min}–${max}`);
  }
  return value;
}

function optionalEnum(args, key, values) {
  const value = optionalString(args, key);
  if (value === undefined) return undefined;
  if (!values.includes(value)) {
    throw fail(CODES.PARAM_INVALID, `参数 ${key} 只能是 ${values.join(' / ')}`);
  }
  return value;
}

module.exports = { requireString, optionalString, optionalInteger, optionalEnum };