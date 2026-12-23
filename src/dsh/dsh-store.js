// 只读 DeepSeek Harness 的会话日志（session-persistence-jsonl 布局）
//   <DSH_HOME>/sessions/<project-key>/<encoded-session-id>/session[.vN].jsonl[.zstd]
//   第一行 = 物理头 { type:'session', version, id, createdAt, cwd?, parentSession?, origin?, ... }
//   之后每行 = SessionEvent { type, seq, time, data, ... }
// 同一目录下取最高代（vN 最大）的文件；.zstd 用 Node 内置 zlib.zstdDecompressSync 解压。
'use strict';
const fs = require('fs'), path = require('path'), zlib = require('zlib');

const GEN_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;
const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const ABS_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/;
function splitAttached(t) {
  const i = t.indexOf('[Attached files]');
  if (i < 0) return { text: t, files: [] };
  const files = t.slice(i + 16).split('\n').map(s => s.trim()).filter(s => ABS_PATH_RE.test(s));
  return { text: t.slice(0, i).trim(), files };
}
function fileSizeOrNull(p) {
  try { const st = fs.statSync(p); return st.isFile() ? st.size : null; } catch { return null; }
}

function pickGeneration(names) {
  let best = null;
  for (const n of names) {
    const m = n.match(GEN_RE); if (!m) continue;
    const v = m[1] ? +m[1] : 0;
    if (!best || v > best.v || (v === best.v && !m[2] && best.zstd)) best = { name: n, v, zstd: !!m[2] };
  }
  return best;
}

// DSH 每次追加写一个独立的 zstd 帧；Node 的 zstdDecompressSync 只解第一帧，所以要自己按帧切开。
// 帧格式见 RFC 8878 §3.1.1。skippable 帧（魔数 0x184D2A5?）跳过；末尾残缺帧丢弃（与 DSH 的崩溃恢复语义一致）。
function zstdFrames(b) {
  const out = []; let o = 0;
  while (o + 8 <= b.length) {
    const magic = b.readUInt32LE(o);
    if ((magic & 0xFFFFFFF0) === 0x184D2A50) { o += 8 + b.readUInt32LE(o + 4); continue; }
    if (magic !== 0xFD2FB528) throw new Error('zstd: bad frame magic at ' + o);
    const fhd = b[o + 4], fcs = fhd >> 6, single = (fhd >> 5) & 1, checksum = (fhd >> 2) & 1, did = fhd & 3;
    let p = o + 5 + (single ? 0 : 1) + [0, 1, 2, 4][did] + [single ? 1 : 0, 2, 4, 8][fcs];
    let complete = false;
    while (p + 3 <= b.length) {
      const h = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16), last = h & 1, type = (h >> 1) & 3, size = h >>> 3;
      if (type === 3) throw new Error('zstd: reserved block type at ' + p);
      p += 3 + (type === 1 ? 1 : size);
      if (last) { complete = true; break; }
    }
    const end = p + (checksum ? 4 : 0);
    if (!complete || end > b.length) break;   // 残缺尾帧
    out.push(b.subarray(o, end)); o = end;
  }
  return out;
}
function readLog(file) {
  let buf = fs.readFileSync(file);
  if (file.endsWith('.zstd')) {
    if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('当前 Node 不支持 zstd（需要 Node ≥ 22.15）');
    buf = Buffer.concat(zstdFrames(buf).map(f => zlib.zstdDecompressSync(f)));
  }
  const lines = buf.toString('utf8').split('\n');
  let header = null; const events = [];
  for (const l of lines) {
    if (!l.trim()) continue;
    let o; try { o = JSON.parse(l); } catch { continue; }   // 与 DSH 一致：残缺尾行丢弃
    if (!header) { if (o && o.type === 'session') { header = o; continue; } else return { header: null, events: [] }; }
    if (o && typeof o.type === 'string') events.push(o);
  }
  return { header, events };
}

