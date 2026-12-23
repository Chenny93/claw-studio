// StarDive for Claw Studio (Linux server + remote Windows control via cua-flow)
// Original clean-room Node.js implementation following StarDive v0.7.0 public design spec
// (https://github.com/starixs/StarDive) & upstream Freefall (MIT) safety model.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MODES = new Set(['dry-run', 'guide', 'background', 'foreground']);
const DEFAULT_CUA_URL = process.env.CUA_FLOW_URL || 'http://127.0.0.1:28992';
const PLANNER_SESSION_KEY = 'agent:main:stardive-planner';
const MAX_HISTORY = 200;

const BG_ALLOWED_OPS = new Set(['observe', 'fill', 'set', 'click', 'expect', 'wait', 'apply', 'act', 'refresh']);
const FG_ALLOWED_OPS = new Set(['observe', 'fill', 'set', 'click', 'clickAt', 'activate', 'type', 'key', 'scroll', 'expect', 'wait', 'apply', 'act', 'refresh']);
const MUTATING_OPS = new Set(['fill', 'set', 'click', 'clickAt', 'activate', 'type', 'key', 'scroll', 'apply', 'act']);

function sanitizeCuaUrl(raw) {
  const s = String(raw || DEFAULT_CUA_URL).trim().replace(/\/$/, '');
  let u;
  try { u = new URL(s); } catch { throw Error('cua-flow 地址格式无效'); }
  if (!/^https?:$/.test(u.protocol)) throw Error('cua-flow 地址仅支持 http/https');
  return u.origin + u.pathname.replace(/\/$/, '');
}

function redactStep(step) {
  const s = { ...step };
  if (s.op === 'fill' || s.op === 'set') {
    if (s.value !== undefined) {
      const len = [...String(s.value || '')].length;
      s.valuePreview = len ? '[已隐藏输入 · ' + len + ' 字符]' : '';
      delete s.value;
    }
  }
  if (s.op === 'type') {
    if (s.text !== undefined) {
      const len = [...String(s.text || '')].length;
      s.textPreview = len ? '[已隐藏输入 · ' + len + ' 字符]' : '';
      delete s.text;
    }
  }
  return s;
}

function extractJsonObject(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const cand = fenced ? fenced[1].trim() : text;
  try { return JSON.parse(cand); } catch {}
  const first = cand.indexOf('{');
  const last = cand.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(cand.slice(first, last + 1)); } catch {}
  }
  return null;
}

// Built-in offline FixtureApp (similar to StarDive's FixtureApp / Hangzhou demo gallery)
const FIXTURE_PHOTOS = [
  { id: 'p1', title: '西湖清晨', city: '杭州', tag: '山水', color: '#38bdf8', desc: '断桥薄雾与柳荫' },
  { id: 'p2', title: '外滩夜景', city: '上海', tag: '城市', color: '#818cf8', desc: '黄浦江灯光倒影' },
  { id: 'p3', title: '西湖日落', city: '杭州', tag: '日落', color: '#fb923c', desc: '雷峰塔金色晚霞' },
  { id: 'p4', title: '西溪湿地', city: '杭州', tag: '生态', color: '#34d399', desc: '摇橹船穿过芦苇荡' },
  { id: 'p5', title: '鼓浪屿街角', city: '厦门', tag: '街景', color: '#f472b6', desc: '红砖骑楼与三角梅' },
];
const FIXTURE_WINDOW = {
  pid: 990001,
  window_id: 990001,
  app_name: 'StarDive Fixture Gallery',
  title: 'StarDive 演示相册（离线模拟）',
  isMock: true,
};

function createFixtureState() {
  return { query: '', view: 'all', selectedId: null, favorites: [] };
}

function fixtureVisiblePhotos(fx) {
  let list = FIXTURE_PHOTOS;
  if (fx.view === 'favorites') list = list.filter(p => fx.favorites.includes(p.id));
  const q = String(fx.query || '').trim();
  if (q) list = list.filter(p => p.title.includes(q) || p.city.includes(q) || p.tag.includes(q) || p.desc.includes(q));
  return list;
}

