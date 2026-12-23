// Claw Studio 服务端（DeepSeek Harness 底座）
// - 会话数据：只读 DSH_HOME/sessions 下的 JSONL 会话日志（dsh-store.js）
// - 发消息 / 审批 / 状态：通过 dsh SDK 运行时（stdio JSON-RPC，dsh-rpc.js），每个活跃会话一个运行时进程
// - 改名 / 置顶 / 每会话工作区 / 每会话模型：Studio 自己的 meta.json
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { DshRuntime } = require('./dsh-rpc');
const { DshStore, toTranscript, textOf } = require('./dsh-store');
const scheduleStore = require('./schedule-store');
const perf = require('./perf');
const memHealth = require('./memhealth');
const { resolveUploadedRef, streamUpload } = require('../attach');

const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };
const RAW_TYPES = { pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', json: 'application/json; charset=utf-8', ipynb: 'application/json; charset=utf-8', py: 'text/plain; charset=utf-8', js: 'text/plain; charset=utf-8', html: 'text/plain; charset=utf-8', zip: 'application/zip', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar', gz: 'application/gzip', tar: 'application/x-tar', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' };
const SDK_IMAGE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const BUILTIN_MODELS = [
  { id: 'deepseek-official/deepseek-flash', name: 'DeepSeek-V4.1-Flash', vision: true, ctx: 1048576 },
  { id: 'deepseek-official/deepseek-v4-pro', name: 'DeepSeek-V4-Pro', vision: false, ctx: 1048576 },
  { id: 'deepseek-official/deepseek-v4-flash-vision-exp', name: 'DeepSeek-V4-Flash-Vision-Exp', vision: true, ctx: 1048576 },
];

function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit = 200 * 1024 * 1024) {
  return new Promise((r, j) => { const ch = []; let n = 0; req.on('data', d => { n += d.length; if (n > limit) { j(new Error('请求体过大')); req.destroy(); } else ch.push(d); }); req.on('end', () => r(Buffer.concat(ch).toString('utf8'))); req.on('error', j); });
}
async function readJson(req) { const t = await readBody(req); if (!t) return {}; try { return JSON.parse(t); } catch { const e = new Error('请求体不是合法 JSON'); e.status = 400; throw e; } }
const safeName = n => String(n || 'file').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(-120);
const splitModel = id => { const i = String(id || '').indexOf('/'); return i > 0 ? { provider: id.slice(0, i), model: id.slice(i + 1) } : null; };

