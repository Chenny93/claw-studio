// GenTeam group chat: persistent per-member OpenClaw sessions + parallel @all routing
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

const ARTIFACT_THRESHOLD = Math.max(1000, Number(process.env.GENTEAM_ARTIFACT_THRESHOLD) || 6000);
const ARTIFACT_ROOT = process.env.GENTEAM_OUTPUT_DIR || path.join(process.env.OPENCLAW_WORKSPACE || '/opt/claw-runtime/workspace', 'genteam_outputs');
function sha256Hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
function safeSeg(s, n = 60) { return String(s || '').normalize('NFKC').replace(/[\\/:*?"<>|\r\n\t`]/g, ' ').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, n) || 'x'; }
function beijingNow(ms) { const t = new Date((ms || Date.now()) + 8 * 3600e3); return { date: t.toISOString().slice(0, 10), iso: t.toISOString().slice(0, 19) + '+08:00' }; }
function makePreview(text, max = 1200) {
  const src = String(text || '').trim();
  let s = src;
  const m = src.slice(0, 4000).match(/(?:^|\n)\s*(?:#{1,4}\s*)?(?:TL;DR|tl;dr|摘要|概要|核心结论)\s*[:：]?[^\n]*\n([\s\S]{20,1600})/);
  if (m) s = m[0].trim();
  if (s.length > max) s = s.slice(0, max).replace(/\s+$/, '') + '\n\n…（仅预览，完整全文见文件）';
  else if (s.length < src.length) s += '\n\n…（仅预览，完整全文见文件）';
  return s;
}
function saveArtifact({ round, target, text, team, dataDir }) {
  const members = (team && team.teamState ? team.teamState(dataDir).members : []) || [];
  const member = members.find(m => m.id === target.memberId || m.name === target.memberName) || {};
  const { date, iso } = beijingNow(target.at || round.at || Date.now());
  const model = String(member.model || target.model || 'unknown-model');
  const topic = String(round.user || '').replace(/@(所有智能体|all|spark|astra|carbon|deepseek|neon|hydrogen|fable|grok)/ig, ' ').replace(/\s+/g, ' ').trim();
  const topicSlug = safeSeg(topic || 'topic', 48);
  const dir = path.join(ARTIFACT_ROOT, date, topicSlug);
  fs.mkdirSync(dir, { recursive: true });
  const file = `${target.memberId || 'member'}_${safeSeg(model, 70)}_${round.id}.md`;
  const abs = path.join(dir, file);
  const chars = [...text].length;
  const hash = sha256Hex(text);
  const fm = [
    '---',
    'date: ' + JSON.stringify(iso),
    'round_id: ' + JSON.stringify(round.id || ''),
    'topic: ' + JSON.stringify(topic.slice(0, 300)),
    'member_id: ' + JSON.stringify(target.memberId || ''),
    'member: ' + JSON.stringify(target.memberName || ''),
    'role: ' + JSON.stringify(member.role || ''),
    'model: ' + JSON.stringify(model),
    'thinking: ' + JSON.stringify(member.thinking || ''),
    'chars: ' + chars,
    'sha256: ' + JSON.stringify(hash),
    'user_message: ' + JSON.stringify(String(round.user || '').slice(0, 500)),
    '---',
    '',
  ].join('\n');
  fs.writeFileSync(abs, fm + text + '\n', 'utf8');
  const rec = { ts: iso, round_id: round.id || '', topic: topic.slice(0, 300), member_id: target.memberId || '', member: target.memberName || '', role: member.role || '', model, thinking: member.thinking || '', path: abs, rel: path.relative(ARTIFACT_ROOT, abs), chars, sha256: hash };
  fs.appendFileSync(path.join(ARTIFACT_ROOT, 'index.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
  return { path: abs, rel: rec.rel, chars, sha256: hash };
}

module.exports = function createTeamChat({ dataDir, newBackend, team }) {
  const FILE = path.join(dataDir, 'genteam-chat.json');
  let cache = null;
  const subs = new Map(); // member sessionKey -> unsubscribe

  function load() {
    if (!cache) {
      try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { cache = { rounds: [] }; }
      if (!Array.isArray(cache.rounds)) cache.rounds = [];
    }
    return cache;
  }
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
    fs.renameSync(tmp, FILE);
  }
  function memberKey(m) { return 'agent:main:genteam:' + m.id; }
  const isCoordinator = m => !!m && (m.id === 'spark' || /commander|指挥官|总指挥|coordinator|协调者/i.test(String(m.role || '')));

  function onEvent(key, o) {
    if (!o || o.event !== 'chat') return;
    const p = o.payload || {};
    if (!p || !p.runId) return;
    if (p.state !== 'final' && p.state !== 'error' && p.state !== 'aborted') return;
    let text = '';
    if (p.message && Array.isArray(p.message.content)) text = p.message.content.filter(c => c && c.type === 'text').map(c => c.text || '').join('\n');
    finishRun(key, p.runId, p.state, text, p.errorMessage || '').catch(() => {});
  }

  // 从成员会话历史中拆出「最终答案」和「中间过程/工具步骤」。只保存脱敏后的步骤摘要和工具名，不保存工具参数/原始输出。
  function extractProcess(rows) {
    if (!Array.isArray(rows)) return { finalText: '', steps: [] };
    let finalIdx = -1;
    for (let i = rows.length - 1; i >= 0; i--) {
      const m = rows[i];
      if (m && m.role === 'assistant' && String(m.text || '').trim() && !m.intermediate) { finalIdx = i; break; }
    }
    const finalText = finalIdx >= 0 ? String(rows[finalIdx].text || '') : '';
    const steps = [];
    for (let i = 0; i < rows.length; i++) {
      if (i === finalIdx) continue;
      const m = rows[i]; if (!m || m.role !== 'assistant') continue;
      const tools = (m.tools || []).map(x => x && x.name).filter(Boolean);
      const raw = String(m.text || '').trim();
      if (!raw && !tools.length) continue;
      const red = raw ? team.redact(raw) : { text: '' };
      steps.push({ ts: m.ts || 0, text: String(red.text || '').slice(0, 1200), tools });
    }
    return { finalText, steps: steps.slice(-80) };
  }

  function findTarget(key, runId) {
    const st = load();
    for (const r of st.rounds) for (const t of r.targets || []) {
      const tk = t.sessionKey || ('agent:main:genteam:' + t.memberId);
      if (tk !== key) continue;
      if (t.runId === runId || (Array.isArray(t.runIds) && t.runIds.includes(runId))) return { st, r, t };
    }
    // 子代理回执会唤醒同一个成员会话开始新的 run，新 runId 不属于第一轮：归到该成员最近一轮仍在处理的任务。
    const cands = [];
    for (const r of st.rounds) for (const t of r.targets || []) {
      const tk = t.sessionKey || ('agent:main:genteam:' + t.memberId);
      if (tk === key) cands.push({ st, r, t });
    }
    cands.sort((a, b) => (b.r.at || 0) - (a.r.at || 0));
    const c = cands[0];
    if (c && Date.now() - (c.t.updatedAt || c.t.at || c.r.at || 0) < 2 * 3600e3) return c;
    return null;
  }

  async function finishRun(key, runId, state, text, error) {
    const hit = findTarget(key, runId);
    if (!hit) return;
    const { st, r, t } = hit;
    if (runId) {
      const ids = []; for (const x of [...(t.runIds || []), t.runId, runId]) if (x && !ids.includes(x)) ids.push(x);
      t.runIds = ids.slice(-16); if (!t.runId) t.runId = runId; t.lastRunId = runId;
    }
    let fullText = String(text || '');
    let process = null;
    if (state === 'final' && key) {
      try {
        const page = await newBackend.history(key, undefined, [], false, true, { maxChars: 200000, limit: 80 });
        const rows = (page && page.rows) || [];
        let ui = -1; for (let i = rows.length - 1; i >= 0; i--) if (rows[i] && rows[i].role === 'user') { ui = i; break; }
        process = extractProcess(rows.slice(ui + 1));
        if (process.finalText) fullText = process.finalText;
      } catch {}
    }
    t.status = state === 'final' ? 'done' : (state === 'error' ? 'error' : 'cancelled');
    t.error = error || '';
    if (process) t.steps = process.steps;
    t.fullChars = [...fullText].length;
    if (state === 'final' && [...fullText].length >= ARTIFACT_THRESHOLD) {
      try {
        const art = saveArtifact({ round: r, target: t, text: fullText, team, dataDir });
        t.artifact = art;
        t.text = makePreview(fullText);
      } catch (e) {
        t.text = fullText;
        t.artifactError = String((e && e.message) || e);
      }
    } else {
      t.text = fullText;
    }
    t.updatedAt = Date.now();
    save();
  }

  async function ensureSession(m) {
    const key = memberKey(m);
    let info = null;
    try { const d = await newBackend.call('sessions.describe', { key }, 15000); info = d.session || d; } catch {}
    if (!info || !info.sessionId) {
      const body = { key, label: 'GenTeam:' + m.name };
      if (m.model && m.model !== 'auto') body.model = m.model;
      if (['low', 'medium', 'high'].includes(m.thinking)) body.thinkingLevel = m.thinking;
      try {
        await newBackend.call('sessions.create', body, 60000);
      } catch {}
      try { const d = await newBackend.call('sessions.describe', { key }, 15000); info = d.session || d; } catch {}
    }
    if (info && info.sessionId) {
      const sid = info.sessionId;
      if (m.model && m.model !== 'auto') {
        const cur = [info.modelProvider, info.model].filter(Boolean).join('/');
        if (cur !== m.model && info.model !== m.model) {
          try { await newBackend.call('sessions.patch', { key, model: m.model, expectedSessionId: sid }, 30000); } catch {}
        }
      }
      if (['low', 'medium', 'high'].includes(m.thinking) && info.thinkingLevel !== m.thinking) {
        try { await newBackend.call('sessions.patch', { key, thinkingLevel: m.thinking, expectedSessionId: sid }, 30000); } catch {}
      }
      if (!subs.has(key)) {
        try {
          const off = await newBackend.subscribe(key, o => onEvent(key, o), false, false);
          if (typeof off === 'function') subs.set(key, off);
        } catch {}
      }
    }
    return key;
  }

  function resolveTargets(text, members) {
    const all = members.filter(m => m.enabled !== false);
    if (/@(所有智能体|all)(?![A-Za-z0-9_])/i.test(text)) return all;
    const wanted = [];
    for (const m of all) {
      const names = [m.name, m.id].filter(Boolean);
      for (const name of names) {
        const re = new RegExp('@' + String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9_])', 'i');
        if (re.test(text)) { wanted.push(m); break; }
      }
    }
    if (wanted.length) return [...new Map(wanted.map(m => [m.id, m])).values()];
    const coord = all.find(isCoordinator) || all[0];
    return coord ? [coord] : [];
  }
  function stripMentions(text, members) {
    let out = text;
    const names = [...members.map(m => m.name), ...members.map(m => m.id), '所有智能体', 'all'].filter(Boolean);
    for (const name of names) {
      const re = new RegExp('@' + String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*', 'ig');
      out = out.replace(re, '');
    }
    return out.trim();
  }

  async function send({ message }) {
    const st = load();
    const state = team.teamState(dataDir);
    const members = state.members || [];
    let text = String(message || '').trim();
    if (!text) throw Error('消息为空');
    if (text.length > 8000) throw Error('消息过长（最多 8000 字）');
    const targets = resolveTargets(text, members);
    if (!targets.length) throw Error('没有可用的团队成员');
    const red = team.redact(text);
    if (red.redacted) text = red.text;
    const clean = stripMentions(text, members) || text;
    const isAll = /@(所有智能体|all)(?![A-Za-z0-9_])/i.test(text);
    const round = { id: 'r-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex'), at: Date.now(), user: text, redacted: !!red.redacted, targets: [] };
    round.targets = await Promise.all(targets.map(async m => {
      const base = { memberId: m.id, memberName: m.name, emoji: m.emoji || '👤', runId: '', runIds: [], status: 'running', text: '', steps: [], error: '', at: Date.now(), updatedAt: Date.now() };
      try {
        const key = await ensureSession(m); base.sessionKey = key;
        let s = null;
        try { const d = await newBackend.call('sessions.describe', { key }, 15000); s = d.session || d; } catch {}
        const active = !!(s && s.hasActiveRun);
        let msg;
        // Spark (default coordinator, not @all broadcast) automatically runs the GenTeam Skill playbook.
        if (!isAll && isCoordinator(m)) {
          const opts = await team.options(newBackend);
          let alias = null;
          if (m.model && m.model !== 'auto') { const hit = opts.commanders.find(c => c.id === m.model && c.available); if (hit) alias = hit.alias; }
          if (!alias) { const c = opts.commanders.find(c => c.alias === 'neon' && c.available) || opts.commanders.find(c => c.available); alias = c && c.alias; }
          if (!alias) throw Error('没有可用的 GenTeam 指挥官模型');
          const submissionId = 'cs-' + crypto.randomUUID();
          const body = { team: alias, submissionId, message: clean, create: false };
          const plan = await team.prepare(newBackend, body);
          if (s) {
            const cur = [s.modelProvider, s.model].filter(Boolean).join('/');
            if (cur !== plan.model && s.model !== plan.model) {
              await newBackend.call('sessions.patch', { key, model: plan.model, expectedSessionId: s.sessionId }, 30000);
              try { const d = await newBackend.call('sessions.describe', { key }, 15000); s = d.session || d; } catch {}
            }
          }
          msg = team.wrap(clean, plan, s, submissionId);
          base.skill = 'genteam';
          base.skillAlias = alias;
        } else {
          const instr = String(m.instructions || '').slice(0, 1200);
          msg = '[GenTeam 团队群聊]\n成员：' + m.name + '（' + m.role + '）\n身份指令：' + instr + '\n\n[用户消息]\n' + clean;
        }
        const params = { sessionKey: key, message: msg, idempotencyKey: 'gtmsg-' + round.id + '-' + m.id };
        if (active) params.queueMode = 'followup';
        const d = await newBackend.call('chat.send', params, 120000);
        base.runId = d.runId || d.id || '';
        return base;
      } catch (e) {
        base.status = 'error'; base.error = e.message; base.updatedAt = Date.now(); return base;
      }
    }));
    st.rounds.push(round);
    if (st.rounds.length > 80) st.rounds.splice(0, st.rounds.length - 80);
    save();
    return round;
  }

  async function getState() {
    const st = load();
    const s = team.teamState(dataDir);
    return {
      rounds: st.rounds.slice(-50),
      members: (s.members || []).map(m => ({ id: m.id, name: m.name, emoji: m.emoji || '👤', role: m.role, model: m.model, thinking: m.thinking, enabled: m.enabled !== false }))
    };
  }
  return { send, getState, _resolveTargets: resolveTargets, _extractProcess: extractProcess };
};
