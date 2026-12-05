'use strict';

const { resolve } = require('./resolve');

/**
 * 解析并入库：工具与页面共用这一步，只有最外层序列化不同。
 * 返回 resource 与 resourceId，调用方决定回传哪些字段（直链永远不出口）。
 */
async function parseAndStore(link, options, ctx) {
  const result = await resolve(link, options, ctx);
  const stored = ctx.resources.put(result.resource);
  return { ...result, resourceId: stored.id };
}

module.exports = { parseAndStore };