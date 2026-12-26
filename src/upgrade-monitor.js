'use strict';
// Official OpenClaw & DeepSeekHarness upgrade monitor, policy config, release classifier, and summary card store.
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const platform = require('./platform');
const { analyzeReleaseCrossCheck, stripNoise } = require('./upgrade-analyzer');

const DEFAULT_CONFIG = Object.freeze({
  dshChannel: 'latest',          // latest | next | alpha
  openclawChannel: 'latest',     // latest
  featurePolicy: 'safe_auto',    // safe_auto | upgrade_only
  autoUpgrade: true,
  nodeAutoUpgrade: true,         // auto-sync Node.js within current LTS major line
  nodeTrack: 'current_lts_major',
  scheduleExpr: '0 */6 * * *',
  scheduleTz: 'Asia/Shanghai',
  idleWindowSec: 120,
});

const VALID_DSH_CHANNELS = new Set(['latest', 'next', 'alpha']);
const VALID_POLICIES = new Set(['safe_auto', 'upgrade_only']);

function readJson(p, fallback = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp.' + process.pid + '.' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

function parseVersion(raw) {
  const s = String(raw || '').trim().replace(/^v/i, '');
  if (!s) return null;
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  const pre = m[4] ? m[4].split('.').map(tok => /^\d+$/.test(tok) ? Number(tok) : tok) : [];
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre, raw: s };
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] > pb[k] ? 1 : -1;
  }
  const ap = pa.pre, bp = pb.pre;
  if (!ap.length && !bp.length) return 0;
  if (!ap.length) return 1;  // release > prerelease
  if (!bp.length) return -1;
  const n = Math.max(ap.length, bp.length);
  for (let i = 0; i < n; i++) {
    if (i >= ap.length) return -1;
    if (i >= bp.length) return 1;
    const x = ap[i], y = bp[i];
    if (x === y) continue;
    const xn = typeof x === 'number', yn = typeof y === 'number';
    if (xn && yn) return x > y ? 1 : -1;
    if (xn !== yn) return xn ? -1 : 1; // numeric < string
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

function isNewerVersion(current, latest) {
  if (!current || !latest) return false;
  return compareVersions(latest, current) > 0;
}

function selectLatestSafeNode(indexList, currentVersion) {
  const cur = parseVersion(currentVersion);
  if (!cur || !Array.isArray(indexList)) return null;
  const sameMajor = indexList.filter(entry => {
    if (!entry || typeof entry.version !== 'string') return false;
    const p = parseVersion(entry.version);
    if (!p || p.pre.length) return false;
    return p.major === cur.major;
  });
  if (!sameMajor.length) return null;
  sameMajor.sort((a, b) => compareVersions(b.version, a.version));
  const best = sameMajor[0];
  const latest = String(best.version).replace(/^v/i, '');
  const securityReleases = sameMajor
    .filter(e => Boolean(e.security) && isNewerVersion(cur.raw, e.version))
    .map(e => String(e.version).replace(/^v/i, ''));
  return {
    major: cur.major,
    lts: best.lts || false,
    latest,
    date: best.date || null,
    security: Boolean(best.security),
    available: isNewerVersion(cur.raw, latest),
    securityAvailable: securityReleases.length > 0,
    securityReleases,
    releaseUrl: `https://nodejs.org/en/blog/release/v${latest}`,
  };
}

function extractBullets(text, limit = 10) {
  if (!text || typeof text !== 'string') return [];
  const lines = text.split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith('<!--') || /^\*\*Full Changelog/i.test(t)) continue;
    const cleaned = t.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, '').trim();
    if (!cleaned || cleaned.length < 4) continue;
    if (/^[-=*_]{3,}$/.test(cleaned)) continue;
    out.push(cleaned.slice(0, 220));
    if (out.length >= limit) break;
  }
  return out;
}

