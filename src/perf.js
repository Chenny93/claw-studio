// 缓存命中率 / 输出速度 / 缓存寿命校准（只读 OpenClaw 会话 jsonl，纯本地）
// 思路来自 DeepSeek DeepInfer 公开的线上指标：缓存命中率、首 Token 延迟、单路输出速度。
// 每次模型调用（assistant 消息）记录：
//   m.timestamp  = 请求发出时间；e.timestamp = 写入（完成）时间 → dur = 端到端耗时（含首字等待）
//   usage.input  = 未命中缓存的输入；usage.cacheRead = 命中缓存的输入；usage.output = 输出
const fs = require('fs'), path = require('path');

function turnsOf(file, sinceMs) {
  const out = []; let prev = null, sinceUser = true;
  let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const l of raw.split('\n')) {
    if (!l || (!l.includes('"usage"') && !l.includes('"compaction"') && !l.includes('"role":"user"'))) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e.type === 'compaction') { prev = null; continue; }
    const m = e.message; if (!m) continue;
    if (m.role === 'user') { sinceUser = true; continue; }
    if (m.role !== 'assistant' || !m.usage) continue;
    const end = Date.parse(e.timestamp) || 0, start = typeof m.timestamp === 'number' ? m.timestamp : end;
    if (sinceMs && end < sinceMs) { prev = { end, ctx: 0, model: m.model }; continue; }
    const u = m.usage, inp = u.input || 0, cr = u.cacheRead || 0, cw = u.cacheWrite || 0, ctx = inp + cr + cw;
    const dur = Math.max(0, end - start);
    const t = { at: end, start, model: m.model || '', input: inp, cacheRead: cr, cacheWrite: cw, output: u.output || 0, dur,
      hit: ctx ? cr / ctx : 0, gapMin: prev ? (start - prev.end) / 60e3 : null, firstOfRun: sinceUser,
      modelChanged: !!(prev && prev.model && m.model && prev.model !== m.model) };
    // 「冷启动」：上一轮上下文较大，但这一轮几乎没读到缓存
    t.cold = !!(prev && prev.ctx > 5000 && cr < 0.3 * prev.ctx);
    out.push(t); prev = { end, ctx, model: m.model }; sinceUser = false;
  }
  return out;
}

function summarize(turns) {
  let inp = 0, cr = 0, cw = 0, out = 0, dur = 0, outForSpeed = 0, cold = 0, coldTokens = 0;
  for (const t of turns) {
    inp += t.input; cr += t.cacheRead; cw += t.cacheWrite; out += t.output;
    if (t.output >= 20 && t.dur > 300) { outForSpeed += t.output; dur += t.dur; }
    if (t.cold) { cold++; coldTokens += t.input; }
  }
  const all = inp + cr + cw;
  return { calls: turns.length, input: inp, cacheRead: cr, cacheWrite: cw, output: out, hitRate: all ? cr / all : null,
    tps: dur ? outForSpeed / (dur / 1000) : null, coldCalls: cold, coldTokens };
}

// 缓存寿命校准：按「距上一次调用的间隔」分桶，找命中率从高掉到低的位置
let ttlCache = null;
function calibrateTtl(sdir) {
  if (ttlCache && Date.now() - ttlCache.t < 10 * 60e3) return ttlCache.v;
  const bins = new Map();   // 0.5 分钟一格
  try {
    const files = fs.readdirSync(sdir).filter(f => f.endsWith('.jsonl')).map(f => path.join(sdir, f));
    const since = Date.now() - 120 * 864e5;   // 最近 120 天
    for (const f of files) {
      try { if (fs.statSync(f).mtimeMs < since) continue; } catch { continue; }
      let prevCtx = 0;
      for (const t of turnsOf(f, since)) {
        if (t.gapMin !== null && !t.modelChanged && prevCtx > 5000 && t.gapMin < 60) {
          const b = Math.floor(t.gapMin * 2) / 2, x = bins.get(b) || [0, 0];
          x[0]++; if (t.cacheRead >= 0.5 * prevCtx) x[1]++; bins.set(b, x);
        }
        prevCtx = t.input + t.cacheRead + t.cacheWrite;
      }
    }
  } catch {}
  const rate = (a, b) => { let n = 0, h = 0; for (const [k, v] of bins) if (k >= a && k < b) { n += v[0]; h += v[1]; } return { n, rate: n ? h / n : null }; };
  // 从 1 分钟起往后扫：第一个「样本≥5 且命中率<50%」的 0.5 分钟格，就是寿命上限
  let ttl = null;
  for (let g = 1; g < 60; g += 0.5) { const r = rate(g, g + 0.5); if (r.n >= 5 && r.rate < 0.5) { ttl = g; break; } }
  const v = { minutes: ttl || 5, measured: !!ttl, before: rate(0, ttl || 5), after: rate(ttl || 5, 60) };
  ttlCache = { t: Date.now(), v };
  return v;
}

// 下一轮会不会因为「前缀变了」而读不到缓存：注入的工作区文件（AGENTS.md / MEMORY.md …）在上一轮之后被修改过
function prefixChanges(report) {
  const out = [];
  if (!report) return out;
  const since = Date.parse(report.generatedAt) || report.generatedAt || 0;
  for (const f of report.injectedWorkspaceFiles || []) {
    if (f.missing || !f.path) continue;
    try { const st = fs.statSync(f.path); if (st.mtimeMs > since + 1000) out.push({ name: f.name, at: st.mtimeMs }); } catch {}
  }
  return out;
}

module.exports = { turnsOf, summarize, calibrateTtl, prefixChanges };
