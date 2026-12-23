'use strict';
// GenTeam artifact reader: parse saved Markdown + YAML front matter and render a standalone,
// self-contained reading page. The original .md file is never modified.
const fs = require('node:fs');
const path = require('node:path');

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s).replace(/\n/g, ' '); }

function parseFrontMatter(text) {
  let src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!src.startsWith('---\n')) return { meta: {}, body: src };
  const end = src.indexOf('\n---\n', 4);
  if (end < 0) return { meta: {}, body: src };
  const raw = src.slice(4, end);
  const body = src.slice(end + 5).replace(/^\n+/, '');
  const meta = {};
  for (const line of raw.split('\n')) {
    const m = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    try {
      if (v.startsWith('"') || v.startsWith('[') || v.startsWith('{') || v === 'true' || v === 'false' || /^-?\d+(\.\d+)?$/.test(v)) v = JSON.parse(v);
    } catch {}
    meta[m[1]] = v;
  }
  return { meta, body };
}

function renderInline(input) {
  let s = String(input == null ? '' : input);
  const tokens = [];
  const hold = html => { tokens.push(html); return '\u0001' + (tokens.length - 1) + '\u0001'; };
  // Protect inline code first so emphasis/link rules cannot rewrite it.
  s = s.replace(/\x60([^\x60\n]+)\x60/g, (_, code) => hold('<code>' + escapeHtml(code) + '</code>'));
  s = s.replace(/\\\|/g, '\u0002');
  s = escapeHtml(s);
  s = s.replace(/\u0002/g, '|');
  // Agents commonly use <br> inside table cells; it is the only raw HTML we intentionally allow.
  s = s.replace(/&lt;br\s*\/?&gt;/gi, '<br>');
  // Markdown links first.
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    return hold('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
  });
  // Bare URLs (avoid touching href attributes already produced above).
  s = s.replace(/(^|[\s(（">])(https?:\/\/[^\s<)）"]+)/g, (m, pre, url) => pre + '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
  s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => tokens[+i] || '');
  return s;
}

function leadingIndent(line) {
  const m = String(line).match(/^[ \t]*/);
  return (m ? m[0] : '').replace(/\t/g, '  ').length;
}
function listMatch(line) {
  const m = String(line).match(/^(\s*)([-*+•]|\d+[.)])\s+(.*)$/);
  if (!m) return null;
  const ordered = /^\d/.test(m[2]);
  return { indent: leadingIndent(line), ordered, start: ordered ? parseInt(m[2], 10) || 1 : 1, text: m[3] };
}
function splitTableRow(line) {
  let s = String(line).trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '', code = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\x60') { code = !code; cur += ch; continue; }
    if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; continue; }
    if (ch === '|' && !code) { cells.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
function isTableSeparator(line) {
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c.replace(/\s/g, '')));
}
function isBlockStart(lines, i) {
  const ln = lines[i] || '';
  if (!ln.trim()) return true;
  if (/^\s*\x60{3}/.test(ln)) return true;
  if (/^#{1,6}\s+/.test(ln)) return true;
  if (/^\s*>/.test(ln)) return true;
  if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(ln)) return true;
  if (listMatch(ln)) return true;
  if (ln.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) return true;
  return false;
}

