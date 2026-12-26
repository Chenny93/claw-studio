// Shared Swarm guard & orchestration helpers (Node + Browser UMD).
// Keeps Swarm strictly opt-in with deterministic guards so simple tasks stay single-agent.
(function (root) {
  'use strict';

  var MIN_ITEMS = 5;
  var DEFAULT_LIMITS = {
    maxConcurrent: 8,
    maxChildrenPerGroup: 20,
    maxTotalPerGroup: 30,
    waitTimeoutSecondsMax: 600,
    maxSpawnDepth: 1
  };

  var RE_BULLET = /^\s*(?:[-*•·]|\d+[.、)）])\s+\S+/;
  var RE_URL = /https?:\/\/[^\s)>\]"']+/gi;
  var RE_PATH = /(?:^|[\s"'(\[])((?:\/[\w.-]+){2,}|[A-Za-z]:\\[^\s"'()]+|[\w.-]+\/[\w.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s"'),;:\]])/g;
  var RE_EXPLICIT_COUNT = /(?:^|[\s，。；,;])(?:这|共|一共|同时|并行|批量|检查|审查|调研|分析|对比|核验|总结|处理|打开|拉起)?\s*(\d{1,3})\s*(?:个|份|篇|条|家|款|处|项|轮|路|files?|pages?|urls?|links?|repos?|modules?|prs?|issues?|items?|articles?|sites?|tasks?|agents?)/gi;
  var RE_INTERACTIVE = /(?:扫码|二维码|登录|验证码|二次验证|\b2fa\b|\bmfa\b|\boauth\b|\bqr\s*code\b|\blog\s*in\b|人工审批|操作员审批|等待确认|弹审批)/i;
  var RE_SEQUENTIAL = /(?:依赖上一步|等上一步|上一步完成(?:后|再)|串行执行|按顺序逐个|depends\s+on\s+the\s+previous|step\s+by\s+step\s+dependent)/i;
  var RE_SAME_FILE = /(?:改|修改|编辑|重构)\s*(?:同一(?:个)?文件|这(?:一)?个文件|single\s+file|the\s+same\s+file)/i;
  var RE_MULTI_TURN = /(?:多轮追问|持续对话|一直聊|来回讨论|multi-?turn)/i;
  var RE_BATCH_VERB = /(?:批量|并行|并发|同时|逐一|分别|全部|batch|parallel|concurrent|fan[- ]?out|swarm)/i;

  function uniqueCount(arr) {
    var set = {};
    var n = 0;
    for (var i = 0; i < arr.length; i++) {
      var k = String(arr[i] || '').trim().toLowerCase();
      if (k && !set[k]) { set[k] = 1; n++; }
    }
    return n;
  }

  function estimateItems(text) {
    var src = String(text || '').trim();
    if (!src) return { count: 0, method: 'empty', bullets: 0, urls: 0, paths: 0, explicit: 0, listed: 0 };

    var lines = src.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    var bullets = 0;
    for (var i = 0; i < lines.length; i++) {
      if (RE_BULLET.test(lines[i])) bullets++;
    }

    var urlMatches = src.match(RE_URL) || [];
    var urls = uniqueCount(urlMatches);

    var pathMatches = [];
    var m;
    RE_PATH.lastIndex = 0;
    while ((m = RE_PATH.exec(src)) !== null) pathMatches.push(m[1]);
    var paths = uniqueCount(pathMatches);

    var explicit = 0;
    RE_EXPLICIT_COUNT.lastIndex = 0;
    while ((m = RE_EXPLICIT_COUNT.exec(src)) !== null) {
      var num = parseInt(m[1], 10);
      if (num > explicit && num <= 200) explicit = num;
    }

    // Comma/semicolon/ideographic comma separated list on a short batch prompt.
    var listed = 0;
    var hasBatchCue = RE_BATCH_VERB.test(src);
    if (hasBatchCue) {
      for (var j = 0; j < lines.length; j++) {
        var parts = lines[j].replace(/^[^:：]{1,20}[:：]/, '').split(/[、,;；]/).map(function (x) { return x.trim(); }).filter(function (x) { return x.length >= 2 && x.length <= 80; });
        if (parts.length > listed) listed = parts.length;
      }
    }

    var count = Math.max(bullets, urls, paths, explicit, listed);
    var method = count === 0 ? 'none'
      : count === bullets ? 'bullets'
      : count === urls ? 'urls'
      : count === paths ? 'paths'
      : count === explicit ? 'explicit'
      : 'list';
    if (count === 0 && lines.length >= 5) {
      var shortLines = lines.filter(function (l) { return l.length <= 120; }).length;
      if (shortLines >= 5) { count = shortLines; method = 'lines'; }
    }
    return { count: count, method: method, bullets: bullets, urls: urls, paths: paths, explicit: explicit, listed: listed };
  }

  function guard(text, opts) {
    var o = opts || {};
    var src = String(text || '').trim();
    var minItems = Number(o.minItems) > 0 ? Number(o.minItems) : MIN_ITEMS;
    var reasons = [];
    var signals = estimateItems(src);

    if (!src) {
      reasons.push('消息内容为空');
      return { allow: false, canForce: false, reason: reasons[0], reasons: reasons, itemCount: 0, minItems: minItems, signals: signals };
    }
    if (/^\s*\//.test(src)) {
      reasons.push('斜杠命令不通过 Swarm 执行');
      return { allow: false, canForce: false, reason: reasons[0], reasons: reasons, itemCount: signals.count, minItems: minItems, signals: signals };
    }
    if (o.team) {
      reasons.push('已启用 GenTeam 角色协作，Swarm 与 GenTeam 互斥');
      return { allow: false, canForce: false, reason: reasons[0], reasons: reasons, itemCount: signals.count, minItems: minItems, signals: signals };
    }
    if (RE_INTERACTIVE.test(src)) {
      reasons.push('任务涉及登录、扫码或审批等交互操作，collector 子任务不支持弹窗审批');
    }
    if (RE_SEQUENTIAL.test(src)) {
      reasons.push('任务包含强前后依赖，更适合单兵顺序执行');
    }
    if (RE_SAME_FILE.test(src) && signals.count < minItems) {
      reasons.push('修改单个文件不适合并发 Swarm，避免写入冲突');
    }
    if (RE_MULTI_TURN.test(src)) {
      reasons.push('collector 子任务是一次性的，不支持多轮追问（建议使用普通子任务/GenTeam）');
    }
    if (signals.count < minItems) {
      reasons.push(signals.count > 0
        ? ('仅检测到约 ' + signals.count + ' 个独立子项（建议 ≥ ' + minItems + ' 个再用 Swarm，避免浪费 token）')
        : ('未检测到明显的批量独立子项（建议列出 ≥ ' + minItems + ' 项或注明数量）'));
    }

    var allow = reasons.length === 0;
    return {
      allow: allow,
      canForce: true,
      reason: allow ? ('检测到约 ' + signals.count + ' 个独立子项，适合并行 Swarm') : reasons.join('；'),
      reasons: reasons,
      itemCount: signals.count,
      minItems: minItems,
      signals: signals
    };
  }

  function wrap(text, opts) {
    var o = opts || {};
    var src = String(text || '').trim();
    var forced = o.forced ? '（用户已显式确认强制启用）' : '';
    var maxWorkers = Math.max(2, Math.min(32, Number(o.maxWorkers) || DEFAULT_LIMITS.maxConcurrent));
    return [
      '[Studio Swarm Mode · 显式触发' + forced + ']',
      '请在具备 OpenClaw Code Mode（agents.run）时使用 Swarm 收集器并行编排：',
      '- 使用 Promise.allSettled 并发执行（单批不超过 ' + maxWorkers + ' 个，保持扁平深度、禁止子任务继续开 Swarm）；',
      '- 尽量为每个子任务指定 JSON Schema（structured_output）返回简洁结论、证据与状态；',
      '- 保留所有成功分支结果，明确披露失败/超时/拒绝分支，禁止自动无限重试；',
      '- 若当前环境没有 Swarm API 或实际可拆分独立子项 < 5 个，请直接说明原因并改用单兵/普通子任务完成，不要强行拆单；',
      '- 最后只向用户输出一份结构清晰的中文汇总。',
      '',
      '用户任务：',
      src
    ].join('\n');
  }

  function collectGroups(sessions, parentFilter) {
    var rows = Array.isArray(sessions) ? sessions : [];
    var groups = [];
    var seen = {};
    var labelMap = {};
    var i, j, s, g, c;

    for (i = 0; i < rows.length; i++) {
      s = rows[i];
      if (!s || !s.key) continue;
      if (s.key.indexOf(':subagent:') !== -1) {
        labelMap[s.key] = s.label || s.displayName || '';
      }
    }

    for (i = 0; i < rows.length; i++) {
      s = rows[i];
      if (!s || !s.key || !s.swarm || !Array.isArray(s.swarm.groups)) continue;
      if (parentFilter && s.key !== parentFilter) continue;
      for (j = 0; j < s.swarm.groups.length; j++) {
        g = s.swarm.groups[j];
        if (!g || !g.groupId) continue;
        var gid = s.key + '::' + g.groupId;
        if (seen[gid]) continue;
        seen[gid] = 1;
        var children = Array.isArray(g.children) ? g.children.map(function (ch) {
          var ck = ch && (ch.sessionKey || ch.key) || '';
          return {
            sessionKey: ck,
            label: (ch && ch.label) || labelMap[ck] || '',
            status: (ch && ch.status) || 'unknown'
          };
        }) : [];
        var queued = Number(g.queued) || 0;
        var running = Number(g.running) || 0;
        var done = Number(g.done) || 0;
        var failed = Number(g.failed) || 0;
        groups.push({
          parentKey: s.key,
          parentTitle: s.label || s.displayName || s.title || s.key.split(':').pop(),
          groupId: g.groupId,
          updatedAt: Number(g.updatedAt) || Number(s.updatedAt) || 0,
          queued: queued,
          running: running,
          done: done,
          failed: failed,
          total: queued + running + done + failed,
          children: children,
          active: queued + running > 0
        });
      }
    }

    // Fallback grouping for :subagent: rows carrying swarmGroupId if parent.swarm is absent.
    var byGroup = {};
    for (i = 0; i < rows.length; i++) {
      s = rows[i];
      if (!s || !s.key || s.key.indexOf(':subagent:') === -1 || !s.swarmGroupId) continue;
      var parent = s.spawnedBy || s.parentSessionKey || '';
      if (parentFilter && parent !== parentFilter) continue;
      var key = parent + '::' + s.swarmGroupId;
      if (seen[key]) continue;
      if (!byGroup[key]) {
        byGroup[key] = {
          parentKey: parent,
          parentTitle: parent ? parent.split(':').pop() : '未知会话',
          groupId: s.swarmGroupId,
          updatedAt: 0,
          queued: 0,
          running: 0,
          done: 0,
          failed: 0,
          total: 0,
          children: [],
          active: false
        };
      }
      var grp = byGroup[key];
      var st = (s.hasActiveRun || s.hasActiveSubagentRun) ? 'running'
        : s.abortedLastRun ? 'failed'
        : s.status === 'error' ? 'failed'
        : s.status === 'done' ? 'done'
        : 'queued';
      grp[st]++;
      grp.total++;
      if (Number(s.updatedAt) > grp.updatedAt) grp.updatedAt = Number(s.updatedAt);
      grp.children.push({ sessionKey: s.key, label: s.label || s.displayName || '', status: st });
      grp.active = grp.queued + grp.running > 0;
    }
    for (var k in byGroup) {
      if (Object.prototype.hasOwnProperty.call(byGroup, k)) groups.push(byGroup[k]);
    }

    groups.sort(function (a, b) {
      return Number(b.active) - Number(a.active) || (b.updatedAt || 0) - (a.updatedAt || 0);
    });
    return groups;
  }

  function recommendedConfigSnippet() {
    return JSON.stringify({
      tools: {
        swarm: {
          enabled: true,
          maxConcurrent: DEFAULT_LIMITS.maxConcurrent,
          maxChildrenPerGroup: DEFAULT_LIMITS.maxChildrenPerGroup,
          maxTotalPerGroup: DEFAULT_LIMITS.maxTotalPerGroup,
          waitTimeoutSecondsMax: DEFAULT_LIMITS.waitTimeoutSecondsMax,
          defaultAgentId: 'worker'
        }
      },
      agents: {
        defaults: {
          subagents: {
            maxSpawnDepth: DEFAULT_LIMITS.maxSpawnDepth
          }
        },
        entries: {
          main: {
            subagents: { allowAgents: ['worker'] }
          },
          worker: {
            tools: { swarm: false }
          }
        }
      }
    }, null, 2);
  }

  var api = {
    MIN_ITEMS: MIN_ITEMS,
    DEFAULT_LIMITS: DEFAULT_LIMITS,
    estimateItems: estimateItems,
    guard: guard,
    wrap: wrap,
    collectGroups: collectGroups,
    recommendedConfigSnippet: recommendedConfigSnippet
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SwarmGuard = api;
})(typeof window !== 'undefined' ? window : globalThis);
