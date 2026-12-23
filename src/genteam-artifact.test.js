const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { parseFrontMatter, renderMarkdown, renderArtifactPage } = require('./genteam-artifact');

test('parses YAML front matter and keeps the complete body', () => {
  const src = ['---','date: "2026-12-20T15:56:58+08:00"','member: "Astra"','chars: 12','---','','# 标题','正文最后一句。'].join('\n');
  const r = parseFrontMatter(src);
  assert.equal(r.meta.member, 'Astra');
  assert.equal(r.meta.chars, 12);
  assert.equal(r.body, '# 标题\n正文最后一句。');
});

test('renders headings, tables, nested lists, code and safe line breaks', () => {
  const md = [
    '# 主标题',
    '',
    '## 第一节',
    '',
    '| 项目 | 结果 |',
    '| :--- | ---: |',
    '| A | **通过** |',
    '| B | 第一行<br>第二行 |',
    '',
    '- 父项',
    '  - 子项 1',
    '  - 子项 2',
    '- 第二项',
    '',
    '\x60\x60\x60js',
    'const x = 1 < 2;',
    '\x60\x60\x60',
    '',
    '链接：[示例](https://example.com/a?x=1&y=2)',
  ].join('\n');
  const r = renderMarkdown(md);
  assert.match(r.html, /<h1 id="sec-1">主标题<\/h1>/);
  assert.match(r.html, /<table>/);
  assert.match(r.html, /<strong>通过<\/strong>/);
  assert.match(r.html, /第一行<br>第二行/);
  assert.match(r.html, /<ul><li>父项<ul><li>子项 1<\/li><li>子项 2<\/li><\/ul><\/li><li>第二项<\/li><\/ul>/);
  assert.match(r.html, /const x = 1 &lt; 2;/);
  assert.equal(r.html.includes('<a href="<a'), false, 'generated links must not be autolinked twice');
  assert.match(r.html, /href="https:\/\/example\.com\/a\?x=1&amp;y=2"/);
  assert.ok(r.toc.some(x => x.text === '第一节'));
});

test('escapes raw HTML while preserving only <br>', () => {
  const r = renderMarkdown('普通 <script>alert(1)</script> 文本<br>换行');
  assert.equal(r.html.includes('<script>'), false);
  assert.equal(r.html.includes('&lt;script&gt;'), true);
  assert.equal(r.html.includes('<br>换行'), true);
});

test('renders a complete standalone reading page for saved GenTeam output', () => {
  const file = '/opt/claw-runtime/workspace/genteam_outputs/2026-12-20/re-do-above-requirement-task-asof-2026-12-20-14-/carbon_google-vertex-gemini-4-carbon_r-mxvjyvnb-d3ba53.md';
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  const html = renderArtifactPage({ text, filePath: file, rawUrl: '/api/genteam/artifact?path=x&raw=1', downloadUrl: '/api/genteam/artifact?path=x&raw=1&download=1' });
  assert.equal(html.includes('<!doctype html>'), true);
  assert.equal(html.includes('GenTeam'), true);
  assert.equal(html.includes('Carbon'), true);
  assert.equal(html.includes('Strategist / 战略家'), true);
  assert.equal(html.includes('11,138 字符'), true);
  assert.equal(html.includes('本地工作区'), true, 'tail of the report must be rendered');
  assert.equal(html.includes('完整原文未删节'), true);
  assert.equal(html.includes('href="/api/genteam/artifact?path=x&amp;raw=1"'), true);
  assert.equal(html.includes('</html>'), true);
});