function classifyReleaseFeatures(component, notesText = '', meta = {}) {
  const bullets = extractBullets(notesText, 16);
  const autoApplicable = [];
  const reviewRequired = [];

  const breakingOrUiRe = /(breaking|deprecat|remove[sd]?|migrat|manual|dashboard|desktop|web\s*ui|\bui\b|button|modal|profile|mcp|cua|computer\s*use|import|oauth|login|schema\s+change|rename[sd]?|plugin\s+api)/i;
  const safeAutoRe = /(doctor|config\s+validate|allowscripts|spawn-helper|health|cache[-\s]?safe|patch|fix|bug|security|perf|performance|stability|timeout|retry|leak|memory|crash|compatibility|default)/i;

  for (const b of bullets) {
    if (breakingOrUiRe.test(b)) {
      reviewRequired.push(b);
    } else if (safeAutoRe.test(b)) {
      autoApplicable.push(b);
    }
  }

  // Always add baseline safe runtime checks when upgrading
  if (component === 'openclaw') {
    if (!autoApplicable.some(x => /doctor/i.test(x))) {
      autoApplicable.unshift('运行 openclaw doctor --fix 与 config validate 兼容修复与校验');
    }
    if (meta.connectorUpdated) {
      autoApplicable.push('同步更新 @openclaw/gateway-client / gateway-protocol 连接器版本');
    }
  } else if (component === 'dsh') {
    if (!autoApplicable.some(x => /spawn-helper/i.test(x))) {
      autoApplicable.unshift('更新 allowScripts 并执行 ensure-spawn-helper 修复 node-pty 可执行位');
    }
    autoApplicable.push('校验 deepseek-models.patch.yml 缓存安全声明（in-history / addition-only）');
  }

  const highlights = bullets.slice(0, 8);
  if (!highlights.length && meta.summary) highlights.push(String(meta.summary).slice(0, 220));
  if (!highlights.length && meta.to) {
    highlights.push(`官方发布 ${component === 'openclaw' ? 'OpenClaw' : 'DeepSeekHarness'} ${meta.to}（未抓到详细 Release Notes，已记录版本号变更）`);
  }

  return {
    highlights,
    autoApplicable: [...new Set(autoApplicable)].slice(0, 8),
    reviewRequired: [...new Set(reviewRequired)].slice(0, 8),
  };
}

