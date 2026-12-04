'use strict';

/**
 * 插件本地日志：dataDir/gateway.log，按行追加，超限保留尾部。
 * 配置页可读可清；凭证不落日志，签名参数落盘前脱敏。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');

const MAX_BYTES = 256 * 1024;
const KEEP_LINES = 200;

function logFile() {
  return path.join(config.dataDir(), 'gateway.log');
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function write(level, message) {
  const text = String(message == null ? '' : message);
  if (!text) return;
  const masked = text.replace(/(X-Amz-Signature=)[0-9a-f]+/gi, '$1***');
  const line = `${timestamp()} [${level}] ${masked}\n`;
  try {
    fs.appendFileSync(logFile(), line);
    const st = fs.statSync(logFile());
    if (st.size > MAX_BYTES) {
      const lines = fs.readFileSync(logFile(), 'utf8').split('\n');
      fs.writeFileSync(logFile(), lines.slice(-KEEP_LINES).join('\n'));
    }
  } catch (e) {
    // 日志失败不影响业务
  }
}

/** 读取最近的日志行（按行裁剪）。 */
function read(limit) {
  const n = Math.max(1, Math.min(500, Number(limit) || 200));
  try {
    const lines = fs.readFileSync(logFile(), 'utf8').split('\n').filter((l) => l.trim());
    return lines.slice(-n).join('\n');
  } catch (e) {
    return '';
  }
}

function clear() {
  try {
    if (fs.existsSync(logFile())) fs.writeFileSync(logFile(), '');
  } catch (e) {
    // ignore
  }
}

module.exports = {
  write,
  info: (m) => write('info', m),
  warn: (m) => write('warn', m),
  error: (m) => write('error', m),
  read,
  clear,
};
