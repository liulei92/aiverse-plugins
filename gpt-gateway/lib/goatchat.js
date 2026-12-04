'use strict';

/**
 * goatchat 生图适配器。
 *
 * 协议来自 lza6/Chat-AI-APP-2api 仓库调研（demo_server.py 已核对）：
 * 设备注册换永久 JWT（exp 2038，本地缓存 30 天兜底刷新）→ Journey AI IMAGE bot
 * 建会话 → 发消息 → 取 BOT 消息的 messageImages[0]。只走 IMAGE bot，
 * TEXT bot 有 Boost 订阅墙（422 code=101057）。
 */

const crypto = require('crypto');
const httpx = require('./http');
const config = require('./config');
const { UpstreamError, classify } = require('./errors');

const AUTH_URL = 'https://api.goatchat.ai/v1/auth';
const API_BASE = 'https://api.goatchat.ai/v1';
const IMAGE_BOT_ID = 'd31f578d-b9b3-40c9-aa17-740bbc20c272'; // Journey AI (IMAGE)
const MESSAGE_TIMEOUT = 180000; // 生图慢，demo_server 也用 180s
const TOKEN_TTL = 30 * 24 * 3600 * 1000; // token 本身 exp 2038，30 天兜底刷新

/** 设备注册换 token；成功后缓存到配置。force=true 强制重新注册。 */
async function getToken(force) {
  const cfg = config.read();
  const gc = cfg.goatchat || {};
  if (!force && gc.token && gc.tokenAt && Date.now() - gc.tokenAt < TOKEN_TTL) return gc.token;

  const body = {
    osName: 'android',
    osVersion: '14',
    userDevice: {
      buildNumber: 51,
      appVersionName: '1.4.1',
      deviceId: `${crypto.randomUUID()}0`,
      deviceLocale: 'en',
      deviceManufacturer: 'Google',
      deviceModel: 'Pixel 8',
      operatorName: 'T-Mobile',
      osName: 'android',
      osVersion: '1.4.1',
      deviceType: 'PHONE',
    },
    userId: crypto.randomUUID(),
  };
  const res = await httpx.postJson(AUTH_URL, body, null, 60000);
  if (res.status !== 200) throw classify(res.status, res.text);
  let token = '';
  try {
    token = JSON.parse(res.text).data.token;
  } catch (e) {
    token = '';
  }
  if (!token) throw new UpstreamError('upstream', 'goatchat 设备注册未返回 token');
  config.write({ goatchat: { token, tokenAt: Date.now() } });
  return token;
}

async function generateOne(prompt) {
  const token = await getToken();

  const chatRes = await httpx.get(
    `${API_BASE}/bots/${IMAGE_BOT_ID}/chat`,
    { authorization: `Bearer ${token}` },
    60000,
  );
  if (chatRes.status !== 200) throw classify(chatRes.status, chatRes.text);
  let chatId = '';
  try {
    chatId = JSON.parse(chatRes.text).data.id;
  } catch (e) {
    chatId = '';
  }
  if (!chatId) throw new UpstreamError('upstream', 'goatchat 建会话失败');

  const msgRes = await httpx.postJson(
    `${API_BASE}/chats/${chatId}/message`,
    { message: prompt },
    { authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    MESSAGE_TIMEOUT,
  );
  if (msgRes.status !== 200) throw classify(msgRes.status, msgRes.text);

  let data = null;
  try {
    data = JSON.parse(msgRes.text).data;
  } catch (e) {
    data = null;
  }
  const msgs = (data && data.messages) || [];
  const bot = msgs.find((m) => m && m.sender === 'BOT');
  const img = bot && Array.isArray(bot.messageImages) ? bot.messageImages[0] : null;
  if (!img || !img.imageUrl) {
    throw new UpstreamError('upstream', `goatchat 未返回图片：${JSON.stringify(data).slice(0, 200)}`);
  }
  return {
    url: img.imageUrl,
    revised_prompt: String(bot.text || '').trim(),
    width: Number(img.width) || 0,
    height: Number(img.height) || 0,
  };
}

/**
 * 生图，n>1 循环调用（goatchat 一次一张）。
 * 单张失败不阻断其余；全失败才抛最后一个错误。
 * @returns {Promise<Array<{url, revised_prompt, width, height}>>}
 */
async function generateImage(prompt, n) {
  const text = String(prompt || '').trim();
  if (!text) throw new UpstreamError('client', '生图提示词不能为空');
  const count = Math.max(1, Math.min(4, Number(n) || 1));

  const out = [];
  let lastErr = null;
  for (let i = 0; i < count; i++) {
    try {
      out.push(await generateOne(text));
    } catch (e) {
      lastErr = e;
    }
  }
  if (out.length === 0) throw lastErr || new UpstreamError('upstream', 'goatchat 生图失败');
  return out;
}

module.exports = { generateImage, getToken, IMAGE_BOT_ID };