function xmlEsc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildFixtureSnapshot(fx) {
  const photos = fixtureVisiblePhotos(fx);
  const selected = fx.selectedId ? FIXTURE_PHOTOS.find(p => p.id === fx.selectedId) : null;
  const elements = [
    { role: 'textfield', label: '搜索城市或标题', value: fx.query || '', actions: ['set_value', 'focus'], frame: { x: 40, y: 78, width: 320, height: 38 }, in_web_content: true },
    { role: 'button', label: '搜索', value: '', actions: ['press'], frame: { x: 372, y: 78, width: 80, height: 38 }, in_web_content: true },
    { role: 'button', label: '筛选杭州', value: '', actions: ['press'], frame: { x: 464, y: 78, width: 96, height: 38 }, in_web_content: true },
    { role: 'button', label: '全部照片', value: fx.view === 'all' ? 'active' : '', actions: ['press'], frame: { x: 572, y: 78, width: 96, height: 38 }, in_web_content: true },
    { role: 'button', label: '我的收藏 (' + fx.favorites.length + ')', value: fx.view === 'favorites' ? 'active' : '', actions: ['press'], frame: { x: 680, y: 78, width: 132, height: 38 }, in_web_content: true },
    { role: 'button', label: '清空筛选', value: '', actions: ['press'], frame: { x: 824, y: 78, width: 96, height: 38 }, in_web_content: true },
  ];
  const cardXml = [];
  photos.slice(0, 6).forEach((p, idx) => {
    const col = idx % 3, row = Math.floor(idx / 3);
    const x = 40 + col * 300, y = 148 + row * 185, w = 280, h = 165;
    const isFav = fx.favorites.includes(p.id);
    const isSel = fx.selectedId === p.id;
    elements.push({ role: 'button', label: '第' + (idx + 1) + '张：' + p.title, value: p.city + ' · ' + p.desc, actions: ['press'], frame: { x, y, width: w, height: h }, in_web_content: true });
    cardXml.push(
      '<g>' +
      '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" rx="14" fill="#FCFBF8" stroke="' + (isSel ? '#006781' : '#E4E3DF') + '" stroke-width="' + (isSel ? 3 : 1.5) + '"/>' +
      '<rect x="' + (x + 12) + '" y="' + (y + 12) + '" width="' + (w - 24) + '" height="92" rx="9" fill="' + p.color + '" opacity="0.26"/>' +
      '<circle cx="' + (x + w - 42) + '" cy="' + (y + 42) + '" r="18" fill="' + p.color + '" opacity="0.65"/>' +
      '<text x="' + (x + 22) + '" y="' + (y + 52) + '" font-size="13" fill="#171C1F" font-family="sans-serif" font-weight="600">#' + (idx + 1) + ' ' + xmlEsc(p.city) + '</text>' +
      '<text x="' + (x + 22) + '" y="' + (y + 74) + '" font-size="11.5" fill="#50595D" font-family="sans-serif">' + xmlEsc(p.tag) + '</text>' +
      '<text x="' + (x + 16) + '" y="' + (y + 128) + '" font-size="15" fill="#171C1F" font-family="sans-serif" font-weight="700">' + xmlEsc(p.title) + (isFav ? ' ★' : '') + '</text>' +
      '<text x="' + (x + 16) + '" y="' + (y + 149) + '" font-size="12" fill="#50595D" font-family="sans-serif">' + xmlEsc(p.desc) + '</text>' +
      '</g>'
    );
  });
  let detailXml = '';
  if (selected) {
    const isFav = fx.favorites.includes(selected.id);
    elements.push({ role: 'button', label: isFav ? '已收藏' : '加入收藏', value: selected.title, actions: ['press'], frame: { x: 40, y: 526, width: 120, height: 40 }, in_web_content: true });
    elements.push({ role: 'button', label: '关闭预览', value: '', actions: ['press'], frame: { x: 174, y: 526, width: 108, height: 40 }, in_web_content: true });
    detailXml =
      '<rect x="40" y="514" width="880" height="62" rx="12" fill="#E1F6FB" stroke="#006781" stroke-width="1.5"/>' +
      '<rect x="48" y="525" width="112" height="40" rx="8" fill="#005D78"/>' +
      '<text x="104" y="550" text-anchor="middle" font-size="13" fill="#fff" font-family="sans-serif" font-weight="600">' + (isFav ? '★ 已收藏' : '☆ 加入收藏') + '</text>' +
      '<rect x="172" y="525" width="96" height="40" rx="8" fill="#FCFBF8" stroke="#E4E3DF"/>' +
      '<text x="220" y="550" text-anchor="middle" font-size="13" fill="#171C1F" font-family="sans-serif">关闭预览</text>' +
      '<text x="288" y="544" font-size="14" fill="#171C1F" font-family="sans-serif" font-weight="700">当前打开：' + xmlEsc(selected.title) + '（' + xmlEsc(selected.city) + '）</text>' +
      '<text x="288" y="563" font-size="12" fill="#50595D" font-family="sans-serif">' + xmlEsc(selected.desc) + ' · 可点击左侧按钮加入收藏</text>';
  }
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="600" viewBox="0 0 960 600">' +
    '<rect width="960" height="600" fill="#F2F1ED"/>' +
    '<rect x="0" y="0" width="960" height="56" fill="#FCFBF8"/>' +
    '<line x1="0" y1="56" x2="960" y2="56" stroke="#E4E3DF"/>' +
    '<circle cx="26" cy="28" r="7" fill="#B62D40" opacity="0.8"/>' +
    '<circle cx="48" cy="28" r="7" fill="#945700" opacity="0.6"/>' +
    '<circle cx="70" cy="28" r="7" fill="#146A50" opacity="0.8"/>' +
    '<text x="98" y="34" font-size="16" font-weight="700" fill="#171C1F" font-family="sans-serif">StarDive 演示相册 · ' + (fx.view === 'favorites' ? '我的收藏' : '全部照片') + '（' + photos.length + ' 张）</text>' +
    '<rect x="752" y="14" width="168" height="28" rx="14" fill="#E1F6FB"/>' +
    '<text x="836" y="33" text-anchor="middle" font-size="12" font-weight="600" fill="#006781" font-family="sans-serif">离线模拟 · 不操作真机</text>' +
    '<rect x="40" y="78" width="320" height="38" rx="9" fill="#FCFBF8" stroke="#E4E3DF" stroke-width="1.5"/>' +
    '<text x="54" y="102" font-size="13" fill="' + (fx.query ? '#171C1F' : '#62696C') + '" font-family="sans-serif">' + xmlEsc(fx.query || '搜索城市或标题…') + '</text>' +
    '<rect x="372" y="78" width="80" height="38" rx="9" fill="#005D78"/>' +
    '<text x="412" y="102" text-anchor="middle" font-size="13" fill="#fff" font-family="sans-serif" font-weight="600">搜索</text>' +
    '<rect x="464" y="78" width="96" height="38" rx="9" fill="#FCFBF8" stroke="#E4E3DF"/>' +
    '<text x="512" y="102" text-anchor="middle" font-size="13" fill="#171C1F" font-family="sans-serif">筛选杭州</text>' +
    '<rect x="572" y="78" width="96" height="38" rx="9" fill="' + (fx.view === 'all' ? '#E1F6FB' : '#FCFBF8') + '" stroke="' + (fx.view === 'all' ? '#006781' : '#E4E3DF') + '"/>' +
    '<text x="620" y="102" text-anchor="middle" font-size="13" fill="#171C1F" font-family="sans-serif">全部照片</text>' +
    '<rect x="680" y="78" width="132" height="38" rx="9" fill="' + (fx.view === 'favorites' ? '#E1F6FB' : '#FCFBF8') + '" stroke="' + (fx.view === 'favorites' ? '#006781' : '#E4E3DF') + '"/>' +
    '<text x="746" y="102" text-anchor="middle" font-size="13" fill="#171C1F" font-family="sans-serif">我的收藏 (' + fx.favorites.length + ')</text>' +
    '<rect x="824" y="78" width="96" height="38" rx="9" fill="#FCFBF8" stroke="#E4E3DF"/>' +
    '<text x="872" y="102" text-anchor="middle" font-size="13" fill="#171C1F" font-family="sans-serif">清空筛选</text>' +
    (photos.length ? cardXml.join('') : '<text x="480" y="320" text-anchor="middle" font-size="16" fill="#62696C" font-family="sans-serif">暂无符合条件的照片</text>') +
    detailXml +
    '</svg>';
  return {
    snapshotId: 'fixture-' + Date.now(),
    width: 960,
    height: 600,
    elements,
    count: elements.length,
    mimeType: 'image/svg+xml',
    imageDataUrl: 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64'),
    isMock: true,
    target: FIXTURE_WINDOW,
    capturedAt: Date.now(),
  };
}

