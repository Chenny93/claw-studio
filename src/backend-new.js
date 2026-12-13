// 新版后端适配层：官方 OpenClaw（独立运行时，默认 D:\claw-runtime，网关 28816）
// 只在用户切换到「官方 OpenClaw」后端时生效；Genspark Claw 后端代码完全不受影响。
const fs = require('fs'), path = require('path'), { pathToFileURL } = require('url');

module.exports = function createNewBackend({ runtimeDir = process.env.CS_RUNTIME || 'D:\\claw-runtime', port = 28816 } = {}) {
  const CONNECTOR = path.join(runtimeDir, 'connector', 'gw-new.mjs');
  let gwP = null;
  const available = () => fs.existsSync(CONNECTOR);
  function gw() {
    if (!gwP) gwP = import(pathToFileURL(CONNECTOR).href).then(m => m.createNewGateway({ port }));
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
      gsk: rd(path.join(runtimeDir, 'gsk', 'node_modules', '@genspark', 'cli', 'package.json')),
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
  const cleanUser = t => String(t || '').replace(/^Sender \(untrusted metadata\):[\s\S]*?```\s*\n\s*/, '').replace(/^\[[A-Z][a-z]{2} \d{4}-\d\d-\d\d \d\d:\d\d[^\]]*\]\s*/, '');

  function mapSession(s) {
    const created = s.createdAt || null;
    return {
      key: s.key, sessionId: s.sessionId, label: s.label || '', name: s.displayName && s.displayName !== s.key.split(':').pop() ? s.displayName : (s.label || ''),
      pinned: !!s.pinned, preview: s.derivedTitle || s.lastMessagePreview || s.preview || s.displayName || (s.isMain || s.classification === 'main' ? '主会话' : s.archived ? '(已归档会话)' : ''), updatedAt: s.updatedAt || s.lastActivityAt || 0, createdAt: created,
      model: s.model || '', provider: s.modelProvider || '', tokens: s.totalTokens || ((s.inputTokens || 0) + (s.outputTokens || 0)), size: 0,
      ctxUsed: s.totalTokens || ((s.inputTokens || 0) + (s.outputTokens || 0)), ctxMax: s.contextTokens || s.contextWindow || 1000000, compactions: s.compactionCount || 0,
      kind: s.key.includes(':subagent:') ? 'subagent' : s.key.includes(':cron:') ? 'cron' : s.isMain ? 'main' : 'chat', parent: s.spawnedBy || '', backend: 'new',
    };
  }
  async function listSessions() {
    const r = { sessions: [] }; for (let off = 0, i = 0; i < 40; i++) { const p = await call('sessions.list', { limit: 500, offset: off, archived: 'all', includeDerivedTitles: true, includeLastMessage: true }, 60000); r.sessions.push(...(p.sessions || [])); if (!p.hasMore || p.nextOffset == null || p.nextOffset <= off) break; off = p.nextOffset; } // paged: gateway caps each page
    return (r.sessions || []).filter(s => !/:subagent:/.test(s.key)).map(s => Object.assign(mapSession(s), { archived: !!s.archived })).sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  }
  async function transcript(key) {
    const r = await call('chat.history', { sessionKey: key, limit: 500 }, 30000);
    const out = []; let tools = [], byId = {};
    for (const m of r.messages || []) {
      if (m.role === 'toolResult' || m.role === 'tool') {
        const t = byId[m.toolCallId || m.tool_call_id]; const txt = textOf(m.content);
        if (t) { t.result = clip(txt, 3000); t.resultLen = txt.length; t.error = !!m.isError; } continue;
      }
      if (m.role !== 'user' && m.role !== 'assistant') continue;
      if (m.role === 'assistant' && Array.isArray(m.content)) for (const c of m.content) if (c.type === 'toolCall' || c.type === 'tool_use') {
        const t = { id: c.id, name: c.name, args: clip(c.arguments || c.input || {}, 1500), ts: m.timestamp }; tools.push(t); byId[c.id] = t; }
      let text = textOf(m.content); let attached = [];
      if (m.role === 'user') { text = cleanUser(text); const ai = text.indexOf('[Attached files]'); if (ai >= 0) { attached = text.slice(ai + 16).split('\n').map(s => s.trim()).filter(s => /^[A-Za-z]:\\/.test(s)); text = text.slice(0, ai).trim(); } }
      const images = Array.isArray(m.content) ? m.content.filter(c => c.type === 'image' && c.data).map(c => ({ src: 'data:' + (c.mimeType || 'image/png') + ';base64,' + c.data })) : [];
      for (const p of attached) { if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(p) && !images.some(im => im.path === p)) images.push({ src: '/api/file?path=' + encodeURIComponent(p), path: p }); }
      const files = attached.filter(p => !/\.(png|jpe?g|gif|webp|bmp)$/i.test(p)).map(p => ({ path: p, name: p.split('\\').pop() }));
      if (m.role === 'user' && tools.length) { out.push({ role: 'assistant', text: '', images: [], files: [], ts: m.timestamp, tools }); tools = []; byId = {}; }
      if (!text.trim() && !images.length && !files.length) continue;
      const row = { role: m.role, text, images, files, ts: m.timestamp };
      if (m.role === 'assistant' && tools.length) { row.tools = tools; tools = []; byId = {}; }
      out.push(row);
    }
    if (tools.length) out.push({ role: 'assistant', text: '', images: [], files: [], ts: Date.now(), tools });
    return out;
  }
  async function models() {
    const r = await call('models.list', {});
    const list = (r.models || []).filter(m => m.available !== false).map(m => ({ id: m.provider + '/' + m.id, name: m.name || m.id, vision: true, ctx: m.contextWindow }));
    const def = (r.models || []).find(m => (m.tags || []).includes('default'));
    return { models: list, default: def ? def.provider + '/' + def.id : (list[0] && list[0].id) };
  }
  async function setModel(key, model) { return call('sessions.patch', { key, model: model || null }); }
  async function send({ key, message, attachments }) {
    const p = { sessionKey: key, message, idempotencyKey: 'cs-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) };
    if (attachments && attachments.length) p.attachments = attachments;
    try { return await call('chat.send', p, 120000); }
    catch (e) { // imported/idle sessions get auto-archived (cold); unarchive once and retry
      if (!/archiv|cold|TRANSCRIPT_COLD/i.test(e.message || '')) throw e;
      const d = await call('sessions.describe', { key }, 30000); const sid = (d.session || d).sessionId; await call('sessions.patch', { key, archived: false, expectedSessionId: sid }, 60000); return call('chat.send', p, 120000); }
  }
  async function abort(key) { return call('chat.abort', { sessionKey: key }); }

  // ---- 事件：把新版 chat 增量（deltaText/replace/message）合成为完整文本，保持旧前端的数据形状 ----
  const runText = new Map();
  function normalize(f) {
    const p = f.payload || {};
    if (f.event === 'chat') {
      if (p.state === 'status') return null;
      let t = runText.get(p.runId) || '';
      if (p.message) t = textOf(p.message.content); else if (p.replace) t = p.deltaText || ''; else if (p.deltaText) t += p.deltaText;
      runText.set(p.runId, t);
      if (p.state === 'final' || p.state === 'aborted' || p.state === 'error') runText.delete(p.runId);
      return { event: 'chat', payload: { runId: p.runId, sessionKey: p.sessionKey, state: p.state, errorMessage: p.errorMessage, message: { role: 'assistant', content: [{ type: 'text', text: t }] } } };
    }
    if (f.event === 'agent') {
      if (p.stream === 'tool' || (p.data && p.data.toolName)) return { event: 'agent', payload: { runId: p.runId, sessionKey: p.sessionKey, stream: 'tool', data: { name: (p.data && (p.data.name || p.data.toolName)) || '工具' } } };
      return null;
    }
    if (f.event === 'exec.approval.requested' || f.event === 'exec.approval.resolved') return { event: f.event, payload: p };
    return null;
  }
  async function subscribe(key, write) {
    const g = await gw(); await g.connect();
    return g.on(f => { const n = normalize(f); if (!n) return; if (n.event.startsWith('exec.') || !key || n.payload.sessionKey === key) write(n); });
  }

  return { available, versions, status, listSessions, transcript, models, setModel, send, abort, subscribe, call };
};
