// 记忆健康检查（纯本地，不调用模型）
// 参照 Anthropic《Components of agent memory》：每轮注入的顶层要小（Claude Code 只加载 MEMORY.md 前 200 行 / 25 KB 当索引），
// 细节下沉、留链接；记“推断出来的东西”，不记随时能查到的东西。
const fs = require('fs'), path = require('path');
const LIMIT_LINES = 200, LIMIT_BYTES = 25 * 1024;
const tok = s => Math.round(Buffer.byteLength(s, 'utf8') / 3.2);   // 中英混排粗估

function sections(md) {
  const lines = md.split(/\r?\n/), out = []; let cur = { title: '（文件开头）', level: 0, start: 1, lines: [] };
  lines.forEach((l, i) => {
    const m = l.match(/^(#{1,3})\s+(.*)$/);
    if (m && m[1].length <= 2) { if (cur.lines.length || cur.level) out.push(cur); cur = { title: m[2].trim(), level: m[1].length, start: i + 1, lines: [] }; }
    cur.lines.push(l);
  });
  out.push(cur);
  return out.map(s => {
    const text = s.lines.join('\n'), bytes = Buffer.byteLength(text, 'utf8');
    const lookups = (text.match(/\|.*\|/g) || []).length;                                   // 表格行：多为可从磁盘查到的事实
    const paths = (text.match(/[A-Z]:\\[^\s`|]+|`[^`]*\\[^`]*`/g) || []).length;
    const dates = (text.match(/20\d\d-\d\d-\d\d/g) || []).map(d => d).sort();
    const rule = /必须|禁止|never|always|规则|强制|红线|⚠️|🔴/i.test(text);
    let hint = '';
    if (bytes > 1000 && /事故|教训|incident|learned the hard way|根因/i.test(text)) hint = '长篇复盘：建议保留 1–2 句规则，完整经过下沉到 memory/topics/incidents.md';
    else if (lookups >= 5) hint = '含较多表格/清单（多为可从磁盘查到的事实）：建议下沉，顶层只留一行指向';
    else if (bytes > 1600 && rule) hint = '规则段落偏长：按《agent memory》建议，规则写目的、保持简短（越长越难遵守），细节下沉';
    else if (bytes > 1800 && !rule) hint = '段落较长：建议精简成要点，细节下沉';
    else if (paths >= 3 && !rule) hint = '路径/环境细节较多：适合下沉到 topics 文件';
    return { title: s.title, level: s.level, line: s.start, lines: s.lines.length, bytes, tokens: tok(text), rule, lastDate: dates.pop() || null, hint };
  });
}

module.exports = function memHealth(workspace, sysReport) {
  const p = path.join(workspace, 'MEMORY.md');
  let md = ''; try { md = fs.readFileSync(p, 'utf8'); } catch {}
  const bytes = Buffer.byteLength(md, 'utf8'), lines = md.split(/\r?\n/).length;
  const secs = sections(md).sort((a, b) => b.bytes - a.bytes);
  // 其他每轮注入文件（来自 systemPromptReport，若有）
  const injected = (sysReport && sysReport.files || []).map(f => ({ name: f.name, chars: f.chars }));
  // 下层：memory/ 与 tasks/
  const dirStat = d => { let n = 0, b = 0, oldest = null; try { (function w(x) { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const q = path.join(x, e.name); if (e.isDirectory()) w(q); else { const st = fs.statSync(q); n++; b += st.size; if (!oldest || st.mtimeMs < oldest) oldest = st.mtimeMs; } } })(d); } catch {} return { files: n, bytes: b, oldest }; };
  const mem = dirStat(path.join(workspace, 'memory')), tasks = dirStat(path.join(workspace, 'tasks'));
  let browser = 0; try { browser = fs.statSync(path.join(workspace, 'memory_browser.html')).size; } catch {}
  const level = (v, lim) => v <= lim * 0.6 ? 'ok' : v <= lim ? 'warn' : 'bad';
  const st = { lines: level(lines, LIMIT_LINES), bytes: level(bytes, LIMIT_BYTES) };
  const sinkable = secs.filter(s => s.hint).reduce((a, s) => a + s.bytes, 0);
  return {
    path: p, limits: { lines: LIMIT_LINES, bytes: LIMIT_BYTES },
    top: { lines, bytes, tokens: tok(md), status: st, sections: secs, sinkableBytes: sinkable, sinkableTokens: Math.round(sinkable / 3.2) },
    injected,
    lower: { memory: mem, tasks, browserBytes: browser },
    overall: st.lines === 'bad' || st.bytes === 'bad' ? 'bad' : (st.lines === 'warn' || st.bytes === 'warn' || sinkable > bytes * 0.4) ? 'warn' : 'ok',
  };
};