function applyFixtureStep(fx, step) {
  const op = String(step.op || '');
  const label = String(step.label || '');
  if (op === 'fill' || op === 'set') {
    if (/搜索/.test(label)) { fx.query = String(step.value || ''); return { ok: true, fixtureAction: 'set query=' + fx.query }; }
    return { ok: true, fixtureAction: 'noop fill' };
  }
  if (op === 'click') {
    if (/筛选杭州/.test(label)) { fx.view = 'all'; fx.query = '杭州'; return { ok: true, fixtureAction: 'filtered 杭州' }; }
    if (/清空筛选/.test(label)) { fx.view = 'all'; fx.query = ''; return { ok: true, fixtureAction: 'cleared filter' }; }
    if (/全部照片/.test(label)) { fx.view = 'all'; return { ok: true, fixtureAction: 'view all' }; }
    if (/我的收藏/.test(label)) { fx.view = 'favorites'; return { ok: true, fixtureAction: 'view favorites' }; }
    if (/加入收藏/.test(label) && fx.selectedId) {
      if (!fx.favorites.includes(fx.selectedId)) fx.favorites.push(fx.selectedId);
      return { ok: true, fixtureAction: 'favorited ' + fx.selectedId };
    }
    if (/关闭预览/.test(label)) { fx.selectedId = null; return { ok: true, fixtureAction: 'closed preview' }; }
    if (/搜索/.test(label)) return { ok: true, fixtureAction: 'searched ' + fx.query };
    const m = label.match(/第(\d+)张/);
    if (m) {
      const idx = Math.max(0, Number(m[1]) - 1);
      const p = fixtureVisiblePhotos(fx)[idx];
      if (!p) throw Error('找不到第 ' + (idx + 1) + ' 张照片');
      fx.selectedId = p.id;
      return { ok: true, fixtureAction: 'opened ' + p.title };
    }
    const byTitle = fixtureVisiblePhotos(fx).find(p => label.includes(p.title));
    if (byTitle) { fx.selectedId = byTitle.id; return { ok: true, fixtureAction: 'opened ' + byTitle.title }; }
    throw Error('模拟窗口未找到控件：' + label);
  }
  if (op === 'wait') return { ok: true, waited: Math.min(2000, Number(step.ms) || 200) };
  if (op === 'expect') return { ok: true, text: step.text || '' };
  if (op === 'observe' || op === 'refresh') return { ok: true, refreshed: true };
  if (op === 'clickAt') return { ok: true, fixtureAction: 'clickAt ' + step.x + ',' + step.y };
  return { ok: true, fixtureAction: op };
}