function parseFrontmatter(md) {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---/); const o = {};
  if (m) for (const l of m[1].split(/\r?\n/)) { const kv = l.match(/^([A-Za-z_][\w-]*)\s*:\s*(.*)$/); if (kv) o[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim(); }
  return o;
}
function scanSkills(dirs) {
  const out = [], seen = new Set();
  for (const d of dirs) {
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of es) {
      if (e.name.startsWith('.')) continue;
      const f = e.isDirectory() ? path.join(d, e.name, 'SKILL.md') : e.name.endsWith('.md') ? path.join(d, e.name) : null;
      if (!f) continue;
      let t; try { t = fs.readFileSync(f, 'utf8'); } catch { continue; }
      const fm = parseFrontmatter(t), name = fm.name || e.name.replace(/\.md$/, '');
      if (seen.has(name)) continue; seen.add(name);
      out.push({ name, description: fm.description || '', path: f });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function createApp(opts) {
  const C = opts.config;
  const store = opts.store || new DshStore(C.SESSIONS_ROOT);
  const makeRuntime = opts.runtimeFactory || (o => new DshRuntime(o));
  const IDLE_MS = opts.idleMs != null ? opts.idleMs : 10 * 60e3;
  const APPROVAL_MS = opts.approvalMs != null ? opts.approvalMs : 5 * 60e3;
  fs.mkdirSync(C.DATA_DIR, { recursive: true });
  const META = path.join(C.DATA_DIR, 'meta.json'), UPLOADS = path.join(C.DATA_DIR, 'uploads'), RUNTIME_LOG = path.join(C.DATA_DIR, 'dsh-runtime.log');
  const SELFTEST_FILE = path.join(C.DATA_DIR, 'selftest_last.json');

  const loadMeta = () => { try { return JSON.parse(fs.readFileSync(META, 'utf8')); } catch { return {}; } };
  const saveMeta = m => { const tmp = META + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(m, null, 2), 'utf8'); fs.renameSync(tmp, META); };
  const patchMeta = (key, fn) => { const m = loadMeta(); m[key] = m[key] || {}; fn(m[key]); saveMeta(m); return m[key]; };
  const models = () => {
    const extra = String(process.env.CS_MODELS || '').split(',').map(s => s.trim()).filter(Boolean).map(id => ({ id, name: id.split('/').pop(), vision: false, ctx: 0 }));
    const list = BUILTIN_MODELS.concat(extra.filter(x => !BUILTIN_MODELS.some(b => b.id === x.id)));
    const def = C.PROVIDER + '/' + C.MODEL;
    if (!list.some(m => m.id === def)) list.unshift({ id: def, name: C.MODEL, vision: false, ctx: 0 });
    return { models: list, default: def };
  };

  // ---------- 运行时池 ----------
  // 每个运行时进程同一时刻只服务一个活跃回合（保持 /api/abort 能安全地只杀当前会话），
  // 回合结束后的空闲进程留在暖池里，供同一模型的下一个会话/下一轮复用，避免每次冷启动。
  const pool = new Map(), runtimes = new Set(), listeners = new Set(), runs = new Map();
  const approvals = new Map();   // id -> { payload, resolve, timer }
  const emit = o => { for (const l of listeners) { try { l(o); } catch {} } };
  const logRuntime = s => { try { fs.appendFileSync(RUNTIME_LOG, s); } catch {} };

  function runtimeAlive(rt) { return !!rt && !['exited', 'error'].includes(rt.state); }
  function stopShared(sh) {
    if (!sh) return Promise.resolve();
    clearTimeout(sh.timer); sh.timer = null; runtimes.delete(sh);
    for (const [sid, e] of pool) if (e.shared === sh) pool.delete(sid);
    return sh.rt.stop().catch(() => {});
  }
  function detachSession(sid, sh) {
    const e = pool.get(sid);
    if (e && e.shared === sh) pool.delete(sid);
    if (sh) {
      sh.sessions.delete(sid);
      if (sh.busy === sid) sh.busy = null;
      if (!sh.busy) scheduleSharedIdle(sh);
    }
  }
  function attachSession(sid, sh, want) {
    pool.set(sid, { rt: sh.rt, model: want, shared: sh, timer: null });
    sh.sessions.add(sid); clearTimeout(sh.timer); sh.timer = null;
    return pool.get(sid);
  }
  function scheduleSharedIdle(sh) {
    clearTimeout(sh.timer);
    if (!IDLE_MS || !runtimes.has(sh)) return;
    sh.timer = setTimeout(() => {
      if (!runtimes.has(sh)) return;
      if (sh.busy) return scheduleSharedIdle(sh);
      if ([...sh.sessions].some(s => runs.has(s))) return scheduleSharedIdle(sh);
      stopShared(sh);
    }, IDLE_MS);
    if (sh.timer.unref) sh.timer.unref();
  }

  // 从持久会话日志折叠当前轮次的最终文本，防止实时通知漏掉/重复时 final 为空或过期。
  function turnResultFromLog(sid) {
    const ev = store.events(sid); if (!ev || !ev.length) return null;
    let idx = -1;
    for (let i = ev.length - 1; i >= 0; i--) {
      const e = ev[i], d = e.data || {};
      if (e.type === 'user/message' && d.role === 'user' && (!d.source || d.source.kind === 'user')) { idx = i; break; }
    }
    if (idx < 0) return null;
    let text = '', error = '', aborted = false, ended = false;
    for (let i = idx + 1; i < ev.length; i++) {
      const e = ev[i], d = e.data || {};
      if (e.type === 'assistant/message') {
        const t = textOf((d.message || {}).content);
        if (t.trim()) text = text ? text + '\n\n' + t : t;
      } else if (e.type === 'turn/end') {
        ended = true;
        const reason = d.reason || {};
        if (reason.kind === 'error') { const f = reason.error || {}; error = f.message || f.code || '模型调用失败'; }
        else if (reason.kind === 'aborted') aborted = true;
      }
    }
    return { text, error, aborted, ended };
  }
  function finalizeRun(sid, run, extra = {}) {
    if (!run || run.finalized) return;
    run.finalized = true; runs.delete(sid);
    const fromLog = turnResultFromLog(sid);
    let text = extra.text != null ? extra.text : (fromLog && fromLog.text) || run.text || '';
    let error = run.error || (fromLog && fromLog.error) || '';
    if (extra.finishReason && extra.finishReason !== 'completed' && extra.finishReason !== 'stop' && extra.finishReason !== 'end_turn') {
      if (extra.finishReason === 'aborted') run.aborted = true; else if (!error) error = '本轮未正常完成：' + extra.finishReason;
    }
    if (fromLog && fromLog.aborted) run.aborted = true;
    const state = run.aborted ? 'aborted' : error ? 'error' : 'final';
    emit({ event: 'chat', payload: { runId: run.runId, sessionKey: sid, state, errorMessage: error || undefined, message: { role: 'assistant', content: [{ type: 'text', text: text || run.text || '' }] } } });
  }

  function onNotification(method, p) {
    if (method === 'subagent.started' || method === 'subagent.finished') return void emit({ event: method, payload: p });
    const sid = p && p.sessionId; if (!sid) return;
    if (method === 'session.event' && p.event) {
      const e = p.event, d = e.data || {}, run = runs.get(sid);
      if (e.type === 'tool/call') { if (run) run.tool = d.name; emit({ event: 'agent', payload: { runId: run && run.runId, sessionKey: sid, stream: 'tool', data: { name: d.name } } }); }
      else if (e.type === 'assistant/message') {
        const t = textOf((d.message || {}).content);
        if (run && !run.finalized && t.trim()) { run.text = run.text ? run.text + '\n\n' + t : t; emit({ event: 'chat', payload: { runId: run.runId, sessionKey: sid, state: 'delta', message: { role: 'assistant', content: [{ type: 'text', text: run.text }] } } }); }
      } else if (e.type === 'turn/end' && run && d.reason && d.reason.kind === 'error') {
        const f = d.reason.error || {}; run.error = f.message || f.code || '模型调用失败';
      } else if (e.type === 'turn/end' && run && d.reason && d.reason.kind === 'aborted') run.aborted = true;
      emit({ event: 'dsh', payload: { sessionKey: sid, type: e.type, seq: e.seq } });
    } else if (method === 'session.status') {
      let run = runs.get(sid);
      if (p.status === 'running' && !run) { run = { runId: 'dsh-' + Date.now(), startedAt: Date.now(), text: '' }; runs.set(sid, run); }
      if (p.status === 'running') { const e = pool.get(sid); if (e && !e.shared.busy) e.shared.busy = sid; }
      if (p.status === 'idle' && run) {
        finalizeRun(sid, run);
        const e = pool.get(sid); if (e) detachSession(sid, e.shared);
      }
    } else if (method === 'session.query.completed') {
      const run = runs.get(sid);
      if (run) {
        finalizeRun(sid, run, { text: p.finalResponse != null && p.finalResponse !== '' ? p.finalResponse : undefined, finishReason: p.finishReason });
        const e = pool.get(sid); if (e) detachSession(sid, e.shared);
      }
    }
  }
  function onApproval(params) {
    return new Promise(resolve => {
      const sid = (params && params.sessionId) || '';
      const id = 'ap-' + crypto.randomBytes(6).toString('hex'), now = Date.now();
      const payload = { id, createdAtMs: now, expiresAtMs: now + APPROVAL_MS, request: { command: params.reason || params.toolName, toolName: params.toolName, callId: params.callId, sessionKey: sid, host: 'dsh' } };
      const timer = setTimeout(() => finish('rejected'), APPROVAL_MS); if (timer.unref) timer.unref();
      function finish(outcome) { if (!approvals.has(id)) return; clearTimeout(timer); approvals.delete(id); emit({ event: 'exec.approval.resolved', payload: { id, outcome } }); resolve({ outcome }); }
      approvals.set(id, { payload, finish });
      emit({ event: 'exec.approval.requested', payload });
    });
  }
  function runtimeFor(sid, modelId) {
    const want = modelId || (loadMeta()[sid] || {}).model || models().default;
    let e = pool.get(sid);
    if (e && e.model === want && runtimeAlive(e.rt) && (!e.shared.busy || e.shared.busy === sid)) return e;
    if (e) detachSession(sid, e.shared);
    // 复用空闲的暖运行时（同模型、当前没有活跃回合）
    for (const sh of runtimes) {
      if (!runtimeAlive(sh.rt)) { stopShared(sh); continue; }
      if (sh.model === want && !sh.busy) return attachSession(sid, sh, want);
    }
    const r = splitModel(want); if (!r) throw Object.assign(new Error('模型 ID 必须是 provider/model：' + want), { status: 400 });
    const ls = C.launchSpec(C);
    const rt = makeRuntime({ command: ls.command, args: ls.args, env: ls.env, shell: !!ls.shell, cwd: ls.cwd || C.DSH_HOME, provider: r.provider, model: r.model, workspace: C.WORKSPACE,
      onStderr: s => logRuntime(s) });
    rt.on('notification', (m, p) => onNotification(m, p));
    rt.approvalHandler = p => onApproval(p);
    const sh = { rt, model: want, busy: null, sessions: new Set(), timer: null };
    runtimes.add(sh);
    return attachSession(sid, sh, want);
  }

  async function abortSession(key) {
    const e = pool.get(key), run = runs.get(key);
    if (e) {
      const sh = e.shared;
      pool.delete(key); sh.sessions.delete(key);
      if (sh.busy === key) { sh.busy = null; await stopShared(sh); }
      else if (!sh.busy) scheduleSharedIdle(sh);
    }
    if (run) {
      run.finalized = true; runs.delete(key);
      // DSH SDK 协议没有取消方法：停止承载当前回合的运行时进程即可中断；已提交事件保留在日志里
      emit({ event: 'chat', payload: { runId: run.runId, sessionKey: key, state: 'aborted', message: { role: 'assistant', content: [{ type: 'text', text: run.text || '' }] } } });
    }
    return !!e;
  }

  // ---------- 会话 ----------
  const kindOf = h => h.origin === 'subagent' ? 'subagent' : h.origin === 'side' ? 'side' : 'chat';
  function listSessions() {
    const meta = loadMeta();
    return store.list().map(s => {
      const h = s.header, m = meta[s.id] || {}, sum = s.sum;
      const mid = m.model || (sum.provider && sum.model ? sum.provider + '/' + sum.model : '');
      return { key: s.id, sessionId: s.id, label: sum.title || '', name: m.name || '', pinned: !!m.pinned,
        preview: (sum.firstUser || '').slice(0, 160), updatedAt: Math.max(sum.updatedAt || 0, s.mtimeMs || 0), createdAt: h.createdAt || null,
        model: mid ? mid.split('/').slice(1).join('/') : '', provider: mid ? mid.split('/')[0] : '', tokens: sum.total, size: s.size,
        ctxUsed: sum.ctxUsed, ctxMax: sum.ctxWindow || 1048576, compactions: sum.compactions, kind: kindOf(h), parent: h.parentSession || '',
        cwd: h.cwd || '', running: runs.has(s.id) };
    }).sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
  }
  const attachmentUrl = ref => {
    if (!ref || typeof ref.attachmentId !== 'string') return '';
    const sha = ref.attachmentId.replace(/^sha256:/, '');
    return /^[0-9a-f]{64}$/.test(sha) ? '/api/attachment?sha=' + sha + '&type=' + encodeURIComponent(ref.mediaType || '') : '';
  };
  const transcript = sid => { const ev = store.events(sid); return ev ? toTranscript(ev, { attachmentUrl }) : []; };
  function lastUsage(sid) {
    const ev = store.events(sid) || []; let model = '', last = null;
    for (const e of ev) { const d = e.data || {};
      if (e.type === 'request/header' && d.header && d.header.config) model = d.header.config.model || model;
      if (e.type === 'assistant/message' && d.usage) { const u = d.usage; last = { input: u.inputTokens || 0, cacheRead: u.cacheReadTokens || 0, cacheWrite: u.cacheWriteTokens || 0, output: u.outputTokens || 0, totalTokens: (u.inputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0) + (u.outputTokens || 0), at: e.time, model }; } }
    return last;
  }

  // ---------- 记忆文件（工作区内 .md） ----------
  const W = () => C.WORKSPACE;
  function memFiles() {
    const out = [];
    const add = (group, rel) => { try { const st = fs.statSync(path.join(W(), rel)); if (st.isFile()) out.push({ group, rel: rel.split(path.sep).join('/'), size: st.size, updatedAt: st.mtimeMs }); } catch {} };
    for (const f of ['AGENTS.md', 'MEMORY.md', 'USER.md', 'SOUL.md', 'CLAUDE.md']) add(f === 'AGENTS.md' || f === 'CLAUDE.md' ? '核心设定' : '长期记忆', f);
    try { for (const f of fs.readdirSync(path.join(W(), 'memory')).filter(f => f.endsWith('.md')).sort().reverse()) add('每日笔记', path.join('memory', f)); } catch {}
    return out;
  }
  function memPath(rel) {
    const root = path.resolve(W()), p = path.resolve(root, String(rel || ''));
    if (!p.toLowerCase().startsWith(root.toLowerCase() + path.sep) || !p.toLowerCase().endsWith('.md')) throw Object.assign(new Error('只允许编辑工作区内的 .md 文件'), { status: 403 });
    return p;
  }
  const redact = s => String(s).replace(/sk-[A-Za-z0-9_\-]{20,}|github_pat_[A-Za-z0-9_]{30,}|ghp_[A-Za-z0-9]{30,}/g, '[REDACTED]');
  function tailFile(p, n) {
    try { const st = fs.statSync(p), len = Math.min(st.size, 300000), b = Buffer.alloc(len), fd = fs.openSync(p, 'r'); fs.readSync(fd, b, 0, len, st.size - len); fs.closeSync(fd);
      return b.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-n).map(l => ({ t: '', lvl: /error|fail|exception/i.test(l) ? 'ERROR' : /warn/i.test(l) ? 'WARN' : 'INFO', src: '', msg: redact(l) })); } catch { return []; }
  }

  const FRONT_FILES = ['index.html', 'secretscan.js']; let frontBuild = { key: '', hash: '' };
  function frontHash() {
    const key = FRONT_FILES.map(f => { try { return fs.statSync(path.join(__dirname, f)).mtimeMs; } catch { return 0; } }).join('|');
    if (key !== frontBuild.key) { const h = crypto.createHash('sha256'); for (const f of FRONT_FILES) { try { h.update(fs.readFileSync(path.join(__dirname, f))); } catch {} } frontBuild = { key, hash: h.digest('hex').slice(0, 12) }; }
    return frontBuild.hash;
  }
  const allEvents = () => store.list().map(s => store.events(s.id) || []);
  let selftestFn = null;
  const getSelftest = () => selftestFn || (selftestFn = require('./selftest')({ C, store, runtimeFor, pool, runtimes, listSessions }));

  const routes = {
    'GET /api/ping': (u, res) => send(res, 200, { ok: true, build: frontHash(), pid: process.pid, node: process.version, up: process.uptime(), backend: 'dsh' }),
    'GET /': (u, res) => send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace('<head>', '<head><meta name="cs-build" content="' + frontHash() + '">'), 'text/html; charset=utf-8'),
    'GET /api/sessions': (u, res) => send(res, 200, listSessions()),
    'GET /api/transcript': (u, res) => send(res, 200, transcript(u.searchParams.get('key') || '')),
    'GET /api/attachment': (u, res) => {
      const sha = u.searchParams.get('sha') || '';
      if (!/^[0-9a-f]{64}$/.test(sha)) return send(res, 400, { error: 'bad sha' });
      const p = path.join(C.ATTACH_ROOT, 'objects', sha.slice(0, 2), sha), t = u.searchParams.get('type');
      fs.readFile(p, (err, b) => { if (err) return send(res, 404, { error: 'not found' }); res.writeHead(200, { 'Content-Type': SDK_IMAGE.has(t) ? t : 'application/octet-stream', 'Cache-Control': 'max-age=86400' }); res.end(b); });
    },
    'GET /api/raw': (u, res) => {
      const p = u.searchParams.get('path') || '', dl = u.searchParams.get('dl') === '1';
      let st; try { st = fs.statSync(p); } catch { return send(res, 404, { error: '文件不存在或已被移动：' + p }); }
      if (!st.isFile()) return send(res, 400, { error: '不是文件' });
      const ext = (p.split('.').pop() || '').toLowerCase();
      res.writeHead(200, { 'Content-Type': dl ? 'application/octet-stream' : (RAW_TYPES[ext] || 'application/octet-stream'), 'Content-Length': st.size,
        'Content-Disposition': (dl ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(path.basename(p)), 'Cache-Control': 'no-store' });
      fs.createReadStream(p).pipe(res);
    },
    'GET /api/file': (u, res) => {
      const p = u.searchParams.get('path') || '';
      if (!IMG_EXT.test(p)) return send(res, 403, { error: '只允许图片' });
      fs.readFile(p, (err, b) => { if (err) return send(res, 404, { error: 'not found' }); res.writeHead(200, { 'Content-Type': MIME[p.split('.').pop().toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'max-age=3600' }); res.end(b); });
    },
    'POST /api/open': async (u, res, req) => {
      const { path: p, reveal } = await readJson(req);
      if (!p || !fs.existsSync(p)) return send(res, 404, { error: '文件不存在或已被移动' });
      const opener = opts.opener || ((file, rv) => { const cp = require('child_process'); if (process.platform !== 'win32') return cp.spawn('xdg-open', [rv ? path.dirname(file) : file], { detached: true, stdio: 'ignore' }).unref(); if (rv) cp.spawn('explorer.exe', ['/select,', file], { detached: true, stdio: 'ignore' }).unref(); else cp.spawn('cmd.exe', ['/c', 'start', '""', file], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); });
      opener(p, !!reveal); send(res, 200, { ok: true });
    },
    'POST /api/openurl': async (u, res, req) => {
      const { url } = await readJson(req); let x; try { x = new URL(url); } catch { return send(res, 400, { error: '无效链接' }); }
      if (!/^https?:$/.test(x.protocol)) return send(res, 400, { error: '只允许 http/https 链接' });
      (opts.urlOpener || (h => require('child_process').spawn(process.platform === 'win32' ? 'explorer.exe' : 'xdg-open', [h], { detached: true, stdio: 'ignore' }).unref()))(x.href);
      send(res, 200, { ok: true });
    },
    'GET /api/info': (u, res) => {
      const states = [...runtimes].map(sh => ({ model: sh.model, state: sh.rt.state, server: sh.rt.serverInfo }));
      const srv = states.find(s => s.server);
      send(res, 200, { backend: 'dsh', dsh: srv ? srv.server.version : null, serverName: srv ? srv.server.name : null, home: C.DSH_HOME, workspace: C.WORKSPACE,
        defaultModel: models().default, runtimes: states.length, running: runs.size, launch: C.DSH_BIN ? 'node ' + C.DSH_BIN : C.DSH_SOURCE ? 'tsx ' + path.join(C.DSH_SOURCE, 'apps', 'cli', 'src', 'bin.ts') : 'npx @deepseek-ai/dsh' });
    },
    'GET /api/models': (u, res) => send(res, 200, models()),
    'GET /api/skills': (u, res) => send(res, 200, scanSkills(C.SKILL_DIRS.concat([path.join(C.WORKSPACE, '.dsh', 'skills'), path.join(C.WORKSPACE, '.agents', 'skills')])).map(s => ({ name: s.name, description: s.description }))),
    'GET /api/events': (u, res, req) => {
      const key = u.searchParams.get('key') || '';
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' }); res.write(': ok\n\n');
      const l = o => {
        if (o.event.startsWith('exec.approval')) { if (key === '__approvals__' || !key) res.write('data: ' + JSON.stringify(o) + '\n\n'); return; }
        if (key === '__approvals__') return;
        if (!key || (o.payload && o.payload.sessionKey === key) || o.event.startsWith('subagent.')) res.write('data: ' + JSON.stringify(o) + '\n\n');
      };
      listeners.add(l);
      const ka = setInterval(() => res.write(': ka\n\n'), 15000);
      req.on('close', () => { listeners.delete(l); clearInterval(ka); });
    },
    'POST /api/meta': async (u, res, req) => {
      const { key, name, pinned } = await readJson(req);
      if (!key) return send(res, 400, { error: '缺少 key' });
      patchMeta(key, m => { if (name !== undefined) m.name = String(name).slice(0, 200); if (pinned !== undefined) m.pinned = !!pinned; });
      send(res, 200, { ok: true });
    },
    'POST /api/model': async (u, res, req) => {
      const { key, model } = await readJson(req);
      if (!key) return send(res, 400, { error: '缺少 key' });
      if (model && !splitModel(model)) return send(res, 400, { error: '模型 ID 必须是 provider/model' });
      if (runs.has(key)) return send(res, 409, { error: '这个会话正在运行，等它结束再切换模型' });
      patchMeta(key, m => { if (model) m.model = model; else delete m.model; });
      send(res, 200, { ok: true, model: model || models().default });
    },
    'POST /api/upload': (u, res, req) => {
      streamUpload(req, res, {
        rootDir: UPLOADS,
        name: u.searchParams.get('name') || 'file',
        mime: u.searchParams.get('mime') || req.headers['content-type'] || 'application/octet-stream',
        safeName,
        send,
      });
    },
    'POST /api/send': async (u, res, req) => {
      const body = await readJson(req); let { key, message, files, uploadedFiles, model } = body;
      files = Array.isArray(files) ? files.slice(0, 20) : [];
      uploadedFiles = Array.isArray(uploadedFiles) ? uploadedFiles.slice(0, 20) : [];
      if ((!message || !String(message).trim()) && !files.length && !uploadedFiles.length) return send(res, 400, { error: '消息为空' });
      const persisted = !!(key && store.get(key));
      if (!key) key = 'session-' + crypto.randomUUID().replace(/-/g, '');
      if (model) { if (!splitModel(model)) return send(res, 400, { error: '模型 ID 必须是 provider/model' }); patchMeta(key, m => { m.model = model; }); }
      if (body.workspace !== undefined) patchMeta(key, m => { if (body.workspace) m.workspace = path.resolve(body.workspace); else delete m.workspace; });
      fs.mkdirSync(UPLOADS, { recursive: true });
      const saved = [], blocks = [];
      for (const ref of uploadedFiles) {
        if (saved.length >= 20) break;
        const resolved = resolveUploadedRef(ref, UPLOADS);
        if (!resolved) return send(res, 400, { error: '附件引用无效或文件已不存在：' + String((ref && ref.name) || 'file') });
        saved.push(resolved.path);
        if (SDK_IMAGE.has(resolved.mime) && resolved.size <= 5e6) {
          blocks.push({ type: 'image', data: fs.readFileSync(resolved.path).toString('base64'), mimeType: resolved.mime, name: safeName(resolved.name) });
        }
      }
      for (const f of files) {
        if (saved.length >= 20) break;
        const buf = Buffer.from(String(f.b64 || ''), 'base64');
        const p = path.join(UPLOADS, Date.now() + '-' + crypto.randomBytes(2).toString('hex') + '-' + safeName(f.name));
        fs.writeFileSync(p, buf); saved.push(p);
        if (SDK_IMAGE.has(f.mime) && buf.length <= 5e6) blocks.push({ type: 'image', data: buf.toString('base64'), mimeType: f.mime, name: safeName(f.name) });
      }
      let text = String(message || '').trim();
      if (saved.length) text += (text ? '\n\n' : '') + '[Attached files]\n' + saved.join('\n');
      if (text) blocks.unshift({ type: 'text', text });
      const ws = (loadMeta()[key] || {}).workspace;
      const e = runtimeFor(key, model);
      const runId = 'run-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      const prev = runs.get(key);
      runs.set(key, prev ? Object.assign(prev, { runId, finalized: false }) : { runId, startedAt: Date.now(), text: '' });
      if (!e.shared.busy) e.shared.busy = key;
      try {
        const r = await e.rt.prompt(key, blocks, { persisted, cwd: ws && fs.existsSync(ws) ? ws : undefined, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
        // 命令执行（如 /plan、/goal）的完成以 session.query.completed 通知为准，不在这里提前丢弃 run
        send(res, 200, { ok: true, key, runId, saved, receipt: r });
      } catch (err) {
        if (e.shared.busy === key) e.shared.busy = null;
        if (!prev) runs.delete(key);
        throw err;
      }
    },
    'POST /api/abort': async (u, res, req) => {
      const { key } = await readJson(req);
      const stopped = await abortSession(key);
      send(res, 200, { ok: true, idle: !stopped && !runs.has(key) });
    },
    'GET /api/workspace': (u, res) => {
      const sk = u.searchParams.get('key'); const meta = loadMeta();
      const p = sk ? (meta[sk] || {}).workspace || null : null;
      const recent = (meta.__recentWorkspaces || []).map(r => ({ path: r.path, lastUsed: r.lastUsed, exists: fs.existsSync(r.path) }));
      send(res, 200, { path: p, exists: p ? fs.existsSync(p) : null, recent, default: C.WORKSPACE });
    },
    'POST /api/workspace': async (u, res, req) => {
      let { path: p, pick, key: sk } = await readJson(req);
      if (pick) { p = opts.pickFolder ? await opts.pickFolder() : null; if (!p) return send(res, 200, { cancelled: true }); }
      if (p) { p = path.resolve(p); if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return send(res, 400, { error: '文件夹不存在：' + p }); }
      const meta = loadMeta();
      if (p) { const rec = (meta.__recentWorkspaces || []).filter(r => r.path.toLowerCase() !== p.toLowerCase()); rec.unshift({ path: p, lastUsed: Date.now() }); meta.__recentWorkspaces = rec.slice(0, 10); }
      if (sk) { meta[sk] = meta[sk] || {}; if (p) meta[sk].workspace = p; else delete meta[sk].workspace; }
      saveMeta(meta);
      const e = sk && pool.get(sk);
      if (e && p && e.rt.opened && e.rt.opened.has(sk)) { try { await e.rt.call('session/working-directory/set', { sessionId: sk, path: p }); } catch {} }
      send(res, 200, { ok: true, path: p || null });
    },
    'GET /api/ctxcost': (u, res) => send(res, 200, { report: null, last: lastUsage(u.searchParams.get('key') || '') }),
    'GET /api/perf': (u, res) => {
      const key = u.searchParams.get('key'); const ttl = perf.calibrateTtl(allEvents());
      const ev = key && store.events(key); if (!ev) return send(res, 200, { ttl, session: null });
      const turns = perf.turnsOf(ev);
      send(res, 200, { ttl, session: perf.summarize(turns), last: turns[turns.length - 1] || null, reasons: [],
        recent: turns.slice(-40).map(t => ({ at: t.at, hit: +t.hit.toFixed(3), cold: t.cold, in: t.input, cr: t.cacheRead, out: t.output, dur: t.dur, model: t.model, gap: t.gapMin == null ? null : +t.gapMin.toFixed(2) })) });
    },
    'GET /api/perf/models': (u, res) => {
      const days = Math.min(90, Math.max(1, +(u.searchParams.get('days') || 7))), since = Date.now() - days * 864e5, by = {};
      for (const ev of allEvents()) for (const t of perf.turnsOf(ev, since)) (by[t.model || '?'] = by[t.model || '?'] || []).push(t);
      send(res, 200, { days, models: Object.entries(by).map(([model, ts]) => Object.assign({ model }, perf.summarize(ts))).sort((a, b) => b.calls - a.calls) });
    },
    'GET /api/usage': (u, res) => {
      const n = Math.min(90, Math.max(1, +u.searchParams.get('days') || 30)), tot = {};
      for (const ev of allEvents()) for (const [k, d] of Object.entries(perf.usageByDay(ev))) {
        const t = tot[k] || (tot[k] = { input: 0, output: 0, cache: 0, calls: 0, models: {} });
        t.input += d.input; t.output += d.output; t.cache += d.cache; t.calls += d.calls;
        for (const [m, x] of Object.entries(d.models)) t.models[m] = (t.models[m] || 0) + x;
      }
      const out = [], now = new Date();
      for (let i = n - 1; i >= 0; i--) { const d = new Date(now); d.setDate(d.getDate() - i); const k = perf.dayKey(d); out.push(Object.assign({ date: k }, tot[k] || { input: 0, output: 0, cache: 0, calls: 0, models: {} })); }
      send(res, 200, out);
    },
    'GET /api/search': (u, res) => {
      const q = (u.searchParams.get('q') || '').trim().toLowerCase(); if (q.length < 2) return send(res, 200, []);
      const out = [];
      for (const s of store.list()) {
        let hits = 0; const snips = [];
        for (const m of transcript(s.id)) { const low = (m.text || '').toLowerCase(); let i = low.indexOf(q);
          while (i >= 0) { hits++; if (snips.length < 3) snips.push({ role: m.role, ts: m.ts, text: m.text.slice(Math.max(0, i - 40), i + q.length + 60) }); i = low.indexOf(q, i + q.length); } }
        if (hits) out.push({ key: s.id, hits, snips });
      }
      send(res, 200, out.sort((a, b) => b.hits - a.hits));
    },
    'GET /api/approvals': (u, res) => send(res, 200, [...approvals.values()].map(a => a.payload)),
    'POST /api/approvals/resolve': async (u, res, req) => {
      const { id, decision } = await readJson(req);
      const map = { 'allow-once': 'allowed-once', 'allow-always': 'allowed-once', deny: 'rejected' };
      if (!map[decision]) return send(res, 400, { error: '无效的决定（DeepSeek Harness 只支持 allow-once / deny）' });
      const a = approvals.get(id); if (!a) return send(res, 404, { error: '审批已过期或不存在' });
      a.finish(map[decision]); send(res, 200, { ok: true });
    },
    'GET /api/subagents': (u, res) => {
      const parent = u.searchParams.get('parent') || '';
      send(res, 200, listSessions().filter(s => s.kind === 'subagent' && (!parent || s.parent === parent)).map(s => ({
        key: s.key, label: s.label, parent: s.parent, depth: 1, status: runs.has(s.key) || runs.has(s.parent) ? 'running' : 'done',
        task: s.preview, result: (transcript(s.key).filter(m => m.role === 'assistant').pop() || {}).text || '', tokens: s.tokens, model: s.model, updatedAt: s.updatedAt })));
    },
    'POST /api/subagents/abort': async (u, res, req) => {
      const { key } = await readJson(req); const s = store.get(key);
      if (!s || s.header.origin !== 'subagent') return send(res, 400, { error: '只能停止子任务' });
      const pk = s.header.parentSession;
      const stopped = pk ? await abortSession(pk) : false;   // 子任务在父会话的运行时进程里
      send(res, 200, { ok: true, stoppedParent: stopped });
    },
    'GET /api/memory/health': (u, res) => send(res, 200, memHealth(W(), null)),
    'GET /api/memory/list': (u, res) => send(res, 200, { workspace: W(), files: memFiles() }),
    'GET /api/memory/file': (u, res) => { const p = memPath(u.searchParams.get('rel')); const st = fs.statSync(p); send(res, 200, { rel: u.searchParams.get('rel'), content: fs.readFileSync(p, 'utf8'), updatedAt: st.mtimeMs, path: p }); },
    'POST /api/memory/file': async (u, res, req) => {
      const { rel, content, baseUpdatedAt } = await readJson(req);
      const p = memPath(rel); const st = fs.statSync(p);
      if (baseUpdatedAt && Math.abs(st.mtimeMs - baseUpdatedAt) > 1) return send(res, 409, { error: '这个文件在你打开之后被修改过，请重新加载后再改' });
      const bdir = path.join(C.DATA_DIR, 'memory-backups'); fs.mkdirSync(bdir, { recursive: true });
      fs.copyFileSync(p, path.join(bdir, String(rel).replace(/[\\/]/g, '__') + '.' + new Date().toISOString().replace(/[:.]/g, '-') + '.bak'));
      fs.writeFileSync(p, String(content), 'utf8');
      send(res, 200, { ok: true, updatedAt: fs.statSync(p).mtimeMs });
    },
    'GET /api/memory/search': (u, res) => {
      const q = (u.searchParams.get('q') || '').trim().toLowerCase(); if (q.length < 2) return send(res, 200, []);
      const out = [];
      for (const f of memFiles()) { let lines; try { lines = fs.readFileSync(path.join(W(), f.rel), 'utf8').split(/\r?\n/); } catch { continue; }
        const hits = []; lines.forEach((l, i) => { if (l.toLowerCase().includes(q) && hits.length < 5) hits.push({ line: i + 1, text: l.trim().slice(0, 200) }); });
        if (hits.length) out.push({ rel: f.rel, group: f.group, hits }); }
      send(res, 200, out);
    },
    'GET /api/logs': (u, res) => {
      const src = u.searchParams.get('src') || 'runtime';
      const f = { runtime: RUNTIME_LOG, gateway: RUNTIME_LOG, launch: path.join(C.DATA_DIR, 'launch.log'), server: path.join(C.DATA_DIR, 'server.err.log'), serverout: path.join(C.DATA_DIR, 'server.out.log') }[src];      if (!f) return send(res, 400, { error: 'unknown source' });
      send(res, 200, { src, file: f, cursor: null, lines: tailFile(f, 500) });
    },
    // DSH 的定时任务由 Host 的 schedule 插件管理，SDK 协议不暴露；这里如实返回"不支持"
    'GET /api/cron': (u, res) => send(res, 200, scheduleStore.cronJobs(C.DSH_HOME)),
    'GET /api/cron/runs': (u, res) => send(res, 200, scheduleStore.cronRuns(C.DSH_HOME, u.searchParams.get('id') || '')),
    'GET /api/cron/history': (u, res) => send(res, 200, { messages: [] }),
    'POST /api/cron': (u, res) => send(res, 501, { error: 'DeepSeek Harness 的定时任务请在 dsh web 的「自动化任务」页面或让 Agent 用 schedule_* 工具管理（Claw Studio 侧为只读展示）' }),
    'GET /api/bg': (u, res) => send(res, 200, { runs: [...runs.entries()].map(([key, r]) => ({ key, startedAt: r.startedAt, tool: r.tool || '' })), procs: [] }),
    'POST /api/bg/kill': (u, res) => send(res, 501, { error: 'DeepSeek Harness 的后台命令由运行时管理' }),
    'GET /api/selftest': async (u, res) => {
      if (u.searchParams.get('last')) { try { return send(res, 200, JSON.parse(fs.readFileSync(SELFTEST_FILE, 'utf8'))); } catch { return send(res, 200, null); } }
      const r = await getSelftest()(u.searchParams.get('deep') === '1'); fs.writeFileSync(SELFTEST_FILE, JSON.stringify(r, null, 2)); send(res, 200, r);
    },
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (req.method === 'GET' && /^\/app\/(icon_192\.png|icon_1024\.png|icon\.ico|manifest\.json)$/.test(u.pathname)) {
      const ct = { png: 'image/png', ico: 'image/x-icon', json: 'application/manifest+json' }[u.pathname.split('.').pop()];
      try { const b = fs.readFileSync(path.join(__dirname, u.pathname)); res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'max-age=86400' }); return res.end(b); } catch { return send(res, 404, { error: 'not found' }); }
    }
    if (req.method === 'GET' && u.pathname === '/secretscan.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(fs.readFileSync(path.join(__dirname, 'secretscan.js'))); }
    if (req.method === 'GET' && u.pathname === '/favicon.ico') { try { const b = fs.readFileSync(path.join(__dirname, 'app', 'icon.ico')); res.writeHead(200, { 'Content-Type': 'image/x-icon' }); return res.end(b); } catch { return send(res, 404, { error: 'not found' }); } }
    const h = routes[(req.method === 'HEAD' ? 'GET' : req.method) + ' ' + u.pathname];
    if (!h) return send(res, 404, { error: 'not found' });
    try { await h(u, res, req); }
    catch (e) { if (!res.headersSent) send(res, e.status || 502, { error: e.message }); }
  });
  server.shutdown = async () => {
    for (const a of approvals.values()) a.finish('cancelled');
    await Promise.all([...runtimes].map(sh => stopShared(sh)));
    runtimes.clear(); pool.clear();
    await new Promise(r => { server.close(() => r()); if (server.closeAllConnections) server.closeAllConnections(); });
  };
  server.routes = routes;
  server.internals = { pool, runtimes, runs, approvals, runtimeFor, abortSession, finalizeRun, listSessions, store, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
  return server;
}

module.exports = { createApp, scanSkills, parseFrontmatter, splitModel };

if (require.main === module) {
  const C = require('./config');
  const srv = createApp({ config: C });
  srv.listen(C.PORT, '127.0.0.1', () => console.log('Claw Studio (DeepSeek Harness): http://127.0.0.1:' + C.PORT + '  DSH_HOME=' + C.DSH_HOME));
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => srv.shutdown().finally(() => process.exit(0)));
}
