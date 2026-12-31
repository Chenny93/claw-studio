// Claw 会话管理器 v2
// - 会话数据：只读 OpenClaw sessions.json + *.jsonl
// - 改名/置顶：本目录 meta.json
// - 发消息/模型/技能/定时任务：本机 OpenClaw 网关 WebSocket（与 Claw 原界面同一通道）
const http = require('http'), fs = require('fs'), path = require('path'), net = require('net');
const gw = require('./gw');
const trafficConfig=require('./config');
const newBackend = require('./backend-new')({trafficOptions:{
  logDir:path.join(process.env.CLAW_STATE_DIR||path.join(require('./platform').runtimeDir(),'state'),'logs'),
  store:path.join(trafficConfig.DATA_DIR,'traffic-v2.json')
}});
const trafficUsage=require('./traffic-usage')(newBackend.call);
const team=require('./genteam');
const swarm=require('./swarm');
const dshBackend = require('./backend-dsh')();
const ocUpd = require('./oc-update')();
const memHealth = require('./memhealth');
const perf = require('./perf');   // 官方最新 OpenClaw（可选后端）
const platform = require('./platform');
const { splitAttached, findImagePaths, resolveImagePath, resolveUploadedRef, streamUpload } = require('./attach');
const C = require('./config');
const { STATE, SDIR, WORKSPACE, LOGDIR, CLAW_EXE, ASAR, PORT } = C;
fs.mkdirSync(C.DATA_DIR, { recursive: true });
const teamChat = require('./genteam-chat')({ dataDir: C.DATA_DIR, newBackend, team, uploadDir: path.join(C.RUNTIME_DIR, 'state', 'claw-studio', 'uploads') });
const artifactReader = require('./genteam-artifact');
const todoStore = require('./todos')({ dataDir: C.DATA_DIR, newBackend });
const xPicksStore = require('./x-picks')({ dataDir: C.DATA_DIR });
const starDive = require('./stardive')({ dataDir: C.DATA_DIR, newBackend });
const starDiveLive = require('./stardive-live')();
const upgradeMonitor = require('./upgrade-monitor').createUpgradeMonitor({ runtimeDir: C.RUNTIME_DIR, dataDir: C.DATA_DIR, studioDir: __dirname });
const UPLOADS = path.join(C.DATA_DIR, 'uploads');
const META = path.join(C.DATA_DIR, 'meta.json');
function applyClawEnv(exe) {
  exe = exe || process.execPath;
  if (!process.env.GENCLAW_ELECTRON_BIN && exe) process.env.GENCLAW_ELECTRON_BIN = exe;   // Claw 的 node.cmd / gsk 包装脚本需要它
  if (process.platform === 'win32') try {
    const bin = path.join(process.env.APPDATA || '', 'Genspark Claw', 'bin');
    const gskBin = path.join(process.env.APPDATA || '', 'Genspark Claw', 'bundled-resources', 'openclaw', 'node_modules', '.bin');
    const parts = (process.env.PATH || '').split(';');
    for (const p of [gskBin, bin]) if (fs.existsSync(p) && !parts.some(x => x.toLowerCase() === p.toLowerCase())) parts.unshift(p);
    process.env.PATH = parts.join(';');
  } catch {}
  try {
    const t = fs.readFileSync(path.join(STATE, 'openclaw.json'), 'utf8');
    const m = t.match(/["']?\benv["']?\s*:\s*\{[\s\S]*?["']?\bvars["']?\s*:\s*\{([\s\S]*?)\}/);
    if (m) for (const kv of m[1].matchAll(/["']?([A-Z_][A-Z0-9_]*)["']?\s*:\s*["']([^"']*)["']/g)) if (!process.env[kv[1]]) process.env[kv[1]] = kv[2];
  } catch {}
}

const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' };

const loadMeta = () => { try { return JSON.parse(fs.readFileSync(META, 'utf8')); } catch { return {}; } };
const saveMeta = m => { const tmp = META + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(m, null, 2), 'utf8'); fs.renameSync(tmp, META); };
const loadIndex = () => { try { return JSON.parse(fs.readFileSync(path.join(SDIR, 'sessions.json'), 'utf8')); } catch { return {}; } };
function portOpen(p, ms = 250) { return new Promise(r => { const s = net.connect(p, '127.0.0.1'); const done = v => { try { s.destroy(); } catch {} r(v); }; s.setTimeout(ms, () => done(false)); s.once('connect', () => done(true)); s.once('error', () => done(false)); }); }
function studioSettingsPath() { try { fs.mkdirSync(C.DATA_DIR, { recursive: true }); } catch {} return path.join(C.DATA_DIR, 'settings.json'); }
function readStudioPrefs() { try { return JSON.parse(fs.readFileSync(studioSettingsPath(), 'utf8')) || {}; } catch { return {}; } }
function writeStudioPrefs(patch) { const cur = readStudioPrefs(); for (const k of ['backend', 'browser']) if (patch[k] !== undefined) cur[k] = patch[k]; const f = studioSettingsPath(), tmp = f + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(cur, null, 2), 'utf8'); fs.renameSync(tmp, f); return cur; }

// ---------- 转录解析 ----------
function cleanUser(t) {
  // 1) 网关注入的 "System: [...] Exec completed ..." 等系统事件行（出现在用户消息开头）
  const si = t.search(/Sender \(untrusted metadata\):/);
  if (/^System: \[/.test(t)) t = si >= 0 ? t.slice(si) : t.replace(/^(System: \[[^\n]*\n?)+/, '');
  // 2) Sender 元数据块（可能不在开头）
  t = t.replace(/Sender \(untrusted metadata\):\s*```[\s\S]*?```\s*/g, '');
  // 3) 时间戳前缀
  t = t.replace(/^\s*\[[A-Z][a-z]{2} \d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]]*\]\s*/, '');
  return t.trim();
}
// splitAttached / findImagePaths moved to ./attach (cross-platform path parsing)
function parseEntry(e) {
  const msg = e.message; const role = msg.role;
  let text = '', images = [];
  const c = msg.content;
  if (typeof c === 'string') text = c;
  else if (Array.isArray(c)) for (const p of c) {
    if (p.type === 'text') text += (text ? '\n' : '') + p.text;
    else if (p.type === 'image' && p.data) images.push({ src: 'data:' + (p.mimeType || 'image/png') + ';base64,' + p.data });
  }
  let attached = [];
  if (role === 'user') { text = cleanUser(text); const s = splitAttached(text); text = s.text; attached = s.files; }
  const paths = findImagePaths(text + '\n' + attached.join('\n'));
  // 内嵌 base64 图片通常与 [Attached files] 里的路径一一对应；有内嵌就不重复显示路径图
  if (!images.length) for (const p0 of paths) { const p = resolveImagePath(p0, NEW_RT); images.push({ src: '/api/file?path=' + encodeURIComponent(p), path: p }); }
  const files = attached.filter(p => !IMG_EXT.test(p)).map(p => { let size = null; try { size = fs.statSync(p).size; } catch {} return { path: p, name: platform.baseName(p), size }; });
  return { role, text, images, files, ts: e.timestamp };
}
// 工具调用：assistant.toolCall + toolResult 按顺序归到下一条 Claw 文字回复上（截断，避免前端过大）
const clip = (x, n) => { const t = typeof x === 'string' ? x : JSON.stringify(x); return t.length > n ? t.slice(0, n) + '\n…（共 ' + t.length.toLocaleString() + ' 字符，已截断）' : t; };
// 共享解析 LRU（借鉴 MFlashKV 全局缓存池）：key=文件+大小+mtime，文件一变自动失效
const TX_CACHE = new Map(), TX_MAX = 48, txStats = { hit: 0, miss: 0, warmed: 0, warmMs: 0 };
function readTranscript(file, limitFirst) {
  if (limitFirst) return readTranscriptRaw(file, limitFirst); // 列表预览已有 previewCache，不占 LRU
  let st; try { st = fs.statSync(file); } catch { return []; }
  const ck = file + '|' + st.size + '|' + st.mtimeMs + '|' + (limitFirst || 0);
  if (TX_CACHE.has(ck)) { const v = TX_CACHE.get(ck); TX_CACHE.delete(ck); TX_CACHE.set(ck, v); txStats.hit++; return v; }
  txStats.miss++;
  const v = readTranscriptRaw(file, limitFirst);
  for (const k of TX_CACHE.keys()) if (k.startsWith(file + '|') && k.endsWith('|' + (limitFirst || 0))) TX_CACHE.delete(k);
  TX_CACHE.set(ck, v); while (TX_CACHE.size > TX_MAX) TX_CACHE.delete(TX_CACHE.keys().next().value);
  return v;
}
// 启动预热（借鉴 MFlashKV prefill 尾部预热）：后台逐个解析最近 N 个会话，不阻塞请求
function warmTranscripts(n) {
  let list; try { const idx = loadIndex(); list = Object.values(idx).filter(v => v && v.sessionId).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, n); } catch { return; }
  const t0 = Date.now(); let i = 0;
  const step = () => { if (i >= list.length) { txStats.warmMs = Date.now() - t0; return; } const v = list[i++]; try { readTranscript(v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl')); txStats.warmed++; } catch {} setTimeout(step, 30); };
  setTimeout(step, 1500);
}
function readTranscriptRaw(file, limitFirst) {
  const out = [];
  if (!file || !fs.existsSync(file)) return out;
  let tools = [], byId = {}, runAcc = null;
  const flush = ts => { if (tools.length) { out.push({ role: 'assistant', text: '', images: [], files: [], ts, tools }); tools = []; byId = {}; } };
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.type !== 'message' || !e.message) continue;
    const m = e.message;
    if (!limitFirst && m.role === 'toolResult') {
      const t = byId[m.toolCallId]; const txt = Array.isArray(m.content) ? m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') : String(m.content || '');
      if (t) { t.result = clip(txt, 3000); t.resultLen = txt.length; t.error = !!m.isError; }
      continue;
    }
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (!limitFirst && m.role === 'assistant' && Array.isArray(m.content))
      for (const c of m.content) if (c.type === 'toolCall') { const t = { id: c.id, name: c.name, args: clip(c.arguments || {}, 1500), ts: e.timestamp }; tools.push(t); byId[c.id] = t; }
    if (m.role === 'user') { flush(e.timestamp); runAcc = null; }
    if (!limitFirst && m.role === 'assistant' && m.usage) { const u = m.usage, end = Date.parse(e.timestamp) || 0, st = typeof m.timestamp === 'number' ? m.timestamp : end; runAcc = runAcc || { calls: 0, input: 0, cacheRead: 0, output: 0, modelMs: 0, start: st, model: '' }; runAcc.calls++; runAcc.input += (u.input || 0) + (u.cacheWrite || 0); runAcc.cacheRead += u.cacheRead || 0; runAcc.output += u.output || 0; runAcc.modelMs += Math.max(0, end - st); runAcc.end = end; runAcc.model = m.model || runAcc.model; }
    const r = parseEntry(e);
    if (!r.text.trim() && !r.images.length && !r.files.length) continue;
    if (m.role === 'assistant' && tools.length) { r.tools = tools; tools = []; byId = {}; }
    if (m.role === 'assistant' && runAcc) { r.perf = Object.assign({}, runAcc); runAcc = null; }
    out.push(r);
    if (limitFirst && out.length >= limitFirst) break;
  }
  flush(Date.now());
  return out;
}

// 每轮起始成本：来自 sessions.json 的 systemPromptReport（字符数）+ 最近一次实际 usage
function ctxCost(key) {
  const v = loadIndex()[key]; if (!v) return null;
  const r = v.systemPromptReport || null;
  let last = null; try { const file = v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl'); const st = fs.statSync(file), len = Math.min(st.size, 400000), b = Buffer.alloc(len), fd = fs.openSync(file, 'r'); fs.readSync(fd, b, 0, len, st.size - len); fs.closeSync(fd);
    for (const l of b.toString('utf8').split('\n')) { if (!l.includes('"usage"')) continue; try { const e = JSON.parse(l), m = e.message; if (m && m.role === 'assistant' && m.usage) last = Object.assign({}, m.usage, { at: Date.parse(e.timestamp) || m.timestamp || 0, model: m.model || '' }); } catch {} } } catch {}
  if (!r) return { report: null, last };
  const sp = r.systemPrompt || {}, files = (r.injectedWorkspaceFiles || []).filter(f => !f.missing).map(f => ({ name: f.name, chars: f.injectedChars || 0, raw: f.rawChars || 0, truncated: !!f.truncated }));
  const skills = (r.skills && r.skills.entries || []).map(k => ({ name: k.name, chars: k.blockChars || 0 })).sort((a, b) => b.chars - a.chars);
  const tools = (r.tools && r.tools.entries || []).map(t => ({ name: t.name, chars: (t.summaryChars || 0) + (t.schemaChars || 0) })).sort((a, b) => b.chars - a.chars);
  const fileChars = files.reduce((a, f) => a + f.chars, 0), skillChars = (r.skills && r.skills.promptChars) || 0, toolChars = ((r.tools && r.tools.schemaChars) || 0);
  return { report: { at: r.generatedAt, model: r.model, total: (sp.chars || 0) + toolChars, systemChars: sp.chars || 0, fileChars, skillChars, toolChars,
    otherChars: Math.max(0, (sp.chars || 0) - fileChars - skillChars), files, skills, tools, maxPerFile: r.bootstrapMaxChars, truncated: (r.bootstrapTruncation || {}).truncatedFiles || 0 }, last };
}

const previewCache = {};
const perfModelCache = {};
function listSessions() {
  const idx = loadIndex(), meta = loadMeta();
  return Object.entries(idx).map(([key, v]) => {
    const file = v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl');
    let st = null; try { st = fs.statSync(file); } catch {}
    const ck = file + ':' + (st ? st.mtimeMs : 0);
    if (!(ck in previewCache)) { const f = readTranscript(file, 1)[0]; previewCache[ck] = f ? (f.text || '[图片]').slice(0, 160) : ''; }
    const m = meta[key] || {};
    const created = (key.match(/chat-(\d{13})/) || [])[1];
    return {
      key, sessionId: v.sessionId, label: v.label || '', name: m.name || '', pinned: !!m.pinned,
      preview: previewCache[ck], updatedAt: v.updatedAt || 0, createdAt: created ? +created : null,
      model: v.modelOverride || v.model || '', provider: v.providerOverride || v.modelProvider || '', tokens: v.totalTokens || 0, size: st ? st.size : 0,
      ctxUsed: v.totalTokens || 0, ctxMax: v.contextTokens || 0, compactions: v.compactionCount || 0,
      kind: key.includes(':subagent:') ? 'subagent' : key.includes(':cron:') ? 'cron' : key.endsWith(':main') ? 'main' : 'chat', parent: v.spawnedBy || ''
    };
  }).sort((a, b) => (b.pinned - a.pinned) || (b.updatedAt - a.updatedAt));
}

// ---------- 版本 / 积分 ----------
let clawVersion = null;
function getClawVersion() {
  if (clawVersion) return clawVersion;
  try {
    let ofs = fs; try { ofs = require('original-fs'); } catch {}   // Electron 下 .asar 被当成目录
    process.noAsar = true;
    const buf = ofs.readFileSync(ASAR), all = [];
    process.noAsar = false;
    const needle = Buffer.from('"version": "0.1.');
    for (let i = buf.indexOf(needle); i >= 0; i = buf.indexOf(needle, i + 1)) {
      const m = buf.slice(i, i + 30).toString('utf8').match(/"version": "(0\.1\.\d+)"/); if (m) all.push(m[1]);
    }
    clawVersion = all.sort((a, b) => +a.split('.')[2] - +b.split('.')[2]).pop() || '未知';
  } catch { clawVersion = '未知'; }
  return clawVersion;
}
function getCredit() {
  // Claw 每次刷新用户信息都会写一条 "Benefits fetched successfully" 日志，取最新一条
  try {
    const files = fs.readdirSync(LOGDIR).filter(f => f.startsWith('app.log')).map(f => ({ f, t: fs.statSync(path.join(LOGDIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(0, 48)) {
      const txt = fs.readFileSync(path.join(LOGDIR, f), 'utf8');
      const i = txt.lastIndexOf('Benefits fetched successfully:');
      if (i < 0) continue;
      const line = txt.slice(i, txt.indexOf('\n', i) > 0 ? txt.indexOf('\n', i) : undefined);
      const ts = (txt.slice(txt.lastIndexOf('\n', i) + 1, i).match(/\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/) || [])[1];
      const j = JSON.parse(line.slice(line.indexOf('{')));
      return { balance: j.credit_balance, membership: j.membership_type, unlimited: j.is_unlimited, at: ts };
    }
  } catch (e) { return { error: e.message }; }
  return { error: '日志里暂无积分记录（打开一次 Claw 主界面会刷新）' };
}

// ---------- Claw 新版本检测 ----------
// Claw 自己每 30 分钟查一次更新并把安装包自动下载到 %LOCALAPPDATA%\genclaw-updater\pending；
// 这里只读它的日志和下载目录，不自己联网、不需要登录凭据。
const UPD_DIR = C.UPD_DIR;
const vnum = v => (v || '0').split('.').map(Number).reduce((a, x) => a * 10000 + (x || 0), 0);
function getClawUpdate() {
  const cur = getClawVersion();
  const r = { current: cur, latest: cur, available: false, ready: false, checkedAt: null, releaseDate: null };
  try {
    const files = fs.readdirSync(LOGDIR).filter(f => f.startsWith('app.log')).map(f => ({ f, t: fs.statSync(path.join(LOGDIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    outer: for (const { f } of files.slice(0, 72)) {
      const lines = fs.readFileSync(path.join(LOGDIR, f), 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const l = lines[i];
        const ts = (l.match(/^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/) || [])[1];
        let m;
        if ((m = l.match(/\[Update\] Update available: v([\d.]+)/))) {
          r.checkedAt = ts; r.latest = m[1];
          for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) { const d = lines[j].match(/Release date: (\S+)/); if (d) r.releaseDate = d[1]; }
          break outer;
        }
        if (/\[Update\] No update available/.test(l)) { r.checkedAt = ts; break outer; }
      }
    }
  } catch {}
  // 已下载好的安装包
  try {
    const info = JSON.parse(fs.readFileSync(path.join(UPD_DIR, 'update-info.json'), 'utf8'));
    const v = (info.fileName.match(/(\d+\.\d+\.\d+)/) || [])[1];
    const exe = path.join(UPD_DIR, info.fileName);
    if (v && fs.existsSync(exe) && vnum(v) > vnum(cur)) { r.ready = true; r.installer = exe; r.sha512 = info.sha512; if (vnum(v) > vnum(r.latest)) r.latest = v; }
  } catch {}
  r.available = vnum(r.latest) > vnum(cur);
  if (r.available && !r.ready) { const st = stagedInstaller(r.latest); const man = st && updManifest(r.latest);
    if (st && man && fs.statSync(st).size === man.size) { r.ready = true; r.installer = st; r.sha512Prefix = man.sha512; r.staged = true; } }
  if (dl && dl.version === r.latest) r.download = { state: dl.state, got: dl.got, size: dl.size, error: dl.error || null };
  return r;
}
// ---- 自行下载安装包：官方更新器没下好时用。来源/大小/sha512 都取自 Claw 日志里官方更新源返回的清单 ----
const STAGE_DIR = path.join(path.dirname(UPD_DIR), 'staging');
let dl = null;   // { version, url, size, got, state: 'downloading'|'done'|'error', error, file }
function updManifest(version) {
  try {
    const files = fs.readdirSync(LOGDIR).filter(f => f.startsWith('app.log')).map(f => ({ f, t: fs.statSync(path.join(LOGDIR, f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(0, 24)) {
      const lines = fs.readFileSync(path.join(LOGDIR, f), 'utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const m = lines[i].match(/\[Update\] Files: (\[.*\])\s*$/); if (!m) continue;
        try { for (const x of JSON.parse(m[1])) if (/\.exe$/i.test(x.url) && x.url.includes(version)) return { url: x.url, size: x.size, sha512: x.sha512 }; } catch {}
        // 日志被截断时退而求其次：用正则取 url/size/sha512 前缀
        const u = lines[i].match(new RegExp('"url":"(https://[^"]+' + version.replace(/\./g, '\\.') + '\\.exe)","size":(\\d+),"sha512":"([^"]+)"'));
        if (u) return { url: u[1], size: +u[2], sha512: u[3] };
      }
    }
  } catch {}
  return null;
}
function stagedInstaller(version) { const p = path.join(STAGE_DIR, 'GenClaw-win-x64-' + version + '.exe'); return fs.existsSync(p) ? p : null; }
function startDownload(version) {
  if (dl && dl.version === version && dl.state === 'downloading') return dl;
  const man = updManifest(version);
  if (!man) throw new Error('在 Claw 日志里找不到 ' + version + ' 的官方下载清单，请在 Claw 里点一次"检查更新"');
  if (!/^https:\/\/[a-z0-9.-]+\.genspark\.ai\//.test(man.url)) throw new Error('下载地址不是 genspark.ai 官方域名，已拒绝：' + man.url);
  fs.mkdirSync(STAGE_DIR, { recursive: true });
  const file = path.join(STAGE_DIR, 'GenClaw-win-x64-' + version + '.exe'), part = file + '.part';
  dl = { version, url: man.url, size: man.size, sha512: man.sha512, got: 0, state: 'downloading', file };
  const args = ['-sSL', '--fail', '-o', part, man.url];
  const px = process.env.HTTPS_PROXY || process.env.https_proxy; if (px) args.unshift('--proxy', px);
  const c = require('child_process').spawn('curl.exe', args, { windowsHide: true });
  const tick = setInterval(() => { try { dl.got = fs.statSync(part).size; } catch {} }, 1000);
  c.on('error', e => { clearInterval(tick); dl.state = 'error'; dl.error = 'curl 启动失败：' + e.message; });
  c.on('exit', async code => {
    clearInterval(tick);
    if (code !== 0) { dl.state = 'error'; dl.error = '下载失败（curl 退出码 ' + code + '）'; try { fs.unlinkSync(part); } catch {} return; }
    try {
      const st = fs.statSync(part); dl.got = st.size;
      if (man.size && st.size !== man.size) throw new Error('大小不符：' + st.size + ' ≠ ' + man.size);
      const h = await sha512b64(part);
      if (man.sha512 && !h.startsWith(man.sha512.replace(/\.+$/, ''))) throw new Error('sha512 不符');
      fs.renameSync(part, file); dl.state = 'done';
    } catch (e) { dl.state = 'error'; dl.error = '校验失败：' + e.message; try { fs.unlinkSync(part); } catch {} }
  });
  return dl;
}
function sha512b64(file) {
  return new Promise((res, rej) => { const h = require('crypto').createHash('sha512'); const s = fs.createReadStream(file); s.on('data', d => h.update(d)); s.on('end', () => res(h.digest('base64'))); s.on('error', rej); });
}

// ---------- 工作区（与 Claw 原版共用 workspace-folder.json；workspace-context 插件每次对话前读取它） ----------
const WSF = path.join(STATE, 'workspace-folder.json');
function readWs() { try { return JSON.parse(fs.readFileSync(WSF, 'utf8')); } catch { return { path: null, current: null, recentFolders: [] }; } }
function writeWs(p) {
  const raw = fs.existsSync(WSF) ? fs.readFileSync(WSF, 'utf8') : null;
  if (raw && !fs.existsSync(WSF + '.bak.studio')) fs.writeFileSync(WSF + '.bak.studio', raw);   // 第一次改之前备份
  const d = raw ? JSON.parse(raw) : {};
  d.path = p; d.current = p;
  if (p) {
    const rec = (d.recentFolders || []).filter(r => r.path.toLowerCase() !== p.toLowerCase());
    rec.unshift({ path: p, lastUsed: Date.now() }); d.recentFolders = rec.slice(0, 10);
  }
  d.updatedAt = Date.now();
  const tmp = WSF + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(d, null, 2), 'utf8'); fs.renameSync(tmp, WSF);
  return d;
}
// 工作区签名：workspace-context 插件把「路径 + 前两层目录树」放进系统提示，任何一项变了，下一轮前缀就变 → 缓存失效
const WS_IGN = new Set(['node_modules', '.git', '.svn', '.hg', '__pycache__', '.venv', 'venv', '.next', '.nuxt', 'dist', 'build', 'out', '.cache', '.parcel-cache', 'coverage', '.tox', '.mypy_cache', '.pytest_cache', 'target', '.gradle', '.idea', '.vscode', '.DS_Store', 'Pods', '.dart_tool', '.pub-cache', 'vendor', 'tmp', 'temp', '.turbo', '.output']);
function wsSig(p) {
  if (!p) return 'none';
  const lines = [];
  const walk = (dir, pre, depth) => { let es; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    es = es.filter(e => !(e.name.startsWith('.') && e.isDirectory()) && !WS_IGN.has(e.name)).sort((a, b) => (a.isDirectory() ? 0 : 1) - (b.isDirectory() ? 0 : 1) || a.name.localeCompare(b.name)).slice(0, 30);
    for (const e of es) { if (lines.length >= 80) return; lines.push(pre + e.name + (e.isDirectory() ? '/' : '')); if (e.isDirectory() && depth < 2) walk(path.join(dir, e.name), pre + '  ', depth + 1); } };
  walk(p, '', 1);
  return p.toLowerCase() + '|' + require('crypto').createHash('sha1').update(lines.join('\n')).digest('hex').slice(0, 12);
}
// 每个会话独立的工作区：发送前写入全局 workspace-folder.json（不改动最近列表，避免刷屏）
function syncWsForSession(key, explicit) {
  try {
    const meta = loadMeta(); let p = explicit !== undefined ? (explicit || null) : ((meta[key] || {}).workspace || null);
    if (explicit !== undefined) { meta[key] = meta[key] || {}; if (p) meta[key].workspace = p; else delete meta[key].workspace; saveMeta(meta); }
    if (p && !fs.existsSync(p)) p = null;
    const d = readWs(); if ((d.path || null) === p) return;
    if (p) writeWs(p); else { const raw = fs.readFileSync(WSF, 'utf8'); const j = JSON.parse(raw); j.path = null; j.current = null; j.updatedAt = Date.now(); const tmp = WSF + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8'); fs.renameSync(tmp, WSF); }
  } catch (e) { console.error('syncWs', e.message); }
}
function pickFolder(initial) {
  return platform.pickDirectory(initial);
}

// ---------- 每日 token 用量 ----------
const usageCache = {};   // file -> { mtime, days: { 'YYYY-MM-DD': {in,out,cache,calls,models:{}} } }
const dayKey = ts => { const d = new Date(ts); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); };
function scanUsage(file) {
  let st; try { st = fs.statSync(file); } catch { return {}; }
  const c = usageCache[file]; if (c && c.mtime === st.mtimeMs) return c.days;
  const days = {};
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l.includes('"usage"')) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    const m = e.message; if (!m || m.role !== 'assistant' || !m.usage) continue;
    const u = m.usage, k = dayKey(e.timestamp || m.timestamp);
    const d = days[k] || (days[k] = { input: 0, output: 0, cache: 0, calls: 0, models: {} });
    d.input += u.input || 0; d.output += u.output || 0; d.cache += (u.cacheRead || 0) + (u.cacheWrite || 0); d.calls++;
    const mk = m.model || '?'; d.models[mk] = (d.models[mk] || 0) + (u.input || 0) + (u.output || 0);
  }
  usageCache[file] = { mtime: st.mtimeMs, days }; return days;
}
function getUsage(nDays) {
  let rawFiles = []; try { rawFiles = fs.readdirSync(SDIR); } catch {}
  const files = rawFiles.filter(f => /\.jsonl(\.deleted.*)?$/.test(f)).map(f => path.join(SDIR, f));
  const tot = {};
  for (const f of files) for (const [k, d] of Object.entries(scanUsage(f))) {
    const t = tot[k] || (tot[k] = { input: 0, output: 0, cache: 0, calls: 0, models: {} });
    t.input += d.input; t.output += d.output; t.cache += d.cache; t.calls += d.calls;
    for (const [m, n] of Object.entries(d.models)) t.models[m] = (t.models[m] || 0) + n;
  }
  const out = []; const now = new Date();
  for (let i = nDays - 1; i >= 0; i--) { const d = new Date(now); d.setDate(d.getDate() - i); const k = dayKey(d); out.push(Object.assign({ date: k }, tot[k] || { input: 0, output: 0, cache: 0, calls: 0, models: {} })); }
  return out;
}

// ---------- 模型列表（来自 openclaw.json 里配置的 provider） ----------
let modelCache = null;
async function getModels() {
  if (modelCache && Date.now() - modelCache.t < 300000) return modelCache.v;
  const c = await gw.call('config.get', {});
  const cfg = (c && (c.config || c.parsed)) || {};
  const provs = (cfg.models && cfg.models.providers) || {};
  const list = [];
  for (const [pid, p] of Object.entries(provs)) for (const m of p.models || []) list.push({ id: pid + '/' + m.id, name: m.name || m.id, vision: (m.input || []).includes('image'), ctx: m.contextWindow });
  const v = { models: list, default: cfg.agents && cfg.agents.defaults && cfg.agents.defaults.model && cfg.agents.defaults.model.primary };
  modelCache = { t: Date.now(), v }; return v;
}

// ---------- 自检 ----------
const SELFTEST_FILE = path.join(C.DATA_DIR, 'selftest_last.json');
let selftestFn = null;
function getSelftest() { if (!selftestFn) selftestFn = require('./selftest')({ gw, STATE, SDIR, LOGDIR, getCredit, getClawVersion: () => { clawVersion = null; return getClawVersion(); }, getClawUpdate, CLAW_EXE, PORT }); return selftestFn; }
async function runSelftest(deep) { const r = await getSelftest()(deep); fs.writeFileSync(SELFTEST_FILE, JSON.stringify(r, null, 2)); return r; }
// 启动 20 秒后：如果 Claw / OpenClaw 版本和上次自检时不同，自动跑一次（只读，不花 token）
setTimeout(async () => {
  return; // Genspark legacy backend removed
  try { let last = {}; try { last = JSON.parse(fs.readFileSync(SELFTEST_FILE, 'utf8')); } catch {}
    const h = await gw.connect(); clawVersion = null;
    const cur = { claw: getClawVersion(), openclaw: h.server && h.server.version };
    if (cur.claw !== last.claw || cur.openclaw !== last.openclaw) { const r = await runSelftest(false); r.versionChangedFrom = { claw: last.claw, openclaw: last.openclaw }; fs.writeFileSync(SELFTEST_FILE, JSON.stringify(r, null, 2)); console.log('selftest after version change', JSON.stringify(r.summary)); }
  } catch (e) { console.log('auto selftest skipped:', e.message); }
}, 20000);


// ===================== v1.1.0：子任务 / 记忆 / 日志 =====================
const STUDIO_DATA = C.DATA_DIR;
const liveRuns = new Map();   // sessionKey -> { runId, startedAt, tool }
let liveHooked = false;
function hookLive() {
  if (liveHooked) return; liveHooked = true;
  gw.on(f => {
    const p = f.payload || {}; if (!p.sessionKey) return;
    if (f.event === 'agent' && p.stream === 'lifecycle' && p.data) {
      if (p.data.phase === 'start') liveRuns.set(p.sessionKey, { runId: p.runId, startedAt: p.data.startedAt || Date.now(), tool: '' });
      if (p.data.phase === 'end' || p.data.phase === 'error') liveRuns.delete(p.sessionKey);
    }
    if (f.event === 'agent' && p.stream === 'tool' && p.data && liveRuns.has(p.sessionKey)) liveRuns.get(p.sessionKey).tool = p.data.name || '';
    if (f.event === 'chat' && (p.state === 'final' || p.state === 'aborted' || p.state === 'error')) liveRuns.delete(p.sessionKey);
  });
}
function tailMessages(file) {
  // 读最后 ~400KB，取第一条用户消息（任务）和最后一条助手回复（结果）
  let first = '', last = '', lastRole = '', stop = '', err = '';
  try {
    const st = fs.statSync(file), fd = fs.openSync(file, 'r');
    const headLen = Math.min(st.size, 200000), head = Buffer.alloc(headLen); fs.readSync(fd, head, 0, headLen, 0);
    const tailLen = Math.min(st.size, 400000), tail = Buffer.alloc(tailLen); fs.readSync(fd, tail, 0, tailLen, st.size - tailLen); fs.closeSync(fd);
    for (const l of head.toString('utf8').split('\n')) { if (!l.includes('"role":"user"')) continue; try { const e = JSON.parse(l); const c = e.message.content; first = (Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join(' ') : String(c || '')); break; } catch {} }
    for (const l of tail.toString('utf8').split('\n')) { if (!l.includes('"type":"message"')) continue; try { const e = JSON.parse(l); const m = e.message; if (!m) continue; lastRole = m.role;
      if (m.role === 'assistant') { const t = (Array.isArray(m.content) ? m.content.filter(x => x.type === 'text').map(x => x.text).join(' ') : String(m.content || '')); if (t) last = t; stop = m.stopReason || ''; err = m.errorMessage || ''; } } catch {} }
  } catch {}
  return { first, last, lastRole, stop, err };
}
function listSubagents(parent) {
  hookLive(); gw.connect().catch(() => {});
  const idx = loadIndex(), out = [];
  for (const [key, v] of Object.entries(idx)) {
    if (!key.includes(':subagent:')) continue;
    if (parent && v.spawnedBy !== parent) continue;
    const file = v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl');
    const t = tailMessages(file), live = liveRuns.get(key);
    let status = live ? 'running' : v.abortedLastRun ? 'aborted' : t.err || t.stop === 'error' ? 'error' : t.lastRole === 'assistant' && t.last ? 'done' : (Date.now() - (v.updatedAt || 0) < 120000 ? 'running' : 'unknown');
    out.push({ key, label: v.label || '', parent: v.spawnedBy || '', role: v.subagentRole || '', depth: v.spawnDepth || 1,
      updatedAt: v.updatedAt || 0, tokens: v.totalTokens || 0, model: v.model || '', status, tool: live ? live.tool : '', startedAt: live ? live.startedAt : null,
      task: (t.first.split('[Subagent Task]:').pop() || '').replace(/\s+/g, ' ').trim().slice(0, 300), result: t.last.replace(/\s+/g, ' ').slice(0, 400), error: t.err });
  }
  return out.sort((a, b) => (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1) || b.updatedAt - a.updatedAt);
}

// ---- 后台任务：扫描近 N 小时对话里的后台 exec ----
// 2026-12-12 修复（假"运行中"）：
//  1) 只认 exec 工具结果的结构化字段 details.status==='running' + sessionId/pid，不再对输出文本做正则（否则输出里"提到"这句话也会被登记）；
//  2) 结束信号补全：process poll/kill 结果、"Exec completed/failed (<id前8位>" 系统事件、"No session found"；
//  3) PID 复用防护：Windows 会复用 PID，仅 pidAlive 不够——再核对进程创建时间不晚于任务启动时间。
const bgCache = {};
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
let pidStartCache = { at: 0, map: {} };
function pidStartTimes(pids) {
  if (!pids.length) return {};
  if (Date.now() - pidStartCache.at < 15000 && pids.every(p => p in pidStartCache.map)) return pidStartCache.map;
  const map = platform.pidStartTimes(pids);
  pidStartCache = { at: Date.now(), map };
  return map;
}
function scanBg(file, key) {
  let st; try { st = fs.statSync(file); } catch { return []; }
  const c = bgCache[file]; if (c && c.mtime === st.mtimeMs) return c.items;
  const items = [], byId = {}, bySess = {};
  const textOf = m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') : String(m.content || '');
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!l.includes('toolCall') && !l.includes('toolResult') && !l.includes('Exec ')) continue;
    let e; try { e = JSON.parse(l); } catch { continue; } const m = e.message; if (!m) continue;
    if (m.role === 'assistant' && Array.isArray(m.content)) for (const x of m.content) if (x.type === 'toolCall') byId[x.id] = { name: x.name, args: x.arguments || {}, ts: e.timestamp };
    if (m.role === 'toolResult') {
      const call = byId[m.toolCallId]; const txt = textOf(m); const d = m.details || {};
      if (call && call.name === 'exec' && d.status === 'running' && d.sessionId && d.pid) {
        const it = { key, session: String(d.sessionId), pid: +d.pid, command: String(call.args.command || '').slice(0, 400), startedAt: +d.startedAt || Date.parse(call.ts) || 0, exited: null };
        items.push(it); bySess[it.session] = it;
      }
      if (call && call.name === 'process') { const it = bySess[call.args.sessionId];
        if (it) { const x = txt.match(/(?:Process exited with code|exited with code) (-?\d+)/); if (x) it.exited = +x[1];
          if (/No (?:active |running )?session found|Unknown session/i.test(txt)) it.exited = it.exited ?? 'gone';
          if (call.args.action === 'kill') it.exited = it.exited ?? 'killed'; } }
    }
    if (m.role === 'user' || m.role === 'system') {   // 网关注入的完成事件："Exec completed (good-she, code 0)"
      const t = textOf(m); const re = /Exec (?:completed|failed) \(([\w-]{1,16}), (?:code (-?\d+)|signal \w+)/g; let x;
      while ((x = re.exec(t))) for (const it of items) if (it.exited == null && it.session.startsWith(x[1])) it.exited = x[2] != null ? +x[2] : 'signal';
    }
  }
  bgCache[file] = { mtime: st.mtimeMs, items }; return items;
}
function listBg(hours) {
  const idx = loadIndex(), since = Date.now() - hours * 3600e3, out = [];
  for (const [key, v] of Object.entries(idx)) { if ((v.updatedAt || 0) < since) continue;
    for (const it of scanBg(v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl'), key)) if (it.startedAt >= since) out.push(Object.assign({}, it)); }
  const cand = out.filter(it => it.exited == null && pidAlive(it.pid));
  const starts = pidStartTimes([...new Set(cand.map(it => it.pid))]);
  for (const it of out) {
    if (it.exited != null || !cand.includes(it)) { it.running = false; continue; }
    const ct = starts[it.pid];
    it.running = ct === undefined ? true : (ct !== null && ct <= it.startedAt + 5000);   // 进程比任务"更年轻" = PID 已被复用
    if (!it.running && ct) it.pidReused = true;
  }
  return out.sort((a, b) => b.running - a.running || b.startedAt - a.startedAt);
}

// ---- 执行审批：订阅网关 exec.approval.* 事件 ----
const approvals = new Map();
let apprHooked = false;
function hookApprovals() {
  if (apprHooked) return; apprHooked = true;
  gw.on(f => {
    if (f.event === 'exec.approval.requested' && f.payload && f.payload.id) approvals.set(f.payload.id, f.payload);
    if (f.event === 'exec.approval.resolved' && f.payload) approvals.delete(f.payload.id);
  });
}
const listApprovals = () => { const now = Date.now(); for (const [k, a] of approvals) if (a.expiresAtMs && a.expiresAtMs < now - 5000) approvals.delete(k); return [...approvals.values()]; };

// ---- 记忆文件：只允许 workspace 下的 .md ----
function memFiles(W = WORKSPACE) {
  const out = [];
  const add = (group, rel) => { const p = path.join(W, rel); try { const st = fs.statSync(p); if (st.isFile()) out.push({ group, rel: rel.split(path.sep).join('/'), size: st.size, updatedAt: st.mtimeMs }); } catch {} };
  for (const f of ['MEMORY.md', 'USER.md', 'SOUL.md', 'IDENTITY.md', 'TOOLS.md', 'HEARTBEAT.md', 'AGENTS.md']) add(f === 'MEMORY.md' || f === 'USER.md' ? '长期记忆' : '核心设定', f);
  try { for (const f of fs.readdirSync(path.join(W, 'memory', 'topics')).filter(f => f.endsWith('.md')).sort()) add('主题记忆', path.join('memory', 'topics', f)); } catch {}
  try { for (const f of fs.readdirSync(path.join(W, 'memory')).filter(f => f.endsWith('.md')).sort().reverse()) add('每日笔记', path.join('memory', f)); } catch {}
  try { (function walk(d, rel) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = path.join(rel, e.name); if (e.isDirectory()) { if (e.name !== 'handoffs') walk(path.join(d, e.name), r); } else if (e.name.endsWith('.md')) add('任务档案', r); } })(path.join(W, 'tasks'), 'tasks'); } catch {}
  return out;
}
function memPath(rel) {
  const p = path.resolve(WORKSPACE, String(rel || ''));
  if (!p.toLowerCase().startsWith(path.resolve(WORKSPACE).toLowerCase() + path.sep) || !p.toLowerCase().endsWith('.md')) throw new Error('只允许编辑工作区内的 .md 文件');
  return p;
}

// ---- 日志 ----
const LOG_SECRETS = (() => { const s = []; try { const t = fs.readFileSync(path.join(STATE, 'openclaw.json'), 'utf8');
  for (const m of t.matchAll(/(?:apiKey|token)["']?\s*:\s*["']([^"']{16,})["']/g)) s.push(m[1]); } catch {} return s; })();
const redactLog = s => { for (const k of LOG_SECRETS) s = s.split(k).join('[REDACTED]');
  return s.replace(/gsk-[A-Za-z0-9_\-]{30,}|github_pat_[A-Za-z0-9_]{30,}|ghp_[A-Za-z0-9]{30,}|(?<![A-Za-z])sk-(proj-)?[A-Za-z0-9_\-]{32,}/g, '[REDACTED]'); };
function parseGwLine(l) {
  try { const j = JSON.parse(l); const m = j._meta || {};
    const parts = Object.keys(j).filter(k => /^\d+$/.test(k)).sort((a, b) => a - b).map(k => typeof j[k] === 'string' ? j[k] : JSON.stringify(j[k]));
    let src = m.name || ''; let msg = parts.join(' ');
    try { const p0 = JSON.parse(parts[0]); if (p0 && p0.subsystem) { src = p0.subsystem; msg = parts.slice(1).join(' '); } else if (p0 && p0.module) { src = p0.module; msg = parts.slice(1).join(' '); } } catch {}
    let lvl = (m.logLevelName || 'INFO').toUpperCase();
    const pm = msg.match(/^\s*\[(warn|warning|error|err|fatal|debug)\]\s*/i);   // 消息内自带的级别前缀
    if (pm) { const x = pm[1].toLowerCase(); lvl = x.startsWith('warn') ? 'WARN' : x.startsWith('err') ? 'ERROR' : x.toUpperCase(); }
    msg = msg.replace(/^\[\d{4}-\d\d-\d\dT[\d:.]+Z\]\s*/, '');   // 去掉重复的 UTC 时间戳
    return { t: j.time || m.date || '', lvl, src, msg: redactLog(msg) };
  } catch { return { t: '', lvl: 'INFO', src: '', msg: redactLog(l) }; }
}
function tailFile(p, n) { try { const st = fs.statSync(p), len = Math.min(st.size, 300000), b = Buffer.alloc(len), fd = fs.openSync(p, 'r'); fs.readSync(fd, b, 0, len, st.size - len); fs.closeSync(fd);
  return b.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-n).map(l => { const m = l.match(/^\[?(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d)\]?\s*(.*)$/); const msg = m ? m[2] : l; return { t: m ? m[1] : '', lvl: /error|fail|exception/i.test(msg) ? 'ERROR' : /warn/i.test(msg) ? 'WARN' : 'INFO', src: '', msg: redactLog(msg) }; }); } catch { return []; } }


// ---------- 翻译单条回复（Gemini Flash-Lite，经 Genspark 代理；结果缓存在内存 + 磁盘） ----------
const TR_FILE = path.join(__dirname, 'translate_cache.json');
let trCache = null;
function trLoad() { if (!trCache) { try { trCache = new Map(Object.entries(JSON.parse(fs.readFileSync(TR_FILE, 'utf8')))); } catch { trCache = new Map(); } } return trCache; }
let trSaveT = null;
function trSave() { clearTimeout(trSaveT); trSaveT = setTimeout(() => { try { const m = trLoad(); while (m.size > 500) m.delete(m.keys().next().value); fs.writeFileSync(TR_FILE + '.tmp', JSON.stringify(Object.fromEntries(m))); fs.renameSync(TR_FILE + '.tmp', TR_FILE); } catch (e) { console.log('translate cache save failed:', e.message); } }, 1000); }
function trProvider() { throw new Error('已移除 Genspark 翻译代理，请使用 DeepSeek 翻译'); }
// server.js 启动后才从 openclaw.json 注入 HTTPS_PROXY，fetch 默认不走代理（直连会 403）→ 首次翻译前打开全局代理
let trProxyOn = false;
function trProxy() { if (trProxyOn) return; trProxyOn = true; try { if ((process.env.HTTPS_PROXY || process.env.https_proxy) && typeof http.setGlobalProxyFromEnv === 'function') http.setGlobalProxyFromEnv(); } catch (e) { console.log('proxy setup failed:', e.message); } }
const TR_MODEL = 'gemini-3.1-flash-lite-preview';
async function translateText(text, to) {
  trProxy();
  const key = require('crypto').createHash('sha256').update(to + '\0' + text).digest('hex');
  const m = trLoad(); if (m.has(key)) { const v = m.get(key); m.delete(key); m.set(key, v); return { text: v, cached: true }; }
  const p = trProvider();
  const lang = to === 'zh' ? '简体中文' : 'English';
  const prompt = 'Translate the following Markdown message into ' + lang + '.\nRules: output ONLY the translation; keep Markdown structure exactly (headings, lists, tables, bold); do NOT translate or change anything inside code blocks or inline code, file paths, URLs, commands, numbers, or proper names of tools/products; keep emoji.\n\n<<<MESSAGE\n' + text + '\nMESSAGE>>>';
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 90000);
  try {
    const r = await fetch(p.baseUrl.replace(/\/$/, '') + '/models/' + TR_MODEL + ':generateContent', { method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': p.apiKey },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.1 } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('翻译服务返回 ' + r.status + (j.detail ? '：' + String(j.detail).slice(0, 120) : ''));
    let out = ((j.candidates || [])[0] || {}).content; out = out && (out.parts || []).map(x => x.text || '').join('').trim();
    if (!out) throw new Error('翻译结果为空');
    out = out.replace(/^<<<MESSAGE\n?/, '').replace(/\n?MESSAGE>>>$/, '').trim();
    m.set(key, out); trSave(); return { text: out, cached: false, usage: j.usageMetadata || null };
  } finally { clearTimeout(tm); }
}

// ---------- HTTP ----------
function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req) { return new Promise((r, j) => { const ch = []; req.on('data', d => ch.push(d)); req.on('end', () => r(Buffer.concat(ch).toString('utf8'))); req.on('error', j); }); }
const safeName = n => String(n || 'file').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(-120);

// ---- 前端版本号：index.html + secretscan.js 的内容哈希（mtime 变了才重算）----
const FRONT_FILES = ['index.html', 'secretscan.js', 'rulecheck.js', 'stardive-pcm-worklet.js'];
let frontBuild = { key: '', hash: '' };
function frontHash() {
  const key = FRONT_FILES.map(f => { try { return fs.statSync(path.join(__dirname, f)).mtimeMs; } catch { return 0; } }).join('|');
  if (key !== frontBuild.key) { const h = require('crypto').createHash('sha256'); for (const f of FRONT_FILES) { try { h.update(fs.readFileSync(path.join(__dirname, f))); } catch {} } frontBuild = { key, hash: h.digest('hex').slice(0, 12) }; }
  return frontBuild.hash;
}
const WECHAT_EXPORT_DIR = '/opt/claw-runtime/workspace/exports/WeChat_Articles_Export_2026-12-19';
function serveWechatExport(u, res) {
  const root = path.resolve(WECHAT_EXPORT_DIR);
  let rel = '';
  try { rel = decodeURIComponent(u.pathname.replace(/^\/wechat-export\/?/, '')); } catch { return send(res, 400, { error: 'bad path' }); }
  if (!rel) rel = 'web/index.html';
  if (rel === 'web' || rel === 'web/') rel = 'web/index.html';
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) return send(res, 403, { error: 'forbidden' });
  let st; try { st = fs.statSync(abs); } catch { return send(res, 404, { error: 'not found' }); }
  if (!st.isFile()) return send(res, 404, { error: 'not found' });
  const ext = abs.split('.').pop().toLowerCase();
  const types = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'application/javascript; charset=utf-8', json: 'application/json; charset=utf-8', jsonl: 'application/x-ndjson; charset=utf-8', md: 'text/plain; charset=utf-8', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
  res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': (ext === 'html' || ext === 'jsonl') ? 'no-store' : 'private, max-age=3600' });
  fs.createReadStream(abs).pipe(res);
}
const connectionSnapshot = require('./connection-status').create((...args) => newBackend.call(...args));
const routes = {
  'POST /api/translate': async (u, res, req) => {
    const { text, to } = JSON.parse(await readBody(req) || '{}');
    if (!text || typeof text !== 'string') return send(res, 400, { error: '没有要翻译的内容' });
    if (text.length > 60000) return send(res, 400, { error: '消息太长（超过 6 万字符），暂不支持翻译' });
    if (!['zh', 'en'].includes(to)) return send(res, 400, { error: '目标语言只能是 zh 或 en' });
    send(res, 200, await translateTextDS(text, to));
  },
  'GET /api/ping': (u, res) => { res.setHeader('Access-Control-Allow-Origin', '*'); send(res, 200, { ok: true, build: frontHash(), pid: process.pid, node: process.version, electron: !!process.versions.electron, up: process.uptime() }); },
  'GET /wxopen': (u, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end('<!doctype html><html><head><meta charset="utf-8"><title>打开微信</title><style>body{font-family:system-ui,sans-serif;padding:24px}a{display:inline-block;padding:12px 22px;background:#07c160;color:#fff;border-radius:10px;text-decoration:none;font-weight:600}</style></head><body><h2>打开微信</h2><p><a id="open" href="weixin://">点击打开微信</a></p><script>setTimeout(function(){location.href="weixin://";},400);</script></body></html>'); },
  'GET /cua-flow/file': (u, res) => {
    const n = u.searchParams.get('name') || '';
    const allowed = ['cua-flow-server.mjs', 'cua-flow.mjs', 'start-cua-flow.ps1', 'install-cua-flow.ps1'];
    if (!allowed.includes(n)) return send(res, 404, { error: 'not found' });
    try {
      const body = fs.readFileSync(path.join('/opt/claw-runtime/workspace/cua-flow-prototype', n));
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
      res.end(body);
    } catch { res.writeHead(404); res.end('not found'); }
  },
  'GET /chrome-monitor/file': (u, res) => {
    const n = u.searchParams.get('name') || '';
    const allowed = ['chrome-watch.ps1', 'install-chrome-watch.ps1', 'chrome-stats-server.mjs', 'install-chrome-guard.ps1', 'chrome-guard-extension.zip'];
    if (!allowed.includes(n)) return send(res, 404, { error: 'not found' });
    try {
      const body = fs.readFileSync(path.join('/opt/claw-runtime/workspace/chrome-monitor', n));
      const ctype = n.endsWith('.zip') ? 'application/zip' : 'text/plain; charset=utf-8';
      res.writeHead(200, { 'Content-Type': ctype, 'Cache-Control': 'no-store', 'Content-Length': body.length });
      res.end(body);
    } catch { res.writeHead(404); res.end('not found'); }
  },
  'GET /': async (u, res) => {
    const newUp = await portOpen(newBackend.versions().port || 28816);
    const saved = readStudioPrefs().backend;
    const boot = { newUp, dshAvailable: dshBackend.available(), savedBackend: (saved === 'new' || saved === 'dsh') ? saved : 'new' };
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace('<head>', '<head><meta name="cs-build" content="' + frontHash() + '"><script>window.__CS_BOOT__=' + JSON.stringify(boot) + ';</script>');
    send(res, 200, html, 'text/html; charset=utf-8');
  },
  'POST /api/prefs': async (u, res, req) => {
    const body = JSON.parse(await readBody(req) || '{}');
    const p = {};
    if (['new', 'dsh'].includes(body.backend)) p.backend = body.backend;
    send(res, 200, { ok: true, prefs: writeStudioPrefs(p) });
  },
  'GET /api/sessions': (u, res) => send(res, 200, listSessions()),
  'GET /api/txcache': (u, res) => send(res, 200, Object.assign({ size: TX_CACHE.size, max: TX_MAX }, txStats)),
  'GET /api/transcript': (u, res) => {
    const v = loadIndex()[u.searchParams.get('key')];
    send(res, 200, v ? readTranscript(v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl')) : []);
  },
  // 任意本地文件：inline 预览或下载（只监听 127.0.0.1，本机使用）
  'GET /api/raw': (u, res) => {
    const p = u.searchParams.get('path') || '', dl = u.searchParams.get('dl') === '1';
    let st; try { st = fs.statSync(p); } catch { return send(res, 404, { error: '文件不存在或已被移动：' + p }); }
    if (!st.isFile()) return send(res, 400, { error: '不是文件' });
    const ext = (p.split('.').pop() || '').toLowerCase();
    const TYPES = { pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', csv: 'text/plain; charset=utf-8', log: 'text/plain; charset=utf-8', json: 'application/json; charset=utf-8', ipynb: 'application/json; charset=utf-8', py: 'text/plain; charset=utf-8', js: 'text/plain; charset=utf-8', html: 'text/plain; charset=utf-8', zip: 'application/zip', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar', gz: 'application/gzip', tar: 'application/x-tar', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav' };
    const name = platform.baseName(p);
    res.writeHead(200, { 'Content-Type': dl ? 'application/octet-stream' : (TYPES[ext] || 'application/octet-stream'), 'Content-Length': st.size,
      'Content-Disposition': (dl ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encodeURIComponent(name), 'Cache-Control': 'no-store' });
    fs.createReadStream(p).pipe(res);
  },
  'POST /api/open': async (u, res, req) => {
    const { path: p, reveal } = JSON.parse(await readBody(req));
    if (!p || !fs.existsSync(p)) return send(res, 404, { error: '文件不存在或已被移动' });
    platform.openPath(p, !!reveal);
    send(res, 200, { ok: true });
  },
  'GET /api/file': (u, res) => {
    const p = u.searchParams.get('path') || '';
    if (!IMG_EXT.test(p)) return send(res, 403, { error: '只允许图片' });
    const stream=fs.createReadStream(p);
    res.once('close',()=>stream.destroy());
    stream.once('error',()=>{if(!res.headersSent)send(res,404,{error:'not found'});else res.destroy();});
    stream.once('open',()=>{
      if(res.destroyed)return stream.destroy();
      res.writeHead(200,{'Content-Type':MIME[p.split('.').pop().toLowerCase()]||'application/octet-stream','Cache-Control':'private, max-age=3600'});
      stream.pipe(res);
    });
  },
  'GET /api/info': async (u, res) => {
    let oc = null; try { const h = await gw.connect(); oc = h.server && h.server.version; } catch {}
    let upd = null; try { upd = JSON.parse(fs.readFileSync(path.join(STATE, 'update-check.json'), 'utf8')); } catch {}
    send(res, 200, { claw: '独立模式', openclaw: oc, update: upd, backend: 'new' });
  },
  'GET /api/models': async (u, res) => send(res, 200, await getModels()),
  'GET /api/skills': async (u, res) => {
    const s = await gw.call('skills.status', {});
    send(res, 200, (s.skills || []).filter(k => k.eligible && !k.disabled).map(k => ({ name: k.name, description: k.description })));
  },
  'GET /api/cron': async (u, res) => send(res, 200, await gw.call('cron.list', { includeDisabled: true })),
  'GET /api/events': (u, res, req) => {
    const key = u.searchParams.get('key');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': ok\n\n');
    hookApprovals(); gw.connect().catch(e => res.write('event: gwerror\ndata: ' + JSON.stringify(e.message) + '\n\n'));
    const off = gw.on(f => {
      const pl = f.payload || {};
      if (f.event === 'exec.approval.requested' || f.event === 'exec.approval.resolved') { res.write('data: ' + JSON.stringify({ event: f.event, payload: pl }) + '\n\n'); return; }
      if ((f.event === 'chat' || f.event === 'agent') && (!key || pl.sessionKey === key))
        res.write('data: ' + JSON.stringify({ event: f.event, payload: pl }) + '\n\n');
    });
    const ka = setInterval(() => res.write(': ka\n\n'), 15000);
    req.on('close', () => { off(); clearInterval(ka); });
  },
  'POST /api/meta': async (u, res, req) => {
    const { key, name, pinned } = JSON.parse(await readBody(req));
    const meta = loadMeta(); meta[key] = meta[key] || {};
    if (name !== undefined) meta[key].name = String(name).slice(0, 200);
    if (pinned !== undefined) meta[key].pinned = !!pinned;
    saveMeta(meta); send(res, 200, { ok: true });
  },
  'POST /api/model': async (u, res, req) => {
    const { key, model } = JSON.parse(await readBody(req));
    const r = await gw.call('sessions.patch', { key, model: model || null });
    send(res, 200, { ok: true, model: r.entry && r.entry.model });
  },
  'POST /api/upload': (u, res, req) => {
    const scope = u.searchParams.get('scope') || 'chat';
    const rootDir = scope === 'team' ? path.join(C.RUNTIME_DIR, 'state', 'claw-studio', 'uploads') : UPLOADS;
    streamUpload(req, res, {
      rootDir,
      name: u.searchParams.get('name') || 'file',
      mime: u.searchParams.get('mime') || req.headers['content-type'] || 'application/octet-stream',
      safeName,
      send,
    });
  },
  'POST /api/send': async (u, res, req) => {
    const body = JSON.parse(await readBody(req)); let { key, message, files, uploadedFiles, model } = body;
    files = Array.isArray(files) ? files.slice(0, 20) : [];
    uploadedFiles = Array.isArray(uploadedFiles) ? uploadedFiles.slice(0, 20) : [];
    if ((!message || !message.trim()) && !files.length && !uploadedFiles.length) return send(res, 400, { error: '消息为空' });
    if (!key) key = 'agent:main:chat-' + Date.now();
    if (model) { try { await gw.call('sessions.patch', { key, model }); } catch {} }
    syncWsForSession(key, body.workspace);
    try { const meta = loadMeta(); meta[key] = meta[key] || {}; meta[key].wsSig = wsSig(readWs().path || null); saveMeta(meta); } catch {}
    // 所有附件都存到 uploads，路径附在消息末尾（与 Claw 原界面一致）；图片额外作为多模态附件发送
    fs.mkdirSync(UPLOADS, { recursive: true });
    const saved = [], attachments = [];
    for (const ref of uploadedFiles) {
      if (saved.length >= 20) break;
      const resolved = resolveUploadedRef(ref, UPLOADS);
      if (!resolved) return send(res, 400, { error: '附件引用无效或文件已不存在：' + String((ref && ref.name) || 'file') });
      saved.push(resolved.path);
      if (/^image\//i.test(resolved.mime || '') && resolved.size <= 5e6) {
        attachments.push({ type: 'image', mimeType: resolved.mime, fileName: resolved.name, content: fs.readFileSync(resolved.path).toString('base64') });
      }
    }
    for (const f of files) {
      if (saved.length >= 20) break;
      const buf = Buffer.from(f.b64, 'base64');
      const p = path.join(UPLOADS, Date.now() + '-' + Math.random().toString(36).slice(2, 6) + '-' + safeName(f.name));
      fs.writeFileSync(p, buf); saved.push(p);
      if (/^image\//.test(f.mime || '') && buf.length <= 5e6) attachments.push({ type: 'image', mimeType: f.mime, fileName: f.name, content: f.b64 });
    }
    let text = (message || '').trim();
    if (saved.length) text += (text ? '\n\n' : '') + '[Attached files]\n' + saved.join('\n');
    const p = { sessionKey: key, message: text, idempotencyKey: 'sm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) };
    if (attachments.length) p.attachments = attachments;
    const r = await gw.call('chat.send', p, 120000);
    send(res, 200, { ok: true, key, runId: r.runId, saved });
  },
  'POST /api/claw-update': async (u, res) => {
    const up = getClawUpdate();
    if (!up.available) return send(res, 400, { error: '当前已是最新版本' });
    if (!up.ready) { try { const d = startDownload(up.latest); return send(res, 202, { downloading: true, got: d.got, size: d.size }); } catch (e) { return send(res, 500, { error: e.message }); } }
    // 校验安装包完整性（与 Claw 自带更新器同样的 sha512）
    const got = await sha512b64(up.installer);
    if (up.sha512Prefix && !got.startsWith(up.sha512Prefix.replace(/\.+$/, ''))) return send(res, 500, { error: '安装包校验失败（sha512 不匹配），已取消。' });
    if (up.sha512 && got !== up.sha512) return send(res, 500, { error: '安装包校验失败（sha512 不匹配），已取消。请在 Claw 里重新检查更新。' });
    send(res, 200, { ok: true, version: up.latest });
    // 与 Claw 内置更新相同的参数：安装后自动重新启动 Claw
    setTimeout(() => {
      require('child_process').spawn(up.installer, ['--updated', '--force-run'], { detached: true, stdio: 'ignore' }).unref();
    }, 500);
  },
  'GET /api/claw-update/status': (u, res) => send(res, 200, getClawUpdate()),
  // ---- 官方 OpenClaw（独立运行时）新版本：检查 / 升级 / 重启 Claw Studio ----
  'GET /api/oc-update': async (u, res) => { try { send(res, 200, await ocUpd.check(u.searchParams.get('force') === '1')); } catch (e) { send(res, 500, { error: e.message }); } },
  'POST /api/oc-update': async (u, res) => { try { const c = await ocUpd.check(true); if (!c.available) return send(res, 400, { error: '已经是最新版 ' + c.current }); send(res, 200, ocUpd.start(c.latest)); } catch (e) { send(res, 409, { error: e.message }); } },
  'POST /api/relaunch': (u, res) => { send(res, 200, { ok: true }); setTimeout(() => dshBackend.shutdown().finally(() => process.exit(0)), 250); },   // supervise.js 2 秒内拉起新进程（会重新加载新版连接器）
  'GET /api/workspace': (u, res) => {
    const d = readWs(); const sk = u.searchParams.get('key');
    if (sk !== null) { const m = loadMeta()[sk] || {}; d.path = m.workspace || null; }   // 按会话：没有 key 记录 = 未设置
    send(res, 200, { path: d.path, exists: d.path ? fs.existsSync(d.path) : null, recent: (d.recentFolders || []).map(r => ({ path: r.path, lastUsed: r.lastUsed, exists: fs.existsSync(r.path) })) });
  },
  'POST /api/workspace': async (u, res, req) => {
    let { path: p, pick, key: sk } = JSON.parse(await readBody(req) || '{}');
    if (pick) { p = await pickFolder(readWs().path); if (!p) return send(res, 200, { cancelled: true }); }
    if (p) { p = path.resolve(p); if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return send(res, 400, { error: '文件夹不存在：' + p }); }
    const d = writeWs(p || null);
    if (sk) { const meta = loadMeta(); meta[sk] = meta[sk] || {}; if (p) meta[sk].workspace = p; else delete meta[sk].workspace; saveMeta(meta); }
    send(res, 200, { ok: true, path: d.path });
  },
  'GET /api/ctxcost': (u, res) => send(res, 200, ctxCost(u.searchParams.get('key')) || { report: null }),
  // 缓存命中率 + 输出速度 + 下一轮缓存会不会失效（纯本地读 jsonl）
  'GET /api/perf': (u, res) => {
    const key = u.searchParams.get('key'), v = key && loadIndex()[key];
    const ttl = perf.calibrateTtl(SDIR);
    if (!v) return send(res, 200, { ttl, session: null });
    const turns = perf.turnsOf(v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl'));
    const m = loadMeta()[key] || {};
    // 下一轮前缀会变的原因
    const reasons = [];
    for (const f of perf.prefixChanges(v.systemPromptReport)) reasons.push({ kind: 'file', text: f.name + ' 在上次回复后被修改', at: f.at });
    const sessWs = m.workspace && fs.existsSync(m.workspace) ? m.workspace : null;
    if (m.wsSig) { const now = wsSig(sessWs); if (now !== m.wsSig) reasons.push({ kind: 'ws', text: (now.split('|')[0] !== m.wsSig.split('|')[0]) ? '工作区已更换' : '工作区前两层文件有增删（目录树在系统提示里）' }); }
    const last = turns[turns.length - 1] || null;
    send(res, 200, { ttl, session: perf.summarize(turns), last, reasons,
      recent: turns.slice(-40).map(t => ({ at: t.at, hit: +t.hit.toFixed(3), cold: t.cold, in: t.input, cr: t.cacheRead, out: t.output, dur: t.dur, model: t.model, gap: t.gapMin == null ? null : +t.gapMin.toFixed(2) })) });
  },
  // 近 N 天各模型：命中率 / 输出速度（缓存 60 秒）
  'GET /api/perf/models': (u, res) => {
    const days = Math.min(90, +(u.searchParams.get('days') || 7)), since = Date.now() - days * 864e5;
    const ck = 'pm' + days; if (perfModelCache[ck] && Date.now() - perfModelCache[ck].t < 60e3) return send(res, 200, perfModelCache[ck].v);
    const by = {};
    let sdirFiles = []; try { sdirFiles = fs.readdirSync(SDIR); } catch {}
    for (const f of sdirFiles.filter(f => f.endsWith('.jsonl'))) { const fp = path.join(SDIR, f); try { if (fs.statSync(fp).mtimeMs < since) continue; } catch { continue; }
      for (const t of perf.turnsOf(fp, since)) (by[t.model || '?'] = by[t.model || '?'] || []).push(t); }
    const v = { days, models: Object.entries(by).map(([model, ts]) => Object.assign({ model }, perf.summarize(ts))).sort((a, b) => b.calls - a.calls) };
    perfModelCache[ck] = { t: Date.now(), v }; send(res, 200, v);
  },
  'GET /api/backends': async (u, res) => { send(res, 200, { new: await newBackend.status(), dsh: dshBackend.status() }); },
  'GET /api/usage': (u, res) => send(res, 200, getUsage(Math.min(90, +u.searchParams.get('days') || 30))),
  'GET /api/selftest': async (u, res) => {
    if (u.searchParams.get('last')) { try { return send(res, 200, JSON.parse(fs.readFileSync(SELFTEST_FILE, 'utf8'))); } catch { return send(res, 200, null); } }
    send(res, 200, await runSelftest(u.searchParams.get('deep') === '1'));
  },
  'POST /api/openurl': async (u, res, req) => {
    const { url } = JSON.parse(await readBody(req));
    if (!/^https?:\/\//i.test(url || '')) return send(res, 400, { error: '只能打开 http/https 链接' });
    platform.openUrl(url);
    send(res, 200, { ok: true });
  },
  // 全文搜索：所有会话的所有用户/Claw 消息（不区分大小写），返回每个会话的命中数和前几条片段
  'GET /api/search': (u, res) => {
    const q = (u.searchParams.get('q') || '').trim().toLowerCase();
    if (q.length < 2) return send(res, 200, []);
    const idx = loadIndex(), out = [];
    for (const [key, v] of Object.entries(idx)) {
      const file = v.sessionFile || path.join(SDIR, v.sessionId + '.jsonl');
      let txt; try { txt = fs.readFileSync(file, 'utf8'); } catch { continue; }
      if (!txt.toLowerCase().includes(q)) continue;
      let hits = 0; const snips = [];
      for (const m of readTranscript(file)) {
        const low = m.text.toLowerCase(); let i = low.indexOf(q);
        while (i >= 0) { hits++; if (snips.length < 3) snips.push({ role: m.role, ts: m.ts, text: m.text.slice(Math.max(0, i - 40), i + q.length + 60) }); i = low.indexOf(q, i + q.length); }
      }
      if (hits) out.push({ key, hits, snips });
    }
    out.sort((a, b) => b.hits - a.hits);
    send(res, 200, out);
  },
  'GET /api/bg': (u, res) => { hookLive(); const runs = [...liveRuns.entries()].map(([key, r]) => ({ key, startedAt: r.startedAt, tool: r.tool })); send(res, 200, { runs, procs: listBg(Math.min(168, +u.searchParams.get('hours') || 24)) }); },
  'POST /api/bg/kill': async (u, res, req) => {
    const { pid, key, session } = JSON.parse(await readBody(req));
    const it = listBg(168).find(x => x.pid === +pid && x.key === key && x.session === session);
    if (!it) return send(res, 404, { error: '没有找到这个后台任务（只能结束 Claw 启动的后台命令）' });
    if (!it.running) return send(res, 400, { error: '它已经结束了' });
    platform.killTree(it.pid, (err, detail) => send(res, err ? 500 : 200, err ? { error: (detail || err.message).toString().trim() } : { ok: true }));
  },
  'GET /api/approvals': (u, res) => { hookApprovals(); gw.connect().catch(() => {}); send(res, 200, listApprovals()); },
  'POST /api/approvals/resolve': async (u, res, req) => {
    const { id, decision } = JSON.parse(await readBody(req));
    if (!['allow-once', 'allow-always', 'deny'].includes(decision)) return send(res, 400, { error: '无效的决定' });
    await gw.call('exec.approval.resolve', { id, decision }); approvals.delete(id); send(res, 200, { ok: true });
  },
  'GET /api/subagents': (u, res) => send(res, 200, listSubagents(u.searchParams.get('parent') || '')),
  'POST /api/subagents/abort': async (u, res, req) => {
    const { key } = JSON.parse(await readBody(req));
    if (!String(key || '').includes(':subagent:')) return send(res, 400, { error: '只能停止子任务' });
    await gw.call('chat.abort', { sessionKey: key }); liveRuns.delete(key); send(res, 200, { ok: true });
  },
  'GET /api/memory/health': (u, res) => { let rep = null; try { const v = Object.values(loadIndex()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]; const r = v && v.systemPromptReport; if (r) rep = { files: (r.injectedWorkspaceFiles || []).filter(f => !f.missing).map(f => ({ name: f.name, chars: f.injectedChars || 0 })) }; } catch {} send(res, 200, memHealth(WORKSPACE, rep)); },
  'GET /api/memory/list': (u, res) => send(res, 200, { workspace: WORKSPACE, files: memFiles() }),
  'GET /api/memory/file': (u, res) => { const p = memPath(u.searchParams.get('rel')); const st = fs.statSync(p); send(res, 200, { rel: u.searchParams.get('rel'), content: fs.readFileSync(p, 'utf8'), updatedAt: st.mtimeMs, path: p }); },
  'POST /api/memory/file': async (u, res, req) => {
    const { rel, content, baseUpdatedAt } = JSON.parse(await readBody(req));
    const p = memPath(rel); const st = fs.statSync(p);
    if (baseUpdatedAt && Math.abs(st.mtimeMs - baseUpdatedAt) > 1) return send(res, 409, { error: '这个文件在你打开之后被修改过（可能是 Claw 刚写入），请重新加载后再改' });
    const bdir = path.join(STUDIO_DATA, 'memory-backups'); fs.mkdirSync(bdir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(p, path.join(bdir, String(rel).replace(/[\\/]/g, '__') + '.' + stamp + '.bak'));
    fs.writeFileSync(p, content, 'utf8');
    send(res, 200, { ok: true, updatedAt: fs.statSync(p).mtimeMs });
  },
  'GET /api/memory/search': (u, res) => {
    const q = (u.searchParams.get('q') || '').trim().toLowerCase(); if (q.length < 2) return send(res, 200, []);
    const out = [];
    for (const f of memFiles()) { let lines; try { lines = fs.readFileSync(path.join(WORKSPACE, f.rel), 'utf8').split(/\r?\n/); } catch { continue; }
      const hits = []; lines.forEach((l, i) => { if (l.toLowerCase().includes(q) && hits.length < 5) hits.push({ line: i + 1, text: l.trim().slice(0, 200) }); });
      if (hits.length) out.push({ rel: f.rel, group: f.group, hits }); }
    send(res, 200, out);
  },
  'GET /api/logs': async (u, res) => {
    const src = u.searchParams.get('src') || 'gateway';
    if (src === 'gateway') {
      const p = { limit: 400, maxBytes: 400000 }; const c = u.searchParams.get('cursor'); if (c) p.cursor = +c;
      const r = await gw.call('logs.tail', p, 20000);
      return send(res, 200, { src, file: r.file, cursor: r.cursor, lines: (r.lines || []).map(parseGwLine) });
    }
    const f = { launch: 'launch.log', server: 'server.err.log', serverout: 'server.out.log' }[src];
    if (!f) return send(res, 400, { error: 'unknown source' });
    send(res, 200, { src, file: path.join(STUDIO_DATA, f), cursor: null, lines: tailFile(path.join(STUDIO_DATA, f), 500) });
  },
  'GET /api/cron/runs': async (u, res) => {
    const r = await gw.call('cron.runs', { id: u.searchParams.get('id'), limit: 20 });
    send(res, 200, (r.entries || []).map(e => ({ ts: e.ts, runAtMs: e.runAtMs, status: e.status, error: e.error || '', summary: e.summary || '', durationMs: e.durationMs, model: e.model || '', sessionKey: e.sessionKey || '' })));
  },
  'POST /api/abort': async (u, res, req) => {
    const { key, runId } = JSON.parse(await readBody(req));
    await gw.call('chat.abort', runId ? { sessionKey: key, runId } : { sessionKey: key });
    send(res, 200, { ok: true });
  },
  'POST /api/cron': async (u, res, req) => {
    const { action, id, job, patch } = JSON.parse(await readBody(req));
    let r;
    if (action === 'add') r = await gw.call('cron.add', job);
    else if (action === 'update') r = await gw.call('cron.update', { id, patch });
    else if (action === 'remove') r = await gw.call('cron.remove', { id });
    else if (action === 'run') r = await gw.call('cron.run', { id, mode: 'force' });
    else return send(res, 400, { error: 'bad action' });
    send(res, 200, { ok: true, result: r });
  }
};

// Genspark legacy desktop env injection removed

// ===== 2026-12-12 parity helpers for the "new" backend =====
const NEW_RT = platform.runtimeDir();
function NEW_WS() { try { const c = JSON.parse(fs.readFileSync(path.join(NEW_RT, 'state', 'openclaw.json'), 'utf8')); return (c.agents && c.agents.defaults && c.agents.defaults.workspace) || path.join(NEW_RT, 'workspace'); } catch { return path.join(NEW_RT, 'workspace'); } }
function newMemPath(rel) { const W = NEW_WS(), p = path.resolve(W, String(rel || ''));
  if (!p.toLowerCase().startsWith(path.resolve(W).toLowerCase() + path.sep) || !p.toLowerCase().endsWith('.md')) throw new Error('只允许编辑工作区内的 .md 文件'); return p; }
async function newHistory(key, limit = 500) { try { return (await newBackend.call('chat.history', { sessionKey: key, limit }, 60000)).messages || []; } catch { return []; } }
async function newTurns(key, sinceMs) {
  const out = []; let prev = null, sinceUser = true;
  for (const m of await newHistory(key)) {
    if (m.role === 'user') { sinceUser = true; continue; }
    if (m.role !== 'assistant' || !m.usage) continue;
    const end = typeof m.timestamp === 'number' ? m.timestamp : Date.parse(m.timestamp) || 0;
    const uu = m.usage, inp = uu.input || 0, cr = uu.cacheRead || 0, cw = uu.cacheWrite || 0, ctx = inp + cr + cw;
    if (sinceMs && end < sinceMs) { prev = { end, ctx, model: m.model }; continue; }
    const t = { at: end, start: end, model: m.model || '', input: inp, cacheRead: cr, cacheWrite: cw, output: uu.output || 0, dur: 0,
      hit: ctx ? cr / ctx : 0, gapMin: prev ? (end - prev.end) / 60e3 : null, firstOfRun: sinceUser, modelChanged: !!(prev && prev.model && m.model && prev.model !== m.model) };
    t.cold = !!(prev && prev.ctx > 5000 && cr < 0.3 * prev.ctx); out.push(t); prev = { end, ctx, model: m.model }; sinceUser = false;
  }
  return out;
}
// Coalesce concurrent read-only panels; never reuse a cached process list for Stop.
const pendingReads=new Map();
function shareRead(key,read){
  if(!pendingReads.has(key))pendingReads.set(key,Promise.resolve().then(read).finally(()=>pendingReads.delete(key)));
  return pendingReads.get(key);
}
async function newBg(hours) {
  const since = Date.now() - hours * 3600e3, out = [];
  const l = await newBackend.call('sessions.list', { limit: 500, archived: 'all', activeMinutes: Math.ceil(hours * 60) }, 60000).catch(() => ({ sessions: [] }));
  const textOf = m => Array.isArray(m.content) ? m.content.filter(c => c.type === 'text').map(c => c.text).join('\n') : String(m.content || '');
  for (const s of (l.sessions || []).slice(0, 40)) {
    const byId = {}, bySess = {}, items = [];
    for (const m of await newHistory(s.key)) {
      if (m.role === 'assistant' && Array.isArray(m.content)) for (const x of m.content) if (x.type === 'toolCall' || x.type === 'tool_use') byId[x.id] = { name: x.name, args: x.arguments || x.input || {}, ts: m.timestamp };
      if (m.role === 'toolResult') { const call = byId[m.toolCallId] || { name: m.toolName, args: {} }; const d = m.details || {}, txt = textOf(m);
        if (call.name === 'exec' && d.status === 'running' && d.sessionId && d.pid) { const it = { key: s.key, session: String(d.sessionId), pid: +d.pid, command: String(call.args.command || '').slice(0, 400), startedAt: +d.startedAt || +m.timestamp || 0, exited: null }; items.push(it); bySess[it.session] = it; }
        if (call.name === 'process') { const it = bySess[call.args.sessionId]; if (it) { const x = txt.match(/exited with code (-?\d+)/); if (x) it.exited = +x[1]; if (/No (?:active |running )?session found|Unknown session/i.test(txt)) it.exited = it.exited ?? 'gone'; if (call.args.action === 'kill') it.exited = it.exited ?? 'killed'; } } }
      if (m.role === 'user' || m.role === 'system') { const t = textOf(m), re = /Exec (?:completed|failed) \(([\w-]{1,16}), (?:code (-?\d+)|signal \w+)/g; let x;
        while ((x = re.exec(t))) for (const it of items) if (it.exited == null && it.session.startsWith(x[1])) it.exited = x[2] != null ? +x[2] : 'signal'; }
    }
    for (const it of items) if (it.startedAt >= since) out.push(it);
  }
  const cand = out.filter(it => it.exited == null && pidAlive(it.pid)); const starts = pidStartTimes([...new Set(cand.map(it => it.pid))]);
  for (const it of out) { if (it.exited != null || !cand.includes(it)) { it.running = false; continue; } const ct = starts[it.pid]; it.running = ct === undefined ? true : (ct !== null && ct <= it.startedAt + 5000); if (!it.running && ct) it.pidReused = true; }
  return out.sort((a, b) => b.running - a.running || b.startedAt - a.startedAt);
}
// Windows user env vars set after this server started (setx) are not in process.env: read HKCU\Environment (reg.exe, hidden).
function userEnv(name) { if (process.env[name]) return process.env[name];
  if (process.platform !== 'win32') return '';
  try { const out = require('child_process').execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    const m = out.match(new RegExp(name + '\\s+REG_\\w+\\s+(.+)')); return m ? m[1].trim() : ''; } catch { return ''; } }
async function translateTextDS(text, to) {
  trProxy();
  const key = require('crypto').createHash('sha256').update('ds\0' + to + '\0' + text).digest('hex');
  const m = trLoad(); if (m.has(key)) { const v = m.get(key); m.delete(key); m.set(key, v); return { text: v, cached: true }; }
  const apiKey = userEnv('DEEPSEEK_API_KEY'); if (!apiKey) throw new Error('没有找到 DEEPSEEK_API_KEY（进程环境变量或 state/.env），无法翻译');
  const lang = to === 'zh' ? '简体中文' : 'English';
  const prompt = 'Translate the following Markdown message into ' + lang + '.\nRules: output ONLY the translation; keep Markdown structure exactly (headings, lists, tables, bold); do NOT translate or change anything inside code blocks or inline code, file paths, URLs, commands, numbers, or proper names of tools/products; keep emoji.\n\n<<<MESSAGE\n' + text + '\nMESSAGE>>>';
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 90000);
  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model: 'deepseek-flash', temperature: 0.1, messages: [{ role: 'user', content: prompt }] }) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error('DeepSeek 翻译返回 ' + r.status + (j.error && j.error.message ? '：' + String(j.error.message).slice(0, 120) : ''));
    const out = (((j.choices || [])[0] || {}).message || {}).content; if (!out || !out.trim()) throw new Error('翻译结果为空');
    m.set(key, out.trim()); trSave(); return { text: out.trim(), cached: false, provider: 'deepseek' };
  } finally { clearTimeout(tm); }
}
async function serveGenteamArtifact(u,res){
  const root=path.resolve(process.env.GENTEAM_OUTPUT_DIR||path.join(process.env.OPENCLAW_WORKSPACE||'/opt/claw-runtime/workspace','genteam_outputs'));
  const abs=path.resolve(String(u.searchParams.get('path')||''));
  if(!abs.startsWith(root+path.sep)) return send(res,403,{error:'forbidden'});
  let realRoot, realAbs, st;
  try { realRoot=fs.realpathSync(root); realAbs=fs.realpathSync(abs); st=fs.statSync(realAbs); } catch { return send(res,404,{error:'not found'}); }
  if(!realAbs.startsWith(realRoot+path.sep)) return send(res,403,{error:'forbidden'});
  if(!st.isFile()) return send(res,404,{error:'not found'});
  if(u.searchParams.get('raw')==='1'){
    const name=path.basename(realAbs).replace(/["\r\n]/g,'_');
    const headers={'Content-Type':'text/markdown; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
    headers['Content-Disposition']=(u.searchParams.get('download')==='1'?'attachment':'inline')+'; filename="'+name+'"';
    res.writeHead(200,headers); fs.createReadStream(realAbs).pipe(res); return;
  }
  try {
    const text=await fs.promises.readFile(realAbs,'utf8');
    const q=new URLSearchParams();
    for(const [k,v] of u.searchParams) if(k!=='raw'&&k!=='download') q.append(k,v);
    const rawParams=new URLSearchParams(q); rawParams.set('raw','1');
    const dlParams=new URLSearchParams(q); dlParams.set('raw','1'); dlParams.set('download','1');
    const html=artifactReader.renderArtifactPage({text,filePath:realAbs,rawUrl:'/api/genteam/artifact?'+rawParams.toString(),downloadUrl:'/api/genteam/artifact?'+dlParams.toString()});
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});
    res.end(html);
  } catch(e) { send(res,500,{error:'render failed'}); }
}
// ---------- 官方 OpenClaw 后端路由（只覆盖与网关相关的接口；本地文件类接口仍复用原实现）----------
const newRoutes = {
  // ===== 2026-12-12 parity: these used to fall through to the Genspark handlers (wrong data / wrong gateway) =====
  // 全文搜索 → 网关 sessions.search
  'GET /api/search': async (u, res) => {
    const q = (u.searchParams.get('q') || '').trim(); if (q.length < 2) return send(res, 200, []);
    const results = []; // gateway caps limit at 25 per call; ask for more via offset when available
    for (let off = 0, i = 0; i < 8; i++) { const r = await newBackend.call('sessions.search', Object.assign({ query: q, limit: 25 }, off ? { offset: off } : {}), 30000).catch(e => { if (off) return { results: [] }; throw e; });
      const got = r.results || []; results.push(...got); if (got.length < 25 || !r.truncated && !r.hasMore && !r.nextOffset) break; off = r.nextOffset || off + 25; }
    const by = {};
    for (const x of results) { const k = x.sessionKey; if (!k || /:subagent:/.test(k)) continue; const o = by[k] || (by[k] = { key: k, hits: 0, snips: [] }); o.hits++;
      if (o.snips.length < 3) o.snips.push({ role: x.role, ts: x.timestamp, text: String(x.snippet || '').replace(/^Sender[\s\S]*?```\s*\n\s*/, '').slice(0, 160) }); }
    send(res, 200, Object.values(by).sort((a, b) => b.hits - a.hits));
  },
  // 每日用量 → 网关 usage.cost（独立后端的真实账单，含美元）
  'GET /api/usage': async (u, res) => {
    const days = Math.min(90, +u.searchParams.get('days') || 30);
    const r = await shareRead('usage:'+days,()=>newBackend.call('usage.cost', { days }, 30000)); const by = {};
    for (const d of r.daily || []) by[d.date] = {
      input:(d.input||0)+(d.cacheWrite||0), output:d.output||0, cache:d.cacheRead||0,
      cacheWrite:d.cacheWrite||0, cost:d.totalCost??null, missing:d.missingCostEntries||0,
      unmeasured:d.cacheUnmeasuredInput||0, models:{}
    };
    const out = []; const now = new Date();
    for (let i=days-1;i>=0;i--) {
      const d=new Date(now); d.setDate(d.getDate()-i); const k=dayKey(d);
      out.push({date:k,...(by[k]||{input:0,output:0,cache:0,models:{},cost:null,missing:0,unmeasured:0})});
    }
    send(res, 200, out);
  },
  // 缓存命中率 / 速度（单会话）→ 由 chat.history 里每条回复的 usage 计算
  'GET /api/perf': async (u, res) => {
    const key = u.searchParams.get('key'); const ttl = {}; // Never scan legacy JSONL for OpenClaw cache timing.
    if (!key) return send(res, 200, { ttl, session: null });
    const turns = await shareRead('perf:'+key,()=>newTurns(key));
    send(res, 200, { ttl, session: perf.summarize(turns), last: turns[turns.length - 1] || null, reasons: [],
      recent: turns.slice(-40).map(t => ({ at: t.at, hit: +t.hit.toFixed(3), cold: t.cold, in: t.input, cr: t.cacheRead, out: t.output, dur: t.dur, model: t.model, gap: t.gapMin == null ? null : +t.gapMin.toFixed(2) })) });
  },
  'GET /api/perf/models': async (u, res) => {
    const days = Math.min(90, +(u.searchParams.get('days') || 7)), ck = 'npm' + days;
    if (perfModelCache[ck] && Date.now() - perfModelCache[ck].t < 60e3) return send(res, 200, perfModelCache[ck].v);
    const since = Date.now() - days * 864e5, by = {};
    const l = await newBackend.call('sessions.list', { limit: 500, archived: 'all', activeMinutes: days * 1440 }, 60000);
    for (const s of (l.sessions || []).slice(0, 40)) for (const t of await newTurns(s.key, since)) (by[t.model || '?'] = by[t.model || '?'] || []).push(t);
    const v = { days, models: Object.entries(by).map(([model, ts]) => Object.assign({ model }, perf.summarize(ts))).sort((a, b) => b.calls - a.calls) };
    perfModelCache[ck] = { t: Date.now(), v }; send(res, 200, v);
  },
  // 子任务 → 网关会话列表里的 :subagent: 行
  'GET /api/genteam': async(u,res)=>send(res,200,await shareRead('genteam-options',()=>team.options(newBackend))),
  'GET /api/genteam/team': async(u,res)=>send(res,200,team.teamState(C.DATA_DIR)),
  'POST /api/genteam/team': async(u,res,req)=>{
    const b=JSON.parse(await readBody(req));
    const state=b.action==='add'?team.addMember(C.DATA_DIR,b):b.action==='delete'?team.deleteMember(C.DATA_DIR,b.id):team.saveMember(C.DATA_DIR,b);
    if(b.action!=='add'&&b.action!=='delete'&&b.id){
      const m=(state.members||[]).find(x=>x.id===String(b.id));
      if(m){
        const key='agent:main:genteam:'+m.id;
        try{
          const d=await newBackend.call('sessions.describe',{key},5000);
          const s=(d&&d.session)||d;
          if(s&&s.sessionId){
            const patch={key,expectedSessionId:s.sessionId};
            let need=false;
            if(m.model&&m.model!=='auto'){const cur=[s.modelProvider,s.model].filter(Boolean).join('/');if(cur!==m.model&&s.model!==m.model){patch.model=m.model;need=true;}}
            if(team.THINKING_LEVELS.includes(m.thinking)&&s.thinkingLevel!==m.thinking){patch.thinkingLevel=m.thinking;need=true;}
            if(need)await newBackend.call('sessions.patch',patch,10000);
            state.sessionSync={ok:true,patched:need,thinkingLevel:(need&&patch.thinkingLevel)?patch.thinkingLevel:(s.thinkingLevel||''),key};
          }else{state.sessionSync={ok:false,reason:'no_session',key};}
        }catch(e){state.sessionSync={ok:false,reason:String((e&&e.message)||e).slice(0,120),key};}
      }
    }
    send(res,200,state);
  },
  'GET /api/genteam/chat': async(u,res)=>send(res,200,await teamChat.getState()),
  'GET /api/genteam/artifact': serveGenteamArtifact,
  'POST /api/genteam/chat': async(u,res,req)=>{const b=JSON.parse(await readBody(req));send(res,200,await teamChat.send(b));},
  'POST /api/genteam/chat/discuss': async(u,res,req)=>{const b=JSON.parse(await readBody(req));send(res,200,await teamChat.continueDiscussion(b));},
  'POST /api/genteam/chat/abort': async(u,res,req)=>{const b=JSON.parse(await readBody(req)||'{}');send(res,200,await teamChat.abort(b));},
  'GET /api/todos': async(u,res)=>send(res,200,todoStore.getState()),
  'POST /api/todos': async(u,res,req)=>{const b=JSON.parse(await readBody(req));if(b.action==='scan')send(res,200,await todoStore.scan());else if(b.action==='add')send(res,200,todoStore.add(b));else if(b.action==='toggle')send(res,200,todoStore.setStatus(b.id,b.status));else if(b.action==='delete')send(res,200,todoStore.remove(b.id));else send(res,400,{error:'未知操作'});},
  'GET /api/x-picks': async(u,res)=>send(res,200,xPicksStore.getState()),
  'POST /api/x-picks': async(u,res,req)=>{const b=JSON.parse(await readBody(req));if(b.action==='add')send(res,200,xPicksStore.add(b));else if(b.action==='status')send(res,200,xPicksStore.setStatus(b.id,b.status,b.note));else if(b.action==='update')send(res,200,xPicksStore.update(b.id,b));else if(b.action==='delete')send(res,200,xPicksStore.remove(b.id));else send(res,400,{error:'未知操作'});},
  'GET /api/genteam/usage': async(u,res)=>{
    const days=Math.min(90,Math.max(1,Math.trunc(+u.searchParams.get('days')||14)));
    const rows=await shareRead('native-list',()=>team.list(newBackend));
    send(res,200,team.usage(rows,days,NEW_RT));
  },
  'GET /api/subagents': async (u,res)=>{
    const parent=u.searchParams.get('parent');
    const rows=await shareRead('native-list',()=>team.list(newBackend));
    send(res,200,rows.filter(s=>s.key.includes(':subagent:')).map(team.child).filter(s=>!parent||s.parent===parent).sort((a,b)=>Number(b.status==='running')-Number(a.status==='running')||b.updatedAt-a.updatedAt));
  },
  'POST /api/subagents/abort': async(u,res,req)=>send(res,200,await team.stop(newBackend,JSON.parse(await readBody(req)))),
  'GET /api/swarm': async (u,res)=>{
    const parent=u.searchParams.get('parent')||'';
    const rows=await shareRead('native-list',()=>team.list(newBackend));
    send(res,200,{groups:swarm.collectGroups(rows,parent),limits:swarm.DEFAULT_LIMITS,minItems:swarm.MIN_ITEMS,configSnippet:swarm.recommendedConfigSnippet()});
  },
  'POST /api/swarm/guard': async (u,res,req)=>{
    const b=JSON.parse(await readBody(req)||'{}');
    send(res,200,swarm.guard(b.message||'',{team:b.team}));
  },
  // 执行/插件审批：当前待审批列表
  'GET /api/approvals': async (u, res) => {
    const [exec, plugin] = await Promise.all([
      newBackend.call('exec.approval.list', {}, 20000).catch(() => []),
      newBackend.call('plugin.approval.list', {}, 20000).catch(() => []),
    ]);
    const list = r => Array.isArray(r) ? r : (r && (r.approvals || r.items)) || [];
    send(res, 200, [...list(exec).map(a => ({ ...a, approvalKind: a.approvalKind || 'exec' })), ...list(plugin).map(a => ({ ...a, approvalKind: 'plugin' }))]);
  },
  // 结构化提问（ask_user）：当前会话待回答问题 + 回答/跳过
  'GET /api/questions': async (u, res) => send(res, 200, { questions: await newBackend.listQuestions(u.searchParams.get('key') || '') }),
  'GET /api/question': async (u, res) => { const q = await newBackend.getQuestion(u.searchParams.get('id') || ''); if (!q) return send(res, 404, { error: '问题不存在或已结束' }); send(res, 200, { question: q }); },
  'POST /api/question/answer': async (u, res, req) => { const b = JSON.parse(await readBody(req) || '{}'); const r = await newBackend.resolveQuestion({ id: b.id, answers: b.answers, cancel: !!b.cancel }); send(res, 200, { ok: true, question: r }); },
  // 日志：网关日志读独立网关的
  'GET /api/logs': async (u, res) => {
    const src = u.searchParams.get('src') || 'gateway';
    if (src !== 'gateway') return routes['GET /api/logs'](u, res);
    const p = { limit: 400, maxBytes: 400000 }; const c = u.searchParams.get('cursor'); if (c) p.cursor = +c;
    const r = await newBackend.call('logs.tail', p, 20000);
    send(res, 200, { src, file: r.file, cursor: r.cursor, lines: (r.lines || []).map(parseGwLine) });
  },
  // 定时任务：运行记录 + 增删改跑（以前会改到 Genspark 的定时任务！）
  'GET /api/cron/runs': async (u, res) => {
    const r = await newBackend.call('cron.runs', { id: u.searchParams.get('id'), limit: 20 });
    send(res, 200, (r.entries || []).map(e => ({ ts: e.ts, runAtMs: e.runAtMs, runId: e.runId || '', status: e.status, completionStatus: e.completionStatus || '', error: e.error || '', summary: e.summary || '', durationMs: e.durationMs, model: e.model || '', sessionKey: e.sessionKey || '', delivered: e.delivered, deliveryStatus: e.deliveryStatus || '', delivery: e.delivery || null })));
  },
  'GET /api/cron/history': async (u, res) => {
    const id = u.searchParams.get('id'), runId = u.searchParams.get('runId');
    if (!id || !runId) return send(res, 400, { error: '缺少任务或运行标识' });
    const r = await newBackend.call('cron.history', { id, runId, limit: 200 }, 30000);
    const textOf = c => typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x && x.type === 'text').map(x => x.text || '').join('\n') : '';
    const messages = (r.messages || []).filter(m => m && (m.role === 'user' || m.role === 'assistant')).map(m => ({ role: m.role, text: textOf(m.content).trim(), ts: m.timestamp || null })).filter(m => m.text);
    send(res, 200, { messages, nextCursor: r.nextCursor || null });
  },
  'POST /api/cron': async (u, res, req) => {
    const { action, id, job, patch } = JSON.parse(await readBody(req)); let r;
    if (action === 'add') r = await newBackend.call('cron.add', job);
    else if (action === 'update') r = await newBackend.call('cron.update', { id, patch });
    else if (action === 'remove') r = await newBackend.call('cron.remove', { id });
    else if (action === 'run') r = await newBackend.call('cron.run', { id, mode: 'force' });
    else return send(res, 400, { error: 'bad action' });
    send(res, 200, { ok: true, result: r });
  },
  // 会话管理：单个删除/归档或批量操作（精确 sessionId 校验）
  'POST /api/sessions/bulk': async (u, res, req) => {
    const body = JSON.parse(await readBody(req)); const action = String(body.action || '');
    const keys = [...new Set((Array.isArray(body.keys) ? body.keys : body.key ? [body.key] : []).map(String).filter(Boolean))];
    if (!['archive', 'unarchive', 'delete'].includes(action) || !keys.length) return send(res, 400, { error: '无效操作或空会话列表' });
    const results = [];
    for (const key of keys) {
      try {
        const d = await newBackend.call('sessions.describe', { key }, 20000); const s = d.session || d;
        if (!s || !s.sessionId) throw Error('会话不存在或已删除');
        if (action === 'delete') {
          if (s.hasActiveRun) throw Error('会话正在运行，请先停止');
          const p = { key, expectedSessionId: s.sessionId };
          if (s.lifecycleRevision != null) p.expectedLifecycleRevision = s.lifecycleRevision;
          await newBackend.call('sessions.delete', p, 60000);
        } else {
          const archived = action === 'archive';
          if (archived && s.hasActiveRun) throw Error('会话正在运行，请先停止后再归档');
          await newBackend.call('sessions.patch', { key, archived, expectedSessionId: s.sessionId }, 30000);
        }
        results.push({ key, ok: true });
      } catch (e) { results.push({ key, ok: false, error: e.message }); }
    }
    send(res, 200, { results });
  },
  // 空闲压缩（后台自动摘要）：读取 / 切换；默认显式关闭以保留原始历史与元数据
  'GET /api/compaction': async (u, res) => {
    const r = await newBackend.call('config.get', {}, 20000); const c = r.config || {}; const d = (c.agents && c.agents.defaults) || {}; const comp = d.compaction || {};
    send(res, 200, { idle: comp.idle !== false, enabled: comp.enabled !== false, keepWarm: d.promptCacheKeepWarm !== false, rev: r.configRevisionHash || null });
  },
  'POST /api/compaction': async (u, res, req) => {
    const body = JSON.parse(await readBody(req)); if (typeof body.idle !== 'boolean') return send(res, 400, { error: '需要 idle 布尔值' });
    const cur = await newBackend.call('config.get', {}, 20000);
    await newBackend.call('config.patch', { raw: JSON.stringify({ agents: { defaults: { compaction: { idle: body.idle } } } }), baseHash: cur.hash }, 30000);
    const r = await newBackend.call('config.get', {}, 20000); const c = r.config || {}; const d = (c.agents && c.agents.defaults) || {}; const comp = d.compaction || {};
    send(res, 200, { idle: comp.idle !== false, enabled: comp.enabled !== false, keepWarm: d.promptCacheKeepWarm !== false, rev: r.configRevisionHash || null });
  },
  // 改名 / 置顶 → 存进网关（sessions.patch label / pinned）
  'POST /api/meta': async (u, res, req) => {
    const { key, name, pinned } = JSON.parse(await readBody(req)); const p = { key };
    if (name !== undefined) p.label = String(name).slice(0, 200); if (pinned !== undefined) p.pinned = !!pinned;
    await newBackend.call('sessions.patch', p, 30000); send(res, 200, { ok: true });
  },
  // 记忆文件：独立后端自己的工作区
  'GET /api/memory/list': (u, res) => send(res, 200, { workspace: NEW_WS(), files: memFiles(NEW_WS()) }),
  'GET /api/memory/health': (u, res) => send(res, 200, memHealth(NEW_WS(), null)),
  'GET /api/memory/file': (u, res) => { const p = newMemPath(u.searchParams.get('rel')); const st = fs.statSync(p); send(res, 200, { rel: u.searchParams.get('rel'), content: fs.readFileSync(p, 'utf8'), updatedAt: st.mtimeMs, path: p }); },
  'POST /api/memory/file': async (u, res, req) => {
    const { rel, content, baseUpdatedAt } = JSON.parse(await readBody(req)); const p = newMemPath(rel); const st = fs.statSync(p);
    if (baseUpdatedAt && Math.abs(st.mtimeMs - baseUpdatedAt) > 1) return send(res, 409, { error: '这个文件在你打开之后被修改过，请重新加载后再改' });
    const bdir = path.join(STUDIO_DATA, 'memory-backups-new'); fs.mkdirSync(bdir, { recursive: true });
    fs.copyFileSync(p, path.join(bdir, String(rel).replace(/[\\/]/g, '__') + '.' + new Date().toISOString().replace(/[:.]/g, '-') + '.bak'));
    fs.writeFileSync(p, content, 'utf8'); send(res, 200, { ok: true, updatedAt: fs.statSync(p).mtimeMs });
  },
  'GET /api/memory/search': (u, res) => {
    const q = (u.searchParams.get('q') || '').trim().toLowerCase(); if (q.length < 2) return send(res, 200, []); const W = NEW_WS(), out = [];
    for (const f of memFiles(W)) { let lines; try { lines = fs.readFileSync(path.join(W, f.rel), 'utf8').split(/\r?\n/); } catch { continue; }
      const hits = []; lines.forEach((l, i) => { if (l.toLowerCase().includes(q) && hits.length < 5) hits.push({ line: i + 1, text: l.trim().slice(0, 200) }); });
      if (hits.length) out.push({ rel: f.rel, group: f.group, hits }); }
    send(res, 200, out);
  },
  // 工作区：官方 OpenClaw 只能在“新建对话”时指定（sessions.create cwd）；不写 Genspark 的 workspace-folder.json
  'GET /api/workspace': async (u, res) => {
    const sk = u.searchParams.get('key'); let p = null;
    if (sk) { try { const d = await newBackend.call('sessions.describe', { key: sk }, 20000); const s = d.session || d; p = s.spawnedCwd || s.workspaceDir || null; } catch {} }
    send(res, 200, { path: p, exists: p ? fs.existsSync(p) : null, recent: (readWs().recentFolders || []).map(r => ({ path: r.path, lastUsed: r.lastUsed, exists: fs.existsSync(r.path) })), newBackendNote: '官方 OpenClaw：工作区只能在新建对话时设定' });
  },
  'POST /api/workspace': async (u, res, req) => {
    let { path: p, pick, key: sk } = JSON.parse(await readBody(req) || '{}');
    if (sk) return send(res, 400, { error: '官方 OpenClaw 只能在新建对话时指定工作区：请点「新对话」后再选文件夹' });
    if (pick) { p = await pickFolder(null); if (!p) return send(res, 200, { cancelled: true }); }
    if (p) { p = path.resolve(p); if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return send(res, 400, { error: '文件夹不存在：' + p }); }
    send(res, 200, { ok: true, path: p || null });
  },
  // 后台任务：扫描近 N 小时会话里还在运行的后台 exec
  'GET /api/bg': async (u, res) => {
    const hours = Math.min(168, +u.searchParams.get('hours') || 24); send(res, 200, { runs: [], procs: await shareRead('bg:'+hours,()=>newBg(hours)) });
  },
  'POST /api/bg/kill': async (u, res, req) => {
    const { pid, key, session } = JSON.parse(await readBody(req));
    const it = (await newBg(168)).find(x => x.pid === +pid && x.key === key && x.session === session);
    if (!it) return send(res, 404, { error: '没有找到这个后台任务' }); if (!it.running) return send(res, 400, { error: '它已经结束了' });
    platform.killTree(it.pid, (err, detail) => send(res, err ? 500 : 200, err ? { error: (detail || err.message).toString().trim() } : { ok: true }));
  },
  // 翻译：不再用 Genspark 的 Gemini 代理，改用你自己的 DeepSeek key
  'POST /api/translate': async (u, res, req) => {
    const { text, to } = JSON.parse(await readBody(req) || '{}');
    if (!text || typeof text !== 'string') return send(res, 400, { error: '没有要翻译的内容' });
    if (text.length > 60000) return send(res, 400, { error: '消息太长（超过 6 万字符），暂不支持翻译' });
    if (!['zh', 'en'].includes(to)) return send(res, 400, { error: '目标语言只能是 zh 或 en' });
    send(res, 200, await translateTextDS(text, to));
  },
  'GET /api/backends': async (u, res) => { send(res, 200, { new: await newBackend.status(), dsh: dshBackend.status() }); },
  'GET /api/selftest': async (u, res) => {
    const stFile = path.join(STUDIO_DATA, 'selftest_new_last.json');
    try { fs.mkdirSync(STUDIO_DATA, { recursive: true }); } catch {}
    if (u.searchParams.get('last')) { try { return send(res, 200, JSON.parse(fs.readFileSync(stFile, 'utf8'))); } catch { return send(res, 200, null); } }
    const R = [], add = (g, n, ok, d, fix) => R.push({ group: g, name: n, status: ok === true ? 'ok' : ok === 'warn' ? 'warn' : 'fail', detail: String(d || ''), fix: ok === true ? '' : (fix || '') });
    const T = async (g, n, fn, fix) => { try { const [ok, d] = await fn(); add(g, n, ok, d, fix); } catch (e) { add(g, n, false, e.message, fix); } };
    const st = await newBackend.status();
    add('网关', '独立 OpenClaw 网关 (28816)', st.state === 'ready', st.state === 'ready' ? 'OpenClaw ' + (st.server || st.openclaw || '?') : (st.error || st.state), '运行 D:\\claw-runtime\\run-gateway.ps1 或重启 Claw Studio');
    await T('网关', '模型列表', async () => { const m = await newBackend.models(); return [(m.models || []).length > 0, (m.models || []).length + ' 个模型（默认 ' + (m.default || '?') + '）']; }, '检查 D:\\claw-runtime\\state\\openclaw.json 与 .env');
    await T('数据', '会话列表', async () => { const l = await newBackend.listSessions(); return [true, l.length + ' 个会话']; });
    await T('网关', '技能列表', async () => { const s = await newBackend.call('skills.status', {}); return [true, ((s.skills || []).filter(k => k.eligible && !k.disabled)).length + ' 个可用技能']; });
    await T('网关', '定时任务', async () => { const s = await newBackend.call('cron.list', { includeDisabled: true }); return [Array.isArray(s.jobs), (s.jobs || []).length + ' 个任务']; });
    await T('数据', '独立工作区', () => { const nw = NEW_WS(); return [fs.existsSync(nw), nw]; });
    add('环境', 'DEEPSEEK_API_KEY', userEnv('DEEPSEEK_API_KEY') ? true : 'warn', userEnv('DEEPSEEK_API_KEY') ? '已配置' : '未配置（翻译与 DeepSeek 模型需要）');
    if (u.searchParams.get('deep') === '1') {
      await T('端到端', '发消息并收到回复', async () => {
        const key = 'agent:main:studio-selftest';
        const got = new Promise((resolve, reject) => {
          let offFn = null;
          const to = setTimeout(() => { offFn && offFn(); reject(new Error('60 秒内没有回复')); }, 60000);
          newBackend.subscribe(key, o => { const p = o.payload || {}; if (o.event === 'chat' && p.sessionKey === key && (p.state === 'final' || p.state === 'error')) { clearTimeout(to); offFn && offFn(); const txt = ((p.message && p.message.content) || []).map(c => c.text || '').join(''); p.state === 'final' ? resolve(txt) : reject(new Error(p.errorMessage || 'error')); } }).then(fn => { offFn = fn; }, reject);
        });
        await newBackend.send({ key, message: 'Self test: reply with OK only.', submissionId: 'st-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) });
        const reply = await got;
        return [Boolean(reply.trim()), '回复：' + reply.trim().slice(0, 60)];
      });
    }
    const summary = { ok: R.filter(x => x.status === 'ok').length, warn: R.filter(x => x.status === 'warn').length, fail: R.filter(x => x.status === 'fail').length };
    const out = { at: new Date().toISOString(), backend: 'new', claw: '独立模式', openclaw: st.server || st.openclaw || '?', summary, results: R };
    try { fs.writeFileSync(stFile, JSON.stringify(out, null, 2)); } catch {}
    send(res, 200, out);
  },
  'GET /api/sessions': async (u, res) => send(res, 200, await shareRead('sessions',()=>newBackend.listSessions())),
  'GET /api/transcript': async (u, res) => send(res, 200, await newBackend.transcript(u.searchParams.get('key'))),
  'GET /api/workbench': async(u,res)=>send(res,200,await newBackend.workbench(u.searchParams.get('key'))),
  'POST /api/workbench': async(u,res,req)=>send(res,200,await newBackend.workAction(JSON.parse(await readBody(req)))),
  'POST /api/queue/withdraw': async(u,res,req)=>send(res,200,await newBackend.withdraw(JSON.parse(await readBody(req)))),
  'POST /api/session-controls': async (u,res,req) => {
    const body=JSON.parse(await readBody(req));
    send(res,200,await newBackend.tune(body));
  },
  'GET /api/history': async (u,res) => {
    const q=u.searchParams;
    const args=[q.get('key'),q.get('cursor'),q.getAll('input'),q.get('finalOnly')==='1',q.get('activity')==='1'];
    const page=await shareRead('history:'+JSON.stringify(args),()=>newBackend.history(...args));
    if(!res.destroyed)send(res,200,page);
  },
  'GET /api/models': async (u, res) => send(res, 200, await newBackend.models()),
  'POST /api/model': async (u, res, req) => { const { key, model, sessionId } = JSON.parse(await readBody(req)); await newBackend.setModel(key, model, sessionId); send(res, 200, { ok: true }); },
  'POST /api/abort': async (u, res, req) => { const { key,runId,sessionId } = JSON.parse(await readBody(req)); const result=await newBackend.abort(key,runId,sessionId); send(res, 200, { ok: true, ...result }); },
  'GET /api/skills': async (u, res) => { const s = await newBackend.call('skills.status', {}); send(res, 200, (s.skills || []).filter(k => k.eligible && !k.disabled).map(k => ({ name: k.name, description: k.description }))); },
  'GET /api/cron': async (u, res) => send(res, 200, await newBackend.call('cron.list', { includeDisabled: true })),
  'POST /api/approvals/resolve': async (u, res, req) => {
    const { id, decision } = JSON.parse(await readBody(req));
    const method = String(id || '').startsWith('plugin:') ? 'plugin.approval.resolve' : 'exec.approval.resolve';
    await newBackend.call(method, { id, decision });
    send(res, 200, { ok: true });
  },
  'GET /api/ctxcost': async (u, res) => { let last = null; try { const h = await newBackend.call('chat.history', { sessionKey: u.searchParams.get('key'), limit: 40 }, 20000); for (const m of h.messages || []) if (m.role === 'assistant' && m.usage) last = Object.assign({}, m.usage, { at: m.timestamp || 0, model: m.model || '' }); } catch {} send(res, 200, { report: null, last }); },
  'GET /api/info': async(u,res)=>{const st=await newBackend.status();send(res,200,{openclaw:st.server||st.openclaw,backend:'new',backendState:st.state,backendError:st.error});},
  'POST /api/upload': (u, res, req) => {
    const nativeUploads = path.join(NEW_RT, 'state', 'claw-studio', 'uploads');
    streamUpload(req, res, {
      rootDir: nativeUploads,
      name: u.searchParams.get('name') || 'file',
      mime: u.searchParams.get('mime') || req.headers['content-type'] || 'application/octet-stream',
      safeName,
      send,
    });
  },
  'POST /api/send': async (u, res, req) => {
    const body=JSON.parse(await readBody(req)), {key,message,submissionId,files=[],uploadedFiles=[]}=body;
    if (!key || !/^cs-[a-z0-9-]{16,80}$/i.test(submissionId||'') || !Array.isArray(files) || !Array.isArray(uploadedFiles) || (files.length+uploadedFiles.length)>20 || (!message?.trim()&&!files.length&&!uploadedFiles.length))
      return send(res,400,{error:'请刷新 Studio 并确认消息和附件'});
    if(body.create&&typeof body.model==='string'&&body.model.length<256){
      try{newBackend.traffic.before(body.model)}catch(e){
        if(e.code!=='TRAFFIC_COOLDOWN')throw e;
        newBackend.traffic.blocked(key,submissionId,body.model);
        return send(res,429,{error:e.message,traffic:e.traffic});
      }
    }
    let session,plan,swarmPlan=null;
    if (body.swarm) {
      const g = swarm.guard(message || '', { team: body.team });
      if (!g.allow && !(body.swarmForce && g.canForce)) {
        return send(res, 409, { error: 'Swarm 守卫拦截：' + g.reason, swarmGuard: g });
      }
      swarmPlan = { forced: !g.allow, guard: g };
    }
    try { plan=await team.prepare(newBackend,body);session=await newBackend.prepare(body); }
    catch(e) { return send(res,409,{error:e.message}); }
    const saved=[],attachments=[];
    const nativeUploads=path.join(NEW_RT,'state','claw-studio','uploads');
    for (const ref of uploadedFiles) {
      const resolved=resolveUploadedRef(ref,nativeUploads);
      if (!resolved) return send(res,400,{error:'附件引用无效或文件已不存在：'+String((ref&&ref.name)||'file')});
      saved.push(resolved.path);
      if (/^image\//i.test(resolved.mime||'') && resolved.size<=5e6) attachments.push({type:'image',mimeType:resolved.mime,fileName:resolved.name,content:fs.readFileSync(resolved.path).toString('base64')});
    }
    if (files.length) fs.mkdirSync(nativeUploads,{recursive:true});
    for (const [i,f] of files.entries()) {
      const buf=Buffer.from(f.b64,'base64'), p=path.join(nativeUploads,submissionId+'-'+i+'-'+safeName(f.name));
      try {fs.writeFileSync(p,buf,{flag:'wx'});} catch(e) {
        if(e.code!=='EEXIST'||!fs.readFileSync(p).equals(buf)) throw Error('附件写入失败或重试内容不一致');
      }
      saved.push(p);
      if (/^image\//.test(f.mime||'') && buf.length<=5e6) attachments.push({type:'image',mimeType:f.mime,fileName:f.name,content:f.b64});
    }
    let text=(message||'').trim(); if(saved.length) text+=(text?'\n\n':'')+'[Attached files]\n'+saved.join('\n');
    let redacted=false; if(plan||swarmPlan){const rr=team.redact(text);if(rr.redacted){text=rr.text;redacted=true;}}
    const outboundMsg = plan ? team.wrap(text,plan,session,submissionId) : (swarmPlan ? swarm.wrap(text,{forced:swarmPlan.forced}) : text);
    let r;
    try { r=await newBackend.send({key,message:outboundMsg,attachments,submissionId,sessionId:session.sessionId,goalAt:body.goalAt,followup:body.followup||session.hasActiveRun,trafficSession:session}); }
    catch(e){if(e.code==='TRAFFIC_COOLDOWN')return send(res,429,{error:e.message,traffic:e.traffic});throw e}
    send(res,200,{ok:true,key,runId:r.runId||submissionId,sessionId:session.sessionId,status:r.status,queued:r.queued,saved,redacted});
  },
  'GET /api/events': async (u, res, req) => {
    const key = u.searchParams.get('key');
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' }); res.write(': ok\n\n');
    let off,closed=false;
    const ka=setInterval(()=>{if(!res.destroyed)res.write(': ka\n\n');},15000);
    res.once('close',()=>{closed=true;clearInterval(ka);off?.();});
    try {
      off=await newBackend.subscribe(key&&key!=='__approvals__'?key:'',o=>{
        if(!closed&&!res.destroyed)res.write('data: '+JSON.stringify(o)+'\n\n');
      },u.searchParams.get('finalOnly')==='1',u.searchParams.get('activity')==='1');
      if(closed)off?.();
    } catch(e){if(!closed)res.write('event: gwerror\ndata: '+JSON.stringify(e.message)+'\n\n');}
  },
};


// ---- 微信镜像：把 Claw Studio 每个最终回复转发到已登录的微信 ----
const wechatMirror = (() => {
  try {
    const m = require('./wechat-mirror')({ runtimeDir: NEW_RT, dataDir: C.DATA_DIR });
    if (!m.resolveTarget()) return null;
    newBackend.onOutput(async out => {
      const key = String(out.sessionKey || '');
      if (!/^agent:main:/.test(key)) return;
      if (/openclaw-weixin|weixin|wechat/i.test(key)) return;
      if (/:(?:studio-|cron:|subagent:)/.test(key)) return;
      let title = '';
      try {
        const d = await newBackend.call('sessions.describe', { key }, 5000);
        const sid = d && (d.sessionId || (d.session && d.session.sessionId));
        if (sid) {
          const tf = path.join(C.DATA_DIR, 'openclaw-titles-v1.json');
          const t = JSON.parse(fs.readFileSync(tf, 'utf8'));
          title = t[sid] || '';
        }
      } catch {}
      m.mirror(title, out.text, key + '|' + (out.runId || out.text.slice(0, 80)));
    });
    return m;
  } catch (e) { try { console.warn('wechat mirror init failed:', e.message); } catch {} return null; }
})();

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET' && (u.pathname === '/wechat-export' || u.pathname.startsWith('/wechat-export/'))) return serveWechatExport(u, res);
  // 静态资源：图标 / manifest
  if (req.method === 'GET' && /^\/app\/(icon_192\.png|icon_1024\.png|icon\.ico|manifest\.json)$/.test(u.pathname)) {
    const fp = path.join(__dirname, u.pathname);
    const ct = { png: 'image/png', ico: 'image/x-icon', json: 'application/manifest+json' }[u.pathname.split('.').pop()];
    try { res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'max-age=86400' }); return res.end(fs.readFileSync(fp)); } catch { return send(res, 404, { error: 'not found' }); }
  }
  if (req.method === 'GET' && u.pathname === '/rulecheck.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(fs.readFileSync(path.join(__dirname, 'rulecheck.js'))); }
  if (req.method === 'GET' && u.pathname === '/secretscan.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(fs.readFileSync(path.join(__dirname, 'secretscan.js'))); }
  if (req.method === 'GET' && u.pathname === '/swarm.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' }); return res.end(fs.readFileSync(path.join(__dirname, 'swarm.js'))); }
  if ((req.method === 'GET' || req.method === 'HEAD') && u.pathname === '/stardive-pcm-worklet.js') { const body = fs.readFileSync(path.join(__dirname, 'stardive-pcm-worklet.js')); res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' }); return res.end(req.method === 'HEAD' ? undefined : body); }
  if (req.method === 'GET' && u.pathname === '/favicon.ico') { try { res.writeHead(200, { 'Content-Type': 'image/x-icon' }); return res.end(fs.readFileSync(path.join(__dirname, 'app', 'icon.ico'))); } catch {} }
  // 后端切换：backend=new 走独立官方 OpenClaw；backend=dsh 走 DeepSeek Harness（均不依赖 Genspark Claw）
  if (req.method === 'GET' && u.pathname === '/api/genteam/artifact') return serveGenteamArtifact(u, res);
  if (u.pathname === '/api/stardive/live/events' && req.method === 'GET') {
    return starDiveLive.attachEvents(u.searchParams.get('sid') || '', req, res);
  }
  if (u.pathname.startsWith('/api/stardive/')) {
    const sr = {
      'GET /api/stardive/activity': async () => send(res, 200, starDive.activity()),
      'GET /api/stardive/status': async () => send(res, 200, await starDive.status()),
      'GET /api/stardive/windows': async () => send(res, 200, await starDive.listWindows()),
      'GET /api/stardive/history': async () => send(res, 200, starDive.getHistory({ q: u.searchParams.get('q') || '', mode: u.searchParams.get('mode') || '' })),
      'GET /api/stardive/setup-guide': async () => send(res, 200, starDive.setupGuide()),
      'GET /api/stardive/live/info': async () => send(res, 200, starDiveLive.info()),
      'POST /api/stardive/live/start': async () => send(res, 200, await starDiveLive.start(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/live/audio': async () => send(res, 200, starDiveLive.pushAudio(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/live/tool-response': async () => send(res, 200, starDiveLive.sendToolResponse(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/live/stop': async () => send(res, 200, starDiveLive.stop(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/settings': async () => send(res, 200, await starDive.updateSettings(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/observe': async () => send(res, 200, await starDive.observe(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/plan': async () => send(res, 200, await starDive.plan(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/approve': async () => send(res, 200, await starDive.approve(JSON.parse(await readBody(req) || '{}'))),
      'POST /api/stardive/stop': async () => send(res, 200, await starDive.stop()),
      'POST /api/stardive/history/clear': async () => send(res, 200, starDive.clearHistory(JSON.parse(await readBody(req) || '{}'))),
    }[req.method + ' ' + u.pathname];
    if (!sr) return send(res, 404, { error: 'not found' });
    try { return await sr(); } catch (e) { if (!res.headersSent) return send(res, 400, { error: e.message }); return; }
  }
  if (u.pathname.startsWith('/api/upgrades/')) {
    const ur = {
      'GET /api/upgrades/status': async () => send(res, 200, upgradeMonitor.getStatus()),
      'POST /api/upgrades/check': async () => send(res, 200, await upgradeMonitor.check({ force: true })),
      'POST /api/upgrades/analyze': async () => { const b = JSON.parse(await readBody(req) || '{}'); send(res, 200, await upgradeMonitor.reanalyze(b.component || 'all')); },
      'POST /api/upgrades/run': async () => {
        const b = JSON.parse(await readBody(req) || '{}');
        send(res, 200, upgradeMonitor.startRun({
          component: b.component || 'all',
          force: Boolean(b.force),
          applyIfAvailable: b.applyIfAvailable !== false,
          checkOnly: Boolean(b.checkOnly),
        }));
      },
      'POST /api/upgrades/ack': async () => {
        const b = JSON.parse(await readBody(req) || '{}');
        send(res, 200, upgradeMonitor.ack(b.id || 'all'));
      },
      'POST /api/upgrades/config': async () => {
        const b = JSON.parse(await readBody(req) || '{}');
        send(res, 200, { ok: true, config: upgradeMonitor.saveConfig(b) });
      },
      'GET /api/upgrades/log': async () => send(res, 200, upgradeMonitor.getLogTail(Number(u.searchParams.get('lines') || 120))),
    }[req.method + ' ' + u.pathname];
    if (!ur) return send(res, 404, { error: 'not found' });
    try { return await ur(); } catch (e) { if (!res.headersSent) return send(res, 400, { error: e.message }); return; }
  }
  if(req.method==='GET' && ['/api/traffic/status','/api/traffic/report','/api/traffic/usage'].includes(u.pathname)){
    const h=Number(u.searchParams.get('hours')||24);
    if(![1,24,168].includes(h))return send(res,400,{error:'仅支持 1 / 24 / 168 小时'});
    try{
      if(u.pathname.endsWith('/usage'))return send(res,200,await trafficUsage(h===168?7:1));
      if(u.pathname.endsWith('/report'))return send(res,200,await newBackend.traffic.report(h));
      const {events,...status}=newBackend.traffic.summary(h);return send(res,200,status);
    }catch{return send(res,503,{error:'模型健康数据暂不可用'})}
  }
  if (u.pathname === '/api/connections/status' && req.method === 'GET') {
    try {return send(res,200,await connectionSnapshot());} catch {return send(res,503,{ok:false});}
  }
  const rawBe = u.searchParams.get('backend') || req.headers['x-cs-backend'];
  const be = rawBe === 'dsh' ? 'dsh' : 'new';
  if (be === 'dsh') {
    const rk = (req.method === 'HEAD' ? 'GET' : req.method) + ' ' + u.pathname;
    if (rk === 'POST /api/translate' || rk === 'GET /api/backends') {
      try { return await newRoutes[rk](u, res, req); } catch (e) { if (!res.headersSent) return send(res, 502, { error: e.message }); return; }
    }
    if (dshBackend.hasRoute(req.method, u.pathname)) {
      try { return await dshBackend.handle(u, res, req); } catch (e) { if (!res.headersSent) return send(res, e.status || 502, { error: 'DeepSeek Harness：' + e.message }); return; }
    }
  }
  if (be === 'new') { const nh = newRoutes[(req.method === 'HEAD' ? 'GET' : req.method) + ' ' + u.pathname];
    if (nh) { try { return await nh(u, res, req); } catch (e) { if (!res.headersSent) return send(res, 502, { error: '官方 OpenClaw：' + e.message }); return; } } }
  const h = routes[(req.method === 'HEAD' ? 'GET' : req.method) + ' ' + u.pathname];
  if (!h) return send(res, 404, { error: 'not found' });
  try { await h(u, res, req); }
  catch (e) { if (!res.headersSent) send(res, 502, { error: e.message }); }
}).listen(PORT, '127.0.0.1', () => console.log('Claw 会话管理器: http://127.0.0.1:' + PORT));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { newBackend.traffic.flush(); starDiveLive.shutdown(); dshBackend.shutdown().finally(() => process.exit(0)); });