function redactLog(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1<redacted>')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})/g, '<redacted>')
    .replace(/\b(AIza[A-Za-z0-9_-]{12,})/g, '<redacted>')
    .replace(/(TOKEN|KEY|SECRET|PASSWORD|AUTHORIZATION)\s*[:=]\s*['"]?([^\s'",;]{6,}|Bearer\s+<redacted>)/gi, '$1=<redacted>');
}

function defaultHttpGetJson(url, { timeoutMs = 12000, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, {
      timeout: timeoutMs,
      headers: Object.assign({ 'user-agent': 'claw-studio-upgrade-monitor/1.0', accept: 'application/json' }, headers),
    }, res => {
      let buf = '';
      res.on('data', d => { buf += d; if (buf.length > 4 * 1024 * 1024) req.destroy(new Error('response too large')); });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        try { resolve(JSON.parse(buf)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

function makeSummaryId(component, from, to) {
  const rand = crypto.randomBytes(3).toString('hex');
  return `${component}-${from || 'init'}-${to || 'unknown'}-${Date.now()}-${rand}`;
}

function normalizeConfig(raw = {}) {
  const out = Object.assign({}, DEFAULT_CONFIG);
  if (raw && typeof raw === 'object') {
    if (VALID_DSH_CHANNELS.has(raw.dshChannel)) out.dshChannel = raw.dshChannel;
    if (raw.openclawChannel === 'latest') out.openclawChannel = 'latest';
    if (VALID_POLICIES.has(raw.featurePolicy)) out.featurePolicy = raw.featurePolicy;
    if (typeof raw.autoUpgrade === 'boolean') out.autoUpgrade = raw.autoUpgrade;
    if (typeof raw.nodeAutoUpgrade === 'boolean') out.nodeAutoUpgrade = raw.nodeAutoUpgrade;
    if (raw.nodeTrack === 'current_lts_major') out.nodeTrack = 'current_lts_major';
    if (typeof raw.scheduleExpr === 'string' && raw.scheduleExpr.trim()) out.scheduleExpr = raw.scheduleExpr.trim();
    if (typeof raw.scheduleTz === 'string' && raw.scheduleTz.trim()) out.scheduleTz = raw.scheduleTz.trim();
    if (Number.isFinite(raw.idleWindowSec) && raw.idleWindowSec >= 0 && raw.idleWindowSec <= 3600) out.idleWindowSec = Math.round(raw.idleWindowSec);
  }
  return out;
}

function createUpgradeMonitor({
  runtimeDir = platform.runtimeDir(),
  dataDir = platform.defaultDataDir(),
  studioDir = path.resolve(__dirname),
  fetchJson = defaultHttpGetJson,
  spawnImpl = spawn,
  analyzeFn = analyzeReleaseCrossCheck,
} = {}) {
  const CONFIG_FILE = path.join(dataDir, 'upgrade-config.json');
  const MONITOR_FILE = path.join(dataDir, 'upgrade-monitor.json');
  const HISTORY_FILE = path.join(dataDir, 'upgrade-history.json');
  const RUN_STATE_FILE = path.join(dataDir, 'upgrade-run-state.json');
  const LOG_FILE = path.join(runtimeDir, 'upgrade-pipeline.log');
  const OC_STATUS_FILE = path.join(runtimeDir, 'oc-update-status.json');

  function getConfig() {
    return normalizeConfig(readJson(CONFIG_FILE, {}));
  }

  function saveConfig(patch = {}) {
    const cur = getConfig();
    const next = normalizeConfig(Object.assign({}, cur, patch));
    writeJsonAtomic(CONFIG_FILE, next);
    return next;
  }

  function installedOpenClaw() {
    return (readJson(path.join(runtimeDir, 'openclaw', 'node_modules', 'openclaw', 'package.json')) || {}).version || null;
  }

  function installedDsh() {
    const pkgVer = (readJson(path.join(runtimeDir, 'dsh-pkg', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')) || {}).version || null;
    if (pkgVer) return pkgVer;
    const srcVer = (readJson(path.join(runtimeDir, 'dsh', 'package.json')) || {}).version || null;
    return srcVer;
  }

  function installedNode() {
    const candidates = platform.isWin
      ? [path.join(runtimeDir, 'node', 'node.exe')]
      : [path.join(runtimeDir, 'node', 'bin', 'node'), path.join(runtimeDir, 'node', 'node')];
    const bin = candidates.find(p => fs.existsSync(p));
    if (!bin) return null;
    try {
      const out = execFileSync(bin, ['-v'], { encoding: 'utf8', timeout: 5000 }).trim();
      const parsed = parseVersion(out);
      return parsed ? parsed.raw : out.replace(/^v/i, '');
    } catch {
      return null;
    }
  }

  async function fetchNodeInfo() {
    const current = installedNode();
    const curParsed = parseVersion(current);
    const channel = curParsed ? `v${curParsed.major}.x-lts` : 'lts';
    let latest = null, error = null, security = false, securityAvailable = false, securityReleases = [], lts = false, releaseUrl = 'https://nodejs.org/en/download';
    try {
      const idx = await fetchJson('https://nodejs.org/dist/index.json', { timeoutMs: 12000 });
      const sel = selectLatestSafeNode(idx, current);
      if (sel) {
        latest = sel.latest;
        security = sel.security;
        securityAvailable = sel.securityAvailable;
        securityReleases = sel.securityReleases;
        lts = sel.lts;
        releaseUrl = sel.releaseUrl;
      } else if (current) {
        error = `未在 nodejs.org/dist/index.json 找到主版本 ${curParsed ? curParsed.major : '?'} 的发行版`;
      }
    } catch (e) {
      error = e.message;
    }
    const available = isNewerVersion(current, latest);
    const highlights = available
      ? [
          securityAvailable
            ? `检测到 Node.js ${channel} 安全补丁版本（${securityReleases.join(', ')}），建议同步至 ${latest}`
            : `检测到 Node.js ${channel} 新版本 ${latest}（当前 ${current}）`,
        ]
      : (current ? [`Node.js ${current} 已是 ${channel} 最新安全版本`] : []);
    return {
      component: 'node',
      package: 'node',
      repo: 'nodejs/node',
      channel,
      current,
      latest,
      distTags: latest ? { [channel]: latest } : {},
      lts,
      security,
      securityAvailable,
      securityReleases,
      available,
      error,
      release: {
        tag: latest ? 'v' + latest : null,
        name: latest ? 'v' + latest : null,
        url: releaseUrl,
        publishedAt: null,
      },
      analysis: null,
      preview: {
        highlights,
        autoApplicable: available ? ['下载并校验 SHA256 官方包，保留 corepack 软链，原子切换并重启服务与 E2E 验证（失败自动回滚）'] : [],
        reviewRequired: [],
      },
      checkedAt: Date.now(),
      checkedAtIso: new Date().toISOString(),
    };
  }

  function readHistory() {
    const arr = readJson(HISTORY_FILE, []);
    return Array.isArray(arr) ? arr : [];
  }

  function appendHistory(entry) {
    const hist = readHistory();
    const rec = Object.assign({
      id: makeSummaryId(entry.component, entry.from, entry.to),
      at: new Date().toISOString(),
      unread: true,
      highlights: [],
      autoApplied: [],
      reviewRequired: [],
      tests: [],
    }, entry);
    hist.unshift(rec);
    const trimmed = hist.slice(0, 50);
    writeJsonAtomic(HISTORY_FILE, trimmed);
    return rec;
  }

  function ack(id) {
    const hist = readHistory();
    let changed = 0;
    const next = hist.map(item => {
      if (!item) return item;
      if (id === 'all' || item.id === id) {
        if (item.unread) { changed++; return Object.assign({}, item, { unread: false, ackAt: new Date().toISOString() }); }
      }
      return item;
    });
    if (changed > 0) writeJsonAtomic(HISTORY_FILE, next);
    return { ok: true, changed, unreadCount: next.filter(x => x && x.unread).length };
  }

  function readRunState() {
    const s = readJson(RUN_STATE_FILE, null);
    if (!s) return null;
    // Consider stale if stuck running > 45 minutes
    if (s.state === 'running' && Date.now() - (s.startedAtMs || 0) > 45 * 60e3) {
      return Object.assign({}, s, { stale: true });
    }
    return s;
  }

  function writeRunState(s) {
    writeJsonAtomic(RUN_STATE_FILE, Object.assign({ updatedAt: new Date().toISOString(), updatedAtMs: Date.now() }, s));
  }

  function readMonitor() {
    return readJson(MONITOR_FILE, null);
  }

  async function fetchGithubRelease(repo, version) {
    if (!version) return null;
    const tags = ['v' + version, version, '@deepseek-ai/dsh@' + version];
    for (const tag of tags) {
      try {
        const j = await fetchJson(`https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
          timeoutMs: 8000,
          headers: { accept: 'application/vnd.github+json' },
        });
        if (j && (j.body || j.name)) {
          return {
            tag: j.tag_name || tag,
            name: j.name || tag,
            url: j.html_url || `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
            publishedAt: j.published_at || null,
            body: String(j.body || ''),
          };
        }
      } catch {}
    }
    // Fallback: latest few releases, match substring
    try {
      const list = await fetchJson(`https://api.github.com/repos/${repo}/releases?per_page=10`, {
        timeoutMs: 8000,
        headers: { accept: 'application/vnd.github+json' },
      });
      if (Array.isArray(list)) {
        const hit = list.find(r => r && (String(r.tag_name || '').includes(version) || String(r.name || '').includes(version)));
        if (hit) {
          return {
            tag: hit.tag_name || version,
            name: hit.name || hit.tag_name || version,
            url: hit.html_url || `https://github.com/${repo}/releases`,
            publishedAt: hit.published_at || null,
            body: String(hit.body || ''),
          };
        }
      }
    } catch {}
    return null;
  }

  async function fetchComponentInfo(component, channel, { prevInfo = null, forceAnalyze = false } = {}) {
    const pkg = component === 'openclaw' ? 'openclaw' : '@deepseek-ai/dsh';
    const repo = component === 'openclaw' ? 'openclaw/openclaw' : 'deepseek-ai/deepseek-harness';
    const current = component === 'openclaw' ? installedOpenClaw() : installedDsh();
    let distTags = {}, latest = null, error = null;
    try {
      const j = await fetchJson(`https://registry.npmjs.org/${encodeURIComponent(pkg)}`, {
        timeoutMs: 12000,
        headers: { accept: 'application/vnd.npm.install-v1+json' },
      });
      distTags = (j && j['dist-tags']) || {};
      latest = distTags[channel] || distTags.latest || null;
    } catch (e) {
      error = e.message;
    }
    const available = isNewerVersion(current, latest);

    // Reuse cached deep analysis when version pair hasn't changed and wasn't explicitly forced
    const samePair = Boolean(prevInfo && prevInfo.current === current && prevInfo.latest === latest && prevInfo.channel === channel && prevInfo.analysis && prevInfo.analysis.source && prevInfo.analysis.source !== 'fallback');
    let analysis = samePair && !forceAnalyze ? prevInfo.analysis : null;
    let releaseUrl = (prevInfo && prevInfo.release && prevInfo.release.url) || `https://github.com/${repo}/releases`;

    if (!analysis && latest) {
      try {
        const res = await analyzeFn({
          component,
          from: current,
          to: latest,
          distTags,
          runtimeDir,
          studioDir,
          fetchJson,
          compareVersions,
        });
        if (res && res.analysis) analysis = res.analysis;
        if (res && res.releaseUrl) releaseUrl = res.releaseUrl;
      } catch (e) {
        analysis = {
          source: 'fallback',
          analyzedAt: new Date().toISOString(),
          versionsCovered: [latest],
          headline: stripNoise(e.message || '分析失败'),
          performance: [],
          bugFixes: [],
          studioApplicable: [],
          breakingOrRisk: [],
          autoApplicable: [],
          reviewRequired: [],
          irrelevantSummary: '',
          upcomingPreview: '',
        };
      }
    }

    const highlights = analysis
      ? [
          ...(analysis.headline ? [analysis.headline] : []),
          ...(analysis.performance || []).slice(0, 2).map(x => '性能：' + x.title),
          ...(analysis.bugFixes || []).slice(0, 2).map(x => '修复：' + x.title),
          ...(analysis.studioApplicable || []).slice(0, 2).map(x => '增强：' + x.title),
        ].slice(0, 6)
      : [];

    return {
      component,
      package: pkg,
      repo,
      channel,
      current,
      latest,
      distTags,
      available,
      error,
      release: {
        tag: latest,
        name: latest,
        url: releaseUrl,
        publishedAt: null,
      },
      analysis,
      preview: {
        highlights,
        autoApplicable: (analysis && analysis.autoApplicable) || [],
        reviewRequired: (analysis && analysis.reviewRequired) || [],
      },
      checkedAt: Date.now(),
      checkedAtIso: new Date().toISOString(),
    };
  }

  async function check({ force = false, forceAnalyze = false } = {}) {
    const cfg = getConfig();
    const cached = readMonitor();
    const fresh = cached && cached.checkedAt && (Date.now() - cached.checkedAt < 3600e3)
      && cached.components && cached.components.node
      && cached.configSnapshot
      && cached.configSnapshot.dshChannel === cfg.dshChannel
      && cached.configSnapshot.openclawChannel === cfg.openclawChannel;
    if (!force && !forceAnalyze && fresh) {
      return getStatus();
    }
    const prevOc = cached && cached.components && cached.components.openclaw;
    const prevDsh = cached && cached.components && cached.components.dsh;
    const [openclaw, dsh, nodeInfo] = await Promise.all([
      fetchComponentInfo('openclaw', cfg.openclawChannel, { prevInfo: prevOc, forceAnalyze }),
      fetchComponentInfo('dsh', cfg.dshChannel, { prevInfo: prevDsh, forceAnalyze }),
      fetchNodeInfo(),
    ]);
    const next = {
      checkedAt: Date.now(),
      checkedAtIso: new Date().toISOString(),
      configSnapshot: { dshChannel: cfg.dshChannel, openclawChannel: cfg.openclawChannel },
      components: { openclaw, dsh, node: nodeInfo },
    };
    writeJsonAtomic(MONITOR_FILE, next);
    return getStatus();
  }

  async function reanalyze(component = 'all') {
    const cfg = getConfig();
    const cached = readMonitor();
    const prevOc = cached && cached.components && cached.components.openclaw;
    const prevDsh = cached && cached.components && cached.components.dsh;
    const oc = (component === 'all' || component === 'openclaw')
      ? await fetchComponentInfo('openclaw', cfg.openclawChannel, { prevInfo: prevOc, forceAnalyze: true })
      : (prevOc || await fetchComponentInfo('openclaw', cfg.openclawChannel));
    const dsh = (component === 'all' || component === 'dsh')
      ? await fetchComponentInfo('dsh', cfg.dshChannel, { prevInfo: prevDsh, forceAnalyze: true })
      : (prevDsh || await fetchComponentInfo('dsh', cfg.dshChannel));
    const prevNode = cached && cached.components && cached.components.node;
    const nodeInfo = (component === 'all' || component === 'node' || !prevNode)
      ? await fetchNodeInfo()
      : prevNode;
    const next = {
      checkedAt: Date.now(),
      checkedAtIso: new Date().toISOString(),
      configSnapshot: { dshChannel: cfg.dshChannel, openclawChannel: cfg.openclawChannel },
      components: { openclaw: oc, dsh, node: nodeInfo },
    };
    writeJsonAtomic(MONITOR_FILE, next);
    return getStatus();
  }

  function getStatus() {
    const cfg = getConfig();
    const mon = readMonitor();
    const hist = readHistory();
    const unread = hist.filter(x => x && x.unread);
    const ocCur = installedOpenClaw();
    const dshCur = installedDsh();
    const nodeCur = installedNode();
    const ocMon = mon && mon.components && mon.components.openclaw
      ? Object.assign({}, mon.components.openclaw, {
          current: ocCur,
          available: isNewerVersion(ocCur, mon.components.openclaw.latest),
        })
      : { component: 'openclaw', package: 'openclaw', channel: cfg.openclawChannel, current: ocCur, latest: null, distTags: {}, available: false, error: null, preview: { highlights: [], autoApplicable: [], reviewRequired: [] } };
    const dshMon = mon && mon.components && mon.components.dsh
      ? Object.assign({}, mon.components.dsh, {
          current: dshCur,
          channel: cfg.dshChannel,
          available: isNewerVersion(dshCur, (mon.components.dsh.distTags && mon.components.dsh.distTags[cfg.dshChannel]) || mon.components.dsh.latest),
          latest: (mon.components.dsh.distTags && mon.components.dsh.distTags[cfg.dshChannel]) || mon.components.dsh.latest,
        })
      : { component: 'dsh', package: '@deepseek-ai/dsh', channel: cfg.dshChannel, current: dshCur, latest: null, distTags: {}, available: false, error: null, preview: { highlights: [], autoApplicable: [], reviewRequired: [] } };
    const nodeMon = mon && mon.components && mon.components.node
      ? Object.assign({}, mon.components.node, {
          current: nodeCur,
          available: isNewerVersion(nodeCur, mon.components.node.latest),
          securityAvailable: Boolean(mon.components.node.securityReleases && mon.components.node.securityReleases.some(v => isNewerVersion(nodeCur, v))),
        })
      : { component: 'node', package: 'node', channel: 'lts', current: nodeCur, latest: null, distTags: {}, lts: false, security: false, securityAvailable: false, securityReleases: [], available: false, error: null, preview: { highlights: [], autoApplicable: [], reviewRequired: [] } };
    return {
      config: cfg,
      checkedAt: mon ? mon.checkedAt : null,
      checkedAtIso: mon ? mon.checkedAtIso : null,
      components: { openclaw: ocMon, dsh: dshMon, node: nodeMon },
      ocLegacyStatus: readJson(OC_STATUS_FILE, null),
      runState: readRunState(),
      unreadCount: unread.length,
      unread,
      pendingUpdates: Number(Boolean(ocMon.available)) + Number(Boolean(dshMon.available)) + Number(Boolean(nodeMon.available)),
      history: hist.slice(0, 20),
    };
  }

  function startRun({ component = 'all', force = false, applyIfAvailable = false, checkOnly = false } = {}) {
    if (!['openclaw', 'dsh', 'node', 'all'].includes(component)) {
      throw new Error('无效的组件参数：' + component);
    }
    const curRun = readRunState();
    if (curRun && curRun.state === 'running' && !curRun.stale) {
      throw new Error('已有升级或回归流水线正在运行，请等待完成');
    }
    const nodeCandidates = platform.isWin
      ? [path.join(runtimeDir, 'node', 'node.exe')]
      : [path.join(runtimeDir, 'node', 'bin', 'node'), path.join(runtimeDir, 'node', 'node')];
    const node = nodeCandidates.find(p => fs.existsSync(p)) || process.execPath;
    const args = [path.join(studioDir, 'upgrade-run.js'), '--component', component];
    if (force) args.push('--force');
    if (applyIfAvailable) args.push('--apply-if-available');
    if (checkOnly) args.push('--check-only');
    const env = Object.assign({}, process.env, {
      CS_RUNTIME: runtimeDir,
      CLAW_STUDIO_DATA_DIR: dataDir,
      CLAW_STUDIO_HOME: path.dirname(studioDir),
    });
    delete env.ELECTRON_RUN_AS_NODE;
    writeRunState({
      state: 'running',
      component,
      phase: 'starting',
      message: '正在启动升级流水线…',
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
    });
    const child = spawnImpl(node, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    child.unref();
    return { started: true, pid: child.pid, component };
  }

  function getLogTail(lines = 120) {
    try {
      const txt = fs.readFileSync(LOG_FILE, 'utf8');
      const arr = txt.split(/\r?\n/).filter(Boolean).slice(-Math.min(Math.max(10, Number(lines) || 120), 400));
      return { path: LOG_FILE, lines: arr.map(redactLog) };
    } catch {
      return { path: LOG_FILE, lines: [] };
    }
  }

  return {
    getConfig,
    saveConfig,
    installedOpenClaw,
    installedDsh,
    installedNode,
    readHistory,
    appendHistory,
    ack,
    readRunState,
    writeRunState,
    check,
    reanalyze,
    getStatus,
    startRun,
    getLogTail,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  parseVersion,
  compareVersions,
  isNewerVersion,
  selectLatestSafeNode,
  extractBullets,
  classifyReleaseFeatures,
  redactLog,
  normalizeConfig,
  createUpgradeMonitor,
};
