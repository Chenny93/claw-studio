// 新版后端适配层：官方 OpenClaw（独立运行时，默认 D:\claw-runtime，网关 28816）
// 独立官方 OpenClaw（新版）后端适配层。
const fs = require('fs'), path = require('path'), { pathToFileURL } = require('url');
const platform = require('./platform'), { splitAttached, resolveImagePath, fileSizeOrNull } = require('./attach');

// chat.history otherwise projects only 8k characters per text block. Keep the
// same bounded budget as GenTeam on initial reads and every cursor page.
const HISTORY_MAX_CHARS = 200000;

module.exports = function createNewBackend({ runtimeDir = platform.runtimeDir(), port = Number(process.env.CS_OPENCLAW_PORT)||28816, trafficOptions={} } = {}) {
  const CONNECTOR = path.join(runtimeDir, 'connector', 'gw-new.mjs');
  let gwP = null;
  const {trafficGuard,route,scopeOf}=require('./traffic-guard');
  const guard=trafficGuard(abort,trafficOptions);
  const limited = new WeakSet();
  const outputWatchers = new Set();
  function onOutput(fn) {
    outputWatchers.add(fn);
    gw().then(g => g.connect()).catch(() => {});
    return () => outputWatchers.delete(fn);
  }
  const available = () => fs.existsSync(CONNECTOR);
  function gw() {
    if (!gwP) gwP = import(pathToFileURL(CONNECTOR).href).then(m => {
      const g = m.createNewGateway({ port });
      if (typeof g.on === 'function') g.on(f => {
        try {
          if (guard.observe(f)) limited.add(f);
          if (!f || f.event !== 'chat') return;
          if (!normalized.has(f)) normalized.set(f, normalize(f));
          const n = normalized.get(f), p = n && n.payload;
          if (!p || p.state !== 'final') return;
          const c = p.message && p.message.content;
          const text = (Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text || '').join('\n') : (typeof c === 'string' ? c : '')).trim();
          if (!text || /^NO_REPLY$/i.test(text)) return;
          for (const fn of outputWatchers) { try { fn({ sessionKey: p.sessionKey, runId: p.runId, text, errorMessage: p.errorMessage }); } catch {} }
        } catch {}
      });
      return g;
    });
    return gwP;
  }
  // 默认 15s 超时：网关卡顿时请求不能一直挂着，否则占满浏览器 6 个连接槽，/api/ping 排不上队 → 误报断线
  async function call(method, params, timeoutMs) { const g = await gw(); return g.call(method, params, timeoutMs || 15000); }

  // ---- 版本信息 ----
  function versions() {
    const rd = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')).version; } catch { return null; } };
    return {
      runtimeDir, port, installed: available(),
      openclaw: rd(path.join(runtimeDir, 'openclaw', 'node_modules', 'openclaw', 'package.json')),
    };
  }
  async function status() {
    const v = versions();
    if (!v.installed) return Object.assign(v, { state: 'not-installed' });
    try { const g = await gw(); const h = await Promise.race([g.connect(), new Promise((_, j) => setTimeout(() => j(new Error('连接超时（新网关可能没在运行）')), 6000))]);
      return Object.assign(v, { state: 'ready', server: h.server && h.server.version, deviceId: g.state.deviceId });
    } catch (e) { const g = await gw().catch(() => null); return Object.assign(v, { state: g ? g.state.status : 'error', error: e.message }); }
  }

  // ---- 数据转换 ----
  const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text).join('\n') : '';
  const clip = (x, n) => { const t = typeof x === 'string' ? x : JSON.stringify(x); return t.length > n ? t.slice(0, n) + '\n…（共 ' + t.length.toLocaleString() + ' 字符，已截断）' : t; };
  const cleanUser = t => require('./genteam').clean(String(t||'').replace(/^Sender \(untrusted metadata\):[\s\S]*?```\s*\n\s*/, '').replace(/^\[[A-Z][a-z]{2} \d{4}-\d\d-\d\d \d\d:\d\d[^\]]*\]\s*/, ''));

  function choices(items) {
    return [...new Set((Array.isArray(items)?items:[]).map(x=>typeof x==='string'?x:x?.id).filter(x=>typeof x==='string'&&x.length>0))];
  }
  function controls(s) {
    const budget=s.contextBudgetStatus;
    const valid=budget&&(!budget.sessionId||budget.sessionId===s.sessionId)&&(!budget.model||budget.model===s.model)&&(!budget.provider||budget.provider===s.modelProvider);
    return {
      levels:choices(s.thinkingLevels||s.thinkingOptions), defaultLevel:s.thinkingDefault||null,
      thinkingLevel:s.thinkingLevel??null, reasoningLevel:s.reasoningLevel??null,
      fastMode:s.fastMode??null,effectiveFastMode:s.effectiveFastMode??null,
      contextWindow:s.contextWindow??null,revision:s.sessionModelRevision,
      promptCacheExpiresAt:s.promptCacheExpiresAt??null,promptCacheKeepWarm:s.promptCacheKeepWarm??null,
      agentRuntime:s.agentRuntime||null,runtimeLocked:!!s.runtimeSelectionLocked,
      activeModel:s.activeModel,activeProvider:s.activeModelProvider,
      estimatedCostUsd:s.estimatedCostUsd??null,fresh:s.totalTokensFresh??null,
      budget:valid?{used:budget.estimatedPromptTokens,max:budget.contextTokenBudget,
        remaining:budget.remainingPromptBudgetTokens,reserve:budget.effectiveReserveTokens??budget.reserveTokens,
        at:budget.updatedAt,compact:budget.shouldCompact,overflow:budget.overflowTokens}:null
    };
  }
  // Studio-local, first-write-wins summaries. Gateway labels are never modified here.
  const titleFile = path.join(platform.defaultDataDir(), 'openclaw-titles-v1.json');
  const readTitles=()=>{try{return JSON.parse(fs.readFileSync(titleFile,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}};
  let titles={};try{titles=readTitles();}catch{console.warn('Studio title cache unreadable');}
  function saveTopic(sid,text){
    if(!sid||Object.hasOwn(titles,sid)||!text)return;
    const t=String(text).split('OpenClaw runtime context:')[0].split('[Attached files]')[0]
      .replace(/```[\s\S]*?```|\[media attached[^\]]*\]|(?:Conversation info|Sender):\s*⟦openclaw:ctx⟧|https?:\/\/\S+|[a-z]:[\\/]\S+|\S+@\S+|[a-z0-9_-]{24,}/gi,' ')
      .replace(/^\s*\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[^\]]+\]/,'').replace(/^(?:>[^\n]*\n)+/,'').trim();
    if(!t||t.startsWith('/')||/^(?:system:|heartbeat|NO_REPLY)/i.test(t))return;
    let title=t.replace(/^(?:(?:please|can you|could you|would you|help me|i want to|i need you to|请帮我|请你|帮我|麻烦你|请)\s*)+/i,'').split(/[。！？!?\n；;]/)[0].replace(/\s+/g,' ').trim();
    if(/password|api.?key|bearer |token\s*[:=]|密钥|密码|验证码|私钥/i.test(t))title='敏感信息相关咨询';
    if(!title)return;
    const chars=Array.from(title),limit=/[\u4e00-\u9fff]/.test(title)?26:56;
    const summary=chars.slice(0,limit).join('')+(chars.length>limit?'…':'');
    try{
      const latest=readTitles();if(!Object.hasOwn(latest,sid)){
        latest[sid]=summary;fs.mkdirSync(path.dirname(titleFile),{recursive:true});
        const tmp=titleFile+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(latest,null,1));fs.renameSync(tmp,titleFile);
      }titles=latest;
    }catch{console.warn('Studio could not persist session title');}
  }
  function mapSession(s) {
    const created = s.createdAt || null;
    return {
      backgroundCount:s.backgroundProcessCount??0, hasMessages:s.hasMessages, category:s.category||null, controls:controls(s), key: s.key, sessionId: s.sessionId, hasActiveRun: s.hasActiveRun, activeRunIds: s.activeRunIds || [], label: s.label || '', name:s.label||(s.displayName&&s.displayName!==s.key.split(':').pop()?s.displayName:''), topic:titles[s.sessionId]||'',
      pinned: !!s.pinned, unread: !!s.unread, status: s.status || '', runtime: (s.agentRuntime && (s.agentRuntime.id || s.agentRuntime.name)) || (typeof s.agentRuntime === 'string' ? s.agentRuntime : '') || null, runtimeLocked: !!s.runtimeSelectionLocked, lifecycleRevision: s.lifecycleRevision ?? null,
      preview: titles[s.sessionId] || s.label || (s.isMain || s.classification === 'main' ? '主会话' : s.archived ? '(已归档会话)' : ''), updatedAt: s.updatedAt || s.lastActivityAt || 0, createdAt: created,
      model: s.model || '', provider: s.modelProvider || '', tokens: s.totalTokens || ((s.inputTokens || 0) + (s.outputTokens || 0)), size: 0,
      ctxUsed: s.totalTokens ?? null, ctxMax: s.contextTokens || null, compactions: s.compactionCount || 0,
      kind: s.key.includes(':subagent:') ? 'subagent' : s.key.includes(':cron:') ? 'cron' : s.isMain ? 'main' : 'chat', parent: s.spawnedBy || '', backend: 'new',
    };
  }
  async function listSessions() {
    const r = { sessions: [] }; for (let off = 0, i = 0; i < 40; i++) { const p = await call('sessions.list', { limit: 500, offset: off, archived: 'all', includeDerivedTitles:false, includeLastMessage:false }, 60000); r.sessions.push(...(p.sessions || [])); if (!p.hasMore || p.nextOffset == null || p.nextOffset <= off) break; off = p.nextOffset; } // paged: gateway caps each page
    return (r.sessions || []).filter(s => !/:subagent:/.test(s.key) && !/:genteam:/.test(s.key)).map(s => Object.assign(mapSession(s), { archived: !!s.archived })).sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  }
  async function transcript(key) {
    return project((await call('chat.history', { sessionKey: key, limit: 500, maxChars: HISTORY_MAX_CHARS }, 30000)).messages || []);
  }
  function queueRows(page){
    const receipts=new Map((page.inputReceipts||[]).map(r=>[r.runId,r]));
    return (page.pendingInputs?.items||[]).filter(x=>{
      const r=receipts.get(x.runId);
      return x.queued===true&&x.state==='queued'&&(!r||(r.state==='pending'&&r.queued&&!r.cancelled));
    }).map(x=>{
      const msg=x.message,content=typeof msg==='string'?msg:msg?.content??msg?.text;
      const text=textOf(content).split('[Attached files]')[0].trim();
      return {id:x.id,runId:x.runId,at:x.acceptedAt,preview:text.slice(0,160)||'附件或排队消息'};
    }).sort((a,b)=>a.at-b.at);
  }
  async function withdraw({key,sessionId,runId}){
    if(!key||!sessionId||!runId||typeof runId!=='string')throw Error('缺少排队消息标识');
    const query={sessionKey:key,limit:1,inputRunIds:[runId]};
    const before=await call('chat.history',query);
    if((before.sessionId||before.sessionInfo?.sessionId)!==sessionId)throw Error('会话已变化，请刷新');
    const r=before.inputReceipts?.find(x=>x.runId===runId);
    if(r?.cancelled)return {cancelled:true};
    if(r?.state!=='pending'||!r.queued)return {cancelled:false,reason:'not-queued'};
    // Never fall back to a normal abort: a claimed input must not stop a running reply.
    const ack=await call('chat.abort',{sessionKey:key,sessionId,runId,discardPendingInput:true});
    if(ack?.aborted===true&&ack.runIds?.includes(runId))return {cancelled:true};
    const after=await call('chat.history',query);
    if((after.sessionId||after.sessionInfo?.sessionId)!==sessionId)throw Error('会话已变化，请刷新');
    const latest=after.inputReceipts?.find(x=>x.runId===runId);
    return {cancelled:!!latest?.cancelled,reason:latest?.state==='consumed'?'not-queued':'unconfirmed'};
  }
  async function history(key, cursor, ids = [], finalOnly = false, activity = false, opts = {}) {
    const requested = Number(opts?.maxChars);
    const maxChars = Number.isFinite(requested) && requested > 0
      ? Math.min(500000, Math.max(8000, Math.floor(requested))) : HISTORY_MAX_CHARS;
    const p = { sessionKey:key, limit:160, maxChars };
    if (opts && opts.limit) p.limit = Math.min(500, Math.max(1, Number(opts.limit) || 160));
    if (cursor) p.cursor = cursor;
    if (ids.length) p.inputRunIds = ids.slice(-32);
    const r = await call('chat.history', p, 18000);
    const s = r.sessionInfo || {}, pending = r.pendingInputs || {};
    const delta = r.kind === 'delta';
    if(!delta&&!r.olderCursor&&!r.hasMore){
      const first=r.messages?.find(x=>x.role==='user');
      if(first)saveTopic(r.sessionId||s.sessionId,cleanUser(textOf(first.content)));
    }
    // Public progress only: no hidden reasoning, tool arguments, output or binary payloads.
    const steps=[];
    if(activity&&!delta)for(const m of r.messages||[]){
      if(!isIntermediate(m))continue;
      const id=m.__openclaw?.id||m.id,run=m.__openclaw?.runId||m.runId;
      if(!id||!run)continue;
      const names=Array.isArray(m.content)?m.content.filter(x=>['toolCall','tool_use','functionCall'].includes(x.type)).map(x=>x.name||'tool'):[];
      steps.push({id,run,ts:m.timestamp,text:textOf(m.content).trim(),names});
    }
    return {steps:activity&&!delta?steps:undefined, sessionId:r.sessionId || s.sessionId, delta, deltaCursor:r.deltaCursor,
      olderCursor:r.olderCursor, total:r.totalMessages, changed:!!r.messages?.length,
      session:s.key&&s.model?mapSession(s):undefined, rows:delta ? [] : project(r.messages || [],finalOnly), active:s.hasActiveRun,
      runs:s.activeRunIds || [], inFlight:r.inFlightRun?.runId,
      queuedItems:r.pendingInputs?queueRows(r):undefined, queued:pending.queuedCount, receipts:(r.inputReceipts || []).map(({runId,state,queued,cancelled})=>({runId,state,queued,cancelled})) };
  }
  const isIntermediate=m=>m.role==='assistant'&&(
        ['toolUse','tool_use','tool_calls','function_call'].includes(m.stopReason)||m.phase==='commentary'||
        (Array.isArray(m.content)&&m.content.some(c=>['toolCall','tool_use','functionCall'].includes(c.type))));
  function project(messages,finalOnly=false) {
    const out = []; let tools = [], byId = {};
    for (const m of messages) {
      if(finalOnly && (m.role==='toolResult'||m.role==='tool'||(m.role==='assistant'&&isIntermediate(m))))continue;
      if (m.role === 'toolResult' || m.role === 'tool') {
        const t = byId[m.toolCallId || m.tool_call_id]; const txt = textOf(m.content);
        if (t) { t.result = clip(txt, 3000); t.resultLen = txt.length; t.error = !!m.isError; } continue;
      }
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.role === 'assistant' && Array.isArray(m.content)) for (const c of m.content) if (c.type === 'toolCall' || c.type === 'tool_use') {
        const t = { id: c.id, name: c.name, args: clip(c.arguments || c.input || {}, 1500), ts: m.timestamp }; tools.push(t); byId[c.id] = t; }
      let text = textOf(m.content); let attached = [];
      if (m.role === 'user') { text = cleanUser(text); const sa = splitAttached(text); attached = sa.files; text = sa.text; }
      const images = Array.isArray(m.content) ? m.content.filter(c => c.type === 'image' && c.data).map(c => ({ src: 'data:' + (c.mimeType || 'image/png') + ';base64,' + c.data })) : [];
      for (const p0 of attached) { if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(p0)) { const p = resolveImagePath(p0, runtimeDir); if (fs.existsSync(p) && !images.some(im => im.path === p)) images.push({ src: '/api/file?path=' + encodeURIComponent(p), path: p }); } }
      if (m.role === 'user' && !images.length) {
        const media = m.__openclaw && Array.isArray(m.__openclaw.media) ? m.__openclaw.media : [];
        for (const x of media) {
          if (!x || (x.kind && x.kind !== 'image') || (x.contentType && !/^image\//i.test(x.contentType))) continue;
          const name = path.basename(String(x.url || '').replace(/^media:\/\/inbound\//, ''));
          if (!name) continue;
          const p = path.join(runtimeDir, 'state', 'media', 'inbound', name);
          if (fs.existsSync(p) && !images.some(im => im.path === p)) images.push({ src: '/api/file?path=' + encodeURIComponent(p), path: p });
        }
      }
      const files = attached.filter(p => !/\.(png|jpe?g|gif|webp|bmp)$/i.test(p)).map(p0 => { const p = resolveImagePath(p0, runtimeDir); return { path: p, name: platform.baseName(p), size: fileSizeOrNull(p) }; });
      if (m.role === 'user' && tools.length) { out.push({ intermediate:true,id:'tools:'+tools[0].id, role: 'assistant', text: '', images: [], files: [], ts: m.timestamp, tools }); tools = []; byId = {}; }
      if (!text.trim() && !images.length && !files.length) continue;
      const intermediate=isIntermediate(m);
      const skillNotice=m.role==='assistant'&&m.model==='delivery-mirror'&&
        (m.openclawDeliveryMirror?.type==='skills-changed'||String(m.__openclaw?.idempotencyKey||m.idempotencyKey||'').startsWith('skill-workshop-notice:'));
      const inputKey=m.role==='user'&&(m.__openclaw?.idempotencyKey||m.idempotencyKey);
      const inputRun=typeof inputKey==='string'&&inputKey.endsWith(':user')?inputKey.slice(0,-5):undefined;
      const row = { inputRun, ...(skillNotice?{skillNotice:true}:{}), intermediate, messageModel:m.model, messageProvider:m.provider, runId:m.__openclaw?.runId || m.runId, id:m.__openclaw?.id || m.id, role: m.role, text, images, files, ts: m.timestamp };
      if(images.length){
        const hash=require('node:crypto').createHash('sha256');
        for(const img of images)hash.update(img.src).update('\0').update(img.path||'').update('\0');
        row.imageDigest=hash.digest('base64url');
      }
      if (m.role === 'assistant' && tools.length) { row.tools = tools; tools = []; byId = {}; }
      out.push(row);
    }
    if (tools.length) out.push({ intermediate:true,id:'tools:'+tools[0].id, role: 'assistant', text: '', images: [], files: [], ts: tools[0].ts, tools });
    return out;
  }
  async function models() {
    const r = await call('models.list', {});
    const list = (r.models || []).filter(m => m.available !== false).map(m => ({ id: m.provider + '/' + m.id, name: m.name || m.id, vision: Array.isArray(m.input) ? m.input.includes('image') : null, tools: m.supportsTools ?? null, reasoning: m.reasoning ?? null, ctx: m.contextWindow,
      levels:choices(m.thinkingLevels),defaultLevel:m.thinkingDefault||null,fast:m.supportsFastMode===true,
      windows:choices(m.contextWindows) }));
    const def = (r.models || []).find(m => (m.tags || []).includes('default'));
    return { models: list, default: def ? def.provider + '/' + def.id : (list[0] && list[0].id) };
  }
  async function describe(key) {
    const d = await call('sessions.describe',{key},20000); return d.session || d;
  }
  function checkSession(s, sid, model) {
    if (!s.sessionId || (sid && s.sessionId!==sid)) throw Error('会话已更换，请刷新后重试');
    if (model && model!==[s.modelProvider,s.model].filter(Boolean).join('/') && model!==s.model)
      throw Error('模型未确认：'+model+'，实际为 '+[s.modelProvider,s.model].filter(Boolean).join('/'));
    return s;
  }
  async function setModel(key, model, sid) {
    const current=checkSession(await describe(key),sid);
    await call('sessions.patch',{key,model:model||null,expectedSessionId:current.sessionId},30000);
    return checkSession(await describe(key),current.sessionId,model);
  }
  async function tune({key,sessionId,model,revision,field,value}) {
    if (!key||!sessionId||!model||value===undefined) throw Error('缺少会话或模型信息');
    const before=checkSession(await describe(key),sessionId,model);
    if (revision && before.sessionModelRevision!==revision) throw Error('模型设置已更新，请重新确认');
    if (before.hasActiveRun) throw Error('请等当前回复完成后再调整');
    const c=controls(before);
    let allowed;
    if (field==='thinkingLevel') allowed=c.levels;
    else if (field==='reasoningLevel') allowed=['on','off'];
    else if (field==='fastMode'||field==='contextWindow') {
      const m=(await models()).models.find(x=>x.id===model);
      allowed=field==='fastMode'?(m?.fast?[false,true]:[]):m?.windows;
    }
    if (!allowed?.length || (value!==null&&!allowed.includes(value))) throw Error('当前模型不支持该选项');
    await call('sessions.patch',{key,expectedSessionId:sessionId,[field]:value},30000);
    const after=checkSession(await describe(key),sessionId,model);
    if ((after[field]??null)!==value) throw Error('网关返回的设置与请求不一致，请刷新');
    return mapSession(after);
  }
  async function prepare({key,create,workspace,model,sessionId,submissionId,thinkingLevel}) {
    let receipt;
    if (create) {
      if (workspace && (!path.isAbsolute(workspace)||!fs.statSync(workspace).isDirectory())) throw Error('无效的工作区');
      if (thinkingLevel!=null) {
        const m=(await models()).models.find(x=>x.id===model);
        if (!m?.levels.includes(thinkingLevel)) throw Error('当前模型不支持该思考等级');
      }
      receipt=await call('sessions.create',{key,idempotencyKey:'create-'+submissionId,
        ...(workspace?{cwd:workspace}:{}),...(model?{model}:{}),...(thinkingLevel!=null?{thinkingLevel}:{})},60000);
      if (receipt.key!==key || !receipt.sessionId) throw Error('新会话身份未确认');
    }
    const s=checkSession(await describe(key),receipt?.sessionId || sessionId,model);
    if (create&&thinkingLevel!=null&&s.thinkingLevel!==thinkingLevel) throw Error('思考等级未确认，未发送消息');
    if (workspace) {
      const actual=s.spawnedCwd || s.workspaceDir || s.cwd || receipt?.entry?.spawnedCwd || receipt?.entry?.cwd || receipt?.entry?.workspaceDir;
      const canonical=p=>fs.realpathSync.native(p).toLowerCase();
      if (!actual || canonical(actual)!==canonical(workspace)) throw Error('工作区未确认，未发送消息');
    }
    return s;
  }
  async function send({ key, message, attachments, submissionId, sessionId, followup, goalAt, trafficSession }) {
    const p={sessionKey:key,message,idempotencyKey:submissionId,expectedSessionId:sessionId};
    if(goalAt!==undefined){
      const objective=message.replace(/^\/goal\s+start\s+/i,'').trim();
      if(!Number.isSafeInteger(goalAt)||goalAt<=0||followup||attachments?.length||!objective||objective===message||objective.length>16000)throw Error('目标需要空闲会话及有效说明');
      p.message=objective;p.intent={kind:'session-goal-start',version:1,issuedAtMs:goalAt};
    }
    if (followup) {
      const h=await (await gw()).connect();
      if (!h.features?.capabilities?.includes('chat-input-custody-v1')) throw Error('此网关不支持原生排队');
      p.queueMode='followup';
    }
    if (attachments?.length) p.attachments=attachments;
    const m=route(trafficSession),scope=scopeOf(trafficSession);
    let tracked;
    const submit=async()=>{
      // Only own standalone Studio sends; never cancel the active parent of a queued input.
      if (!followup) tracked=guard.track(key,submissionId,sessionId,m,scope);
      else if(m) guard.before(m,scope);
      const receipt=await call('chat.send',p,120000);
      if(receipt?.queued || receipt?.error) guard.forget(tracked);
      else guard.canonical(tracked,receipt?.runId);
      if(sessionId&&!followup&&key.startsWith('agent:')&&!receipt?.error)saveTopic(sessionId,cleanUser(message));return receipt;};
    try { return await submit(); }
    catch (e) {
      if(e.code==='TRAFFIC_COOLDOWN'){guard.blocked(key,submissionId,m);throw e}
      if (!/archiv|cold|TRANSCRIPT_COLD/i.test(e.message || '')) {
        if(e.status===429||e.code==='rate_limit')guard.external(tracked,'error',{...e,status:429});
        else if(!/timeout|disconnect|socket|超时|断开/i.test(e.message||''))guard.forget(tracked);
        throw e;
      }
      checkSession(await describe(key),sessionId);
      await call('sessions.patch',{key,archived:false,expectedSessionId:sessionId},60000);
      return submit();
    }
  }
  async function abort(key,runId,sessionId) {
    if (!runId || !sessionId) throw Error('无法确定当前任务，未停止');
    return call('chat.abort',{sessionKey:key,runId,sessionId,userInitiated:true});
  }

  // ---- 结构化提问（ask_user）：列出/读取/回答/跳过网关待回答问题 ----
  async function listQuestions(key) {
    const r = await call('question.list', {}, 20000);
    const qs = Array.isArray(r && r.questions) ? r.questions : [];
    return key ? qs.filter(q => q && q.sessionKey === key) : qs;
  }
  async function getQuestion(id) {
    if (!id || typeof id !== 'string') throw Error('缺少问题标识');
    const r = await call('question.get', { id }, 20000);
    return (r && r.question) || null;
  }
  async function resolveQuestion({ id, answers, cancel }) {
    if (!id || typeof id !== 'string') throw Error('缺少问题标识');
    let p;
    if (cancel) p = { id, cancel: true };
    else {
      if (!answers || typeof answers !== 'object' || Array.isArray(answers)) throw Error('缺少回答');
      const clean = {};
      for (const [qid, vals] of Object.entries(answers)) {
        if (!/^[a-z][a-z0-9_]*$/.test(qid) || !Array.isArray(vals) || !vals.length || vals.some(v => typeof v !== 'string' || !v.trim())) throw Error('回答格式无效');
        clean[qid] = vals.slice(0, 16);
      }
      if (!Object.keys(clean).length) throw Error('缺少回答');
      p = { id, answers: { answers: clean } };
    }
    return call('question.resolve', p, 30000);
  }

  // ---- 事件：把新版 chat 增量（deltaText/replace/message）合成为完整文本，保持旧前端的数据形状 ----
  const runText = new Map(), normalized = new WeakMap();
  function normalize(f) {
    const p = f.payload || {};
    if (f.event === 'chat') {
      if (p.state === 'status') return null;
      let t = runText.get(p.runId) || '';
      if (p.message) t = textOf(p.message.content); else if (p.replace) t = p.deltaText || ''; else if (p.deltaText) t += p.deltaText;
      runText.set(p.runId, t);
      // Disconnected runs may never deliver a terminal event.
      if(runText.size>64)runText.delete(runText.keys().next().value);
      if (p.state === 'final' || p.state === 'aborted' || p.state === 'error') runText.delete(p.runId);
      const errMsg = p.errorMessage || (p.errorCode ? (p.errorType ? p.errorType + ' (' + p.errorCode + ')' : p.errorCode) : undefined);
      const chatPayload = { runId: p.runId, sessionKey: p.sessionKey, state: p.state, errorMessage: errMsg, message: { role: 'assistant', content: [{ type: 'text', text: t }] } };
      if (p.errorDetail && typeof p.errorDetail === 'object') chatPayload.errorDetail = p.errorDetail;
      if (p.errorKind) chatPayload.errorKind = p.errorKind;
      if (limited.has(f)) {
        const meta=guard.detail(f);
        if(meta)chatPayload.errorDetail={...p.errorDetail,...Object.fromEntries(Object.entries(meta).filter(([,v])=>v!=null&&v!==''))};
        chatPayload.errorKind = 'rate_limit';
        chatPayload.errorMessage=p.state==='aborted'?'模型持续限流，已停止本轮自动重试。':'模型限流，本轮未完成。';
      }
      if (p.stopReason) chatPayload.stopReason = p.stopReason;
      return { event: 'chat', payload: chatPayload };
    }
    if (f.event === 'agent') {
      if (p.stream === 'lifecycle' && p.data && (p.data.phase === 'fallback' || p.data.phase === 'fallback_cleared')) {
        const d = p.data;
        return { event: 'agent', payload: { runId: p.runId, sessionKey: p.sessionKey, stream: 'lifecycle', data: {
          phase: d.phase, selectedProvider: d.selectedProvider, selectedModel: d.selectedModel,
          activeProvider: d.activeProvider, activeModel: d.activeModel, previousActiveModel: d.previousActiveModel,
          reason: d.reason, reasonSummary: d.reasonSummary
        } } };
      }
      if (p.stream === 'tool' || (p.data && p.data.toolName)) return { event: 'agent', payload: { runId: p.runId, sessionKey: p.sessionKey, stream: 'tool', data: { name: (p.data && (p.data.name || p.data.toolName)) || '工具' } } };
      return null;
    }
    if (f.event === 'exec.approval.requested' || f.event === 'exec.approval.resolved') return { event: f.event, payload: p };
    if (f.event === 'plugin.approval.requested' || f.event === 'plugin.approval.resolved' || f.event === 'plugin.approval.removed') {
      if (!p || !p.id) return null;
      return { event: f.event, payload: p };
    }
    if (f.event === 'question.requested' || f.event === 'question.resolved') {
      if (!p || !p.id || !Array.isArray(p.questions)) return null;
      return { event: f.event, payload: p };
    }
    return null;
  }
  // Phase 3: native operations only. Never dispatch a model turn from these routes.
  async function workbench(key) {
    const s=await describe(key);
    const [card,procs,groups]=await Promise.allSettled([
      call('progressCard.get',{sessionKey:key}),call('sessions.processes.list',{key}),call('sessions.groups.list',{})
    ]);
    const p=procs.value, c=card.value?.card;
    const goal=s.goal||s.sessionGoal;
    return {sessionId:s.sessionId,active:!!s.hasActiveRun,category:s.category||null,
      goal:goal?.objective?{objective:goal.objective,status:goal.status}:null,
      card:c?{markdown:c.markdown,steps:c.steps,updatedAt:c.updatedAt}:null,
      groups:groups.value?.groups?.map(g=>g.name)||[],truncated:!!p?.truncated,
      processes:p?.sessionId===s.sessionId?(p.processes||[]).map(({processId,instanceId,name,status,startedAt,endedAt,exitCode,canStop})=>({processId,instanceId,name,status,startedAt,endedAt,exitCode,canStop})):[],
      unavailable:[!card.value&&'进度',(!p||p.sessionId!==s.sessionId)&&'进程',!groups.value&&'分组'].filter(Boolean)};
  }
  async function workAction({key,sessionId,action,entryId,category,processId,instanceId}) {
    if(!key||!sessionId)throw Error('请重新打开会话');
    const s=checkSession(await describe(key),sessionId);
    if(action==='fork'){
      if(!entryId||s.hasActiveRun)throw Error('请在当前回复结束后选择已保存的用户消息');
      const r=await call('sessions.fork',{sessionKey:key,entryId},90000);
      if(!r.sessionKey||r.sessionKey===key)throw Error('未确认新分支，请刷新会话列表');
      return {key:r.sessionKey,text:r.editorText,hasAttachments:!!r.attachments?.length};
    }
    if(action==='category'){
      if(category!==null&&(typeof category!=='string'||!category.trim()||category.length>512))throw Error('无效的分组名称');
      const name=category?.trim()||null;
      if(name)await call('sessions.groups.create',{name});
      await call('sessions.patch',{key,expectedSessionId:sessionId,category:name},30000);
      const actual=checkSession(await describe(key),sessionId).category||null;
      if(actual!==name)throw Error('分组未确认，请刷新');
      return {category:actual};
    }
    if(action==='stopProcess'){
      const p=await call('sessions.processes.list',{key});
      if(!processId||!instanceId||p.sessionId!==sessionId||!p.processes?.some(x=>x.processId===processId&&x.instanceId===instanceId&&x.canStop===true))throw Error('进程状态已变化或不可停止');
      await call('sessions.processes.stop',{key,sessionId,processId,instanceId},30000);
      return {requested:true};
    }
    throw Error('不支持的操作');
  }
  async function subscribe(key, write, finalOnly=false, activity=false) {
    let announced=null;
    const g = await gw(); await g.connect();
    return g.on(f => {
      if (f.event.startsWith('exec.') || f.event.startsWith('plugin.approval.')) { if (!key) { const n=normalize(f); if(n) write(n); } return; }
      if(key&&['progressCard.changed','sessions.processes.changed','session.operation','sessions.changed'].includes(f.event)&&
         (f.payload?.sessionKey===key||f.payload?.key===key)){
        write({event:'workbench.changed',payload:{sessionKey:key}});return;
      }
      if (!key || f.payload?.sessionKey!==key) return;
      if (!finalOnly && require('./traffic-guard').retryNumber(f)) {
        write(f); return;
      }
      if (!normalized.has(f)) normalized.set(f,normalize(f));
      const n=normalized.get(f); if(!n)return;
      if(finalOnly){
        if(n.event==='agent'){
          if(n.payload.stream==='lifecycle'){write({event:'lifecycle.fallback',payload:{runId:n.payload.runId,sessionKey:n.payload.sessionKey,data:n.payload.data}});return;}
          if(activity&&n.payload.runId)write({event:'activity.tool',payload:{runId:n.payload.runId,name:n.payload.data?.name}});
          return;
        }
        if(n.event==='chat'){
          const {runId,sessionKey,state,errorMessage,errorDetail,errorKind,stopReason}=n.payload;
          if(state==='delta'&&announced===runId)return;
          announced=state==='delta'?runId:null;
          // Text is read from committed history. Never stream accumulated tool prose here.
          const out={runId,sessionKey,state,errorMessage};
          if(errorDetail)out.errorDetail=errorDetail;
          if(errorKind)out.errorKind=errorKind;
          if(stopReason)out.stopReason=stopReason;
          write({event:'chat',payload:out});return;
        }
      }
      write(n);
    });
  }

  return { traffic:guard, withdraw, workbench, workAction, available, versions, status, listSessions, transcript, history, prepare, tune, models, setModel, send, abort, listQuestions, getQuestion, resolveQuestion, subscribe, call, onOutput };
};
