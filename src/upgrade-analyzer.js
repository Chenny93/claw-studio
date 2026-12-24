'use strict';
// Deep cross-check release analyzer:
// 1) Fetches ALL intermediate release notes between installed version and target version
//    (supports OpenClaw split CHANGELOG/<ver>.md and DeepSeekHarness GitHub releases).
// 2) Builds a live non-secret inventory of what Claw Studio actually uses right now.
// 3) Calls DeepSeek (deepseek-flash) to produce user-level Chinese analysis focused on:
//    performance improvements, relevant bug fixes, Claw Studio applicable enhancements, and risks.
const fs = require('fs');
const path = require('path');

function readJson(p, fb = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; }
}

function readEnvKey(runtimeDir, name) {
  if (process.env[name]) return process.env[name];
  try {
    const raw = fs.readFileSync(path.join(runtimeDir, 'state', '.env'), 'utf8');
    for (const l of raw.split(/\r?\n/)) {
      const m = l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m && m[1] === name) return m[2].trim().replace(/^['"]|['"]$/g, '');
    }
  } catch {}
  return '';
}

function stripNoise(text) {
  return String(text || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi, '### $1')
    .replace(/<[^>]+>/g, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+|#[^)]+)\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*\*\*Release scale:\*\*.*$/gim, '')
    .replace(/^\s*For formatted release notes.*$/gim, '')
    .replace(/^\s*Full Changelog:.*$/gim, '')
    .replace(/^\s*\[\s*中文\s*\]\s*\|\s*\[\s*English\s*\]\s*$/gim, '')
    .replace(/\s*by\s+@[A-Za-z0-9_-]+/g, '')
    .replace(/\s*@[A-Za-z0-9_.,\s-]{2,40}$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractChineseSection(raw) {
  const s = String(raw || '');
  const cnIdx = s.search(/id=["']cn-[^"']*["']|###\s*新增功能|###\s*体验优化|###\s*问题修复/);
  const enIdx = s.search(/<h3\s+id=["']en-[^"']*["']|###\s*New Features|###\s*Improvements|###\s*Bug Fixes/i);
  if (cnIdx >= 0 && enIdx > cnIdx) {
    return stripNoise(s.slice(cnIdx, enIdx));
  }
  return stripNoise(s);
}

function condenseOpenClawChangelog(raw, maxChars = 14000) {
  const cleaned = stripNoise(raw);
  const lines = cleaned.split(/\r?\n/);
  const kept = [];
  let skipChannelNoise = false;
  const noisyChannelRe = /^#{3,5}\s*(Telegram|Discord|Slack|WhatsApp|Signal|iMessage|IRC|Matrix|Mattermost|MSTeams|Nostr|Twitch|Zalo|Tlon|Line|Google Chat|Feishu|Nextcloud|BlueBubbles|Synology|ClickClack|Buzz|Reef|SMS|X\b)/i;
  const keepHeadingRe = /^#{2,5}\s/;
  const relevantLineRe = /(gateway|control\s*ui|webchat|studio|session|queue|streaming|stream|fallback|retry|interrupt|recover|abort|model|provider|deepseek|gemini|claude|openai|openrouter|memory|dream|knowledge|cron|automat|schedule|subagent|child|spawn|side\s*chat|attach|file|pdf|image|media|ask_user|approval|doctor|update|upgrade|config|validate|security|perf|performance|latency|speed|cache|token|context|compact|timeout|leak|crash|hang|stall|freeze|cpu|ram|restart|linux|systemd|exec|process|plugin|mcp|skill|voice|audio|talk)/i;

  let total = 0;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (keepHeadingRe.test(line)) {
      if (noisyChannelRe.test(line)) { skipChannelNoise = true; continue; }
      skipChannelNoise = false;
      if (total + line.length + 1 <= maxChars) { kept.push(line); total += line.length + 1; }
      continue;
    }
    if (skipChannelNoise && !relevantLineRe.test(line)) continue;
    if (kept.length < 18 || relevantLineRe.test(line)) {
      const clipped = line.slice(0, 260);
      if (total + clipped.length + 1 > maxChars) break;
      kept.push(clipped);
      total += clipped.length + 1;
    }
  }
  return kept.join('\n');
}

function buildStudioInventory({ runtimeDir, studioDir }) {
  const modules = [];
  for (const dir of [studioDir, path.join(studioDir, 'dsh')]) {
    try {
      for (const n of fs.readdirSync(dir)) {
        if (n.endsWith('.js') && !n.endsWith('.test.js')) {
          modules.push(dir === studioDir ? n : 'dsh/' + n);
        }
      }
    } catch {}
  }
  const ocCfg = readJson(path.join(runtimeDir, 'state', 'openclaw.json'), {}) || {};
  const channels = ocCfg.channels ? Object.keys(ocCfg.channels) : [];
  const providers = ocCfg.models && ocCfg.models.providers ? Object.keys(ocCfg.models.providers) : [];
  const plugins = ocCfg.plugins && ocCfg.plugins.entries ? Object.keys(ocCfg.plugins.entries) : [];
  const dshPkg = readJson(path.join(runtimeDir, 'dsh-pkg', 'package.json'), {}) || {};
  let dshPatch = '';
  try { dshPatch = fs.readFileSync(path.join(studioDir, 'dsh', 'deepseek-models.patch.yml'), 'utf8'); } catch {}

  return {
    os: 'Linux (x64, systemd user services)',
    clawStudioModules: modules.sort(),
    clawStudioFeatures: [
      '独立 OpenClaw 网关（28816 WebSocket RPC）+ DeepSeekHarness SDK 运行时（DSH_BIN）双后端切换',
      '会话列表（置顶/归档/搜索/分组/稳定标题）',
      '消息排队与撤回、中断与流式输出',
      '思考等级（Effort）、推理显示开关、速度（standard/fast）、上下文窗口控制',
      '模型选择器、上下文占用环与缓存命中/TTL 分析',
      'Fallback 横幅、Try-at 重试、侧栏追问（Side chat）',
      '子任务面板（Subagents）、后台任务列表、定时任务（Cron）',
      '记忆管理器（MEMORY.md + daily notes）、实时脱敏日志',
      'GenTeam 团队群聊与产物预览、StarDive 远程 Windows 控屏/语音',
      '待办清单、X 精选看板、DeepSeek 翻译、附件与 PDF/代码预览、版本升级监控看板与弹窗',
    ],
    openclawConfiguredChannels: channels.length ? channels : ['webchat'],
    openclawProviders: providers.slice(0, 20),
    openclawPlugins: plugins.slice(0, 20),
    dshInstalledVersion: (dshPkg.dependencies && dshPkg.dependencies['@deepseek-ai/dsh']) || null,
    dshCacheSafePatch: /in-history/.test(dshPatch) && /addition-only/.test(dshPatch),
  };
}

async function fetchText(url, timeoutMs = 15000) {
  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'user-agent': 'claw-studio-upgrade-analyzer/1.0' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally {
    clearTimeout(tm);
  }
}

async function fetchOpenClawDelta(current, latest, compareVersions) {
  const indexText = await fetchText('https://raw.githubusercontent.com/openclaw/openclaw/main/CHANGELOG.md', 15000);
  const allVers = [...indexText.matchAll(/\[(\d{4}\.\d{1,2}\.\d{1,2}(?:-[0-9A-Za-z.-]+)?)\]\(CHANGELOG\/([^)]+)\)/g)]
    .map(m => ({ ver: m[1], file: m[2] }));
  let selected = allVers.filter(x => {
    if (!latest) return false;
    if (current && compareVersions(current, latest) < 0) {
      return compareVersions(x.ver, current) > 0 && compareVersions(x.ver, latest) <= 0;
    }
    return x.ver === latest;
  });
  selected.sort((a, b) => compareVersions(a.ver, b.ver));
  if (selected.length > 5) selected = selected.slice(-5);

  const chunks = [];
  const perBudget = Math.max(4000, Math.floor(24000 / Math.max(1, selected.length)));
  for (const item of selected) {
    try {
      const raw = await fetchText('https://raw.githubusercontent.com/openclaw/openclaw/main/CHANGELOG/' + item.file, 15000);
      chunks.push('## 版本 ' + item.ver + '\n' + condenseOpenClawChangelog(raw, perBudget));
    } catch {}
  }
  return {
    versionsCovered: selected.map(x => x.ver),
    releaseUrl: latest ? 'https://docs.openclaw.ai/releases/' + latest : 'https://github.com/openclaw/openclaw/releases',
    rawText: chunks.join('\n\n'),
  };
}

function parseDshTagVersion(tag) {
  return String(tag || '').replace(/^(dsh-v|@deepseek-ai\/dsh@|v)/i, '').trim();
}

async function fetchDshDelta(current, latest, distTags, fetchJson, compareVersions) {
  const list = await fetchJson('https://api.github.com/repos/deepseek-ai/deepseek-harness/releases?per_page=20', {
    timeoutMs: 12000,
    headers: { accept: 'application/vnd.github+json' },
  });
  const arr = Array.isArray(list) ? list : [];
  const isNewer = Boolean(current && latest && compareVersions(latest, current) > 0);

  let selected = arr.filter(r => {
    const v = parseDshTagVersion(r && r.tag_name);
    if (!v) return false;
    if (isNewer) return compareVersions(v, current) > 0 && compareVersions(v, latest) <= 0;
    return v === latest || v === current;
  });
  selected.sort((a, b) => compareVersions(parseDshTagVersion(a.tag_name), parseDshTagVersion(b.tag_name)));
  if (selected.length > 5) selected = selected.slice(-5);

  const chunks = selected.map(r => {
    const v = parseDshTagVersion(r.tag_name);
    return '## 版本 ' + v + '\n' + extractChineseSection(r.body || '').slice(0, 6000);
  });

  const upcomingChunks = [];
  for (const tagName of ['next', 'alpha']) {
    const tv = distTags && distTags[tagName];
    if (!tv || tv === latest || (current && compareVersions(tv, current) <= 0)) continue;
    const hit = arr.find(r => parseDshTagVersion(r && r.tag_name) === tv);
    if (hit) {
      upcomingChunks.push('[' + tagName + ' ' + tv + ']\n' + extractChineseSection(hit.body || '').slice(0, 2600));
    }
  }

  const latestHit = arr.find(r => parseDshTagVersion(r && r.tag_name) === latest);
  return {
    versionsCovered: selected.map(r => parseDshTagVersion(r.tag_name)),
    releaseUrl: (latestHit && latestHit.html_url) || 'https://github.com/deepseek-ai/deepseek-harness/releases',
    rawText: chunks.join('\n\n'),
    upcomingRaw: upcomingChunks.join('\n\n'),
  };
}

function buildFallbackAnalysis(component, from, to, delta) {
  const lines = stripNoise(delta.rawText || '')
    .split(/\r?\n/)
    .map(l => l.replace(/^[-*+#]+\s*/, '').trim())
    .filter(l => l && l.length >= 6 && !/^版本\s/.test(l))
    .slice(0, 8);
  const compName = component === 'openclaw' ? 'OpenClaw' : 'DeepSeekHarness';
  const same = from && to && from === to;
  return {
    source: 'fallback',
    analyzedAt: new Date().toISOString(),
    versionsCovered: delta.versionsCovered || (to ? [to] : []),
    headline: same
      ? compName + ' 当前已处于该通道最新版本 ' + to + '（未调用 LLM 做深度比对）。'
      : compName + ' ' + (from || '?') + ' → ' + (to || '?') + ' 共跨 ' + ((delta.versionsCovered || []).length || 1) + ' 个版本（点击「深度分析」可生成完整中文解读）。',
    performance: [],
    bugFixes: lines.filter(l => /fix|修复|bug|crash|leak|timeout/i.test(l)).slice(0, 4).map(l => ({ title: l.slice(0, 80), detail: '', impact: '中' })),
    studioApplicable: [],
    breakingOrRisk: lines.filter(l => /breaking|deprecat|破坏|迁移/i.test(l)).slice(0, 3),
    autoApplicable: component === 'openclaw'
      ? ['升级后自动执行 doctor --fix 与 config validate 兼容校验']
      : ['更新 allowScripts、修复 node-pty 权限并校验缓存安全补丁'],
    reviewRequired: [],
    irrelevantSummary: '离线兜底模式下未做渠道与平台降噪。',
    upcomingPreview: '',
  };
}

async function analyzeWithDeepSeek({ apiKey, component, from, to, delta, inventory, distTags }) {
  const compName = component === 'openclaw' ? 'OpenClaw' : 'DeepSeekHarness (@deepseek-ai/dsh)';
  const sameVer = Boolean(from && to && from === to);
  const prompt = [
    '你是 Claw Studio 的资深版本升级分析工程师。请把官方上游更新日志与用户当前的 Claw Studio 实际代码/配置做深度交叉比对，输出面向最终用户的简体中文分析 JSON。',
    '',
    '【硬性要求】',
    '1. 严禁照搬官方模板/开场白（如 commits / pull requests / contributors 统计、"The release notes and changelog contain the same content"、"Full Changelog"）。',
    '2. 严禁在任何字段里出现 HTML 标签（如 <h3>）、Markdown 链接、URL 或英文锚点（如 [中文](#...)）。',
    '3. 一切都要从“对 Claw Studio 当前用户有什么实际价值/风险”出发，写通顺、具体、精炼的人话中文。',
    '4. 必须对照下方【Claw Studio 现有能力清单】逐项判断是否相关、能改善哪个现有功能、或建议接入哪项新能力。',
    '5. 无关渠道（用户未配置的 IM 渠道）、macOS 专属功能、纯 CI/文档修改等，统一压缩到 irrelevantSummary 的一句话里，不要刷屏。',
    '6. 仅输出合法 JSON 对象，不要 markdown 代码块。',
    '',
    '【组件与版本】',
    '组件：' + compName,
    '当前已安装：' + (from || '未知'),
    '目标通道版本：' + (to || '未知') + (sameVer ? '（当前已最新）' : '（跨版本升级）'),
    '涵盖版本：' + ((delta.versionsCovered || []).join(', ') || to || '未知'),
    distTags ? ('npm dist-tags：' + JSON.stringify(distTags)) : '',
    '',
    '【Claw Studio 现有能力与运行环境】',
    JSON.stringify(inventory, null, 0),
    '',
    '【真实上游更新日志（已去噪截取）】',
    (delta.rawText || '（未抓到更新正文）').slice(0, 22000),
    delta.upcomingRaw ? ('\n【其他前沿通道预览（仅作参考，勿与当前通道混淆）】\n' + delta.upcomingRaw.slice(0, 5000)) : '',
    '',
    '【输出 JSON 格式】',
    '{',
    '  "headline": "一句话核心结论（20-50字，直白说明对 Claw Studio 用户值不值得升/当前状态）",',
    '  "performance": [{"title":"精炼标题","detail":"对当前环境/体验的具体影响","impact":"高|中|低"}],',
    '  "bugFixes": [{"title":"精炼标题","detail":"修复了什么用户可感知的问题及对应模块","impact":"高|中|低"}],',
    '  "studioApplicable": [{"title":"功能或增强名","area":"对应 Claw Studio 模块名","detail":"具体能增强什么体验或怎么接","mode":"自动生效|可安全自动应用|建议接入UI/后端"}],',
    '  "breakingOrRisk": ["需要留意的破坏性变更或升级风险（无则返回空数组）"],',
    '  "autoApplicable": ["升级流水线中可安全自动生效/自动应用的项"],',
    '  "reviewRequired": ["需要用户确认后再改 Claw Studio 代码或迁移配置的新能力"],',
    '  "irrelevantSummary": "一句话概括被过滤掉的无关变更",',
    '  "upcomingPreview": "若当前已最新且有 next/alpha 通道，用1-2句总结其他通道最值得关注的变化；否则留空字符串"',
    '}',
  ].join('\n');

  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), 90000);
  try {
    const r = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
      },
      body: JSON.stringify({
        model: 'deepseek-flash',
        temperature: 0.15,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('DeepSeek HTTP ' + r.status + (j.error && j.error.message ? ': ' + j.error.message : ''));
    const txt = (((j.choices || [])[0] || {}).message || {}).content || '';
    const fenceRe = new RegExp('^\\x60\\x60\\x60(?:json)?\\s*|\\s*\\x60\\x60\\x60$', 'gi');
    const cleaned = txt.trim().replace(fenceRe, '').trim();
    const parsed = JSON.parse(cleaned);
    const cleanArr = (arr, cap = 6) => Array.isArray(arr)
      ? arr.slice(0, cap).map(x => stripNoise(typeof x === 'string' ? x : (x && x.title) || '')).filter(Boolean)
      : [];
    const cleanObjs = (arr, cap = 6) => Array.isArray(arr)
      ? arr.slice(0, cap).map(x => ({
          title: stripNoise((x && x.title) || '').slice(0, 80),
          detail: stripNoise((x && x.detail) || '').slice(0, 220),
          area: x && x.area ? stripNoise(x.area).slice(0, 40) : undefined,
          impact: x && x.impact ? stripNoise(x.impact).slice(0, 8) : undefined,
          mode: x && x.mode ? stripNoise(x.mode).slice(0, 20) : undefined,
        })).filter(x => x.title)
      : [];
    return {
      source: 'deepseek-flash',
      analyzedAt: new Date().toISOString(),
      versionsCovered: delta.versionsCovered || (to ? [to] : []),
      headline: stripNoise(parsed.headline || '').slice(0, 140),
      performance: cleanObjs(parsed.performance, 6),
      bugFixes: cleanObjs(parsed.bugFixes, 8),
      studioApplicable: cleanObjs(parsed.studioApplicable, 8),
      breakingOrRisk: cleanArr(parsed.breakingOrRisk, 5),
      autoApplicable: cleanArr(parsed.autoApplicable, 8),
      reviewRequired: cleanArr(parsed.reviewRequired, 8),
      irrelevantSummary: stripNoise(parsed.irrelevantSummary || '').slice(0, 320),
      upcomingPreview: stripNoise(parsed.upcomingPreview || '').slice(0, 450),
    };
  } finally {
    clearTimeout(tm);
  }
}

async function analyzeReleaseCrossCheck({
  component,
  from,
  to,
  distTags,
  runtimeDir,
  studioDir,
  fetchJson,
  compareVersions,
  apiKeyOverride,
}) {
  const inventory = buildStudioInventory({ runtimeDir, studioDir });
  let delta = { versionsCovered: to ? [to] : [], releaseUrl: '', rawText: '', upcomingRaw: '' };
  try {
    delta = component === 'openclaw'
      ? await fetchOpenClawDelta(from, to, compareVersions)
      : await fetchDshDelta(from, to, distTags, fetchJson, compareVersions);
  } catch (e) {
    delta.fetchError = e.message;
  }

  const apiKey = apiKeyOverride !== undefined ? apiKeyOverride : readEnvKey(runtimeDir, 'DEEPSEEK_API_KEY');
  let analysis;
  if (apiKey && delta.rawText) {
    try {
      analysis = await analyzeWithDeepSeek({ apiKey, component, from, to, delta, inventory, distTags });
    } catch (e) {
      analysis = buildFallbackAnalysis(component, from, to, delta);
      analysis.llmError = e.message;
    }
  } else {
    analysis = buildFallbackAnalysis(component, from, to, delta);
  }
  return { releaseUrl: delta.releaseUrl, versionsCovered: delta.versionsCovered, analysis };
}

module.exports = {
  stripNoise,
  extractChineseSection,
  condenseOpenClawChangelog,
  buildStudioInventory,
  buildFallbackAnalysis,
  analyzeReleaseCrossCheck,
};