function localFixturePlan(instruction, snap) {
  const txt = String(instruction || '').trim();
  const findEl = re => (snap.elements || []).find(e => re.test(String(e.label || '')));
  const boxAnn = (el, idx, label, kind = 'box') => el && el.frame ? ({
    kind,
    num: idx,
    label,
    x: el.frame.x,
    y: el.frame.y,
    width: el.frame.width,
    height: el.frame.height,
  }) : null;
  if (/搜索框|输入框|在哪|指出/.test(txt) && /搜索/.test(txt)) {
    const el = findEl(/搜索城市/);
    return {
      explanation: '搜索框位于界面左上角工具栏（标注 #1），仅指出位置，未执行任何点击或输入。',
      annotations: [boxAnn(el, 1, '搜索城市或标题', 'box'), boxAnn(findEl(/^搜索$/), 2, '搜索按钮', 'circle')].filter(Boolean),
      steps: [],
      planner: 'local-fixture',
    };
  }
  if (/杭州/.test(txt) && /筛|搜|找/.test(txt)) {
    const btn = findEl(/筛选杭州/);
    const steps = [{ op: 'click', label: '筛选杭州', reason: '按杭州筛选照片', risk: 'low' }];
    const m = txt.match(/第([二三123两])张/);
    const anns = [boxAnn(btn, 1, '筛选杭州', 'box')].filter(Boolean);
    if (m) {
      const n = ({ '二': 2, '两': 2, '三': 3 }[m[1]] || Number(m[1]) || 1);
      steps.push({ op: 'click', label: '第' + n + '张', reason: '打开筛选后的第 ' + n + ' 张照片', risk: 'low' });
    }
    return {
      explanation: '计划先点击「筛选杭州」' + (steps.length > 1 ? '，再打开筛选结果中的目标照片。' : '，展示 3 张杭州照片。'),
      annotations: anns,
      steps,
      planner: 'local-fixture',
    };
  }
  if (/第([一二三四五1-5两])张/.test(txt)) {
    const m = txt.match(/第([一二三四五1-5两])张/);
    const n = ({ '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5 }[m[1]] || Number(m[1]) || 1);
    const el = findEl(new RegExp('^第' + n + '张'));
    return {
      explanation: el ? ('定位到「' + el.label + '」（标注 #1），计划打开该照片详情。') : ('未找到第 ' + n + ' 张照片。'),
      annotations: [boxAnn(el, 1, el ? el.label : '第' + n + '张', 'box')].filter(Boolean),
      steps: el ? [{ op: 'click', label: el.label, reason: '打开照片详情', risk: 'low' }] : [],
      planner: 'local-fixture',
    };
  }
  if (/收藏/.test(txt) && (/打开|看|查看/.test(txt))) {
    const el = findEl(/我的收藏/);
    return {
      explanation: '定位到顶部「我的收藏」按钮（标注 #1），计划切换到收藏视图。',
      annotations: [boxAnn(el, 1, el ? el.label : '我的收藏', 'box')].filter(Boolean),
      steps: el ? [{ op: 'click', label: el.label, reason: '切换到我的收藏', risk: 'low' }] : [],
      planner: 'local-fixture',
    };
  }
  if (/收藏/.test(txt) && (/加|添|存/.test(txt))) {
    const el = findEl(/加入收藏/);
    return {
      explanation: el ? '定位到预览栏「加入收藏」按钮（标注 #1），计划加入收藏。' : '请先打开一张照片，再点击「加入收藏」。',
      annotations: [boxAnn(el, 1, '加入收藏', 'box')].filter(Boolean),
      steps: el ? [{ op: 'click', label: '加入收藏', reason: '把当前照片加入收藏', risk: 'low' }] : [],
      planner: 'local-fixture',
    };
  }
  if (/清空|重置/.test(txt)) {
    const el = findEl(/清空筛选/);
    return {
      explanation: '定位到「清空筛选」按钮（标注 #1）。',
      annotations: [boxAnn(el, 1, '清空筛选', 'box')].filter(Boolean),
      steps: [{ op: 'click', label: '清空筛选', reason: '恢复显示全部照片', risk: 'low' }],
      planner: 'local-fixture',
    };
  }
  const el = findEl(/搜索城市/);
  return {
    explanation: '当前为离线模拟规划：已标注搜索框（#1）。可尝试输入「搜索框在哪儿」「筛选杭州并打开第二张」「加入收藏」「打开我的收藏」，或切换在线模型进行自由规划。',
    annotations: [boxAnn(el, 1, '搜索城市或标题', 'spotlight')].filter(Boolean),
    steps: [{ op: 'fill', label: '搜索城市或标题', value: txt.slice(0, 30), reason: '示例：填入搜索关键词', risk: 'low' }],
    planner: 'local-fixture',
  };
}

module.exports = function createStarDive({ dataDir, newBackend }) {
  const FILE = path.join(dataDir, 'stardive.json');
  let cache = null;
  let fixtureState = createFixtureState();
  let lastSnapshot = null; // In-memory only (privacy-first)
  let pendingTask = null;  // { id, ... } awaiting user approval
  let activeAbort = null;  // { id, controller, sessionKey, runId, stopped: boolean }

  function defaultData() {
    return {
      settings: {
        cuaUrl: DEFAULT_CUA_URL,
        mode: 'dry-run',
        foregroundConsent: false,
        foregroundConsentTarget: null,
        shareScope: 'desktop',
        target: null,
        model: 'auto',
        voiceLang: 'zh-CN',
        continuousVoice: false,
        useMock: false,
        consentAccepted: false,
        consentModel: '',
      },
      history: [],
    };
  }

  function load() {
    if (!cache) {
      try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { cache = defaultData(); }
      const def = defaultData();
      cache.settings = { ...def.settings, ...(cache.settings || {}) };
      if (!MODES.has(cache.settings.mode)) cache.settings.mode = 'dry-run';
      if (!Array.isArray(cache.history)) cache.history = [];
    }
    return cache;
  }

  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
  }

  function pushHistory(entry) {
    const d = load();
    const safe = {
      ...entry,
      steps: Array.isArray(entry.steps) ? entry.steps.map(redactStep) : [],
    };
    const idx = d.history.findIndex(x => x.id === safe.id);
    if (idx >= 0) d.history[idx] = safe;
    else d.history.unshift(safe);
    if (d.history.length > MAX_HISTORY) d.history.length = MAX_HISTORY;
    save();
    return safe;
  }

  async function cuaCall(body, timeoutMs = 12000, signal) {
    const url = sanitizeCuaUrl(load().settings.cuaUrl);
    const ctl = new AbortController();
    const tm = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      const r = await fetch(url + '/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || j.ok === false) throw Error(j.error || ('cua-flow HTTP ' + r.status));
      return j;
    } catch (e) {
      const cause = e && e.cause && (e.cause.code || e.cause.message) || '';
      if (e && e.name === 'AbortError') throw Error('cua-flow 请求超时（' + url + '）');
      if (/ECONNREFUSED|fetch failed/i.test(String(cause) + ' ' + String(e && e.message || ''))) {
        throw Error('无法连接 ' + url + '（Windows 端 cua-flow 服务或 SSH 反向隧道未启动）');
      }
      throw e;
    } finally {
      clearTimeout(tm);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async function checkCuaHealth(timeoutMs = 2500) {
    const url = sanitizeCuaUrl(load().settings.cuaUrl);
    const ctl = new AbortController();
    const tm = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(url + '/health', { signal: ctl.signal });
      if (!r.ok) return { online: false, cuaUrl: url, error: 'HTTP ' + r.status };
      const j = await r.json().catch(() => ({}));
      return { online: true, cuaUrl: url, platform: j.platform || 'win32', detail: j };
    } catch (e) {
      const cause = e && e.cause && (e.cause.code || e.cause.message) || '';
      const msg = e && e.name === 'AbortError' ? '连接超时' : (/ECONNREFUSED|fetch failed/i.test(String(cause) + ' ' + String((e && e.message) || '')) ? '端口未监听：Windows 端 cua-flow 服务或 SSH 反向隧道未启动' : String((e && e.message) || e));
      return { online: false, cuaUrl: url, error: msg };
    } finally {
      clearTimeout(tm);
    }
  }

  // Status-first: NEVER captures a screenshot.
  async function status() {
    const d = load();
    const cua = await checkCuaHealth(2000);
    return {
      ok: true,
      cua,
      settings: d.settings,
      target: d.settings.useMock ? FIXTURE_WINDOW : (d.settings.shareScope !== 'window' ? DESKTOP_LABEL : d.settings.target),
      hasSnapshot: !!lastSnapshot,
      snapshotMeta: lastSnapshot ? {
        snapshotId: lastSnapshot.snapshotId,
        width: lastSnapshot.width,
        height: lastSnapshot.height,
        elementCount: lastSnapshot.count,
        isMock: !!lastSnapshot.isMock,
        capturedAt: lastSnapshot.capturedAt,
      } : null,
      running: !!activeAbort && !activeAbort.stopped,
      pendingApproval: pendingTask ? {
        id: pendingTask.id,
        instruction: pendingTask.instruction,
        mode: pendingTask.mode,
        target: pendingTask.target,
        model: pendingTask.model,
        explanation: pendingTask.explanation,
        annotations: pendingTask.annotations,
        steps: pendingTask.steps.map(redactStep),
        at: pendingTask.at,
      } : null,
      historyCount: d.history.length,
    };
  }

  async function listWindows() {
    const d = load();
    if (d.settings.useMock) {
      return { ok: true, isMock: true, windows: [FIXTURE_WINDOW] };
    }
    const r = await cuaCall({ op: 'windows' }, 8000);
    return { ok: true, isMock: false, windows: Array.isArray(r.windows) ? r.windows : [] };
  }

  async function updateSettings(patch = {}) {
    const d = load();
    const s = d.settings;
    if (patch.cuaUrl !== undefined) s.cuaUrl = sanitizeCuaUrl(patch.cuaUrl);
    if (patch.mode !== undefined) {
      if (!MODES.has(patch.mode)) throw Error('无效模式：' + patch.mode);
      if (patch.mode === 'foreground' && !s.foregroundConsent && patch.foregroundConsent !== true) {
        throw Error('前台模式默认锁定，请先明确开启前台控制授权');
      }
      s.mode = patch.mode;
    }
    if (typeof patch.foregroundConsent === 'boolean') {
      s.foregroundConsent = patch.foregroundConsent;
      if (!patch.foregroundConsent && s.mode === 'foreground') s.mode = 'dry-run';
      s.foregroundConsentTarget = patch.foregroundConsent ? (s.useMock ? FIXTURE_WINDOW : s.target) : null;
    }
    if (patch.shareScope === 'window' || patch.shareScope === 'desktop') s.shareScope = patch.shareScope;
    if (patch.target !== undefined) {
      if (patch.target === null) {
        s.target = null;
      } else {
        s.target = {
          pid: Number(patch.target.pid) || 0,
          window_id: Number(patch.target.window_id) || 0,
          title: String(patch.target.title || '').slice(0, 256),
          app_name: String(patch.target.app_name || '').slice(0, 120),
          isMock: !!patch.target.isMock,
        };
      }
    }
    if (typeof patch.model === 'string') s.model = patch.model.slice(0, 160) || 'auto';
    if (patch.voiceLang === 'zh-CN' || patch.voiceLang === 'en-US') s.voiceLang = patch.voiceLang;
    if (typeof patch.continuousVoice === 'boolean') s.continuousVoice = patch.continuousVoice;
    if (typeof patch.useMock === 'boolean') {
      s.useMock = patch.useMock;
      if (patch.useMock) {
        fixtureState = createFixtureState();
        lastSnapshot = buildFixtureSnapshot(fixtureState);
      } else {
        lastSnapshot = null;
        if (s.target && s.target.isMock) s.target = null;
      }
    }
    if (typeof patch.consentAccepted === 'boolean') {
      s.consentAccepted = patch.consentAccepted;
      s.consentModel = patch.consentAccepted ? String(patch.consentModel || s.model || 'auto') : '';
    }
    save();
    return status();
  }

  const DESKTOP_LABEL = { pid: 0, window_id: 0, app_name: 'Windows Desktop', title: '整个 Windows 桌面', isDesktop: true };

  function pickObserveWindow(wins, preferred) {
    const list = Array.isArray(wins) ? wins : [];
    if (preferred && preferred.pid && preferred.window_id) {
      const hit = list.find(w => Number(w.pid) === Number(preferred.pid) && Number(w.window_id) === Number(preferred.window_id));
      if (hit) return hit;
    }
    const skip = /StatusBarWnd|Windows 输入体验|Program Manager|Shell Handwriting/i;
    return list.find(w => w && w.pid && w.window_id && w.title && !skip.test(w.title)) || list.find(w => w && w.pid && w.window_id) || null;
  }

  async function observe({ includeScreenshot = true } = {}) {
    const d = load();
    if (d.settings.useMock) {
      lastSnapshot = buildFixtureSnapshot(fixtureState);
      return { ok: true, ...lastSnapshot };
    }
    const isDesktop = d.settings.shareScope !== 'window';
    let tgt = d.settings.target;
    let windows = [];
    if (isDesktop || !tgt || !tgt.pid || !tgt.window_id) {
      const wr = await cuaCall({ op: 'windows' }, 8000).catch(() => ({ windows: [] }));
      windows = Array.isArray(wr.windows) ? wr.windows : [];
      if (isDesktop) {
        const picked = pickObserveWindow(windows, tgt);
        tgt = picked || DESKTOP_LABEL;
      } else if (!tgt || !tgt.pid || !tgt.window_id) {
        throw Error('请先在「窗口与共享」中选择一个 Windows 窗口或切回「整个 Windows 桌面」。');
      }
    }
    const canSel = tgt && tgt.pid && tgt.window_id;
    const sel = canSel ? { pid: tgt.pid, window_id: tgt.window_id } : null;
    const [obsRes, shotRes] = await Promise.all([
      sel ? cuaCall({ op: 'observe', ...sel }, 12000).catch(() => ({ elements: [], count: 0 })) : Promise.resolve({ elements: [], count: 0 }),
      (includeScreenshot && sel) ? cuaCall({ op: 'screenshot', ...sel }, 12000).catch(e => ({ ok: false, error: e.message })) : Promise.resolve(null),
    ]);
    const mimeType = shotRes && shotRes.ok ? (shotRes.mimeType || 'image/png') : '';
    const imageDataUrl = shotRes && shotRes.ok && shotRes.imageBase64 ? ('data:' + mimeType + ';base64,' + shotRes.imageBase64) : '';
    lastSnapshot = {
      snapshotId: obsRes.snapshotId || ((isDesktop ? 'desk-' : 'win-') + Date.now()),
      width: 0,
      height: 0,
      elements: Array.isArray(obsRes.elements) ? obsRes.elements : [],
      count: Number(obsRes.count || (obsRes.elements || []).length),
      windows: windows.slice(0, 40).map(w => ({ pid: w.pid, window_id: w.window_id, app_name: w.app_name, title: w.title })),
      shareScope: isDesktop ? 'desktop' : 'window',
      mimeType,
      imageDataUrl,
      screenshotError: shotRes && !shotRes.ok ? shotRes.error : '',
      isMock: false,
      target: isDesktop ? DESKTOP_LABEL : tgt,
      activeWindow: sel ? tgt : null,
      capturedAt: Date.now(),
    };
    return { ok: true, ...lastSnapshot };
  }

  async function planWithGateway({ instruction, mode, snap, model, abortCtx }) {
    if (!newBackend || typeof newBackend.call !== 'function') {
      throw Error('OpenClaw 网关不可用，无法调用在线模型规划');
    }
    const key = PLANNER_SESSION_KEY;
    try {
      await newBackend.call('sessions.create', { key }, 10000);
    } catch {}
    let s = null;
    try {
      const d = await newBackend.call('sessions.describe', { key }, 10000);
      s = (d && (d.session || d)) || null;
    } catch {}
    if (model && model !== 'auto' && s) {
      try {
        await newBackend.call('sessions.patch', { key, model, expectedSessionId: s.sessionId }, 15000);
      } catch {}
    }
    const compactEls = (snap.elements || []).slice(0, 60).map((e, i) => ({
      i: i + 1,
      role: e.role,
      label: e.label,
      value: e.value,
      actions: e.actions,
      frame: e.frame,
    }));
    const isDesktop = snap.shareScope === 'desktop';
    const prompt = [
      '你是 StarDive 桌面控制规划器。只输出一个合法 JSON 对象（不要额外解释文字）。',
      '当前模式：' + mode + '（guide=只标注说明不生成steps; dry-run=预演计划不执行; background=仅允许UIA后台动作 observe/fill/click/expect/wait; foreground=允许全桌面激活/坐标点击/键盘/滚动）。',
      isDesktop ? ('共享范围：整个 Windows 桌面（不限单窗口；当前采集窗口：' + JSON.stringify(snap.activeWindow || {}) + '）。可全局使用 clickAt/key/scroll/type，或用 activate 并传 pid/window_id 切换任意窗口。') : ('目标窗口：' + JSON.stringify(snap.target || {})),
      isDesktop && Array.isArray(snap.windows) && snap.windows.length ? ('当前可见窗口列表：' + JSON.stringify(snap.windows.slice(0, 25))) : '',
      '用户指令：' + instruction,
      '可见控件列表（frame 为像素坐标）：' + JSON.stringify(compactEls),
      '输出 JSON schema：',
      '{"explanation":"简短中文说明","annotations":[{"kind":"box|circle|arrow|line|spotlight","num":1,"label":"标注文字","x":0,"y":0,"width":80,"height":32}],"steps":[{"op":"click|fill|clickAt|type|key|scroll|wait|expect|activate","label":"控件名","pid":0,"window_id":0,"desktop":true,"value":"输入值","text":"键入文本","x":0,"y":0,"key":"Enter","direction":"down","amount":3,"reason":"步骤原因","risk":"low|medium|high"}]}',
      mode === 'guide' ? '注意：guide 模式下 steps 必须为空数组 []，重点给出精确 annotations。' : '',
    ].filter(Boolean).join('\n');

    const runId = 'sd-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    abortCtx.sessionKey = key;
    abortCtx.sessionId = s && s.sessionId || '';
    abortCtx.runId = runId;

    const params = { sessionKey: key, message: prompt, idempotencyKey: runId };
    if (snap.imageDataUrl && snap.imageDataUrl.startsWith('data:image/') && !snap.imageDataUrl.startsWith('data:image/svg+xml')) {
      const m = snap.imageDataUrl.match(/^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/i);
      if (m && m[2].length < 6.8e6) {
        params.attachments = [{ type: 'image', mimeType: m[1], fileName: 'screen.png', content: m[2] }];
      }
    }

    const reply = await new Promise((resolve, reject) => {
      let off = null;
      let done = false;
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        clearTimeout(tm);
        try { off && off(); } catch {}
        fn(v);
      };
      const onAbort = () => finish(reject, Error('已手动停止'));
      abortCtx.controller.signal.addEventListener('abort', onAbort, { once: true });
      const tm = setTimeout(() => finish(reject, Error('规划超时（90s）')), 90000);
      Promise.resolve(newBackend.subscribe(key, o => {
        if (!o || o.event !== 'chat') return;
        const p = o.payload || {};
        if (p.runId && p.runId !== runId) return;
        if (p.state === 'error' || p.state === 'aborted') {
          return finish(reject, Error(p.errorMessage || '规划已中止'));
        }
        if (p.state === 'final') {
          let txt = '';
          const c = p.message && p.message.content;
          if (Array.isArray(c)) {
            txt = c.filter(x => x && x.type === 'text').map(x => x.text || '').join('\n');
          } else if (typeof c === 'string') {
            txt = c;
          } else if (typeof p.text === 'string') {
            txt = p.text;
          }
          if (txt.trim() || typeof newBackend.history !== 'function') {
            finish(resolve, txt);
          } else {
            // Fallback: read latest assistant reply from committed session history
            Promise.resolve(newBackend.history(key, undefined, [], true, false, { limit: 6 }))
              .then(h => {
                const rows = (h && Array.isArray(h.rows)) ? h.rows : [];
                const lastA = [...rows].reverse().find(r => r && r.role === 'assistant' && r.text);
                finish(resolve, lastA ? String(lastA.text) : txt);
              })
              .catch(() => finish(resolve, txt));
          }
        }
      }, false, false)).then(unsub => {
        off = unsub;
        if (done) { try { off && off(); } catch {} return; }
        return newBackend.call('chat.send', params, 30000).then(r => {
          if (r && r.runId) abortCtx.runId = r.runId;
        });
      }).catch(e => finish(reject, e));
    });

    const parsed = extractJsonObject(reply);
    if (!parsed || typeof parsed !== 'object') {
      return { explanation: String(reply || '模型未返回结构化 JSON').slice(0, 1200), annotations: [], steps: [], planner: model || 'gateway' };
    }
    const steps = mode === 'guide' ? [] : (Array.isArray(parsed.steps) ? parsed.steps.slice(0, 16) : []);
    const annotations = Array.isArray(parsed.annotations) ? parsed.annotations.slice(0, 20) : [];
    return {
      explanation: String(parsed.explanation || ''),
      annotations,
      steps,
      planner: model || 'gateway',
    };
  }

  function validateStepsForMode(mode, steps) {
    for (const s of steps) {
      const op = String(s && s.op || '');
      if (mode === 'guide' || mode === 'dry-run') {
        throw Error('当前模式（' + mode + '）禁止执行真实操作');
      }
      if (mode === 'background') {
        if (!BG_ALLOWED_OPS.has(op)) throw Error('后台模式拒绝前台/坐标操作：' + op);
        if (s.desktop === true) throw Error('后台模式拒绝全屏/桌面级操作');
      }
      if (mode === 'foreground') {
        if (!FG_ALLOWED_OPS.has(op)) throw Error('不支持的操作：' + op);
      }
    }
  }

  async function executeSteps({ entry, steps, mode, target, isMock, signal }) {
    validateStepsForMode(mode, steps);
    const receipts = [];
    for (let i = 0; i < steps.length; i++) {
      if (signal && signal.aborted) throw Error('已手动停止');
      const step = steps[i] || {};
      const t0 = Date.now();
      let res;
      if (isMock) {
        await new Promise(r => setTimeout(r, 120));
        res = applyFixtureStep(fixtureState, step);
      } else {
        const op = String(step.op || '');
        const deskMode = (mode === 'foreground') && (step.desktop === true || load().settings.shareScope !== 'window');
        const stepPid = Number(step.pid) || (target && target.pid) || 0;
        const stepWid = Number(step.window_id) || (target && target.window_id) || 0;
        const useDesktop = deskMode && !(step.pid && step.window_id) && ['clickAt', 'type', 'key', 'scroll'].includes(op);
        const body = { op, ...(!useDesktop && stepPid && stepWid ? { pid: stepPid, window_id: stepWid } : {}) };
        if (op === 'fill' || op === 'set') { body.label = step.label; body.value = step.value ?? ''; }
        else if (op === 'click') { body.label = step.label; body.deliveryMode = mode === 'foreground' ? 'foreground' : 'background'; }
        else if (op === 'clickAt') { body.x = Number(step.x); body.y = Number(step.y); body.button = step.button || 'left'; body.count = Number(step.count) || 1; }
        else if (op === 'type') { body.text = String(step.text ?? ''); body.deliveryMode = 'foreground'; body.desktop = useDesktop || !!step.desktop; }
        else if (op === 'key') { body.key = String(step.key || ''); body.modifiers = Array.isArray(step.modifiers) ? step.modifiers : undefined; body.desktop = useDesktop || !!step.desktop; }
        else if (op === 'scroll') { body.direction = step.direction || 'down'; body.amount = Number(step.amount) || 3; body.desktop = useDesktop || !!step.desktop; }
        else if (op === 'expect') { body.text = String(step.text || ''); }
        else if (op === 'wait') { body.ms = Math.min(2000, Number(step.ms) || 300); }
        else if (op === 'activate') { body.pid = stepPid; body.window_id = stepWid; if (step.titleMatch) body.titleMatch = String(step.titleMatch); }
        else if (op === 'refresh') { body.op = 'observe'; }
        res = await cuaCall(body, 12000, signal);
      }
      receipts.push({
        index: i + 1,
        op: step.op,
        label: step.label || '',
        ok: true,
        durationMs: Date.now() - t0,
        detail: res.fixtureAction || res.value || res.label || (res.ok ? '已执行' : ''),
      });
    }
    entry.receipts = receipts;
    const snap = await observe({ includeScreenshot: true }).catch(() => lastSnapshot);
    return { receipts, snapshot: snap };
  }

  async function plan({ instruction, mode: reqMode, useLocalFixturePlanner = false } = {}) {
    const clean = String(instruction || '').trim();
    if (!clean) throw Error('请输入或说出指令');
    if (activeAbort && !activeAbort.stopped) throw Error('当前已有任务正在运行，请先停止');
    const d = load();
    const mode = reqMode && MODES.has(reqMode) ? reqMode : d.settings.mode;
    if (mode === 'foreground' && !d.settings.foregroundConsent) {
      throw Error('前台模式已锁定，请先在「窗口与共享」中显式开启授权');
    }
    const isDesktop = !d.settings.useMock && d.settings.shareScope !== 'window';
    const target = d.settings.useMock ? FIXTURE_WINDOW : (isDesktop ? DESKTOP_LABEL : d.settings.target);
    if (!d.settings.useMock && !isDesktop && (!target || !target.pid || !target.window_id)) {
      throw Error('请先选择目标 Windows 窗口，或切回「整个 Windows 桌面」');
    }

    const id = 'sd-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const startedAt = Date.now();
    const abortCtx = { id, controller: new AbortController(), sessionKey: '', sessionId: '', runId: '', stopped: false };
    activeAbort = abortCtx;

    try {
      const snap = await observe({ includeScreenshot: true });
      if (abortCtx.stopped) throw Error('已手动停止');
      const useLocal = d.settings.useMock && (useLocalFixturePlanner || d.settings.model === 'local-fixture');
      let planOut;
      if (useLocal) {
        planOut = localFixturePlan(clean, snap);
      } else {
        try {
          planOut = await planWithGateway({ instruction: clean, mode, snap, model: d.settings.model, abortCtx });
        } catch (e) {
          if (abortCtx.stopped) throw e;
          if (d.settings.useMock) {
            planOut = localFixturePlan(clean, snap);
            planOut.explanation = '（在线规划不可用：' + e.message + '，已回退离线模拟规划）' + planOut.explanation;
          } else {
            throw e;
          }
        }
      }
      if (abortCtx.stopped) throw Error('已手动停止');
      const steps = mode === 'guide' ? [] : (Array.isArray(planOut.steps) ? planOut.steps : []);
      const hasMutating = steps.some(s => MUTATING_OPS.has(String(s && s.op || '')));
      const autoExecute = (mode === 'background' || mode === 'foreground') && hasMutating;
      pendingTask = null;
      if (autoExecute) {
        if (mode === 'foreground' && !load().settings.foregroundConsent) {
          throw Error('前台控制授权已关闭，请先开启前台授权');
        }
        const { receipts, snapshot: afterSnap } = await executeSteps({
          entry: { id, mode, target },
          steps,
          mode,
          target,
          isMock: !!d.settings.useMock,
          signal: abortCtx.controller.signal,
        });
        const entry = {
          id,
          at: startedAt,
          finishedAt: Date.now(),
          durationMs: Date.now() - startedAt,
          title: clean,
          mode,
          target,
          model: planOut.planner || d.settings.model,
          isMock: !!d.settings.useMock,
          status: 'done',
          explanation: planOut.explanation || '',
          annotations: planOut.annotations || [],
          steps,
          approvedActions: receipts.map(r => r.op + (r.label ? ' ' + r.label : '')),
          receipts,
          error: '',
        };
        const savedEntry = pushHistory(entry);
        return { ok: true, entry: savedEntry, snapshot: afterSnap || snap, awaitingApproval: false };
      }
      const entry = {
        id,
        at: startedAt,
        finishedAt: Date.now(),
        durationMs: Date.now() - startedAt,
        title: clean,
        mode,
        target,
        model: planOut.planner || d.settings.model,
        isMock: !!d.settings.useMock,
        status: mode === 'guide' ? 'guided' : 'planned',
        explanation: planOut.explanation || '',
        annotations: planOut.annotations || [],
        steps,
        approvedActions: [],
        receipts: [],
        error: '',
      };
      const savedEntry = pushHistory(entry);
      return { ok: true, entry: savedEntry, snapshot: snap, awaitingApproval: false };
    } catch (e) {
      const stopped = abortCtx.stopped || /已手动停止/.test(e.message || '');
      const savedEntry = pushHistory({
        id,
        at: startedAt,
        finishedAt: Date.now(),
        durationMs: Date.now() - startedAt,
        title: clean,
        mode,
        target,
        model: d.settings.model,
        isMock: !!d.settings.useMock,
        status: stopped ? 'stopped' : 'error',
        explanation: stopped ? '任务已手动停止（已执行动作不会自动撤销）。' : '',
        annotations: [],
        steps: [],
        approvedActions: [],
        receipts: [],
        error: stopped ? '' : String((e && e.message) || e),
      });
      if (stopped) return { ok: true, stopped: true, entry: savedEntry };
      throw e;
    } finally {
      if (activeAbort === abortCtx) activeAbort = null;
    }
  }

  async function approve({ id, decision } = {}) {
    if (!pendingTask || (id && pendingTask.id !== id)) {
      throw Error('当前没有待确认的任务');
    }
    const task = pendingTask;
    pendingTask = null;
    if (decision !== 'allow') {
      const entry = pushHistory({
        id: task.id, at: task.at, finishedAt: Date.now(), durationMs: Date.now() - task.at,
        title: task.title, mode: task.mode, target: task.target, model: task.model, isMock: task.isMock,
        status: 'rejected', explanation: '已拒绝执行该计划，未发送任何键鼠操作。',
        annotations: task.annotations, steps: task.rawSteps, approvedActions: [], receipts: [], error: '',
      });
      return { ok: true, decision: 'reject', entry };
    }
    if (task.mode === 'foreground' && !load().settings.foregroundConsent) {
      throw Error('前台控制授权已关闭，已取消执行');
    }
    const abortCtx = { id: task.id, controller: new AbortController(), sessionKey: '', sessionId: '', runId: '', stopped: false };
    activeAbort = abortCtx;
    try {
      const { receipts, snapshot } = await executeSteps({
        entry: task,
        steps: task.rawSteps,
        mode: task.mode,
        target: task.target,
        isMock: task.isMock,
        signal: abortCtx.controller.signal,
      });
      const entry = pushHistory({
        id: task.id, at: task.at, finishedAt: Date.now(), durationMs: Date.now() - task.at,
        title: task.title, mode: task.mode, target: task.target, model: task.model, isMock: task.isMock,
        status: 'done', explanation: task.explanation,
        annotations: task.annotations, steps: task.rawSteps,
        approvedActions: receipts.map(r => r.op + (r.label ? ' ' + r.label : '')),
        receipts, error: '',
      });
      return { ok: true, decision: 'allow', entry, snapshot };
    } catch (e) {
      const stopped = abortCtx.stopped || /已手动停止/.test(e.message || '');
      const entry = pushHistory({
        id: task.id, at: task.at, finishedAt: Date.now(), durationMs: Date.now() - task.at,
        title: task.title, mode: task.mode, target: task.target, model: task.model, isMock: task.isMock,
        status: stopped ? 'stopped' : 'error',
        explanation: stopped ? '执行已手动停止（已执行动作不会自动撤销）。' : task.explanation,
        annotations: task.annotations, steps: task.rawSteps,
        approvedActions: [], receipts: task.receipts || [],
        error: stopped ? '' : String((e && e.message) || e),
      });
      return { ok: true, stopped, decision: 'allow', entry };
    } finally {
      if (activeAbort === abortCtx) activeAbort = null;
    }
  }

  async function stop() {
    let hadActive = false;
    if (pendingTask) {
      hadActive = true;
      const t = pendingTask;
      pendingTask = null;
      pushHistory({
        id: t.id, at: t.at, finishedAt: Date.now(), durationMs: Date.now() - t.at,
        title: t.title, mode: t.mode, target: t.target, model: t.model, isMock: t.isMock,
        status: 'stopped', explanation: '已手动停止，待确认操作已取消。',
        annotations: t.annotations, steps: t.rawSteps, approvedActions: [], receipts: [], error: '',
      });
    }
    if (activeAbort && !activeAbort.stopped) {
      hadActive = true;
      const ctx = activeAbort;
      ctx.stopped = true;
      try { ctx.controller.abort(); } catch {}
      if (ctx.sessionKey && ctx.runId && ctx.sessionId && newBackend && typeof newBackend.abort === 'function') {
        try { await newBackend.abort(ctx.sessionKey, ctx.runId, ctx.sessionId); } catch {}
      }
    }
    return { ok: true, stopped: hadActive };
  }

  function getHistory({ q = '', mode = '' } = {}) {
    const d = load();
    const kw = String(q || '').trim().toLowerCase();
    const items = d.history.filter(h => {
      if (mode && mode !== 'all' && h.mode !== mode) return false;
      if (!kw) return true;
      return [h.title, h.explanation, h.target && h.target.title, h.model, h.status].some(x => String(x || '').toLowerCase().includes(kw));
    });
    return { ok: true, items, total: d.history.length };
  }

  function clearHistory({ id, all } = {}) {
    const d = load();
    if (all) d.history = [];
    else if (id) d.history = d.history.filter(x => x.id !== id);
    save();
    return { ok: true, total: d.history.length };
  }

  function setupGuide() {
    return {
      ok: true,
      cuaUrl: load().settings.cuaUrl,
      windowsPsCommand: 'powershell -ExecutionPolicy Bypass -File "D:\\claw-runtime\\workspace\\cua-flow\\start-cua-flow.ps1"',
      oneLineInstall: "irm 'http://127.0.0.1:28990/cua-flow/file?name=install-cua-flow.ps1' | iex",
      tunnelCommand: 'ssh -N -R 127.0.0.1:28992:127.0.0.1:28991 root@47.76.165.144',
      notes: [
        '在 Windows 本机启动 cua-flow 服务（监听 127.0.0.1:28991）并通过 SSH 反向隧道映射到本机 Linux 的 127.0.0.1:28992。',
        '隧道连通后，在「窗口与共享」点击「刷新窗口列表」即可看到真实 Windows 窗口并启用 预演 / 指导 / 后台 / 前台 四模式。',
        'Windows 离线时可随时开启「离线模拟演示」，完整体验四模式、标注、语音输入、确认单、Esc×2 急停与历史记录。',
      ],
    };
  }

  return {
    status,
    listWindows,
    updateSettings,
    observe,
    plan,
    approve,
    stop,
    getHistory,
    clearHistory,
    setupGuide,
    _redactStep: redactStep,
    _validateStepsForMode: validateStepsForMode,
  };
};
