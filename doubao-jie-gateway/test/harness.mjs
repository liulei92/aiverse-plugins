import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-jie-harness-'));
process.env.AICODE_DATA_DIR = tmp;
process.env.AICODE_PLUGIN_ID = 'liulei92.doubao-jie-gateway';
process.env.DOUBAO_MIN_GAP_MS = '0';
const require = createRequire(import.meta.url);
const store = require(path.join(root, 'lib/store.js'));
const accounts = require(path.join(root, 'lib/accounts.js'));
const config = require(path.join(root, 'lib/config.js'));
const sessionLib = require(path.join(root, 'lib/doubao-work.js'));
const login = require(path.join(root, 'lib/webview-login.js'));
const gateway = require(path.join(root, 'lib/gateway.js'));
const logs = require(path.join(root, 'lib/logs.js'));
const modelCatalog = require(path.join(root, 'lib/models.js'));
const dynamicCatalog = require(path.join(root, 'lib/model-catalog.js'));
const imagesLib = require(path.join(root, 'lib/images.js'));
const chatLib = require(path.join(root, 'lib/chat.js'));
const responsesLib = require(path.join(root, 'lib/responses.js'));
const responsesHandler = require(path.join(root, 'lib/responses-handler.js'));
const quotaLib = require(path.join(root, 'lib/quota.js'));
const checkinLib = require(path.join(root, 'lib/checkin.js'));
const accountPool = require(path.join(root, 'lib/account-pool.js'));
const accountLock = require(path.join(root, 'lib/account-lock.js'));
const contextLib = require(path.join(root, 'lib/context.js'));
let passed = 0;
function mockHeaders(map = {}) { const lower = {}; for (const [k, v] of Object.entries(map)) lower[String(k).toLowerCase()] = String(v); return { get: (name) => lower[String(name).toLowerCase()] || '' }; }
function mockResponse(status, body, contentType = 'application/json', extraHeaders = {}) { const text = typeof body === 'string' ? body : JSON.stringify(body); return { ok: status >= 200 && status < 300, status, headers: mockHeaders({ 'content-type': contentType, ...extraHeaders }), text: async () => text }; }
function mockBinaryResponse(bytes, status = 200, headers = {}) { return { ok: status >= 200 && status < 300, status, headers: mockHeaders(headers), arrayBuffer: async () => bytes }; }
function imageSse(url) { const payload = { patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: `生成完成 ${url}` } } }] } }] }; return `event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"conv-1"}}\n\nevent: STREAM_CHUNK\ndata: ${JSON.stringify(payload)}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n`; }
function mockStreamResponse(status, chunks, extraHeaders = {}) { const encoder = new TextEncoder(); const list = Array.isArray(chunks) ? chunks : [chunks]; const stream = new ReadableStream({ start(controller) { for (const chunk of list) controller.enqueue(encoder.encode(chunk)); controller.close(); } }); return new Response(stream, { status, headers: { 'content-type': 'text/event-stream', ...extraHeaders } }); }
function chatSse({ content = '', reasoning = '', conversationId = '555', usage = null } = {}) { const blocks = []; if (reasoning) blocks.push({ block_id: 'r1', block_type: 10040, content: { text_block: { text: reasoning } } }); if (content) blocks.push({ block_id: 'b1', block_type: 10000, content: { text_block: { text: content } } }); const events = [`event: SSE_ACK\ndata: ${JSON.stringify({ ack_client_meta: { conversation_id: conversationId } })}\n\n`, `event: FULL_MSG_NOTIFY\ndata: ${JSON.stringify({ message: { user_type: 2, message_id: 'm1', content_block: blocks } })}\n\n`]; if (usage) events.push(`event: STREAM_CHUNK\ndata: ${JSON.stringify({ message_id: 'm1', patch_op: [{ patch_object: 50, patch_value: { ext: { context_window_usage: JSON.stringify(usage) } } }] })}\n\n`); events.push('event: SSE_REPLY_END\ndata: {"end_type":3}\n\n'); return events.join(''); }
function chatFetcher({ uid, bot = 'bot-chat', sse, onCompletion, completionResponse }) { const calls = []; const fetcher = async (url, init = {}) => { const u = new URL(String(url)); calls.push({ u, init }); if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: uid, screen_name: uid } }); if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: bot, config: { web_id: '777777' } } }); if (u.pathname === '/chat/completion') { if (onCompletion) onCompletion(u, init); if (completionResponse) return typeof completionResponse === 'function' ? completionResponse(u, init) : completionResponse; return mockStreamResponse(200, sse); } if (u.pathname === '/im/conversation/batch_del_user_conv') return mockResponse(200, { status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { '555': true } } } }); throw new Error(`unexpected ${u.pathname}`); }; return { fetcher, calls }; }
function clearContexts() { fs.rmSync(path.join(tmp, 'contexts'), { recursive: true, force: true }); }
async function test(name, fn) { clearContexts(); await fn(); passed++; console.log(`PASS ${name}`); }
store.attachMemory();
await accounts.warm();
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
const schema = JSON.parse(fs.readFileSync(path.join(root, 'schemas/empty.input.json'), 'utf8'));
await test('manifest fields/provider/hooks match the independent plugin identity', async () => {
 assert.equal(manifest.id, 'liulei92.doubao-jie-gateway'); assert.equal(manifest.contributes.providers[0].baseUrl, 'http://127.0.0.1:6768/v1'); assert(manifest.contributes.hooks.some(x=>x.event==='plugin.enabled')); assert.equal(schema.type,'object');
});
await test('Cookie parser accepts header prefix and keeps equals in values', async () => {
 assert.deepEqual(sessionLib.parseCookieHeader('Cookie: sessionid=a=b; sessionid_ss=two'), {sessionid:'a=b',sessionid_ss:'two'});
});
await test('WebView Cookie normalization and final URL enforce target domain', async () => {
 assert.deepEqual(sessionLib.normalizeHostCookies({sessionid:'x',noise:'y'}), {sessionid:'x',noise:'y'});
 assert.equal(login.validateFinalUrl('https://www.doubao.com/chat/'), 'https://www.doubao.com/chat/');
 assert.throws(()=>login.validateFinalUrl('https://doubao.com.attacker.invalid/'));
 assert.throws(()=>login.validateFinalUrl('http://www.doubao.com/'));
});
await test('session identity validation uses mocked upstream and validates uid', async () => {
 const calls=[]; const fetcher=async (input,init)=>{const url=String(input);calls.push({url,init});const data=url.includes('/passport/account/info/v2/')?{data:{user_id_str:'12345',screen_name:'豆包用户'}}:{data:{assistant_bot_id:'987'}};return {ok:true,status:200,text:async()=>JSON.stringify(data)};};
 const verified=await sessionLib.validateCookies({sessionid:'secret'}, {fetcher});
 assert.equal(verified.uid,'12345');assert.equal(verified.name,'豆包用户');assert.equal(calls.length,2);assert(calls.every(c=>new URL(c.url).origin==='https://www.doubao.com'));
});
await test('session rejects missing required cookie before network', async () => {
 let called=false;await assert.rejects(()=>sessionLib.validateCookies({other:'x'},{fetcher:async()=>{called=true}}),/sessionid/);assert.equal(called,false);
});
await test('account secrets are isolated, verified, and metadata omits Cookie values', async () => {
 await accounts.update(list=>{list.push(accounts.makeAccount({uid:'u-1001',name:'测试账号',cookies:{sessionid:'private-cookie'}}));});
 const raw=fs.readFileSync(accounts.accountsFile(),'utf8');assert(!raw.includes('private-cookie'));assert(raw.includes('credentialRef'));
 assert.equal(accounts.listAll()[0].cookies.sessionid,'private-cookie');
});
await test('metadata write failure removes new secret and preserves the live account list', async () => {
 const original=accounts.accountsFile(); const dir=path.dirname(original); fs.renameSync(original, original+'.bak');
 try { fs.mkdirSync(original); await assert.rejects(()=>accounts.update(list=>{list.push(accounts.makeAccount({uid:'broken-2',name:'x',cookies:{sessionid:'new-secret'}}));})); assert.deepEqual(accounts.listAll().map(x=>x.uid),['u-1001']); }
 finally { fs.rmdirSync(original); fs.renameSync(original+'.bak',original); }
});
await test('credential storage rejects values beyond host limit', async () => {
 await assert.rejects(()=>store.set('large','x'.repeat(64*1024+1)),e=>e.code==='TOO_LARGE');
});
await test('account update, toggle and remove preserve secret lifecycle', async () => {
 await accounts.update(list=>{list[0].enabled=false;});assert.equal(accounts.listAll()[0].enabled,false);
 await accounts.update(list=>list.splice(0,1));assert.equal(accounts.listAll().length,0);assert.equal(await store.keys().then(x=>x.length),0);
});
await test('models expose stable ids, capabilities, rates, and internal ids', async () => {
 assert.equal(modelCatalog.BASELINE.size,16); const list=modelCatalog.publicModels(modelCatalog.BASELINE); const kimi=list.find(x=>x.id==='kimi-k3.1-pro'); assert(kimi); assert.equal(kimi.internal_id,'person-kimi-k3-1-pro-261111'); assert.equal(kimi.rateText,'0.95x'); assert.equal(typeof kimi.context,'number'); assert.equal(kimi.toolCall,true); assert.equal(kimi.reasoning,true); assert.equal(modelCatalog._internal.slugify('Qwen4 Max','person-qwen4-max'),'qwen-4-max');
});
await test('first-byte timeout defaults to 300 seconds and validates 1..900', async () => {
 assert.equal(config.read().firstByteTimeoutSeconds,300); assert.equal(config.validateFirstByteTimeoutSeconds(1),1); assert.equal(config.validateFirstByteTimeoutSeconds(900),900); assert.throws(()=>config.validateFirstByteTimeoutSeconds(0)); assert.throws(()=>config.validateFirstByteTimeoutSeconds(901)); assert.throws(()=>config.validateFirstByteTimeoutSeconds(1.5));
});
await test('models parse office SSR menu and merge with baseline', async () => {
 const dynamic=modelCatalog.parseModels({data:{modeSelectData:{menuConfV2:{mode_list:{item_list:[{default_conversation_mode:'office',mode_id:3,agent_mode:1,model_list:{item_list:[{model_item_key:'person-test-260101',name:'Test Model',model_extra_params:{total_window_size:123456},reasoning_effort_config:{option_list:[{level:3}],default_level:3},tag_list:[{text:'0.5x'}],conversation_mode_list:['office']}]}}]}}}}}); assert(dynamic); const merged=modelCatalog.mergeCatalogs(dynamic,modelCatalog.BASELINE); assert(merged.has('test')); assert.equal(merged.get('test').context,123456); assert.equal(merged.get('test').rate,0.5);
});
await test('models with context_length_config 1m declare 1M context and memory_profile_key', async () => {
 const make = (key, name, cfg) => modelCatalog.parseModels({data:{modeSelectData:{menuConfV2:{mode_list:{item_list:[{default_conversation_mode:'office',mode_id:'3',agent_mode:1,model_list:{item_list:[{model_item_key:key,name,model_extra_params:{total_window_size:'300000'},...(cfg?{context_length_config:{option_list:cfg}}:{}),reasoning_effort_config:{option_list:[{level:3}],default_level:3},conversation_mode_list:['office']}]}}]}}}}});
 const wide = make('person-test-wide-260101', 'Test Wide', [{key:'256k'},{key:'300k'},{key:'1m'}]).get('test-wide');
 assert.equal(wide.context, 1000000); assert.equal(wide.memoryProfileKey, '1m');
 const narrow = make('person-test-narrow-260101', 'Test Narrow', [{key:'256k'},{key:'300k'}]).get('test-narrow');
 assert.equal(narrow.context, 300000); assert.equal(narrow.memoryProfileKey, undefined);
 assert.equal(modelCatalog.BASELINE.get('deepseek-v4.1-flash').context, 1000000);
 assert.equal(modelCatalog.BASELINE.get('deepseek-v4.1-flash').memoryProfileKey, '1m');
 assert.equal(modelCatalog.BASELINE.get('kimi-k3.1-pro').context, 1000000);
 assert.equal(modelCatalog.BASELINE.get('kimi-k3.1-pro').memoryProfileKey, '1m');
 assert.equal(modelCatalog.BASELINE.get('mimo-v2.6-pro').context, 300000);
 assert.equal(modelCatalog.BASELINE.get('qwen-3.8-max').context, 300000);
});
await test('SSR menu under menuConfV2 only is parsed', async () => {
 const html = `<script>window.__DATA__={"menuConfV2":{"mode_list":{"item_list":[{"default_conversation_mode":"office","mode_id":"3","agent_mode":1,"model_list":{"item_list":[{"model_item_key":"person-ssr-only-260101","name":"SSR Only","model_extra_params":{"total_window_size":"300000"},"reasoning_effort_config":{"option_list":[{"level":3}],"default_level":3},"conversation_mode_list":["office"]}]}}]}}};</script>`;
 const parsed = modelCatalog.parseSsrModels(html);
 assert(parsed); assert(parsed.has('ssr-only'));
});
await test('dynamic catalog merges authenticated live models with baseline', async () => {
 await accounts.update(list=>{list.push(accounts.makeAccount({uid:'live-1',name:'live',cookies:{sessionid:'cookie'}}));}); dynamicCatalog.resetForTest();
 const html=JSON.stringify({modeSelectData:{menuConfV2:{mode_list:{item_list:[{mode_id:'3',agent_mode:1,default_conversation_mode:'office',model_list:{item_list:[{model_item_key:'person-live-extra-260101',name:'Live Extra',conversation_mode_list:['office'],model_extra_params:{total_window_size:'123456'},reasoning_effort_config:{default_level:5,option_list:[{level:5}]},tag_list:[{type:2,text:'0.4x'}]}]}}]}}}});
 const fetcher=async(url,init)=>{const path=new URL(url).pathname;let body;if(path==='/passport/account/info/v2/')body={data:{user_id_str:'live-1',screen_name:'live'}};else if(path==='/alice/user/launch')body={data:{assistant_bot_id:'bot'}};else if(path==='/alice/slot/action_bar_v3/brief_list')body={data:{entry_list:[]}};else if(path==='/chat')return {ok:true,status:200,text:async()=>html};else throw new Error(`unexpected ${path}`);return {ok:true,status:200,text:async()=>JSON.stringify(body)};};
 const view=await dynamicCatalog.refresh({force:true,fetcher}); assert(view.catalog.has('live-extra'));assert(view.catalog.has('kimi-k3.1-pro'));assert.equal(view.source,'ssr');assert.deepEqual(view.errors,[]);
 await accounts.update(list=>{list.splice(0);});dynamicCatalog.resetForTest();
});
await test('dynamic catalog falls back to baseline and reports invalid account UID', async () => {
 await accounts.update(list=>{list.push(accounts.makeAccount({uid:'stored-uid',name:'bad',cookies:{sessionid:'cookie'}}));});dynamicCatalog.resetForTest();
 const fetcher=async(url)=>{const path=new URL(url).pathname;const body=path==='/passport/account/info/v2/'?{data:{user_id_str:'other-uid',screen_name:'other'}}:{data:{assistant_bot_id:'bot'}};return {ok:true,status:200,text:async()=>JSON.stringify(body)};};
 const view=await dynamicCatalog.refresh({force:true,fetcher});assert.equal(view.source,'baseline');assert.equal(view.catalog.size,modelCatalog.BASELINE.size);assert.match(view.errors[0].message,/UID/);
 await accounts.update(list=>{list.splice(0);});dynamicCatalog.resetForTest();
});
await test('logs redact cookies, persist request/system tabs, and keep them separate', async () => {
 logs._resetForTest(); logs.clear('all');
 logs.systemLog('warn','sessionid=secret-cookie; visible=ok'); logs.call({route:'/v1/models',status:401,ms:3}); const listed=logs.list(); assert.match(listed.logs[listed.logs.length-1].message,/sessionid=\[redacted\]/); assert.equal(listed.calls[listed.calls.length-1].status,401); logs.clear('system'); assert.equal(logs.list().logs.length,0); assert.equal(logs.list().calls.length,1); logs.clear('request'); assert.equal(logs.list().calls.length,0);
 logs._resetForTest(); logs.call({ route: '/v1/quota', status: 200, ms: 4 }); assert.equal(logs.list().calls[0].route, '/v1/quota');
});
await test('HTTP health, model authentication, and stopped lifecycle', async () => {
 await store.set('gateway-api-key','test-key'); gateway.setApiKeyProvider(()=>store.get('gateway-api-key')); config.write({...config.read(),port:16768}); const started=await gateway.start(16768,false); const base=`http://127.0.0.1:${started.port}`;
 try { const health=await fetch(`${base}/health`);assert.equal(health.status,200);assert.equal((await health.json()).service,'doubao-jie-gateway');
 const denied=await fetch(`${base}/v1/models`);assert.equal(denied.status,401);
 const allowed=await fetch(`${base}/v1/models`,{headers:{authorization:'Bearer test-key'}});assert.equal(allowed.status,200);const payload=await allowed.json();assert.equal(payload.data.length,16);assert(payload.data.some(x=>x.id==='kimi-k3.1-pro'));assert.equal(typeof payload.data[0].context_length,'number');
 } finally {await gateway.stop();}
 assert.equal(gateway.isRunning(),false);
});
await test('draw model is exposed with image capabilities only when enabled', async () => {
 const base = modelCatalog.openAiModels(modelCatalog.BASELINE, { includeImage: false });
 const withImage = modelCatalog.openAiModels(modelCatalog.BASELINE, { includeImage: true });
 assert.equal(base.length, 16);
 assert.equal(withImage.length, 17);
 const draw = withImage.find((x) => x.id === 'doubao-draw');
 assert(draw);
 assert.equal(draw.internal_id, '9');
 assert.equal(draw.capabilities.image_output, true);
 assert.equal(draw.capabilities.image_generation, true);
 assert.equal(draw.supports_image_output, true);
 assert.match(draw.name, /Seedream/);
 const pub = modelCatalog.publicModels(modelCatalog.BASELINE).find((x) => x.id === 'doubao-draw');
 assert.equal(pub.kind, 'image');
 assert.equal(pub.rateText, '按图计费');
 assert.equal(modelCatalog.resolveDrawModel('seedream').id, 'doubao-draw');
 assert.equal(modelCatalog.resolveDrawModel('auto'), null);
});
await test('image request validation maps size/quality/n and rejects invalid params', async () => {
 const ok = imagesLib.validateRequest({ model: 'doubao-draw', prompt: '一只橘猫', n: 2, size: '1024x1536', quality: 'hd', response_format: 'url' });
 assert.equal(ok.n, 2);
 assert.equal(ok.responseFormat, 'url');
 assert.equal(ok.model.key, '9');
 assert.equal(ok.enrichedPrompt, imagesLib.DRAW_PREFIX + '一只橘猫\n画面尺寸：1024x1536（2:3）；画质：高清。');
 const alias = imagesLib.validateRequest({ model: 'seedream', prompt: 'x' });
 assert.equal(alias.n, 1);
 assert.equal(alias.responseFormat, 'url');
 assert.equal(alias.enrichedPrompt, imagesLib.DRAW_PREFIX + 'x');
 const bad = [{}, { model: 'doubao-draw' }, { prompt: 'x' }, { model: 'kimi-k3.1-pro', prompt: 'x' }, { model: 'doubao-draw', prompt: 'x', n: 0 }, { model: 'doubao-draw', prompt: 'x', n: 5 }, { model: 'doubao-draw', prompt: 'x', n: 1.5 }, { model: 'doubao-draw', prompt: 'x', size: 'big' }, { model: 'doubao-draw', prompt: 'x', size: '10x10' }, { model: 'doubao-draw', prompt: 'x', quality: 'ultra' }, { model: 'doubao-draw', prompt: 'x', response_format: 'xml' }];
 for (const body of bad) assert.throws(() => imagesLib.validateRequest(body), (e) => e.status === 400 && e.code === 'invalid_request_error');
});
await test('SSE and JSON image parsing ranks URLs, removes duplicates/icons, and extracts errors', async () => {
 const hashA = 'a'.repeat(40); const hashB = 'b'.repeat(40); const iconHash = 'c'.repeat(40);
 const urlRaw = `https://p3-flow-imagex-sign.byteimg.com/image_raw/${hashA}.png~tplv-abc:0:0.png?x=1`;
 const urlCgen = `https://p3-flow-imagex-sign.byteimg.com/rc_gen_image/${hashA}.png~tplv-abc:0:0.png`;
 const urlB = `https://p3-flow-imagex-sign.byteimg.com/cgen/${hashB}.png~tplv-abc:0:0.png`;
 const icon = `https://p3-flow-imagex-sign.byteimg.com/skill_icon/${iconHash}.png~tplv-abc:0:0.png`;
 const escaped = urlB.replace(/\//g, '\\/');
 const sse = [
  'event: SSE_ACK', 'data: {"ack_client_meta":{"conversation_id":"123"}}', '',
  'event: STREAM_CHUNK', `data: ${JSON.stringify({ patch_op: [{ patch_value: { content_block: [{ block_type: 10000, content: { text_block: { text: `urls ${urlCgen} ${urlRaw} ${icon} ${escaped}` } } }] } }] })}`.replace(/\//g, '\\/'), '',
  'event: SSE_REPLY_END', 'data: {"end_type":3}', '',
 ].join('\n');
 const parsed = imagesLib.parseDrawResponse(sse, 'text/event-stream');
 assert.deepEqual(parsed.images.map((x) => x.url), [urlRaw, urlB]);
 const json = imagesLib.parseDrawResponse(JSON.stringify({ data: [{ url: 'https://example.com/a.png' }] }), 'application/json');
 assert.deepEqual(json.images, [{ url: 'https://example.com/a.png' }]);
 const jsonErr = imagesLib.parseDrawResponse(JSON.stringify({ error_code: 710012001, error_msg: '过期' }), 'application/json');
 assert.equal(jsonErr.error.code, 710012001);
 const sseErr = imagesLib.parseDrawResponse('event: gateway-error\ndata: {"code":710022004,"message":"blocked"}\n\n', 'text/event-stream');
 assert.equal(sseErr.error.code, 710022004);
 const streamErr = imagesLib.parseDrawResponse('event: STREAM_ERROR\ndata: {"error_code":710012001,"error_msg":"expired"}\n\n', 'text/event-stream');
 assert.equal(streamErr.error.code, 710012001);
});
await test('failure classification maps auth/captcha/rate-limit/quota/no-image codes', async () => {
 const auth = imagesLib.classifyFailure({ status: 200, text: '', parsedError: { code: 710012001, message: 'expired' } });
 assert.equal(auth.status, 401); assert.equal(auth.code, 'authentication_error'); assert.equal(auth.markInvalid, true);
 const captcha = imagesLib.classifyFailure({ status: 200, text: '', parsedError: { code: 710022004, message: 'verify' } });
 assert.equal(captcha.status, 403); assert.equal(captcha.code, 'captcha_required');
 const busy = imagesLib.classifyFailure({ status: 200, text: '', parsedError: { code: 710012004, message: 'limited' }, retryAfter: '9' });
 assert.equal(busy.status, 429); assert.equal(busy.code, 'rate_limit_exceeded'); assert.equal(busy.retryAfter, '9');
 const wall = imagesLib.classifyFailure({ status: 200, text: '额度已用完，请明天再试', parsedError: null });
 assert.equal(wall.status, 429); assert.equal(wall.code, 'quota_exhausted');
 const empty = imagesLib.classifyFailure({ status: 200, text: 'no image', parsedError: null });
 assert.equal(empty.status, 502); assert.equal(empty.code, 'upstream_error');
});
await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'draw-1001', name: '绘画测试', cookies: { sessionid: 'secret-draw', s_v_web_id: 'verify_test' } })); });
await test('draw generate sends office Seedream request body and returns url data', async () => {
 const calls = [];
 const hash = 'd'.repeat(40);
 const imageUrl = `https://p3-flow-imagex-sign.byteimg.com/image_raw/${hash}.png~tplv-abc:0:0.png`;
 const fetcher = async (url, init = {}) => {
  const u = new URL(String(url)); calls.push({ u, init });
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'draw-1001', screen_name: '绘画测试' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot-draw', config: { web_id: '123456789', ttwid: 'ttwid-draw' } } });
  if (u.pathname === '/chat/completion') return mockResponse(200, imageSse(imageUrl), 'text/event-stream');
  throw new Error(`unexpected path ${u.pathname}`);
 };
 const result = await imagesLib.generate({ model: 'doubao-draw', prompt: '一只橘猫', size: '1024x1024', quality: 'high' }, { fetcher, timeoutMs: 1000 });
 assert.equal(result.data.length, 1);
 assert.equal(result.data[0].url, imageUrl);
 assert.equal(result.data[0].revised_prompt, '一只橘猫');
 assert(!('b64_json' in result.data[0]));
 const completion = calls.find((c) => c.u.pathname === '/chat/completion');
 assert(completion);
 assert.equal(completion.init.method, 'POST');
 assert.equal(completion.u.searchParams.get('aid'), '497858');
 assert.equal(completion.u.searchParams.get('device_platform'), 'web');
 assert.equal(completion.u.searchParams.get('web_id'), '123456789');
 assert.equal(completion.u.searchParams.get('device_id'), '123456789');
 assert.equal(completion.u.searchParams.get('tea_uuid'), '123456789');
 assert.equal(completion.u.searchParams.get('ttwid'), 'ttwid-draw');
 assert.equal(completion.u.searchParams.get('fp'), 'verify_test');
 assert.equal(completion.init.headers.Accept, 'text/event-stream');
 assert.match(completion.init.headers.Cookie, /sessionid=secret-draw/);
 const body = JSON.parse(completion.init.body);
 assert.equal(body.option.agent_mode, 1);
 assert.equal(body.option.need_deep_think, 9);
 assert.equal(body.option.model_config.model_item_key, '9');
 assert.equal(body.option.model_config.reasoning_effort, 8);
 assert.deepEqual(body.option.model_config.model_extra_params, { total_window_size: '256000' });
 assert.equal(body.option.conversation_init_ext.mode_id, '3');
 assert.equal(body.option.conversation_init_ext.model_item_key, '9');
 assert.equal(body.option.conversation_init_ext.reasoning_effort, '8');
 assert.equal(body.option.need_create_conversation, true);
 const text = body.messages[0].content_block[0].content.text_block.text;
 assert.equal(text, imagesLib.DRAW_PREFIX + '一只橘猫\n画面尺寸：1024x1024（1:1）；画质：高。');
 assert.equal(body.ext.agent_mode, '1');
 assert.equal(body.ext.use_deep_think, '9');
});
await test('draw generate honors n with separate upstream calls and b64_json download', async () => {
 let completions = 0; let downloads = 0;
 const hash1 = 'e'.repeat(40); const hash2 = 'f'.repeat(40);
 const urlFor = (h) => `https://p3-flow-imagex-sign.byteimg.com/image_raw/${h}.png~tplv-abc:0:0.png`;
 const fetcher = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'draw-1001', screen_name: '绘画测试' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot-draw', config: { web_id: '123456789' } } });
  if (u.pathname === '/chat/completion') { completions++; return mockResponse(200, imageSse(urlFor(completions === 1 ? hash1 : hash2)), 'text/event-stream'); }
  if (u.hostname.endsWith('byteimg.com')) { downloads++; return mockBinaryResponse(Buffer.from([1, 2, 3, downloads]), 200, { 'content-type': 'image/png' }); }
  throw new Error(`unexpected ${u.pathname}`);
 };
 const result = await imagesLib.generate({ model: 'seedream', prompt: '两只猫', n: 2, response_format: 'b64_json' }, { fetcher, timeoutMs: 1000 });
 assert.equal(completions, 2);
 assert.equal(downloads, 2);
 assert.equal(result.data.length, 2);
 assert.equal(result.data[0].b64_json, Buffer.from([1, 2, 3, 1]).toString('base64'));
 assert.equal(result.data[1].b64_json, Buffer.from([1, 2, 3, 2]).toString('base64'));
 assert(result.data.every((x) => !('url' in x)));
});
await test('b64_json download failure returns image_download_failed', async () => {
 const hash = '1'.repeat(40);
 const imageUrl = `https://p3-flow-imagex-sign.byteimg.com/image_raw/${hash}.png~tplv-abc:0:0.png`;
 const fetcher = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'draw-1001', screen_name: 'x' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/chat/completion') return mockResponse(200, imageSse(imageUrl), 'text/event-stream');
  if (u.hostname.endsWith('byteimg.com')) return mockResponse(404, 'not found', 'text/plain');
  throw new Error('unexpected');
 };
 await assert.rejects(() => imagesLib.generate({ model: 'doubao-draw', prompt: 'x', response_format: 'b64_json' }, { fetcher, timeoutMs: 1000 }), (e) => e.status === 502 && e.code === 'image_download_failed');
});
await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'draw-2002', name: '备用账号', cookies: { sessionid: 'secret-second' } })); });
await test('draw generate fails over accounts, marks 401 invalid, and logs without cookies', async () => {
 const systemLogs = [];
 accounts.setLogSink((level, message) => systemLogs.push({ level, message }));
 const hash = '2'.repeat(40);
 const imageUrl = `https://p3-flow-imagex-sign.byteimg.com/image_raw/${hash}.png~tplv-abc:0:0.png`;
 const fetcher = async (url, init = {}) => {
  const u = new URL(String(url));
  const cookie = String(init.headers?.Cookie || '');
  if (u.pathname === '/passport/account/info/v2/') {
   const uid = cookie.includes('sessionid=secret-draw') ? 'draw-1001' : 'draw-2002';
   return mockResponse(200, { data: { user_id_str: uid, screen_name: uid } });
  }
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/chat/completion') {
   if (cookie.includes('sessionid=secret-draw')) return mockResponse(401, { error_code: 710012001, error_msg: '登录已过期' }, 'application/json');
   return mockResponse(200, imageSse(imageUrl), 'text/event-stream');
  }
  throw new Error('unexpected');
 };
 const result = await imagesLib.generate({ model: 'doubao-draw', prompt: '换号测试' }, { fetcher, timeoutMs: 1000 });
 assert.equal(result.data[0].url, imageUrl);
 assert.equal(accounts.find(accounts.listAll(), 'draw-1001').valid, 'invalid');
 assert.equal(accounts.find(accounts.listAll(), 'draw-2002').valid, 'ok');
 assert(systemLogs.some((x) => x.message.includes('登录态失效')));
 assert(systemLogs.every((x) => !String(x.message).includes('secret-draw') && !String(x.message).includes('secret-second')));
 accounts.setLogSink(null);
 await accounts.update((list) => { const i = list.findIndex((a) => String(a.uid) === 'draw-1001'); if (i >= 0) list.splice(i, 1); });
});
await test('all accounts rate limited returns 429 with Retry-After and timeout maps to 504', async () => {
 await accounts.update((list) => { for (const account of list) { account.networkCooldownUntil = 0; account.modelCooldowns = {}; } });
 const hash = '3'.repeat(40);
 const makeFetcher = (mode) => async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'draw-2002', screen_name: 'x' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/chat/completion') {
   if (mode === 'timeout') { const e = new Error('timeout'); e.code = 'UPSTREAM_TIMEOUT'; throw e; }
   return mockResponse(429, 'rate limited', 'text/plain', { 'retry-after': '7' });
  }
  throw new Error('unexpected');
 };
 await assert.rejects(() => imagesLib.generate({ model: 'doubao-draw', prompt: 'x' }, { fetcher: makeFetcher('429'), timeoutMs: 1000 }), (e) => e.status === 429 && e.code === 'rate_limit_exceeded' && String(e.retryAfter) === '7');
 await accounts.update((list) => { const account = accounts.find(list, 'draw-2002'); if (account) { account.networkCooldownUntil = 0; account.modelCooldowns = {}; } });
 await assert.rejects(() => imagesLib.generate({ model: 'doubao-draw', prompt: 'x' }, { fetcher: makeFetcher('timeout'), timeoutMs: 1000 }), (e) => e.status === 504 && e.code === 'upstream_timeout');
});
await test('draw generate rejects UID mismatch without calling completion', async () => {
 await accounts.update((list) => { const account = accounts.find(list, 'draw-2002'); if (account) { account.networkCooldownUntil = 0; account.modelCooldowns = {}; } });
 let completionCalls = 0;
 const fetcher = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'other-uid', screen_name: 'other' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/chat/completion') { completionCalls++; return mockResponse(200, imageSse('https://x'), 'text/event-stream'); }
  throw new Error('unexpected');
 };
 await assert.rejects(() => imagesLib.generate({ model: 'doubao-draw', prompt: 'x' }, { fetcher, timeoutMs: 1000 }), (e) => e.status === 401 && /UID/.test(e.message));
 assert.equal(completionCalls, 0);
 assert.equal(accounts.find(accounts.listAll(), 'draw-2002').valid, 'ok');
});
await accounts.update((list) => { list.splice(0); });
await test('draw generate without usable account returns 503 no_credential', async () => {
 let called = false;
 await assert.rejects(() => imagesLib.generate({ model: 'doubao-draw', prompt: 'x' }, { fetcher: async () => { called = true; } }), (e) => e.status === 503 && e.code === 'no_credential');
 assert.equal(called, false);
});
await test('HTTP loopback serves /v1/images/generations with auth, model gate, and error responses', async () => {
 await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'loop-3003', name: '环回账号', cookies: { sessionid: 'secret-loop' } })); });
 const hash = '4'.repeat(40);
 const imageUrl = `https://p3-flow-imagex-sign.byteimg.com/image_raw/${hash}.png~tplv-abc:0:0.png`;
 const fetcher = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'loop-3003', screen_name: '环回' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/chat/completion') return mockResponse(200, imageSse(imageUrl), 'text/event-stream');
  throw new Error('unexpected');
 };
 await store.set('gateway-api-key', 'image-key');
 gateway.setApiKeyProvider(() => store.get('gateway-api-key'));
 gateway.setImageHandler((body) => imagesLib.generate(body, { fetcher, timeoutMs: 1000 }));
 const started = await gateway.start(16769, false);
 const base = `http://127.0.0.1:${started.port}`;
 try {
  const deniedModels = await fetch(`${base}/v1/models`);
  assert.equal(deniedModels.status, 401);
  const modelsRes = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer image-key' } });
  assert.equal(modelsRes.status, 200);
  const modelPayload = await modelsRes.json();
  assert.equal(modelPayload.data.length, 17);
  assert(modelPayload.data.some((x) => x.id === 'doubao-draw' && x.capabilities.image_generation === true));
  const deniedImage = await fetch(`${base}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'doubao-draw', prompt: 'x' }) });
  assert.equal(deniedImage.status, 401);
  const badJson = await fetch(`${base}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer image-key' }, body: '{' });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).error.code, 'invalid_request_error');
  const missingPrompt = await fetch(`${base}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer image-key' }, body: JSON.stringify({ model: 'doubao-draw' }) });
  assert.equal(missingPrompt.status, 400);
  const okRes = await fetch(`${base}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer image-key' }, body: JSON.stringify({ model: 'doubao-draw', prompt: '回环测试' }) });
  assert.equal(okRes.status, 200);
  const payload = await okRes.json();
  assert.equal(payload.data.length, 1);
  assert.equal(payload.data[0].url, imageUrl);
  assert.equal(payload.data[0].revised_prompt, '回环测试');
  assert.equal(typeof payload.created, 'number');
  const edits = await fetch(`${base}/v1/images/edits`, { method: 'POST', headers: { authorization: 'Bearer image-key' }, body: '{}' });
  assert.equal(edits.status, 404);
 } finally {
  await gateway.stop();
  gateway.setImageHandler(null);
  await accounts.update((list) => { list.splice(0); });
  dynamicCatalog.resetForTest();
 }
});
await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'chat-1001', name: '聊天测试', cookies: { sessionid: 'secret-chat' } })); });
await test('chat completions non-stream sends work request, parses reasoning and upstream usage', async () => {
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: '你好，我是豆包。', reasoning: '先想一想。', usage: { system_prompt: 100, messages: 20, skills: 0, tools: 0 } }) });
 const result = await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: '你好' }] }, { fetcher });
 const payload = result.payload;
 assert.equal(payload.object, 'chat.completion'); assert.equal(payload.model, 'kimi-k3.1-pro'); assert.match(payload.id, /^chatcmpl-/);
 assert.equal(payload.choices[0].message.content, '你好，我是豆包。');
 assert.equal(payload.choices[0].message.reasoning_content, '先想一想。');
 assert.equal(payload.choices[0].finish_reason, 'stop');
 assert.equal(payload.usage.prompt_tokens, 120);
 assert.equal(payload.usage.completion_tokens, chatLib.estimateTokens('你好，我是豆包。先想一想。'));
 assert.equal(payload.usage.total_tokens, 120 + payload.usage.completion_tokens);
 assert.equal(result.account, '1001');
 const completion = calls.find((c) => c.u.pathname === '/chat/completion'); assert(completion);
 const body = JSON.parse(completion.init.body);
 assert.equal(completion.init.headers.Accept, 'text/event-stream');
 assert.equal(completion.u.searchParams.get('aid'), '497858'); assert.equal(completion.u.searchParams.get('web_id'), '777777');
 assert.equal(body.option.agent_mode, 1); assert.equal(body.option.need_deep_think, 10001);
 assert.equal(body.option.conversation_init_ext.mode_id, '3');
 assert.equal(body.option.conversation_init_ext.model_item_key, 'person-kimi-k3-1-pro-261111');
 assert.equal(body.option.conversation_init_ext.reasoning_effort, '5');
 assert.equal(body.option.model_config.model_extra_params.total_window_size, '300000');
 assert.equal(body.option.model_config.memory_profile_key, '1m');
 assert.equal(body.option.model_config.model_extra_params.memory_profile, '300k_230');
 assert.equal(body.option.need_create_conversation, true);
 assert.equal(body.messages[0].content_block[0].content.text_block.text, '你好');
 await new Promise((resolve) => setTimeout(resolve, 15));
 const del = calls.find((c) => c.u.pathname === '/im/conversation/batch_del_user_conv');
 assert.equal(del, undefined, '成功且已交给 registry 的会话不应再删除');
 const registry = new contextLib.ConversationRegistry('chat-1001');
 const files = fs.readdirSync(registry.dir).filter((name) => name.endsWith('.json'));
 assert.equal(files.length, 1);
 const stored = JSON.parse(fs.readFileSync(path.join(registry.dir, files[0]), 'utf8'));
 assert.equal(stored.conversationId, '555');
 assert.equal(stored.messageIndex, 2);
});
await test('conversation reuse hits on same prefix and sends only delta', async () => {
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: '回复一', conversationId: '555' }) });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: '第一问' }] }, { fetcher });
 const result = await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [
  { role: 'user', content: '第一问' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '第二问' },
 ] }, { fetcher });
 const completions = calls.filter((c) => c.u.pathname === '/chat/completion');
 assert.equal(completions.length, 2);
 const first = JSON.parse(completions[0].init.body);
 assert.equal(first.option.need_create_conversation, true);
 assert.equal(first.client_meta.conversation_id, '');
 const second = JSON.parse(completions[1].init.body);
 assert.equal(second.option.need_create_conversation, false);
 assert.equal(second.client_meta.conversation_id, '555');
 assert.equal(second.client_meta.last_message_index, 2);
 assert.equal(second.messages[0].content_block[0].content.text_block.text, '第二问');
 assert.equal(calls.some((c) => c.u.pathname === '/im/conversation/batch_del_user_conv'), false);
 assert(result.payload.usage.prompt_tokens_details.cached_tokens > 0, '复用会话应报告命中缓存 token');
});
await test('conversation reuse misses when history changes', async () => {
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: '回复一', conversationId: '555' }) });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: '原问题' }] }, { fetcher });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [
  { role: 'user', content: '改过的问题' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '追问' },
 ] }, { fetcher });
 const completions = calls.filter((c) => c.u.pathname === '/chat/completion');
 const second = JSON.parse(completions[1].init.body);
 assert.equal(second.option.need_create_conversation, true);
 assert.equal(second.client_meta.conversation_id, '');
});
await test('conversation reuse misses when model changes', async () => {
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: '回复一', conversationId: '555' }) });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: '同一问题' }] }, { fetcher });
 await chatLib.complete({ model: 'glm-5.4', messages: [
  { role: 'user', content: '同一问题' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '继续' },
 ] }, { fetcher });
 const completions = calls.filter((c) => c.u.pathname === '/chat/completion');
 const second = JSON.parse(completions[1].init.body);
 assert.equal(second.option.need_create_conversation, true);
 assert.equal(second.client_meta.conversation_id, '');
});
await test('conversation key strips system-reminder blocks before hashing', async () => {
 const selected = { key: 'k', modeId: '3', agentMode: 1 };
 const plain = contextLib.conversationKey([
  { role: 'user', content: '问题A' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '继续' },
 ], selected);
 const noisy = contextLib.conversationKey([
  { role: 'user', content: '问题A\n<system-reminder>日期变了</system-reminder>' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '继续' },
 ], selected);
 assert.equal(noisy.key, plain.key);
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: '回复一', conversationId: '555' }) });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: '问题A' }] }, { fetcher });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [
  { role: 'user', content: '问题A\n<system-reminder>日期变了</system-reminder>' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '继续' },
 ] }, { fetcher });
 const completions = calls.filter((c) => c.u.pathname === '/chat/completion');
 const second = JSON.parse(completions[1].init.body);
 assert.equal(second.option.need_create_conversation, false);
 assert.equal(second.client_meta.conversation_id, '555');
});
await test('compact reuse delta sends only the new content with a short tool reminder', async () => {
 const tools = [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: '回复一', conversationId: '555' }) });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'system', content: '全局规则' }, { role: 'user', content: '第一问' }], tools, tool_choice: 'auto' }, { fetcher });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [
  { role: 'system', content: '全局规则' },
  { role: 'user', content: '第一问' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '第二问' },
 ], tools, tool_choice: 'auto' }, { fetcher });
 const completions = calls.filter((c) => c.u.pathname === '/chat/completion');
 const firstText = JSON.parse(completions[0].init.body).messages[0].content_block[0].content.text_block.text;
 assert(firstText.includes('你在一次 API 调用中扮演 assistant'));
 assert(firstText.includes('全局规则'));
 const second = JSON.parse(completions[1].init.body);
 assert.equal(second.option.need_create_conversation, false);
 assert.equal(second.client_meta.conversation_id, '555');
 const secondText = second.messages[0].content_block[0].content.text_block.text;
 assert.equal(secondText, '第二问\n\n（按首轮工具传输协议回复。）');
 assert(!secondText.includes('你在一次 API 调用中扮演 assistant'));
 assert(!secondText.includes('全局规则'));
});
await test('conversation key changes when system prompt or tools change', async () => {
 const tools = [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: '回复一', conversationId: '555' }) });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'system', content: '规则甲' }, { role: 'user', content: '问题X' }], tools, tool_choice: 'auto' }, { fetcher });
 await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [
  { role: 'system', content: '规则乙' },
  { role: 'user', content: '问题X' },
  { role: 'assistant', content: '回复一' },
  { role: 'user', content: '继续' },
 ], tools, tool_choice: 'auto' }, { fetcher });
 const completions = calls.filter((c) => c.u.pathname === '/chat/completion');
 const second = JSON.parse(completions[1].init.body);
 assert.equal(second.option.need_create_conversation, true);
 assert.equal(second.client_meta.conversation_id, '');
});
await test('compact reuse delta switch defaults on and can fall back to full preamble', async () => {
 assert.equal(config.read().compactReuseDelta, true);
 const body = {
  model: 'kimi-k3.1-pro',
  messages: [{ role: 'system', content: '全局规则' }, { role: 'user', content: '本轮问题' }],
  tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
 };
 const compact = chatLib.prepareRequest(body);
 assert.equal(compact.delta, '本轮问题\n\n（按首轮工具传输协议回复。）');
 const full = chatLib.prepareRequest(body, { compactReuseDelta: false });
 assert(full.delta.includes('你在一次 API 调用中扮演 assistant'));
 assert(full.delta.includes('全局规则'));
});
await test('chat image input uploads via four steps and sends attachment block', async () => {
 const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lp3J0QAAAABJRU5ErkJggg==', 'base64');
 const calls = [];
 let tosPut = null;
 const fetcher = async (url, init = {}) => {
  const u = new URL(String(url));
  calls.push({ u, init });
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'chat-1001', screen_name: 'chat' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot-chat', config: { web_id: '777777' } } });
  if (u.pathname === '/alice/resource/prepare_upload') {
   return mockResponse(200, { code: 0, data: { upload_auth_token: { access_key: 'ak', secret_key: 'sk', session_token: 'st' }, upload_host: 'img.example', service_id: 'svc' } });
  }
  if (u.hostname === 'img.example') {
   const action = u.searchParams.get('Action');
   assert(String(init.headers.Authorization || '').startsWith('AWS4-HMAC-SHA256 Credential=ak/'));
   assert(String(init.headers.Authorization || '').includes('/cn-north-1/imagex/aws4_request'));
   if (action === 'ApplyImageUpload') {
    return mockResponse(200, { ResponseMetadata: {}, Result: { UploadAddress: { StoreInfos: [{ StoreUri: 'tos/store/1', Auth: 'tos-auth' }], UploadHosts: ['upload.example'], SessionKey: 'sess-1' } } });
   }
   if (action === 'CommitImageUpload') {
    assert.equal(JSON.parse(String(init.body)).SessionKey, 'sess-1');
    assert.deepEqual(JSON.parse(String(init.body)).SuccessOids, ['tos/store/1']);
    return mockResponse(200, { ResponseMetadata: {}, Result: { Results: [{ Uri: 'tos://img/123' }], PluginResult: [{ ImageWidth: 1, ImageHeight: 1, ImageFormat: 'PNG' }] } });
   }
  }
  if (u.hostname === 'upload.example' && u.pathname === '/upload/v1/tos/store/1') {
   tosPut = init;
   return mockResponse(200, '');
  }
  if (u.pathname === '/chat/completion') return mockStreamResponse(200, chatSse({ content: '看到了', conversationId: '555' }));
  if (u.pathname === '/im/conversation/batch_del_user_conv') return mockResponse(200, { status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { '555': true } } } });
  throw new Error(`unexpected ${u.pathname}`);
 };
 const dataUrl = `data:image/png;base64,${png.toString('base64')}`;
 const result = await chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: [{ type: 'text', text: '这张图是什么' }, { type: 'image_url', image_url: { url: dataUrl } }] }] }, { fetcher });
 assert.equal(result.payload.choices[0].message.content, '看到了');
 assert(tosPut, '应直传 TOS');
 assert.equal(tosPut.headers['X-Storage-U'], 'chat-1001');
 assert.equal(tosPut.headers['Content-CRC32'], 'f5ca601f');
 assert.equal(tosPut.headers.Authorization, 'tos-auth');
 assert.deepEqual(Buffer.from(tosPut.body), png);
 const completion = calls.find((c) => c.u.pathname === '/chat/completion');
 const body = JSON.parse(completion.init.body);
 const blocks = body.messages[0].content_block;
 assert.equal(blocks[0].block_type, 10052);
 assert.equal(blocks[0].content.attachment_block.attachments[0].identifier.length > 0, true);
 assert.equal(blocks[0].content.attachment_block.attachments[0].image.uri, 'tos://img/123');
 assert.equal(blocks[0].content.attachment_block.attachments[0].image.name, 'image.png');
 assert.equal(blocks[0].content.attachment_block.attachments[0].image.image_ori.width, 1);
 assert.equal(blocks[0].content.attachment_block.attachments[0].image.image_ori.format, 'png');
 assert.equal(blocks[1].block_type, 10000);
 assert.equal(blocks[1].content.text_block.text, '这张图是什么');
 await assert.rejects(() => chatLib.complete({ model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] }, { fetcher }), (e) => e.status === 400 && e.code === 'unsupported_image');
});
await test('chat completions streams SSE chunks, separates reasoning, and emits final usage', async () => {
 const sse = chatSse({ content: '流式回答。', reasoning: '思考中。', usage: { system_prompt: 50, messages: 10, skills: 0, tools: 0 } });
 const { fetcher, calls } = chatFetcher({ uid: 'chat-1001', sse });
 const events = [];
 const result = await chatLib.complete({ model: 'glm-5.4', messages: [{ role: 'user', content: '讲个笑话' }], stream: true, reasoning_effort: 'low' }, { fetcher, onStart: () => events.push({ type: 'start' }), onChunk: (chunk) => events.push({ type: 'chunk', chunk }), onEnd: () => events.push({ type: 'end' }), onError: (error) => events.push({ type: 'error', error }) });
 assert.equal(result.streamed, true); assert.equal(result.status, 200); assert.equal(result.account, '1001');
 assert.equal(events[0].type, 'start'); assert(events.some((e) => e.type === 'end')); assert(!events.some((e) => e.type === 'error'));
 const chunks = events.filter((e) => e.type === 'chunk').map((e) => e.chunk);
 assert(chunks.every((c) => c.object === 'chat.completion.chunk' && c.id === chunks[0].id && c.model === 'glm-5.4'));
 assert.equal(chunks.map((c) => c.choices[0].delta.content || '').join(''), '流式回答。');
 assert.equal(chunks.map((c) => c.choices[0].delta.reasoning_content || '').join(''), '思考中。');
 assert.equal(chunks.find((c) => c.choices[0].delta.content).choices[0].delta.role, 'assistant');
 const final = chunks[chunks.length - 1];
 assert.equal(final.choices[0].finish_reason, 'stop');
 assert.equal(final.usage.prompt_tokens, 60);
 assert.equal(final.usage.completion_tokens, chatLib.estimateTokens('流式回答。思考中。'));
 const completion = calls.find((c) => c.u.pathname === '/chat/completion');
 const body = JSON.parse(completion.init.body);
 assert.equal(body.option.model_config.reasoning_effort, 3); assert.equal(body.option.conversation_init_ext.reasoning_effort, '3');
});
await test('chat completions parses tool calls for non-stream and buffered SSE', async () => {
 const toolJson = JSON.stringify({ content: '', tool_calls: [{ name: 'get_weather', arguments: { city: '北京' } }] });
 const request = { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: '北京天气' }], tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }], tool_choice: 'auto' };
 const { fetcher } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: toolJson }) });
 const result = await chatLib.complete(request, { fetcher });
 const message = result.payload.choices[0].message;
 assert.equal(result.payload.choices[0].finish_reason, 'tool_calls');
 assert(Array.isArray(message.tool_calls)); assert.equal(message.tool_calls.length, 1);
 assert.equal(message.tool_calls[0].function.name, 'get_weather');
 assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { city: '北京' });
 const { fetcher: streamFetcher } = chatFetcher({ uid: 'chat-1001', sse: chatSse({ content: toolJson }) });
 const events = [];
 const streamed = await chatLib.complete({ ...request, stream: true }, { fetcher: streamFetcher, onStart: () => events.push({ type: 'start' }), onChunk: (chunk) => events.push({ type: 'chunk', chunk }), onEnd: () => events.push({ type: 'end' }), onError: (error) => events.push({ type: 'error', error }) });
 assert.equal(streamed.streamed, true);
 const chunks = events.filter((e) => e.type === 'chunk').map((e) => e.chunk);
 const toolChunk = chunks.find((c) => c.choices[0].delta.tool_calls); assert(toolChunk);
 assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.name, 'get_weather');
 assert.equal(toolChunk.choices[0].delta.tool_calls[0].index, 0);
 assert.equal(chunks[chunks.length - 1].choices[0].finish_reason, 'tool_calls');
});
await test('tool-shape detection treats plain text as streamable and JSON heads as tool', async () => {
 assert.equal(chatLib.decidedShape('你好'), true);
 assert.equal(chatLib.decidedShape('`'), false);
 assert.equal(chatLib.decidedShape('```json'), true);
 assert.equal(chatLib.looksLikeToolJson('{"content":"","tool_calls":[]}'), true);
 assert.equal(chatLib.looksLikeToolJson('你好'), false);
});
await test('chat completions streams text before upstream ends when tools are declared', async () => {
 const enc = new TextEncoder();
 const part1 = `event: SSE_ACK\ndata: ${JSON.stringify({ ack_client_meta: { conversation_id: '555' } })}\n\nevent: FULL_MSG_NOTIFY\ndata: ${JSON.stringify({ message: { user_type: 2, message_id: 'm1', content_block: [{ block_id: 'b1', block_type: 10000, content: { text_block: { text: '你好' } } }] } })}\n\n`;
 const part2 = `event: STREAM_CHUNK\ndata: ${JSON.stringify({ message_id: 'm1', patch_op: [{ patch_object: 1, patch_value: { content_block: [{ block_id: 'b1', patch_type: 1, content: { text_block: { text: '，世界' } } }] } }] })}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n`;
 let releaseGate;
 const gate = new Promise((resolve) => { releaseGate = resolve; });
 let step = 0;
 const stream = new ReadableStream({
  async pull(controller) {
   step += 1;
   if (step === 1) controller.enqueue(enc.encode(part1));
   else if (step === 2) { await gate; controller.enqueue(enc.encode(part2)); }
   else controller.close();
  },
 });
 const { fetcher } = chatFetcher({ uid: 'chat-1001', completionResponse: () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
 const request = { model: 'kimi-k3.1-pro', messages: [{ role: 'user', content: '打个招呼' }], tools: [{ type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }], tool_choice: 'auto', stream: true };
 const chunks = [];
 let firstSeen;
 const firstContent = new Promise((resolve) => { firstSeen = resolve; });
 let gotFirst = false;
 const resultPromise = chatLib.complete(request, { fetcher, onChunk: (chunk) => { chunks.push(chunk); if (!gotFirst && chunk.choices[0].delta.content) { gotFirst = true; firstSeen(); } } });
 const raced = await Promise.race([firstContent.then(() => 'chunk'), new Promise((resolve) => setTimeout(() => resolve('timeout'), 300))]);
 assert.equal(raced, 'chunk');
 releaseGate();
 const result = await resultPromise;
 assert.equal(result.streamed, true);
 assert.equal(chunks.map((c) => c.choices[0].delta.content || '').join(''), '你好，世界');
 assert.equal(chunks[chunks.length - 1].choices[0].finish_reason, 'stop');
});
await test('chat completions streams plain text before upstream ends (no tools)', async () => {
 const enc = new TextEncoder();
 const part1 = `event: SSE_ACK\ndata: ${JSON.stringify({ ack_client_meta: { conversation_id: '555' } })}\n\nevent: FULL_MSG_NOTIFY\ndata: ${JSON.stringify({ message: { user_type: 2, message_id: 'm1', content_block: [{ block_id: 'b1', block_type: 10000, content: { text_block: { text: '你好' } } }] } })}\n\n`;
 const part2 = `event: STREAM_CHUNK\ndata: ${JSON.stringify({ message_id: 'm1', patch_op: [{ patch_object: 1, patch_value: { content_block: [{ block_id: 'b1', patch_type: 1, content: { text_block: { text: '，世界' } } }] } }] })}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n`;
 let releaseGate;
 const gate = new Promise((resolve) => { releaseGate = resolve; });
 let step = 0;
 const stream = new ReadableStream({
  async pull(controller) {
   step += 1;
   if (step === 1) controller.enqueue(enc.encode(part1));
   else if (step === 2) { await gate; controller.enqueue(enc.encode(part2)); }
   else controller.close();
  },
 });
 const { fetcher } = chatFetcher({ uid: 'chat-1001', completionResponse: () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }) });
 const chunks = [];
 let firstSeen;
 const firstContent = new Promise((resolve) => { firstSeen = resolve; });
 let gotFirst = false;
 const resultPromise = chatLib.complete({ model: 'glm-5.4', messages: [{ role: 'user', content: '打个招呼' }], stream: true }, { fetcher, onChunk: (chunk) => { chunks.push(chunk); if (!gotFirst && chunk.choices[0].delta.content) { gotFirst = true; firstSeen(); } } });
 const raced = await Promise.race([firstContent.then(() => 'chunk'), new Promise((resolve) => setTimeout(() => resolve('timeout'), 300))]);
 assert.equal(raced, 'chunk');
 releaseGate();
 const result = await resultPromise;
 assert.equal(result.streamed, true);
 assert.equal(chunks.map((c) => c.choices[0].delta.content || '').join(''), '你好，世界');
 assert.equal(chunks[chunks.length - 1].choices[0].finish_reason, 'stop');
});
await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'chat-2002', name: '备用聊天', cookies: { sessionid: 'secret-chat-second' } })); });
await test('chat completions fails over on 401 and marks account invalid without logging cookies', async () => {
 const systemLogs = [];
 accounts.setLogSink((level, message) => systemLogs.push({ level, message }));
 const calls = [];
 const fetcher = async (url, init = {}) => {
  const u = new URL(String(url)); calls.push({ u, init });
  const cookie = String(init.headers?.Cookie || '');
  if (u.pathname === '/passport/account/info/v2/') { const uid = cookie.includes('secret-chat-second') ? 'chat-2002' : 'chat-1001'; return mockResponse(200, { data: { user_id_str: uid, screen_name: uid } }); }
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/chat/completion') { if (cookie.includes('secret-chat-second')) return mockStreamResponse(200, chatSse({ content: '换号成功' })); return mockResponse(401, { error_code: 710012001, error_msg: '登录已过期' }, 'application/json'); }
  if (u.pathname === '/im/conversation/batch_del_user_conv') return mockResponse(200, { status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { '555': true } } } });
  throw new Error(`unexpected ${u.pathname}`);
 };
 const result = await chatLib.complete({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }, { fetcher });
 assert.equal(result.payload.choices[0].message.content, '换号成功'); assert.equal(result.account, '2002');
 assert.equal(accounts.find(accounts.listAll(), 'chat-1001').valid, 'invalid');
 assert.equal(accounts.find(accounts.listAll(), 'chat-2002').valid, 'ok');
 assert(systemLogs.some((x) => x.message.includes('登录态失效')));
 assert(systemLogs.every((x) => !String(x.message).includes('secret-chat')));
 accounts.setLogSink(null);
 await accounts.update((list) => { const i = list.findIndex((a) => String(a.uid) === 'chat-1001'); if (i >= 0) list.splice(i, 1); });
});
await test('chat completions maps 200 quota wall to 429 quota_exhausted', async () => {
 const { fetcher } = chatFetcher({ uid: 'chat-2002', sse: chatSse({ content: '近 7 天免费额度已用完，预计12月11日 19:57 恢复' }) });
 await assert.rejects(() => chatLib.complete({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }, { fetcher }), (e) => e.status === 429 && e.code === 'quota_exhausted');
 assert.equal(accounts.find(accounts.listAll(), 'chat-2002').valid, 'ok');
});
await accounts.update((list) => { list.splice(0); });
await test('captcha challenge cools the account across models and logs subtype', async () => {
 await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'chal-1', name: '风控', cookies: { sessionid: 'secret-chal' } })); });
 const logs = [];
 accounts.setLogSink((level, message) => logs.push({ level, message }));
 let challenged = false;
 let completionCalls = 0;
 const fetcher = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'chal-1', screen_name: 'chal' } });
  if (u.pathname === '/alice/user/launch') {
   if (challenged) return mockResponse(403, { error_code: 710022004, error_msg: 'rate limited' });
   return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  }
  if (u.pathname === '/chat/completion') {
   completionCalls += 1;
   challenged = true;
   return mockResponse(403, { error_code: 710022004, error_msg: 'rate limited', extra: { decision: JSON.stringify({ subtype: 'captcha_verify' }) } });
  }
  throw new Error(`unexpected ${u.pathname}`);
 };
 await assert.rejects(() => chatLib.complete({ model: 'glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, { fetcher }), (e) => e.status === 403 && e.code === 'captcha_required');
 assert.equal(completionCalls, 1);
 assert(logs.some((x) => x.message.includes('subtype captcha_verify')));
 await assert.rejects(() => chatLib.complete({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] }, { fetcher }), (e) => e.status === 403 && e.code === 'captcha_required' && /风控冷却中/.test(e.message));
 assert.equal(completionCalls, 1);
 accounts.setLogSink(null);
 accountPool.resetForTest();
 await accounts.update((list) => { const i = list.findIndex((a) => String(a.uid) === 'chal-1'); if (i >= 0) list.splice(i, 1); });
});
await test('same-account requests keep a minimum gap', async () => {
 process.env.DOUBAO_MIN_GAP_MS = '40';
 try {
  const { fetcher } = chatFetcher({ uid: 'chal-gap', sse: chatSse({ content: '好' }) });
  await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'chal-gap', name: '间隔', cookies: { sessionid: 'secret-gap' } })); });
  try {
   const started = Date.now();
   await chatLib.complete({ model: 'glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, { fetcher });
   await chatLib.complete({ model: 'glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, { fetcher });
   assert(Date.now() - started >= 40);
  } finally {
   accountPool.resetForTest();
   await accounts.update((list) => { const i = list.findIndex((a) => String(a.uid) === 'chal-gap'); if (i >= 0) list.splice(i, 1); });
  }
 } finally {
  process.env.DOUBAO_MIN_GAP_MS = '0';
 }
});
await test('chat completions validates model, reasoning effort, messages and draw-model routing', async () => {
 const { fetcher } = chatFetcher({ uid: 'none' });
 await assert.rejects(() => chatLib.complete({ messages: [{ role: 'user', content: 'x' }] }, { fetcher }), (e) => e.status === 400 && e.code === 'invalid_request');
 await assert.rejects(() => chatLib.complete({ model: 'glm-5.3', messages: [] }, { fetcher }), (e) => e.status === 400);
 await assert.rejects(() => chatLib.complete({ model: 'glm-5.3', messages: [{ role: 'user', content: 'x' }], reasoning_effort: 'medium' }, { fetcher }), (e) => e.status === 400 && e.code === 'invalid_reasoning_effort');
 await assert.rejects(() => chatLib.complete({ model: 'doubao-draw', messages: [{ role: 'user', content: 'x' }] }, { fetcher }), (e) => e.status === 400 && /images\/generations/.test(e.message));
 await assert.rejects(() => chatLib.complete({ model: 'no-such-model', messages: [{ role: 'user', content: 'x' }] }, { fetcher }), (e) => e.status === 404 && e.code === 'unknown_model');
});
await test('HTTP loopback serves /v1/chat/completions non-stream and SSE with auth', async () => {
 await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'loop-4004', name: '聊天环回', cookies: { sessionid: 'secret-loop-chat' } })); });
 const { fetcher } = chatFetcher({ uid: 'loop-4004', sse: chatSse({ content: '环回聊天' }) });
 await store.set('gateway-api-key', 'chat-key');
 gateway.setApiKeyProvider(() => store.get('gateway-api-key'));
 gateway.setChatHandler((body, options) => chatLib.complete(body, { ...options, fetcher }));
 const started = await gateway.start(16770, false);
 const base = `http://127.0.0.1:${started.port}`;
 try {
  const denied = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(denied.status, 401);
  const malformed = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer chat-key' }, body: '{' });
  assert.equal(malformed.status, 400);
  const missing = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer chat-key' }, body: JSON.stringify({ model: 'glm-5.3' }) });
  assert.equal(missing.status, 400);
  const ok = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer chat-key' }, body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: '你好' }] }) });
  assert.equal(ok.status, 200); const payload = await ok.json();
  assert.equal(payload.object, 'chat.completion'); assert.equal(payload.choices[0].message.content, '环回聊天');
  const streamRes = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer chat-key' }, body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: '你好' }], stream: true }) });
  assert.equal(streamRes.status, 200); assert.match(streamRes.headers.get('content-type'), /text\/event-stream/);
  const sseText = await streamRes.text();
  assert.match(sseText, /chat\.completion\.chunk/); assert.match(sseText, /"content":"环回聊天"/); assert.match(sseText, /data: \[DONE\]/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert(logs.list().calls.some((entry) => entry.route === '/v1/chat/completions' && entry.ttftMs !== undefined), '流式请求日志要记录网关侧首块耗时 ttftMs');
  const tokenEntry = logs.list().calls.find((entry) => entry.route === '/v1/chat/completions' && entry.outputTokens !== undefined);
  assert(tokenEntry && Number.isFinite(tokenEntry.inputTokens) && tokenEntry.outputTokens > 0, '流式请求日志要记录输入输出 token');
 } finally {
  await gateway.stop();
  gateway.setChatHandler(null);
  await accounts.update((list) => { list.splice(0); });
  dynamicCatalog.resetForTest();
 }
});
await test('account lock serializes requests for the same uid', async () => {
 const order = [];
 const release1 = await accountLock.acquire('lock-test');
 const second = accountLock.acquire('lock-test').then((release) => { order.push('second'); release(); });
 await new Promise((resolve) => setTimeout(resolve, 10));
 assert.deepEqual(order, []);
 release1();
 await second;
 assert.deepEqual(order, ['second']);
});
await test('responses request conversion folds input, instructions, tools and max_output_tokens', async () => {
 const chat = responsesLib.responsesToChat({ model: 'glm-5.3', instructions: '你是助手', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: 'https://x/y.png' }] }], max_output_tokens: 4096, tools: [{ type: 'function', name: 'shell', description: 'd', parameters: { type: 'object' } }] });
 assert.equal(chat.messages[0].role, 'system'); assert.equal(chat.messages[0].content, '你是助手');
 assert.equal(chat.messages[1].content, '看图'); assert.equal(chat.max_tokens, 4096);
 assert.equal('max_output_tokens' in chat, false); assert.equal('input' in chat, false); assert.equal('instructions' in chat, false);
 assert.equal(chat.tools[0].function.name, 'shell');
 const chain = responsesLib.responsesToChat({ model: 'm', input: [{ type: 'message', role: 'user', content: '列目录' }, { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{"command":"ls"}' }, { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' }] });
 const assistant = chain.messages.find((m) => m.role === 'assistant'); assert.equal(assistant.tool_calls[0].id, 'call_1');
 const tool = chain.messages.find((m) => m.role === 'tool'); assert.equal(tool.tool_call_id, 'call_1'); assert.equal(tool.content, 'a.txt');
});
await test('responses non-stream shape maps message, tool_calls and usage', async () => {
 const completion = { id: 'c', created: 1700000000, model: 'glm-5.3', choices: [{ index: 0, message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } };
 const resp = responsesLib.chatToResponses(completion, 'glm-5.3');
 assert.equal(resp.object, 'response'); assert.equal(resp.status, 'completed');
 assert.equal(resp.output[0].type, 'message'); assert.equal(resp.output[0].content[0].text, '你好');
 assert.equal(resp.usage.input_tokens, 12); assert.equal(resp.usage.output_tokens, 3); assert.equal(resp.usage.total_tokens, 15);
 const toolResp = responsesLib.chatToResponses({ id: 'c', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'shell', arguments: '{"command":"ls"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }, 'm');
 const call = toolResp.output.find((x) => x.type === 'function_call'); assert.equal(call.call_id, 'call_1'); assert.equal(call.name, 'shell'); assert.equal(call.arguments, '{"command":"ls"}');
});
await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'resp-5005', name: 'Responses 测试', cookies: { sessionid: 'secret-resp' } })); });
await test('responses handler completes non-stream via chat pipeline', async () => {
 const { fetcher, calls } = chatFetcher({ uid: 'resp-5005', sse: chatSse({ content: '响应内容', usage: { system_prompt: 10, messages: 5, skills: 0, tools: 0 } }) });
 const result = await responsesHandler.complete({ model: 'glm-5.3', input: '你好' }, { fetcher });
 const payload = result.payload;
 assert.equal(payload.object, 'response'); assert.equal(payload.status, 'completed'); assert.equal(payload.model, 'glm-5.3');
 assert.equal(payload.output[0].type, 'message'); assert.equal(payload.output[0].content[0].text, '响应内容');
 assert.equal(payload.usage.input_tokens, 15); assert.equal(payload.usage.output_tokens, chatLib.estimateTokens('响应内容'));
 assert.equal(result.account, '5005');
 const completion = calls.find((c) => c.u.pathname === '/chat/completion'); assert(completion);
 const body = JSON.parse(completion.init.body);
 assert.equal(body.messages[0].content_block[0].content.text_block.text, '你好');
});
await test('responses handler streams SSE events and tool_call events', async () => {
 const { fetcher } = chatFetcher({ uid: 'resp-5005', sse: chatSse({ content: '流式回答。', usage: { system_prompt: 50, messages: 10, skills: 0, tools: 0 } }) });
 const events = [];
 const result = await responsesHandler.complete({ model: 'glm-5.3', input: '你好', stream: true }, { fetcher, onStart: () => events.push({ type: 'start' }), onEvent: (event, data) => events.push({ type: 'event', event, data }), onEnd: () => events.push({ type: 'end' }) });
 assert.equal(result.streamed, true); assert.equal(result.status, 200);
 assert.equal(events[0].type, 'start'); assert(events.some((e) => e.type === 'end'));
 const names = events.filter((e) => e.type === 'event').map((e) => e.event);
 assert(names.includes('response.created')); assert(names.includes('response.output_text.delta')); assert(names.includes('response.completed'));
 assert(!names.includes('response.failed'));
 const delta = events.find((e) => e.event === 'response.output_text.delta'); assert.equal(delta.data.delta, '流式回答。');
 const completed = events.find((e) => e.event === 'response.completed');
 assert.equal(completed.data.response.status, 'completed');
 assert.equal(completed.data.response.output[0].content[0].text, '流式回答。');
 assert.equal(completed.data.response.usage.input_tokens, 60); assert.equal(completed.data.response.usage.output_tokens, chatLib.estimateTokens('流式回答。'));
 const toolJson = JSON.stringify({ content: '', tool_calls: [{ name: 'get_weather', arguments: { city: '北京' } }] });
 const { fetcher: toolFetcher } = chatFetcher({ uid: 'resp-5005', sse: chatSse({ content: toolJson }) });
 const toolEvents = [];
 const toolResult = await responsesHandler.complete({ model: 'kimi-k3.1-pro', input: '北京天气', stream: true, tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }] }, { fetcher: toolFetcher, onStart: () => {}, onEvent: (event, data) => toolEvents.push({ event, data }), onEnd: () => {} });
 assert.equal(toolResult.streamed, true);
 const toolNames = toolEvents.map((e) => e.event);
 assert(toolNames.includes('response.function_call_arguments.done'));
 assert(toolNames.includes('response.completed'));
 assert(!toolNames.includes('response.output_text.delta'));
 const toolCompleted = toolEvents.find((e) => e.event === 'response.completed');
 const callItem = toolCompleted.data.response.output.find((x) => x.type === 'function_call'); assert(callItem); assert.equal(callItem.name, 'get_weather');
});
await test('HTTP loopback serves /v1/responses non-stream and SSE with auth', async () => {
 const { fetcher } = chatFetcher({ uid: 'resp-5005', sse: chatSse({ content: '环回响应' }) });
 await store.set('gateway-api-key', 'resp-key');
 gateway.setApiKeyProvider(() => store.get('gateway-api-key'));
 gateway.setResponsesHandler((body, options) => responsesHandler.complete(body, { ...options, fetcher }));
 const started = await gateway.start(16771, false);
 const base = `http://127.0.0.1:${started.port}`;
 try {
  const denied = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'glm-5.3', input: 'x' }) });
  assert.equal(denied.status, 401);
  const malformed = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer resp-key' }, body: '{' });
  assert.equal(malformed.status, 400);
  const missing = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer resp-key' }, body: JSON.stringify({ model: 'glm-5.3' }) });
  assert.equal(missing.status, 400);
  const ok = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer resp-key' }, body: JSON.stringify({ model: 'glm-5.3', input: '你好' }) });
  assert.equal(ok.status, 200); const payload = await ok.json();
  assert.equal(payload.object, 'response'); assert.equal(payload.output[0].content[0].text, '环回响应');
  const streamRes = await fetch(`${base}/v1/responses`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer resp-key' }, body: JSON.stringify({ model: 'glm-5.3', input: '你好', stream: true }) });
  assert.equal(streamRes.status, 200); assert.match(streamRes.headers.get('content-type'), /text\/event-stream/);
  const sseText = await streamRes.text();
  assert.match(sseText, /event: response\.created/); assert.match(sseText, /event: response\.output_text\.delta/); assert.match(sseText, /event: response\.completed/);
  assert(!sseText.includes('[DONE]'));
 } finally {
  await gateway.stop();
  gateway.setResponsesHandler(null);
  await accounts.update((list) => { list.splice(0); });
  dynamicCatalog.resetForTest();
 }
});
await test('manifest declares quota tool and handler', async () => {
 const tool = manifest.contributes.tools.find((x) => x.id === 'quota');
 assert(tool); assert.equal(tool.handler, 'tools.quota'); assert.equal(tool.inputSchema, 'schemas/empty.input.json');
});
await test('quota normalization builds subscription, card and check-in windows', async () => {
 const summary = { window_limit_section: { window_limit_groups: [{ feature_group_name: '基础', window_limits: [{ used_amount: 100, total_amount: 200, used_percent: 50, end_time: 1799999999 }] }] } };
 const overview = { current_subscription: { display: { short_name: 'Pro' }, end_time: 1799999999 }, is_membership_gift: true };
 const cards = { data: { cards: [{ card_key: 'quota_reset_card', source_display_text: '体验', track_params: { card_balance: 5, valid_days: 30 }, expire_time: '2026-12-20T00:00:00Z' }] } };
 const checkin = { found: true, claimed: false, points: 200, streak: 3 };
 const quota = quotaLib.normalizeQuota(overview, summary, '小明', checkin, cards);
 assert.equal(quota.plan, 'Pro（赠送）');
 assert.equal(quota.until, new Date(1799999999000).toISOString());
 const sub = quota.windows.find((w) => w.display === '100 / 200 积分');
 assert(sub); assert.equal(sub.resetsAt, new Date(1799999999000).toISOString());
 const card = quota.windows.find((w) => w.name.includes('体验')); assert.equal(card.display, '剩 5 次');
 const signin = quota.windows.find((w) => w.name.startsWith('每日签到')); assert(signin); assert.equal(signin.credit, 200);
});
await test('check-in status is read-only and reports done/ineligible/failed', async () => {
 const session = new sessionLib.DoubaoSession({ sessionid: 'secret-quota' }, { fetcher: async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'quota-7007', screen_name: 'x' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot', ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } } });
  if (u.pathname === '/alice/ug/campaign/v3/detail/') return mockResponse(200, { data: { tasks: [{ campaign_code: 'daily_signin', task_status: 2, daily_checkin: { checked_in_today: true, reward: { reward_amount: 200 }, continuous_days: 4 } }] } });
  throw new Error('unexpected ' + u.pathname);
 } });
 const done = await checkinLib.readCheckinState(session);
 assert.equal(done.outcome, 'done'); assert.equal(done.streak, 4);
 const session2 = new sessionLib.DoubaoSession({ sessionid: 'secret-quota' }, { fetcher: async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'quota-7007', screen_name: 'x' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/alice/ug/campaign/v3/detail/') return mockResponse(200, { data: { tasks: [{ campaign_code: 'daily_signin', task_status: 1, daily_checkin: { checked_in_today: false } }] } });
  throw new Error('unexpected ' + u.pathname);
 } });
 const ineligible = await checkinLib.readCheckinState(session2);
 assert.equal(ineligible.outcome, 'ineligible'); assert.match(ineligible.message, /暂不可领|没被投放/);
});
await accounts.update((list) => { list.push(accounts.makeAccount({ uid: 'quota-7007', name: '额度测试', cookies: { sessionid: 'secret-quota' } })); });
await test('account quota fetch validates uid and returns normalized windows', async () => {
 const fetcher = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'quota-7007', screen_name: '额度测试' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/alice/commerce/sale/subscription/quota/summary/') return mockResponse(200, { data: { window_limit_section: { window_limit_groups: [{ feature_group_name: '基础', window_limits: [{ used_amount: 10, total_amount: 50, used_percent: 20, end_time: 1799999999 }] }] } } });
  if (u.pathname === '/alice/commerce/sale/subscription/quota_balance/detail/') return mockResponse(200, { data: { total_remaining_amount: 40 } });
  if (u.pathname === '/alice/commerce/sale/subscription/overview/') return mockResponse(200, { data: { current_subscription: { display: { short_name: 'Lite' } } } });
  if (u.pathname === '/alice/commerce/marketing/card/list/') return mockResponse(200, { data: { cards: [] } });
  if (u.pathname === '/alice/ug/campaign/v3/detail/') return mockResponse(200, { data: { tasks: [] } });
  throw new Error('unexpected ' + u.pathname);
 };
 const account = accounts.find(accounts.listAll(), 'quota-7007');
 const quota = await quotaLib.fetchAccountQuota(account, { fetcher });
 assert.equal(quota.plan, 'Lite');
 const sub = quota.windows.find((w) => w.display === '10 / 50 积分');
 assert(sub);
 const result = await quotaLib.complete({}, { fetcher });
 assert.equal(result.accounts.length, 1);
 assert.equal(result.accounts[0].uid, 'quota-7007');
 assert.equal(result.accounts[0].quota.plan, 'Lite');
 const single = await quotaLib.complete({ uid: 'quota-7007' }, { fetcher });
 assert.equal(single.account.uid, 'quota-7007');
});
await test('quota complete rejects unknown uid and reports missing summary', async () => {
 const fetcher = async (url) => {
  const u = new URL(String(url));
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'quota-7007', screen_name: 'x' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot' } });
  if (u.pathname === '/alice/commerce/sale/subscription/quota/summary/') return mockResponse(200, { data: {} });
  if (u.pathname === '/alice/commerce/sale/subscription/quota_balance/detail/') return mockResponse(200, { data: { total_remaining_amount: 0 } });
  throw new Error('unexpected ' + u.pathname);
 };
 await assert.rejects(() => quotaLib.complete({ uid: 'missing-uid' }), (e) => e.status === 404 && e.code === 'unknown_account');
 const account = accounts.find(accounts.listAll(), 'quota-7007');
 const quota = await quotaLib.fetchAccountQuota(account, { fetcher });
 assert.equal(quota.error, '额度汇总暂时取不到，稍后会自动重试');
 assert.deepEqual(quota.windows, []);
});
await test('LAN address discovery filters test/VPN ranges and exposes usable IPv4 entries', async () => {
 assert.deepEqual(gateway.localAddresses('127.0.0.1'), []);
 const addresses = gateway.localAddresses('0.0.0.0');
 assert(addresses.every((item) => !/^169\\.254\\./.test(item.address)));
 assert(addresses.every((item) => !/^198\\.(18|19)\\./.test(item.address)));
 assert(addresses.every((item) => !/^100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\./.test(item.address)));
 assert(addresses.every((item) => item.address !== '127.0.0.1'));
});
await test('HTTP loopback serves /v1/quota with auth and unknown account', async () => {
 await store.set('gateway-api-key', 'quota-key');
 gateway.setApiKeyProvider(() => store.get('gateway-api-key'));
 gateway.setQuotaHandler((uid) => {
  if (uid === 'missing-uid') throw Object.assign(new Error('账号不存在：missing-uid'), { status: 404, code: 'unknown_account' });
  return { accounts: [{ uid: 'quota-7007', uidSuffix: '7007', quota: { plan: 'Pro' } }] };
 });
 const started = await gateway.start(16772, false);
 const base = `http://127.0.0.1:${started.port}`;
 try {
  const denied = await fetch(`${base}/v1/quota`);
  assert.equal(denied.status, 401);
  const ok = await fetch(`${base}/v1/quota`, { headers: { authorization: 'Bearer quota-key' } });
  assert.equal(ok.status, 200); const payload = await ok.json();
  assert.equal(payload.accounts[0].uid, 'quota-7007'); assert.equal(payload.accounts[0].quota.plan, 'Pro');
  const missing = await fetch(`${base}/v1/quota?uid=missing-uid`, { headers: { authorization: 'Bearer quota-key' } });
  assert.equal(missing.status, 404);
  assert(logs.list().calls.some((entry) => entry.route === '/v1/quota'));
 } finally {
  await gateway.stop();
  gateway.setQuotaHandler(null);
  await accounts.update((list) => { list.splice(0); });
  dynamicCatalog.resetForTest();
 }
});
await test('account pool supports order, roundrobin and credit strategies', async () => {
 await accounts.update((list) => { list.splice(0); list.push(accounts.makeAccount({ uid: 'pool-a', name: 'A', cookies: { sessionid: 'a' } })); list.push(accounts.makeAccount({ uid: 'pool-b', name: 'B', cookies: { sessionid: 'b' } })); list[0].credit = 10; list[1].credit = 100; });
 await accounts.update((list) => { list[0].networkCooldownUntil = 0; list[1].networkCooldownUntil = 0; });
 config.write({ ...config.read(), strategy: 'order' });
 accountPool.resetForTest(); assert.deepEqual(accountPool.ordered('m').map((x) => x.uid), ['pool-a', 'pool-b']);
 config.write({ ...config.read(), strategy: 'credit' });
 assert.deepEqual(accountPool.ordered('m').map((x) => x.uid), ['pool-b', 'pool-a']);
 config.write({ ...config.read(), strategy: 'roundrobin' });
 accountPool.resetForTest();
 assert.deepEqual(accountPool.ordered('m').map((x) => x.uid), ['pool-a', 'pool-b']);
 assert.deepEqual(accountPool.ordered('m').map((x) => x.uid), ['pool-b', 'pool-a']);
 await accountPool.markCooldown('pool-b', { model: 'm', seconds: 60, reason: 'test' });
 assert.deepEqual(accountPool.ordered('m').map((x) => x.uid), ['pool-a']);
 await accounts.update((list) => { list.splice(0); });
});
await test('account move persists order and strategy validation rejects bad values', async () => {
 await accounts.update((list) => { list.splice(0); list.push(accounts.makeAccount({ uid: 'move-a', name: 'A', cookies: { sessionid: 'a' } })); list.push(accounts.makeAccount({ uid: 'move-b', name: 'B', cookies: { sessionid: 'b' } })); });
 const result = await accounts.update((list) => accounts.move(list, 'move-b', 'top'));
 assert.equal(result.moved, true); assert.deepEqual(accounts.listAll().map((x) => x.uid), ['move-b', 'move-a']);
 assert.throws(() => config.validateStrategy('bad'));
 assert.throws(() => config.validateRateLimitCooldownMinutes(0));
 await accounts.update((list) => { list.splice(0); });
});
await test('config page registers host UI kit and exposes account drawer controls', async () => {
 const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
 assert.match(html, /\.use\(AicodeUI\)\.mount\('#app'\)/);
 assert(html.includes('<aicode-switch'));
 assert(html.includes('<aicode-bottom-sheet v-model="moreOpen"'));
 assert(html.includes('<aicode-segmented v-model="settings.strategy"'));
 assert(html.includes('id="toast"'));
 assert(html.includes('<aicode-dialog'));
 assert(html.includes('<aicode-segmented v-model="logTab"'));
 assert(html.includes('ui.reset_model_cooldown'));
 assert(html.includes('cooldown-panel'));
 assert(html.includes('复制登录凭证'));
 assert(html.includes('ui.copy_credentials'));
 assert(html.includes('settings.compactReuseDelta'));
 assert(html.includes('复用会话精简发送'));
 assert.deepEqual(["tab==='accounts'", "tab==='models'", "tab==='settings'", "tab==='logs'"].map((x) => html.includes(x)), [true, true, true, true]);
});
await test('conversation registry prune evicts expired and over-limit records with server cleanup', async () => {
 const registry = new contextLib.ConversationRegistry('prune-test');
 const keyOf = (n) => n.toString(16).padStart(32, '0');
 for (let i = 1; i <= 33; i += 1) {
  await registry.put(keyOf(i), { conversationId: `10${i}`, messageIndex: 2 });
 }
 const evicted = [];
 await registry.prune((record) => evicted.push(record.conversationId));
 assert.equal(evicted.length, 1, '超过 32 条应淘汰 1 条');
 assert.equal(fs.readdirSync(registry.dir).filter((name) => name.endsWith('.json')).length, 32);
 const expiredKey = 'a'.repeat(32);
 await registry.put(expiredKey, { conversationId: '9001', messageIndex: 2 });
 const old = new Date(Date.now() - contextLib.TTL_MS - 60_000);
 fs.utimesSync(registry.file(expiredKey), old, old);
 const evicted2 = [];
 await registry.prune((record) => evicted2.push(record.conversationId));
 assert.deepEqual(evicted2, ['9001']);
 assert.equal(fs.readdirSync(registry.dir).filter((name) => name.endsWith('.json')).length, 32);
});
await test('failed chat request deletes temporary conversation and does not keep registry entry', async () => {
 await accounts.update((list) => { list.splice(0); list.push(accounts.makeAccount({ uid: 'reuse-fail-1', name: '失败清理', cookies: { sessionid: 'secret-fail' } })); });
 const calls = [];
 const fetcher = async (url, init = {}) => {
  const u = new URL(String(url)); calls.push({ u, init });
  if (u.pathname === '/passport/account/info/v2/') return mockResponse(200, { data: { user_id_str: 'reuse-fail-1', screen_name: 'fail' } });
  if (u.pathname === '/alice/user/launch') return mockResponse(200, { data: { assistant_bot_id: 'bot-fail' } });
  if (u.pathname === '/chat/completion') return mockStreamResponse(200, 'event: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"777"}}\n\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n');
  if (u.pathname === '/im/conversation/batch_del_user_conv') return mockResponse(200, { status_code: 0, downlink_body: { batch_delete_user_conversation_downlink_body: { result: { '777': true } } } });
  throw new Error(`unexpected ${u.pathname}`);
 };
 try {
  await assert.rejects(() => chatLib.complete({ model: 'glm-5.4', messages: [{ role: 'user', content: '会失败的请求' }] }, { fetcher }), (e) => e.status === 502 && e.code === 'empty_stream');
  const del = calls.find((c) => c.u.pathname === '/im/conversation/batch_del_user_conv');
  assert(del, '失败请求应删除临时会话');
  const delBody = JSON.parse(del.init.body);
  assert.equal(delBody.cmd, 4171);
  assert.deepEqual(delBody.uplink_body.batch_delete_user_conversation_uplink_body.conversation_id, ['777']);
  const registry = new contextLib.ConversationRegistry('reuse-fail-1');
  assert.equal(fs.existsSync(registry.dir), false);
 } finally {
  accountPool.resetForTest();
  await accounts.update((list) => { list.splice(0); });
 }
});
console.log(`RESULT ${passed} passed, 0 failed`);
fs.rmSync(tmp,{recursive:true,force:true});