function renderMarkdown(markdown, options) {
  const opts = options || {};
  const collectToc = opts.collectToc !== false;
  const lines = String(markdown || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let headingSeq = 0;
  const toc = [];

  function renderBlocks(start, end) {
    let out = [];
    let i = start;
    while (i < end) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      // Fenced code block
      const fence = line.match(/^\s*\x60{3}([\w.+-]*)\s*$/);
      if (fence) {
        const lang = fence[1] || '';
        const code = [];
        i++;
        while (i < end && !/^\s*\x60{3}\s*$/.test(lines[i])) code.push(lines[i++]);
        if (i < end) i++;
        out.push('<div class="code-block"><div class="code-head"><span>' + escapeHtml(lang || 'code') +
          '</span><button type="button" class="copy-code" data-copy-code="1">复制代码</button></div><pre><code>' +
          escapeHtml(code.join('\n')) + '</code></pre></div>');
        continue;
      }

      // Heading
      const h = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (h) {
        const level = h[1].length;
        const id = 'sec-' + (++headingSeq);
        const inner = renderInline(h[2]);
        if (level >= 2 && level <= 4 && collectToc) toc.push({ level, id, text: h[2].replace(/[*\x60_~]/g, '').trim() });
        out.push('<h' + level + ' id="' + id + '">' + inner + '</h' + level + '>');
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('<hr>'); i++; continue; }

      // Table
      if (line.includes('|') && i + 1 < end && isTableSeparator(lines[i + 1])) {
        const headers = splitTableRow(line);
        const sep = splitTableRow(lines[i + 1]);
        const aligns = sep.map(c => {
          c = c.trim();
          if (/^:.*:$/.test(c)) return 'center';
          if (/:$/.test(c)) return 'right';
          return 'left';
        });
        i += 2;
        const rows = [];
        while (i < end && lines[i].trim() && lines[i].includes('|') && !/^\s*#/.test(lines[i])) {
          rows.push(splitTableRow(lines[i])); i++;
        }
        let t = '<div class="table-wrap"><table><thead><tr>';
        headers.forEach((cell, idx) => { t += '<th style="text-align:' + (aligns[idx] || 'left') + '">' + renderInline(cell) + '</th>'; });
        t += '</tr></thead><tbody>';
        rows.forEach(r => {
          t += '<tr>';
          for (let c = 0; c < headers.length; c++) t += '<td style="text-align:' + (aligns[c] || 'left') + '">' + renderInline(r[c] || '') + '</td>';
          t += '</tr>';
        });
        t += '</tbody></table></div>';
        out.push(t);
        continue;
      }

      // Blockquote (consecutive > lines, recursively formatted)
      if (/^\s*>/.test(line)) {
        const q = [];
        while (i < end && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
        out.push('<blockquote>' + renderBlocksFromLines(q) + '</blockquote>');
        continue;
      }

      // Lists, including nested indentation
      const lm = listMatch(line);
      if (lm) {
        const res = parseList(i, lm.indent, lm.ordered);
        out.push(res.html);
        i = res.idx;
        continue;
      }

      // Paragraph: preserve source line breaks (many reports use single newlines deliberately)
      const para = [];
      while (i < end && lines[i].trim() && !isBlockStart(lines, i)) para.push(lines[i++]);
      if (para.length) out.push('<p>' + para.map(renderInline).join('<br>') + '</p>');
      else { out.push('<p>' + renderInline(lines[i++]) + '</p>'); }
    }
    return out.join('\n');
  }

  // Render an arbitrary list of lines with a temporary line buffer (used for blockquotes).
  function renderBlocksFromLines(buffer) {
    const saved = lines.slice();
    lines.length = 0;
    for (const x of buffer) lines.push(x);
    const html = renderBlocks(0, lines.length);
    lines.length = 0;
    for (const x of saved) lines.push(x);
    return html;
  }

  function parseList(idx, baseIndent, ordered) {
    const items = [];
    let startNum = 1;
    while (idx < lines.length) {
      // Skip blank lines only when the list continues at this level or deeper.
      if (!lines[idx].trim()) {
        let j = idx + 1;
        while (j < lines.length && !lines[j].trim()) j++;
        if (j >= lines.length) break;
        const nm = listMatch(lines[j]);
        if (nm && nm.indent >= baseIndent) { idx = j; continue; }
        break;
      }
      const m = listMatch(lines[idx]);
      if (!m || m.indent < baseIndent) break;
      if (m.indent > baseIndent) break;
      if (m.ordered !== ordered) break;
      if (items.length === 0) startNum = m.start;
      let textParts = [m.text];
      let nested = [];
      idx++;
      while (idx < lines.length) {
        const ln = lines[idx];
        if (!ln.trim()) {
          let j = idx + 1;
          while (j < lines.length && !lines[j].trim()) j++;
          if (j >= lines.length) break;
          const nm = listMatch(lines[j]);
          const indNext = leadingIndent(lines[j]);
          if ((nm && nm.indent > baseIndent) || (!nm && indNext > baseIndent + 1)) { idx++; continue; }
          break;
        }
        const nm = listMatch(ln);
        const ind = leadingIndent(ln);
        if (nm) {
          if (nm.indent <= baseIndent) break;
          const child = parseList(idx, nm.indent, nm.ordered);
          nested.push(child.html);
          idx = child.idx;
          continue;
        }
        if (ind > baseIndent) {
          textParts.push(ln.replace(/^\s*/, ''));
          idx++;
          continue;
        }
        break;
      }
      let itemHtml = renderInline(textParts.join('\n')).replace(/\n/g, '<br>');
      itemHtml = itemHtml.replace(/^\[( |x|X)\]\s+/, (m, mark) => '<input type="checkbox" disabled' + (mark.toLowerCase() === 'x' ? ' checked' : '') + '> ');
      items.push('<li>' + itemHtml + nested.join('') + '</li>');
    }
    return { html: (ordered ? '<ol' + (startNum !== 1 ? ' start="' + startNum + '"' : '') + '>' : '<ul>') + items.join('') + (ordered ? '</ol>' : '</ul>'), idx };
  }

  const html = renderBlocks(0, lines.length);
  return { html, toc };
}

function formatDate(iso) {
  const s = String(iso || '');
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
  return m ? m[1] + ' ' + m[2] : (s || '未知时间');
}
function initialOf(name) {
  const s = String(name || 'G').trim();
  return s ? [...s][0].toUpperCase() : 'G';
}
function renderToc(toc) {
  if (!toc || !toc.length) return '';
  const minLevel = Math.min.apply(null, toc.map(x => x.level));
  return '<ul>' + toc.map(x => '<li class="lv' + (x.level - minLevel) + '"><a href="#' + x.id + '">' + escapeHtml(x.text) + '</a></li>').join('') + '</ul>';
}

function renderArtifactPage({ text, filePath, rawUrl, downloadUrl }) {
  const parsed = parseFrontMatter(text);
  const meta = parsed.meta || {};
  const rendered = renderMarkdown(parsed.body);
  const member = String(meta.member || meta.member_id || 'GenTeam 成员');
  const role = String(meta.role || '');
  const topic = String(meta.topic || '');
  const model = String(meta.model || '');
  const thinking = String(meta.thinking || '');
  const date = formatDate(meta.date);
  const chars = Number(meta.chars) || [...String(parsed.body || '')].length;
  const readMin = Math.max(1, Math.round(chars / 500));
  const filename = path.basename(String(filePath || 'output.md'));
  const sha = String(meta.sha256 || '');
  const tocHtml = renderToc(rendered.toc);
  const rawHref = escapeAttr(rawUrl || '#');
  const dlHref = escapeAttr(downloadUrl || rawUrl || '#');
  const pageTitle = member + ' · ' + (topic || 'GenTeam 完整原文');

  const head = '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<meta name="color-scheme" content="light dark">' +
    '<title>' + escapeHtml(pageTitle) + '</title>' +
    '<style>' + STYLE + '</style></head><body>' +
    '<div class="progress-wrap"><div class="progress-bar" id="progressBar"></div></div>' +
    '<header class="topbar"><div class="topbar-inner">' +
    '<div class="top-left"><button type="button" class="icon-btn" id="closeBtn" title="关闭页面" aria-label="关闭页面">✕</button>' +
    '<div class="crumb"><span class="spark">✦</span><b>GenTeam</b><span class="slash">/</span><span>完整原文</span></div></div>' +
    '<div class="top-actions">' +
    '<button type="button" class="btn" id="copyBtn">复制正文</button>' +
    '<a class="btn" href="' + dlHref + '" download>下载 Markdown</a>' +
    '<a class="btn ghost" href="' + rawHref + '" target="_blank" rel="noopener">原始源码</a>' +
    '<button type="button" class="btn theme-btn" id="themeBtn" title="切换主题" aria-label="切换主题">🌙</button>' +
    '</div></div></header>';

  const sidebar = '<aside class="sidebar">' +
    '<section class="member-card">' +
      '<div class="eyebrow">已完成 · 完整原文</div>' +
      '<div class="member-row"><div class="avatar">' + escapeHtml(initialOf(member)) + '</div><div class="member-info">' +
        '<div class="member-name">' + escapeHtml(member) + '</div>' +
        (role ? '<div class="member-role">' + escapeHtml(role) + '</div>' : '') +
      '</div></div>' +
      (topic ? '<div class="topic"><span>任务</span><div>' + escapeHtml(topic) + '</div></div>' : '') +
      '<dl class="meta-list">' +
        '<div><dt>完成时间</dt><dd>' + escapeHtml(date) + '</dd></div>' +
        '<div><dt>全文</dt><dd>' + chars.toLocaleString('en-US') + ' 字符</dd></div>' +
        '<div><dt>预计阅读</dt><dd>' + readMin + ' 分钟</dd></div>' +
        (model ? '<div><dt>模型</dt><dd class="mono">' + escapeHtml(model) + '</dd></div>' : '') +
        (thinking ? '<div><dt>思考强度</dt><dd>' + escapeHtml(thinking) + '</dd></div>' : '') +
      '</dl>' +
    '</section>' +
    (tocHtml ? '<nav class="toc" aria-label="文内目录"><div class="toc-head">目录 <span>' + rendered.toc.length + '</span></div>' + tocHtml + '</nav>' : '') +
    '</aside>';

  const mobileToc = tocHtml ? '<details class="toc-mobile"><summary>文内目录（' + rendered.toc.length + ' 节）</summary>' + tocHtml + '</details>' : '';

  const article = '<div class="article-col">' + mobileToc +
    '<article class="article" id="article"><div class="article-body" id="articleBody">' + rendered.html + '</div>' +
    '<footer class="doc-footer"><div class="footer-line"><span>完整原文未删节</span><span class="dot">·</span><span>' + escapeHtml(filename) + '</span></div>' +
    (sha ? '<div class="footer-hash" title="原文 SHA-256">SHA-256 ' + escapeHtml(sha) + '</div>' : '') +
    '<div class="footer-links"><a href="' + rawHref + '" target="_blank" rel="noopener">查看原始 Markdown</a><a href="' + dlHref + '" download>下载 .md</a></div></footer>' +
    '</article></div>';

  const body = '<main class="shell">' + sidebar + article + '</main>' +
    '<button type="button" class="to-top" id="toTop" title="回到顶部" aria-label="回到顶部">↑</button>' +
    '<div class="toast" id="toast"></div>';

  const script = '<script>' + CLIENT_JS + '</script>';
  return head + body + script + '</body></html>';
}

const STYLE = `
:root{--bg:#f6f7fb;--panel:#fff;--panel2:#fbfbfd;--fg:#18181b;--fg2:#3f3f46;--mut:#71717a;--bd:#e6e6ea;--bd2:#efeff3;--acc:#5b5bd6;--acc2:#8b5cf6;--sel:rgba(99,102,241,.09);--code:#f4f4f6;--mark:#fde68a;--shadow:0 1px 2px rgba(15,23,42,.04),0 12px 36px rgba(15,23,42,.07);--ok:#059669}
[data-theme=dark]{--bg:#0e0e12;--panel:#17171d;--panel2:#1b1b22;--fg:#ededf2;--fg2:#c7c7d0;--mut:#9696a4;--bd:#292932;--bd2:#22222a;--acc:#9aa0ff;--acc2:#b79cff;--sel:rgba(129,140,248,.15);--code:#22222b;--mark:#6b5300;--shadow:0 1px 2px rgba(0,0,0,.35),0 18px 48px rgba(0,0,0,.35);--ok:#34d399}
[data-theme=sepia]{--bg:#f2ebdb;--panel:#faf5e9;--panel2:#f5eddc;--fg:#392d1e;--fg2:#594935;--mut:#7e6b4c;--bd:#dfd1b3;--bd2:#e8dcc4;--acc:#8b5a1a;--acc2:#a56f25;--sel:rgba(154,91,19,.11);--code:#e8d9b9;--mark:#f4d476;--shadow:0 1px 2px rgba(70,45,10,.07),0 14px 38px rgba(70,45,10,.10);--ok:#15803d}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;background:var(--bg);color:var(--fg);font:15.5px/1.82 "Inter","Segoe UI Variable","Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;-webkit-font-smoothing:antialiased;transition:background .2s,color .2s}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
button{font:inherit;color:inherit;cursor:pointer}
::-webkit-scrollbar{width:10px;height:10px}::-webkit-scrollbar-thumb{background:var(--bd);border-radius:10px;border:3px solid transparent;background-clip:content-box}
::selection{background:var(--mark);color:#111}
.progress-wrap{position:fixed;left:0;right:0;top:0;height:3px;z-index:60;background:transparent}.progress-bar{height:100%;width:0;background:linear-gradient(90deg,var(--acc),var(--acc2));transition:width .08s linear}
.topbar{position:sticky;top:0;z-index:50;background:color-mix(in srgb,var(--bg) 84%,transparent);backdrop-filter:blur(14px);border-bottom:1px solid var(--bd)}
.topbar-inner{max-width:1240px;margin:0 auto;min-height:58px;padding:8px 20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.top-left{display:flex;align-items:center;gap:10px;min-width:0}.crumb{display:flex;align-items:center;gap:7px;font-size:13px;color:var(--mut);white-space:nowrap}.crumb b{color:var(--fg);font-weight:650}.crumb .slash{opacity:.45}.crumb .spark{color:var(--acc);font-size:16px}
.icon-btn{width:34px;height:34px;border:1px solid transparent;background:transparent;border-radius:10px;color:var(--mut);display:grid;place-items:center}.icon-btn:hover{background:var(--sel);color:var(--fg)}
.top-actions{display:flex;align-items:center;gap:7px;margin-left:auto;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:34px;padding:0 12px;border:1px solid var(--bd);background:var(--panel);border-radius:9px;font-size:12.5px;font-weight:600;white-space:nowrap;transition:transform .12s,border-color .12s,background .12s}.btn:hover{text-decoration:none;border-color:var(--acc);background:var(--panel2)}.btn:active{transform:translateY(1px)}.btn.ghost{color:var(--mut);font-weight:500}.theme-btn{width:36px;padding:0}
.shell{max-width:1240px;margin:0 auto;padding:26px 20px 72px;display:grid;grid-template-columns:268px minmax(0,1fr);gap:24px;align-items:start}
.sidebar{position:sticky;top:78px;display:flex;flex-direction:column;gap:14px;max-height:calc(100vh - 100px)}
.member-card,.toc{background:var(--panel);border:1px solid var(--bd);border-radius:16px;box-shadow:var(--shadow)}
.member-card{padding:18px}.eyebrow{font-size:11px;font-weight:750;letter-spacing:.10em;text-transform:uppercase;color:var(--acc);margin-bottom:13px}
.member-row{display:flex;align-items:center;gap:12px}.avatar{width:44px;height:44px;border-radius:13px;display:grid;place-items:center;color:#fff;font-weight:800;font-size:19px;background:linear-gradient(135deg,var(--acc),var(--acc2));box-shadow:0 6px 18px color-mix(in srgb,var(--acc) 32%,transparent);flex:0 0 auto}
.member-name{font-size:16px;font-weight:700;line-height:1.3}.member-role{font-size:12px;color:var(--mut);margin-top:2px}
.topic{margin-top:14px;padding:10px 11px;border:1px solid var(--bd2);background:var(--panel2);border-radius:10px;font-size:12px;line-height:1.55;color:var(--fg2)}.topic span{display:block;font-size:10.5px;font-weight:700;color:var(--mut);letter-spacing:.06em;margin-bottom:3px}
.meta-list{margin:14px 0 0;padding:12px 0 0;border-top:1px solid var(--bd2);font-size:12px}.meta-list>div{display:flex;justify-content:space-between;gap:10px;padding:4px 0}.meta-list dt{color:var(--mut);flex:0 0 auto}.meta-list dd{margin:0;text-align:right;color:var(--fg2);min-width:0;overflow-wrap:anywhere}.mono{font-family:"JetBrains Mono","Cascadia Code",Consolas,monospace;font-size:11px;line-height:1.45}
.toc{padding:14px 8px 10px;overflow:auto;min-height:0}.toc-head{font-size:12px;font-weight:700;color:var(--fg2);padding:0 9px 8px;display:flex;justify-content:space-between}.toc-head span{color:var(--mut);font-weight:500}.toc ul{list-style:none;margin:0;padding:0}.toc li{margin:1px 0}.toc li a{display:block;padding:6px 9px;border-radius:8px;color:var(--fg2);font-size:12.5px;line-height:1.45;border-left:2px solid transparent}.toc li a:hover{background:var(--sel);text-decoration:none;color:var(--fg)}.toc li a.active{background:var(--sel);color:var(--acc);border-left-color:var(--acc);font-weight:650}.toc .lv1{padding-left:12px}.toc .lv2{padding-left:24px}.toc .lv3{padding-left:36px}.toc .lv1 a{font-size:12px;color:var(--mut)}
.toc-mobile{display:none;margin-bottom:14px;background:var(--panel);border:1px solid var(--bd);border-radius:13px;padding:10px 13px;box-shadow:var(--shadow)}.toc-mobile summary{cursor:pointer;font-size:13px;font-weight:650}.toc-mobile ul{list-style:none;padding:0;margin:8px 0 0}.toc-mobile li{padding:3px 0}.toc-mobile .lv1{padding-left:12px}.toc-mobile .lv2{padding-left:24px}
.article-col{min-width:0}.article{background:var(--panel);border:1px solid var(--bd);border-radius:18px;box-shadow:var(--shadow);padding:38px 46px 30px}
.article-body{font-size:15.5px;line-height:1.86;color:var(--fg);overflow-wrap:anywhere}.article-body>*:first-child{margin-top:0}.article-body>*:last-child{margin-bottom:0}
.article-body h1,.article-body h2,.article-body h3,.article-body h4,.article-body h5,.article-body h6{scroll-margin-top:82px;line-height:1.36;letter-spacing:-.015em;font-weight:750;color:var(--fg)}
.article-body h1{font-size:1.85em;margin:0 0 .7em;padding-bottom:.35em;border-bottom:1px solid var(--bd2)}
.article-body h2{font-size:1.42em;margin:1.65em 0 .6em;padding-bottom:.28em;border-bottom:1px solid var(--bd2)}
.article-body h3{font-size:1.16em;margin:1.45em 0 .5em}.article-body h4{font-size:1.02em;margin:1.25em 0 .4em;color:var(--fg2)}.article-body h5,.article-body h6{font-size:.96em;margin:1.1em 0 .35em;color:var(--mut)}
.article-body p{margin:.65em 0}.article-body strong{font-weight:750;color:var(--fg)}.article-body em{font-style:italic}.article-body del{opacity:.65}
.article-body a{word-break:break-word;border-bottom:1px solid color-mix(in srgb,var(--acc) 32%,transparent)}.article-body a:hover{text-decoration:none;border-bottom-color:var(--acc)}
.article-body ul,.article-body ol{margin:.55em 0 1em;padding-left:1.5em}.article-body li{margin:.28em 0;padding-left:.12em}.article-body li>ul,.article-body li>ol{margin:.25em 0 .35em}.article-body li::marker{color:var(--acc)}
.article-body blockquote{margin:1em 0;padding:12px 16px;border-left:4px solid var(--acc);background:var(--sel);border-radius:0 10px 10px 0;color:var(--fg2)}.article-body blockquote p{margin:.35em 0}
.article-body hr{border:none;border-top:1px solid var(--bd);margin:1.6em 0}
.article-body code{background:var(--code);border:1px solid color-mix(in srgb,var(--fg) 8%,transparent);border-radius:5px;padding:.08em .36em;font:0.86em/1.55 "JetBrains Mono","Cascadia Code",Consolas,monospace;overflow-wrap:anywhere}
.article-body pre{margin:0;padding:14px 16px;overflow:auto;background:var(--code);border:0;border-radius:0 0 10px 10px;font:12.5px/1.65 "JetBrains Mono","Cascadia Code",Consolas,monospace}.article-body pre code{background:none;border:none;padding:0;font-size:inherit;overflow-wrap:normal}
.code-block{margin:.9em 0 1.15em;border:1px solid var(--bd);border-radius:11px;overflow:hidden;background:var(--code)}.code-head{display:flex;align-items:center;justify-content:space-between;padding:6px 10px 6px 13px;background:var(--panel2);border-bottom:1px solid var(--bd);font-size:11px;color:var(--mut);text-transform:uppercase;letter-spacing:.05em}.copy-code{border:1px solid var(--bd);background:var(--panel);border-radius:6px;padding:2px 8px;font-size:11px;color:var(--fg2);text-transform:none;letter-spacing:0}.copy-code:hover{border-color:var(--acc);color:var(--acc)}
.table-wrap{margin:1em 0 1.25em;overflow-x:auto;border:1px solid var(--bd);border-radius:11px;background:var(--panel)}.article-body table{width:100%;border-collapse:collapse;font-size:13px;line-height:1.62;margin:0}.article-body th,.article-body td{padding:9px 11px;border-right:1px solid var(--bd2);border-bottom:1px solid var(--bd2);vertical-align:top;min-width:105px}.article-body th:last-child,.article-body td:last-child{border-right:0}.article-body tbody tr:last-child td{border-bottom:0}.article-body th{background:var(--panel2);font-weight:700;color:var(--fg);white-space:nowrap}.article-body tbody tr:nth-child(even) td{background:color-mix(in srgb,var(--panel2) 55%,transparent)}
.doc-footer{margin-top:34px;padding-top:18px;border-top:1px solid var(--bd2);font-size:11.5px;color:var(--mut)}.footer-line{display:flex;gap:7px;flex-wrap:wrap}.footer-line .dot{opacity:.5}.footer-hash{margin-top:8px;font-family:"JetBrains Mono",Consolas,monospace;font-size:10.5px;word-break:break-all;opacity:.78}.footer-links{margin-top:11px;display:flex;gap:16px}.footer-links a{font-weight:600}
.to-top{position:fixed;right:22px;bottom:22px;width:40px;height:40px;border:1px solid var(--bd);background:var(--panel);border-radius:12px;box-shadow:var(--shadow);color:var(--fg2);font-size:17px;opacity:0;pointer-events:none;transform:translateY(8px);transition:all .18s;z-index:40}.to-top.show{opacity:1;pointer-events:auto;transform:none}.to-top:hover{border-color:var(--acc);color:var(--acc)}
.toast{position:fixed;left:50%;bottom:26px;transform:translate(-50%,12px);background:var(--fg);color:var(--bg);padding:8px 14px;border-radius:9px;font-size:12.5px;opacity:0;pointer-events:none;transition:all .18s;z-index:80}.toast.show{opacity:1;transform:translate(-50%,0)}
@media(max-width:980px){.shell{grid-template-columns:1fr;padding-top:18px}.sidebar{position:static;max-height:none}.sidebar .toc{display:none}.toc-mobile{display:block}.article{padding:28px 26px 24px}.member-card{padding:15px}.meta-list{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:18px}.topic{margin-top:11px}}
@media(max-width:640px){.topbar-inner{padding:7px 12px;gap:8px}.crumb{font-size:12px}.top-actions{width:100%;margin-left:0;gap:6px;overflow-x:auto;padding-bottom:2px}.btn{height:32px;padding:0 10px;font-size:12px}.shell{padding:12px 10px 60px;gap:12px}.article{padding:22px 17px 20px;border-radius:15px}.article-body{font-size:14.8px;line-height:1.8}.article-body h1{font-size:1.52em}.article-body h2{font-size:1.28em}.meta-list{grid-template-columns:1fr}.to-top{right:14px;bottom:14px}.toc-mobile{margin-bottom:0}}
@media print{.topbar,.sidebar,.toc-mobile,.to-top,.progress-wrap,.toast,.footer-links{display:none!important}.shell{display:block;max-width:none;padding:0}.article{border:0;box-shadow:none;padding:0}.article-body{font-size:11pt;line-height:1.65}.article-body h1,.article-body h2{break-after:avoid}.table-wrap{overflow:visible}.article-body table{font-size:9.5pt}}
`;

const CLIENT_JS = `
(function(){
  var root=document.documentElement;
  var THEMES=['light','dark','sepia'],ICON={light:'☀️',dark:'🌙',sepia:'📜'},TNAME={light:'浅色',dark:'深色',sepia:'护眼'};
  var themeBtn=document.getElementById('themeBtn');
  function setTheme(t,quiet){
    if(THEMES.indexOf(t)<0)t='light';
    root.dataset.theme=t;
    try{localStorage.theme=t;}catch(e){}
    if(themeBtn){themeBtn.textContent=ICON[t];themeBtn.title='主题：'+TNAME[t]+'（点击切换）';}
  }
  var saved='';try{saved=localStorage.theme||'';}catch(e){}
  setTheme(saved||(window.matchMedia&&matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'),true);
  if(themeBtn)themeBtn.addEventListener('click',function(){
    var cur=root.dataset.theme||'light';setTheme(THEMES[(THEMES.indexOf(cur)+1)%THEMES.length]);
  });
  var closeBtn=document.getElementById('closeBtn');
  if(closeBtn)closeBtn.addEventListener('click',function(){
    if(window.opener||window.history.length<=1){window.close();}
    if(!document.hidden){try{history.back();}catch(e){}}
  });
  function toast(msg){
    var t=document.getElementById('toast');if(!t)return;
    t.textContent=msg;t.classList.add('show');clearTimeout(t._tm);
    t._tm=setTimeout(function(){t.classList.remove('show');},1800);
  }
  function copyText(text,btn,doneMsg){
    function ok(){if(btn){var old=btn._old||btn.textContent;btn._old=old;btn.textContent='已复制';clearTimeout(btn._tm);btn._tm=setTimeout(function(){btn.textContent=old;},1400);}toast(doneMsg||'已复制');}
    if(navigator.clipboard&&navigator.clipboard.writeText){
      navigator.clipboard.writeText(text).then(ok).catch(function(){fallback();});
    }else{fallback();}
    function fallback(){
      try{
        var ta=document.createElement('textarea');ta.value=text;ta.setAttribute('readonly','');ta.style.position='fixed';ta.style.left='-9999px';
        document.body.appendChild(ta);ta.select();document.execCommand('copy');document.body.removeChild(ta);ok();
      }catch(e){toast('复制失败，请手动选择文本');}
    }
  }
  var copyBtn=document.getElementById('copyBtn');
  if(copyBtn)copyBtn.addEventListener('click',function(){
    var body=document.getElementById('articleBody');
    copyText(body?body.innerText:'',copyBtn,'正文已复制');
  });
  document.addEventListener('click',function(e){
    var b=e.target.closest&&e.target.closest('[data-copy-code]');
    if(!b)return;
    var pre=b.closest('.code-block')&&b.closest('.code-block').querySelector('code');
    copyText(pre?pre.innerText:'',b,'代码已复制');
  });
  var bar=document.getElementById('progressBar'),toTop=document.getElementById('toTop'),article=document.getElementById('article'),tocLinks=[].slice.call(document.querySelectorAll('.toc a[href^="#"]')),headings=[];
  tocLinks.forEach(function(a){var el=document.getElementById(a.getAttribute('href').slice(1));if(el)headings.push({a:a,el:el});});
  var ticking=false;
  function onScroll(){
    if(ticking)return;ticking=true;requestAnimationFrame(function(){
      ticking=false;
      var h=document.documentElement.scrollHeight-window.innerHeight;
      var p=h>0?Math.min(100,Math.max(0,window.scrollY/h*100)):0;
      if(bar)bar.style.width=p.toFixed(1)+'%';
      if(toTop)toTop.classList.toggle('show',window.scrollY>520);
      var cur=null;
      for(var i=0;i<headings.length;i++){
        if(headings[i].el.getBoundingClientRect().top<=120)cur=headings[i];else break;
      }
      if(!cur&&headings.length&&headings[0].el.getBoundingClientRect().top<window.innerHeight*0.6)cur=headings[0];
      tocLinks.forEach(function(a){a.classList.remove('active');});
      if(cur)cur.a.classList.add('active');
    });
  }
  window.addEventListener('scroll',onScroll,{passive:true});
  window.addEventListener('resize',onScroll);
  onScroll();
  if(toTop)toTop.addEventListener('click',function(){window.scrollTo({top:0,behavior:'smooth'});});
})();
`;

module.exports = { parseFrontMatter, renderMarkdown, renderArtifactPage, escapeHtml };