// 扫描全部会话目录（不解析事件）
function listLogs(root) {
  const out = [];
  let projects; try { projects = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const pdir = path.join(root, p.name);
    let sess; try { sess = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
    for (const s of sess) {
      if (!s.isDirectory()) continue;
      const sdir = path.join(pdir, s.name);
      let names; try { names = fs.readdirSync(sdir); } catch { continue; }
      const g = pickGeneration(names); if (!g) continue;
      const file = path.join(sdir, g.name);
      let st; try { st = fs.statSync(file); } catch { continue; }
      out.push({ dir: sdir, file, project: p.name, size: st.size, mtimeMs: st.mtimeMs });
    }
  }
  return out;
}

const textOf = blocks => (Array.isArray(blocks) ? blocks : []).filter(b => b && b.type === 'text').map(b => b.text).join('\n');
const clip = (x, n) => { const t = typeof x === 'string' ? x : JSON.stringify(x); return t.length > n ? t.slice(0, n) + '\n…（共 ' + t.length.toLocaleString() + ' 字符，已截断）' : t; };
const isHumanUser = d => d && d.role === 'user' && (!d.source || d.source.kind === 'user');

// 从事件流折叠出会话摘要
function summarize(header, events) {
  let title = '', firstUser = '', model = '', provider = '', lastUsage = null, total = 0, updatedAt = header.createdAt || 0, compactions = 0, ctxWindow = 0;
  for (const e of events) {
    if (e.time > updatedAt) updatedAt = e.time;
    const d = e.data || {};
    if (e.type === 'session/title' && d.title) title = d.title;
    else if (e.type === 'user/message' && isHumanUser(d) && !firstUser) firstUser = textOf(d.content);
    else if (e.type === 'request/header' && d.header && d.header.config) { model = d.header.config.model || model; provider = d.header.config.provider || provider; }
    else if (e.type === 'request/context' && d.contextWindow) ctxWindow = d.contextWindow;
    else if (e.type === 'assistant/message' && d.usage) { lastUsage = d.usage; total += (d.usage.inputTokens || 0) + (d.usage.outputTokens || 0) + (d.usage.cacheReadTokens || 0) + (d.usage.cacheWriteTokens || 0); }
    else if (e.type === 'compaction/end' || e.type === 'compaction/summary') compactions++;
  }
  const ctxUsed = lastUsage ? (lastUsage.inputTokens || 0) + (lastUsage.cacheReadTokens || 0) + (lastUsage.cacheWriteTokens || 0) + (lastUsage.outputTokens || 0) : 0;
  return { title, firstUser, model, provider, total, updatedAt, compactions, ctxUsed, ctxWindow, lastUsage };
}

// 事件流 → Studio 前端的消息行 { role, text, images, files, ts, tools?, perf? }
function toTranscript(events, { attachmentUrl } = {}) {
  const out = []; let tools = [], byId = {}, run = null;
  const flush = ts => { if (tools.length) { out.push({ role: 'assistant', text: '', images: [], files: [], ts, tools }); tools = []; byId = {}; } };
  const images = blocks => (Array.isArray(blocks) ? blocks : []).filter(b => b && b.type === 'image').map(b => ({ src: attachmentUrl ? attachmentUrl(b.attachment) : '', name: (b.attachment && b.attachment.name) || '' })).filter(x => x.src);
  for (const e of events) {
    const d = e.data || {};
    if (e.type === 'user/message') {
      if (!isHumanUser(d)) continue;
      flush(e.time); run = null;
      const rawText = textOf(d.content), imgs = images(d.content);
      const sa = splitAttached(rawText);
      const files = sa.files.filter(p => !IMG_EXT_RE.test(p)).map(p => ({ path: p, name: path.basename(p.replace(/\\/g, '/')), size: fileSizeOrNull(p) }));
      if (sa.text.trim() || imgs.length || files.length) out.push({ role: 'user', text: sa.text, images: imgs, files, ts: e.time, seq: e.seq });
    } else if (e.type === 'tool/call') {
      const t = { id: d.callId, name: d.name, args: clip(d.arguments || '', 1500), ts: e.time };
      if (!byId[d.callId]) { tools.push(t); byId[d.callId] = t; }
    } else if (e.type === 'tool/result') {
      const m = d.message || {}; const t = byId[m.toolCallId];
      if (t) { const txt = textOf(m.content); t.result = clip(txt, 3000); t.resultLen = txt.length; t.error = !!m.isError; }
    } else if (e.type === 'assistant/message') {
      const m = d.message || {};
      for (const b of m.content || []) if (b.type === 'tool-call' && !byId[b.id]) { const t = { id: b.id, name: b.name, args: clip(b.arguments || '', 1500), ts: e.time }; tools.push(t); byId[b.id] = t; }
      if (d.usage) {
        const u = d.usage; run = run || { calls: 0, input: 0, cacheRead: 0, output: 0, modelMs: 0, start: e.time, model: '' };
        run.calls++; run.input += (u.inputTokens || 0) + (u.cacheWriteTokens || 0); run.cacheRead += u.cacheReadTokens || 0; run.output += u.outputTokens || 0; run.end = e.time;
      }
      const text = textOf(m.content);
      if (!text.trim()) continue;
      const row = { role: 'assistant', text: d.interrupted ? text + '\n\n*（已停止）*' : text, images: [], files: [], ts: e.time, seq: e.seq };
      if (tools.length) { row.tools = tools; tools = []; byId = {}; }
      if (run) { row.perf = run; run = null; }
      out.push(row);
    } else if (e.type === 'turn/end' && d.reason && d.reason.kind === 'error') {
      flush(e.time);
      const f = d.reason.error || {};
      out.push({ role: 'assistant', text: '⚠️ 出错：' + (f.message || f.code || '未知错误'), images: [], files: [], ts: e.time, seq: e.seq });
    }
  }
  flush(events.length ? events[events.length - 1].time : Date.now());
  return out;
}

// 带 mtime 缓存的仓库
class DshStore {
  constructor(root) { this.root = root; this.cache = new Map(); }
  _load(entry) {
    const c = this.cache.get(entry.file);
    if (c && c.mtimeMs === entry.mtimeMs && c.size === entry.size) return c.v;
    const { header, events } = readLog(entry.file);
    const v = header ? { header, events, sum: summarize(header, events) } : null;
    this.cache.set(entry.file, { mtimeMs: entry.mtimeMs, size: entry.size, v });
    return v;
  }
  list() {
    const out = [];
    for (const e of listLogs(this.root)) {
      let v; try { v = this._load(e); } catch { continue; }
      if (!v) continue;
      out.push(Object.assign({ id: v.header.id, header: v.header }, e, { sum: v.sum }));
    }
    return out;
  }
  get(id) { return this.list().find(s => s.id === id) || null; }
  events(id) { const s = this.get(id); if (!s) return null; return this._load(s).events; }
}

module.exports = { DshStore, readLog, listLogs, pickGeneration, summarize, toTranscript, textOf, zstdFrames };
