// 缓存命中率 / 输出速度 / 缓存寿命校准（纯本地，读 DeepSeek Harness 会话事件）
// 每次模型调用 = 一个 step：step/start.time = 请求开始；assistant/message.time = 完成；usage 在 assistant/message 上。
// DSH TokenUsage 各项互斥：inputTokens = 未命中缓存的输入，cacheReadTokens / cacheWriteTokens 单列。
'use strict';

function turnsOf(events, sinceMs) {
  const out = []; let prev = null, sinceUser = true; const stepStart = new Map();
  for (const e of events || []) {
    const d = e.data || {};
    if (e.type === 'compaction/end' || e.type === 'compaction/summary') { prev = null; continue; }
    if (e.type === 'user/message' && d.role === 'user' && (!d.source || d.source.kind === 'user')) { sinceUser = true; continue; }
    if (e.type === 'request/header' && d.header && d.header.config) { stepStart.model = d.header.config.model; continue; }
    if (e.type === 'step/start') { stepStart.set(d.turn + ':' + d.step, e.time); continue; }
    if (e.type !== 'assistant/message' || !d.usage) continue;
    const end = e.time || 0, start = stepStart.get(d.turn + ':' + d.step) || end, model = stepStart.model || '';
    if (sinceMs && end < sinceMs) { prev = { end, ctx: 0, model }; continue; }
    const u = d.usage, inp = u.inputTokens || 0, cr = u.cacheReadTokens || 0, cw = u.cacheWriteTokens || 0, ctx = inp + cr + cw;
    const t = { at: end, start, model, input: inp, cacheRead: cr, cacheWrite: cw, output: u.outputTokens || 0, dur: Math.max(0, end - start),
      hit: ctx ? cr / ctx : 0, gapMin: prev ? (start - prev.end) / 60e3 : null, firstOfRun: sinceUser,
      modelChanged: !!(prev && prev.model && model && prev.model !== model) };
    t.cold = !!(prev && prev.ctx > 5000 && cr < 0.3 * prev.ctx);
    out.push(t); prev = { end, ctx, model }; sinceUser = false;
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

// 按「距上一次调用的间隔」分桶，找命中率从高掉到低的位置。eventLists = 多个会话的事件数组
function calibrateTtl(eventLists, now = Date.now()) {
  const bins = new Map(), since = now - 120 * 864e5;
  for (const evs of eventLists) {
    let prevCtx = 0;
    for (const t of turnsOf(evs, since)) {
      if (t.gapMin !== null && !t.modelChanged && prevCtx > 5000 && t.gapMin < 60) {
        const b = Math.floor(t.gapMin * 2) / 2, x = bins.get(b) || [0, 0];
        x[0]++; if (t.cacheRead >= 0.5 * prevCtx) x[1]++; bins.set(b, x);
      }
      prevCtx = t.input + t.cacheRead + t.cacheWrite;
    }
  }
  const rate = (a, b) => { let n = 0, h = 0; for (const [k, v] of bins) if (k >= a && k < b) { n += v[0]; h += v[1]; } return { n, rate: n ? h / n : null }; };
  let ttl = null;
  for (let g = 1; g < 60; g += 0.5) { const r = rate(g, g + 0.5); if (r.n >= 5 && r.rate < 0.5) { ttl = g; break; } }
  return { minutes: ttl || 5, measured: !!ttl, before: rate(0, ttl || 5), after: rate(ttl || 5, 60) };
}

// 每日用量：{ 'YYYY-MM-DD': { input, output, cache, calls, models } }
const dayKey = ts => { const d = new Date(ts); const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); };
function usageByDay(events) {
  const days = {}; let model = '?';
  for (const e of events || []) {
    const d = e.data || {};
    if (e.type === 'request/header' && d.header && d.header.config) model = d.header.config.model || model;
    if (e.type !== 'assistant/message' || !d.usage) continue;
    const u = d.usage, k = dayKey(e.time), x = days[k] || (days[k] = { input: 0, output: 0, cache: 0, calls: 0, models: {} });
    x.input += u.inputTokens || 0; x.output += u.outputTokens || 0; x.cache += (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0); x.calls++;
    x.models[model] = (x.models[model] || 0) + (u.inputTokens || 0) + (u.outputTokens || 0);
  }
  return days;
}

module.exports = { turnsOf, summarize, calibrateTtl, usageByDay, dayKey };
