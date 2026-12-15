'use strict';
const readline = require('readline');
const crypto = require('crypto');
const config = require('../lib/config');
const store = require('../lib/store');
const accounts = require('../lib/accounts');
const gateway = require('../lib/gateway');
const login = require('../lib/webview-login');
const logs = require('../lib/logs');
const modelCatalog = require('../lib/models');
const modelState = require('../lib/model-catalog');
const images = require('../lib/images');
const chat = require('../lib/chat');
const responsesHandler = require('../lib/responses-handler');
const quota = require('../lib/quota');
const PROVIDER_ID = 'doubao-jie-local';
const PROVIDER_NAME = '豆包姐网关（插件内置）';
const uidSuffix = (uid) => String(uid || '').slice(-4);
const send = (value) => { try { process.stdout.write(`${JSON.stringify(value)}\n`); } catch {} };
let seq = 0;
const pending = new Map();
function hostCall(method, params, timeoutMs = 30000) { const id = `host-${++seq}`; return new Promise((resolve,reject) => { const timer = setTimeout(() => { pending.delete(id); const e = new Error(`宿主方法 ${method} 超时`); e.code = 'HOST_TIMEOUT'; reject(e); }, timeoutMs); pending.set(id,{resolve,reject,timer}); send({jsonrpc:'2.0',id,method,params:params || {}}); }); }
function receiveHost(msg) { const item = pending.get(msg.id); if (!item) return; pending.delete(msg.id); clearTimeout(item.timer); if (msg.error) { const e = new Error(msg.error.message || '宿主调用失败'); e.code = msg.error.code; item.reject(e); } else item.resolve(msg.result); }
async function registerProvider(port) { return hostCall('host.providers.register', { providerId: PROVIDER_ID, name: PROVIDER_NAME, format: 'openai', baseUrl: `http://127.0.0.1:${port}/v1` }); }
gateway.setApiKeyProvider(() => store.get('gateway-api-key'));
gateway.setImageHandler((body) => images.generate(body));
gateway.setChatHandler((body, options) => chat.complete(body, options));
gateway.setResponsesHandler((body, options) => responsesHandler.complete(body, options));
gateway.setQuotaHandler((uid) => quota.complete({ uid }));
gateway.setModelProvider(async () => { const view=await modelState.refresh(); return modelCatalog.openAiModels(view.catalog, { includeImage: gateway.hasImageHandler() }); });
gateway.setLogSink((entry) => logs.call(entry));
let loginState = { status:'idle', startedAt:0, uid:'', name:'', message:'' };
let stoppedByUser = false;
async function ensureGateway() { const cfg = config.read(); if (stoppedByUser || cfg.autoStart === false) return { running:false, skipped:stoppedByUser ? 'stoppedByUser' : 'autoStart=off' }; if (!gateway.isRunning()) { const instance = await gateway.start(cfg.port, cfg.lan); await registerProvider(instance.port); accounts.log('info',`网关自动启动成功，端口 ${instance.port}，${cfg.lan?'局域网监听':'本机监听'}`); } return { running:true, port:gateway.port() }; }
async function performWebviewLogin(timeoutMs) {
  try {
    const result = await hostCall('host.webview.login', { loginUrl:login.LOGIN_URL, targetDomain:login.TARGET_DOMAIN, timeoutMs }, timeoutMs + 15000);
    login.validateFinalUrl(result && (result.finalUrl || result.url));
    const saved = await login.verifyAndStore(result && result.cookies, accounts);
    loginState = { status:'done', startedAt:loginState.startedAt, uid:saved.uid, name:saved.name, message:saved.updated ? '账号已更新' : '账号已添加' };
    accounts.log('info',`网页登录完成：账号 ···${uidSuffix(saved.uid)} ${saved.updated?'已更新':'已添加'}`);
  } catch (e) { loginState = { status:'error', startedAt:loginState.startedAt, uid:'', name:'', message:String(e.message || e).slice(0,240) }; accounts.log('warn',`网页登录失败：${loginState.message}`); }
}
const handlers = {
  'tools.status': async () => ({ running:gateway.isRunning(), port:gateway.port() || config.read().port, host:gateway.bindHost(), accounts:accounts.listAll().length, enabled:accounts.listAll().filter(a=>a.enabled!==false).length, strategy:config.strategy(), rateLimitCooldownMinutes:config.rateLimitCooldownMinutes(), models:modelState.current().catalog.size, storageBackend:accounts.storageBackend(), storageError:accounts.storageError() }),
  'tools.start': async (args={}) => { const cfg=config.read(), port=config.validatePort(args.port ?? cfg.port), lan=args.lan === undefined ? cfg.lan : args.lan === true; stoppedByUser=false; const old= gateway.isRunning() ? { port:gateway.port(), lan:gateway.bindHost()==='0.0.0.0' } : null; if (old && (old.port!==port || old.lan!==lan)) await gateway.stop(); try { const result=await gateway.start(port,lan); await registerProvider(port); const next={...cfg,port,lan}; config.write(next); accounts.log('info',`网关启动完成，端口 ${result.port}，${lan?'局域网监听':'本机监听'}`); return {ok:true,...result}; } catch(e) { accounts.log('error',`网关启动失败：${String(e.message||e).slice(0,180)}`); if(old) try { const restored=await gateway.start(old.port,old.lan); await registerProvider(restored.port); } catch(recovery) { e.message += `；旧监听恢复失败：${recovery.message}`; } throw e; } },
  'tools.stop': async () => { stoppedByUser=true; const result=await gateway.stop(); accounts.log('info',result.stopped?'网关已停止':'网关此前已停止'); return result; },
  'hooks.app_started': async () => { try { const result=await ensureGateway(); return result; } catch(e) { accounts.log('error',`启动网关失败：${e.message}`); return {running:false,error:e.message}; } },
  'hooks.request_started': async () => handlers['hooks.app_started'](),
  'ui.state': async () => { const c=config.read(); const apiKey=await store.get('gateway-api-key'); return {running:gateway.isRunning(),port:gateway.port()||c.port,lan:c.lan===true,lanUrl:(()=>{const a=gateway.localAddresses(gateway.bindHost())[0];return a?`http://${a.address}:${gateway.port()||c.port}/v1`:''})(),baseUrl:`http://127.0.0.1:${gateway.port()||c.port}/v1`,apiKey:apiKey||'',apiKeyRequired:Boolean(apiKey),autoStart:c.autoStart!==false,firstByteTimeoutSeconds:config.validateFirstByteTimeoutSeconds(c.firstByteTimeoutSeconds??config.DEFAULTS.firstByteTimeoutSeconds),strategy:config.strategy(),rateLimitCooldownMinutes:config.rateLimitCooldownMinutes(),models:modelCatalog.publicModels(modelState.current().catalog, { includeImage: gateway.hasImageHandler() }).length,imageGeneration:gateway.hasImageHandler(),drawModel:modelCatalog.DRAW_MODEL.id,imageRoute:'/v1/images/generations',chatReady:gateway.hasChatHandler(),chatRoute:'/v1/chat/completions',responsesReady:gateway.hasResponsesHandler(),responsesRoute:'/v1/responses',modelsSource:modelState.current().source,modelsCheckedAt:modelState.current().checkedAt||0,accounts:accounts.listAll().map(accounts.publicView),storageBackend:accounts.storageBackend(),storageError:accounts.storageError(),loginState:{...loginState}}; },
  'ui.accounts': async () => ({accounts:accounts.listAll().map(accounts.publicView)}),
  'ui.models': async () => { const view=modelState.current(); return {models:modelCatalog.publicModels(view.catalog, { includeImage: gateway.hasImageHandler() }),source:view.source,checkedAt:view.checkedAt||0,accountCount:view.accountCount||0,errors:view.errors||[],asOf:view.source==='baseline'?'内置工作模型基线':view.source==='live'?'账号实时目录':'账号 SSR 目录'}; },
  'ui.refresh_models': async () => { const view=await modelState.refresh({force:true}); accounts.log('info',`模型目录刷新完成：${view.catalog.size} 个工作模型，来源 ${view.source}，失败账号 ${view.errors.length}`); return {models:modelCatalog.publicModels(view.catalog, { includeImage: gateway.hasImageHandler() }),source:view.source,checkedAt:view.checkedAt,accountCount:view.accountCount,errors:view.errors}; },
  'ui.set_api_key': async (args={}) => { if(String(args.mode||'generate')==='clear'){await store.remove('gateway-api-key');return {ok:true,apiKey:'',apiKeyRequired:false};} const value='dbj-'+crypto.randomBytes(16).toString('hex');await store.set('gateway-api-key',value);return {ok:true,apiKey:value,apiKeyRequired:true}; },
  'ui.save_config': async (args={}) => { const prior=config.read(), next={...prior}; if(args.port!==undefined) next.port=config.validatePort(args.port); if(args.lan!==undefined) next.lan=args.lan===true; if(args.autoStart!==undefined) next.autoStart=args.autoStart===true; if(args.strategy!==undefined) next.strategy=config.validateStrategy(args.strategy); if(args.rateLimitCooldownMinutes!==undefined) next.rateLimitCooldownMinutes=config.validateRateLimitCooldownMinutes(args.rateLimitCooldownMinutes); if(args.firstByteTimeoutSeconds!==undefined) next.firstByteTimeoutSeconds=config.validateFirstByteTimeoutSeconds(args.firstByteTimeoutSeconds); const oldKey=await store.get('gateway-api-key'); if(args.apiKey!==undefined){const newKey=String(args.apiKey).trim();if(newKey)await store.set('gateway-api-key',newKey);else await store.remove('gateway-api-key');} config.write(next); const changed=prior.port!==next.port||prior.lan!==next.lan; if(gateway.isRunning()&&changed){const oldPort=gateway.port(), oldLan=gateway.bindHost()==='0.0.0.0'; await gateway.stop(); try {const started=await gateway.start(next.port,next.lan); await registerProvider(started.port);} catch(e){config.write(prior);try{if(oldKey)await store.set('gateway-api-key',oldKey);else await store.remove('gateway-api-key');}catch(rollback){e.message+=`；API Key 恢复失败：${rollback.message}`;} try{const restored=await gateway.start(oldPort,oldLan);await registerProvider(restored.port);}catch(r){e.message+=`；恢复失败：${r.message}`;} throw e;}} else if(changed) await registerProvider(next.port); accounts.log('info',`设置已保存：端口 ${next.port}，${next.lan?'局域网':'本机'}，策略 ${next.strategy}，冷却 ${next.rateLimitCooldownMinutes} 分钟`); return {ok:true,port:next.port,lan:next.lan,restarted:gateway.isRunning()&&changed}; },
  'ui.webview_login': async (args={}) => { if(loginState.status==='running') return {started:false,status:'running'}; const timeoutMs=Math.min(Math.max(Number(args.timeoutMs)||300000,10000),600000); loginState={status:'running',startedAt:Date.now(),uid:'',name:'',message:'请在登录页完成登录并点击保存'}; accounts.log('info','已打开豆包 WebView 登录流程'); performWebviewLogin(timeoutMs); return {started:true,status:'running',timeoutMs}; },
  'ui.login_state': async () => ({...loginState}),
  'ui.login_with_cookie': async (args={}) => { const input=args.cookie ?? args.cookies; if(!input) throw new Error('请粘贴豆包登录 Cookie'); return login.verifyAndStore(input,accounts); },
  'ui.toggle_account': async (args={}) => { const result=await accounts.update(list=>{const a=accounts.find(list,args.uid);if(!a)return false;a.enabled=args.enabled!==false;return true;});if(!result)throw new Error('账号不存在');accounts.log('info',`账号 ···${uidSuffix(args.uid)} 已${args.enabled===false?'停用':'启用'}`);return {ok:true}; },
  'ui.revalidate_account': async (args={}) => { const a=accounts.find(accounts.listAll(),args.uid);if(!a)throw new Error('账号不存在');const {validateCookies}=require('../lib/doubao-work');const verified=await validateCookies(a.cookies);await accounts.update(list=>{const x=accounts.find(list,args.uid);x.name=verified.name;x.valid='ok';x.lastLoginAt=Date.now();x.invalidAt=0;});accounts.log('info',`账号 ···${uidSuffix(args.uid)} 登录态复检通过`);return {ok:true,uid:verified.uid,name:verified.name}; },
  'ui.copy_credentials': async (args={}) => { const a=accounts.find(accounts.listAll(),args.uid);if(!a)throw new Error('账号不存在');const cookies=a.cookies&&typeof a.cookies==='object'?a.cookies:{};const text=Object.entries(cookies).map(([k,v])=>[String(k),String(v??'')]).filter(([,v])=>v!=='').map(([k,v])=>`${k}=${v}`).join('; ');if(!text)throw new Error('该账号没有可复制的登录凭证');accounts.log('info',`账号 ···${uidSuffix(args.uid)} 登录凭证已复制`);return {ok:true,uid:uidSuffix(args.uid),cookie:text}; },
  'ui.remove_account': async (args={}) => { const removed=await accounts.update(list=>{const i=list.findIndex(a=>String(a.uid)===String(args.uid));if(i<0)return false;list.splice(i,1);return true;});if(!removed)throw new Error('账号不存在');accounts.log('info',`账号 ···${uidSuffix(args.uid)} 已删除`);return {ok:true}; },
  'ui.move_account': async (args={}) => { const result=await accounts.update(list=>accounts.move(list,args.uid,args.direction)); if(!result||result.reason==='not_found')throw new Error('账号不存在'); if(result.reason==='bad_direction')throw new Error('不支持的排序方向'); if(result.moved)accounts.log('info',`账号 ···${uidSuffix(args.uid)} 显示顺序已调整（${args.direction}）`); return result; },
  'ui.reset_model_cooldown': async (args={}) => { const uid=String(args.uid||''); const model=String(args.model||'').trim(); const found=await accounts.update(list=>{const a=accounts.find(list,uid);if(!a)return false;if(!a.modelCooldowns||typeof a.modelCooldowns!=='object'||Array.isArray(a.modelCooldowns))a.modelCooldowns={};if(model)delete a.modelCooldowns[model];else a.modelCooldowns={};return true;});if(!found)throw new Error('账号不存在');accounts.log('info',`账号 ···${uidSuffix(uid)} ${model?`模型 ${model} `:''}冷却已重置`);return {ok:true,uid:uid.slice(-4),model,resetAll:!model}; },
  'tools.quota': async (args = {}) => { const result=await quota.complete(args||{}); const list=result.accounts||(result.account?[result.account]:[]); const ok=list.filter(x=>x.quota&&!x.quota.error).length; accounts.log('info',`额度刷新完成：${ok}/${list.length} 个账号${args.uid?`，账号 ···${uidSuffix(args.uid)}`:''}`); return result; },
  'ui.quota': async (args = {}) => { const result=await quota.complete(args||{}); const list=result.accounts||(result.account?[result.account]:[]); const ok=list.filter(x=>x.quota&&!x.quota.error).length; accounts.log('info',`额度刷新完成：${ok}/${list.length} 个账号${args.uid?`，账号 ···${uidSuffix(args.uid)}`:''}`); return result; },
  'ui.logs': async () => logs.list(),
  'ui.clear_logs': async (args={}) => { logs.clear(String(args.kind||'all')); return {ok:true,kind:String(args.kind||'all')}; },
};
const serialized = new Set(['tools.start','tools.stop','tools.quota','ui.save_config','ui.webview_login','ui.login_with_cookie','ui.refresh_models','ui.toggle_account','ui.revalidate_account','ui.remove_account','ui.move_account','ui.reset_model_cooldown','hooks.app_started','hooks.request_started']);
let chain=Promise.resolve();
async function invoke(id,method,params={}) { if(!['tool.invoke','hook.invoke','ui.invoke'].includes(method)){send({jsonrpc:'2.0',id,error:{code:'METHOD_UNKNOWN',message:method}});return;} const handler=handlers[params.handler];if(!handler){send({jsonrpc:'2.0',id,error:{code:'HANDLER_NOT_FOUND',message:String(params.handler)}});return;} const run=async()=>{try{await accounts.load();const result=await handler(params.args||{});send({jsonrpc:'2.0',id,result:result===undefined?null:result});}catch(e){send({jsonrpc:'2.0',id,error:{code:e.code||'PLUGIN_ERROR',message:String(e.message||e)}});}};if(serialized.has(params.handler)){const task=chain.then(run,run);chain=task.catch(()=>{});}else await run();}
process.on('uncaughtException',e=>accounts.log('error',`uncaught: ${e.message}`));
store.attach(hostCall);
accounts.setLogSink((level,message)=>{const safe=logs.scrub(message);logs.systemLog(level,safe);hostCall('host.log',{level,message:safe,tag:'doubao-jie-gateway'}).catch(()=>{});});
const ready=accounts.warm().then(async result=>{if(result.storageError){accounts.log('error',`凭据存储不可用：${result.storageError}`);return;}const c=config.read();await registerProvider(gateway.port()||c.port);accounts.log('info',`插件初始化完成：${result.count} 个账号，策略 ${config.strategy()}`);if(c.autoStart!==false)await ensureGateway();else accounts.log('info','自动启动已关闭，网关等待手动启动');}).catch(e=>accounts.log('error',`启动失败：${e.message}`));
const rl=readline.createInterface({input:process.stdin});
rl.on('line',line=>{if(!line.trim())return;let msg;try{msg=JSON.parse(line);}catch{return;}if(msg.method&&msg.id!==undefined){ready.then(()=>invoke(msg.id,msg.method,msg.params||{}));}else if(msg.id!==undefined)receiveHost(msg);});
async function shutdown(){try{await gateway.stop();}finally{process.exit(0);}}
rl.on('close',shutdown);process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
