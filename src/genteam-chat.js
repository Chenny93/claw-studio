// GenTeam group chat: persistent per-member OpenClaw sessions + parallel @all routing with agent-to-agent discussion
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { resolveUploadedRef } = require('./attach');

const ARTIFACT_THRESHOLD = Math.max(1000, Number(process.env.GENTEAM_ARTIFACT_THRESHOLD) || 6000);
const ARTIFACT_ROOT = process.env.GENTEAM_OUTPUT_DIR || path.join(process.env.OPENCLAW_WORKSPACE || '/opt/claw-runtime/workspace', 'genteam_outputs');
const MAX_DISCUSS_ROUNDS = 3;
const MAX_DISCUSS_SOL_CHARS = 2500;
const MAX_DISCUSS_MSG_CHARS = 1500;
const MAX_DISCUSS_BUNDLE_CHARS = 32000;
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function sha256Hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
function safeSeg(s, n = 60) { return String(s || '').normalize('NFKC').replace(/[\\/:*?"<>|\r\n\t`]/g, ' ').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, n) || 'x'; }
function beijingNow(ms) { const t = new Date((ms || Date.now()) + 8 * 3600e3); return { date: t.toISOString().slice(0, 10), iso: t.toISOString().slice(0, 19) + '+08:00' }; }
function clipText(text, max) {
  const s = String(text || '').trim();
  const len = [...s].length;
  if (!max || len <= max) return s;
  return [...s].slice(0, max).join('').replace(/\s+$/, '') + `\n…（已截断，原文共 ${len} 字）`;
}
function escapeRe(s) { return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function normalizeAllMode(v) {
  const s = String(v || '').trim().toLowerCase();
  if (s === 'chat' || s === 'free') return 'chat';
  if (s === 'review' || s === 'pipeline' || s === 'classic') return 'review';
  return 'discuss';
}
function normalizeDiscussRounds(v, mode) {
  if (mode === 'review') return 0;
  if (v === undefined || v === null || v === '') return mode === 'chat' ? 2 : 1;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return mode === 'chat' ? 2 : 1;
  return Math.max(0, Math.min(MAX_DISCUSS_ROUNDS, n));
}
function normalizeDiscussRouting(v) {
  return String(v || '').trim().toLowerCase() === 'all' ? 'all' : 'mentioned';
}
function extractMentions(text, members, excludeId) {
  const cleaned = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ');
  const mentionAll = /@(所有智能体|all)(?![A-Za-z0-9_])/i.test(cleaned);
  const hit = [];
  const seen = new Set();
  const list = (Array.isArray(members) ? members : []).filter(m => m && m.id && m.id !== excludeId);
  const tokens = [];
  for (const m of list) {
    for (const raw of [m.name, m.id]) {
      const tok = String(raw || '').trim();
      if (tok) tokens.push({ tok, id: m.id });
    }
  }
  tokens.sort((a, b) => b.tok.length - a.tok.length);
  for (const { tok, id } of tokens) {
    if (seen.has(id)) continue;
    const re = new RegExp('@' + escapeRe(tok) + '(?![A-Za-z0-9_])', 'i');
    if (re.test(cleaned)) {
      seen.add(id);
      hit.push(id);
    }
  }
  return { mentions: hit, mentionAll };
}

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
  const memberNames = [...new Set([...members.map(m => m.name), ...members.map(m => m.id), '所有智能体', 'all', 'spark', 'astra', 'carbon', 'deepseek', 'neon', 'hydrogen', 'helium', 'grok'].filter(Boolean).map(String))].sort((a, b) => b.length - a.length);
  const stripRe = new RegExp('@(?:' + memberNames.map(escapeRe).join('|') + ')', 'ig');
  const topic = String(round.user || '').replace(stripRe, ' ').replace(/\s+/g, ' ').trim();
  const topicSlug = safeSeg(topic || 'topic', 48);
  const dir = path.join(ARTIFACT_ROOT, date, topicSlug);
  fs.mkdirSync(dir, { recursive: true });
  const stage = target.stage || 'solution';
  const stageTag = stage === 'discuss'
    ? '_discuss-r' + safeSeg(target.discussRound || 1, 8)
    : (stage !== 'solution' ? '_' + safeSeg(stage, 20) : '');
  const file = `${target.memberId || 'member'}${stageTag}_${safeSeg(model, 70)}_${round.id}.md`;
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
    'stage: ' + JSON.stringify(stage),
    ...(target.discussRound ? ['discuss_round: ' + JSON.stringify(target.discussRound)] : []),
    'model: ' + JSON.stringify(model),
    'thinking: ' + JSON.stringify(member.thinking || ''),
    'chars: ' + chars,
    'sha256: ' + JSON.stringify(hash),
    'user_message: ' + JSON.stringify(String(round.user || '').slice(0, 500)),
    '---',
    '',
  ].join('\n');
  fs.writeFileSync(abs, fm + text + '\n', 'utf8');
  const rec = { ts: iso, round_id: round.id || '', topic: topic.slice(0, 300), member_id: target.memberId || '', member: target.memberName || '', role: member.role || '', stage, ...(target.discussRound ? { discuss_round: target.discussRound } : {}), model, thinking: member.thinking || '', path: abs, rel: path.relative(ARTIFACT_ROOT, abs), chars, sha256: hash };
  fs.appendFileSync(path.join(ARTIFACT_ROOT, 'index.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
  return { path: abs, rel: rec.rel, chars, sha256: hash };
}

function artifactFullText(target) {
  if (!target) return '';
  if (target.artifact && target.artifact.path) {
    try {
      const txt = fs.readFileSync(target.artifact.path, 'utf8');
      return txt.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim();
    } catch {}
  }
  return String(target.text || '').trim();
}

module.exports = function createTeamChat({ dataDir, newBackend, team, uploadDir }) {
  const FILE = path.join(dataDir, 'genteam-chat.json');
  const UPLOAD_ROOT = uploadDir || path.join(dataDir, 'genteam-uploads');
  let cache = null;
  const subs = new Map(); // member sessionKey -> unsubscribe
  const advancing = new Set(); // round ids currently advancing the pipeline
  const lastReconcile = new Map(); // sessionKey -> timestamp ms

  function safeFileName(name) { return String(name || 'file').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(-120) || 'file'; }
  function saveTeamFiles(roundId, files, uploadedFiles) {
    const refs = Array.isArray(uploadedFiles) ? uploadedFiles : [];
    const list = Array.isArray(files) ? files : [];
    if (!refs.length && !list.length) return [];
    const out = [];
    for (const ref of refs) {
      if (out.length >= 20) break;
      const resolved = resolveUploadedRef(ref, UPLOAD_ROOT);
      if (!resolved) throw Error('附件引用无效或文件已不存在：' + String((ref && ref.name) || 'file'));
      out.push(resolved);
    }
    if (list.length && out.length < 20) {
      const folder = path.join(UPLOAD_ROOT, roundId);
      fs.mkdirSync(folder, { recursive: true });
      list.forEach((f, i) => {
        if (out.length >= 20 || !f || !f.b64) return;
        const buf = Buffer.from(String(f.b64), 'base64');
        const name = String(f.name || ('attachment-' + i));
        const p = path.join(folder, String(i) + '-' + safeFileName(name));
        fs.writeFileSync(p, buf);
        out.push({ name, mime: String(f.mime || 'application/octet-stream'), size: buf.length, path: p });
      });
    }
    return out;
  }
  function attachmentPathsText(list) { return (list && list.length) ? '[Attached files]\n' + list.map(a => a.path).join('\n') : ''; }
  function buildChatAttachments(list) {
    const out = [];
    for (const a of list || []) {
      if (!/^image\//i.test(a.mime || '')) continue;
      try { const buf = fs.readFileSync(a.path); if (buf.length <= 5e6) out.push({ type: 'image', mimeType: a.mime, fileName: a.name, content: buf.toString('base64') }); } catch {}
    }
    return out;
  }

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
  function getMembers() { return (team.teamState(dataDir).members || []); }
  function memberLabel(id, members) {
    const m = (members || getMembers()).find(x => x.id === id);
    return m ? m.name : id;
  }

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

  function sliceRowsForTarget(rows, t, isLatest) {
    if (!Array.isArray(rows) || !rows.length) return [];
    const ids = new Set([t.runId, t.lastRunId, ...(Array.isArray(t.runIds) ? t.runIds : [])].filter(Boolean));
    if (ids.size) {
      const byRun = rows.filter(m => m && m.role === 'assistant' && m.runId && ids.has(m.runId));
      if (byRun.length) return byRun;
      const ui = rows.findIndex(m => m && m.role === 'user' && m.inputRun && ids.has(m.inputRun));
      if (ui >= 0) {
        let end = rows.length;
        for (let i = ui + 1; i < rows.length; i++) if (rows[i] && rows[i].role === 'user') { end = i; break; }
        return rows.slice(ui + 1, end);
      }
    }
    if (!isLatest) return [];
    let ui = -1; for (let i = rows.length - 1; i >= 0; i--) if (rows[i] && rows[i].role === 'user') { ui = i; break; }
    return rows.slice(ui + 1);
  }

  function latestTargetForKey(st, key) {
    const cands = [];
    const rounds = st.rounds || [];
    for (let ri = 0; ri < rounds.length; ri++) {
      const r = rounds[ri];
      const targets = r.targets || [];
      for (let ti = 0; ti < targets.length; ti++) {
        const t = targets[ti];
        const tk = t.sessionKey || ('agent:main:genteam:' + t.memberId);
        if (tk === key) cands.push({ st, r, t, ri, ti });
      }
    }
    cands.sort((a, b) => {
      const ta = a.t.at || a.r.at || 0;
      const tb = b.t.at || b.r.at || 0;
      if (tb !== ta) return tb - ta;
      if (b.ri !== a.ri) return b.ri - a.ri;
      return b.ti - a.ti;
    });
    return cands[0] || null;
  }

  function findTarget(key, runId) {
    const st = load();
    for (const r of st.rounds) for (const t of r.targets || []) {
      const tk = t.sessionKey || ('agent:main:genteam:' + t.memberId);
      if (tk !== key) continue;
      if (t.runId === runId || (Array.isArray(t.runIds) && t.runIds.includes(runId))) return { st, r, t };
    }
    // 子代理回执会唤醒同一个成员会话开始新的 run，新 runId 不属于第一轮：归到该成员最近一轮仍在处理的任务。
    const c = latestTargetForKey(st, key);
    if (c && Date.now() - (c.t.updatedAt || c.t.at || c.r.at || 0) < 2 * 3600e3) return { st: c.st, r: c.r, t: c.t };
    return null;
  }

  async function finishRun(key, runId, state, text, error) {
    const hit = findTarget(key, runId);
    if (!hit) return;
    const { st, r, t } = hit;
    const latest = latestTargetForKey(st, key);
    const isLatest = !!(latest && latest.t === t);
    const wasTerminal = isTerminal(t);
    // Avoid overwriting an earlier finished stage or an explicitly user-cancelled run.
    if (wasTerminal && !isLatest) return;
    if (t.cancelledByUser && wasTerminal && (!runId || t.runId === runId || (Array.isArray(t.runIds) && t.runIds.includes(runId)))) return;

    if (runId) {
      const ids = []; for (const x of [...(t.runIds || []), t.runId, runId]) if (x && !ids.includes(x)) ids.push(x);
      t.runIds = ids.slice(-16); if (!t.runId) t.runId = runId; t.lastRunId = runId;
    }
    let fullText = String(text || '');
    let process = null;
    if (state === 'final' && key && (isLatest || !fullText.trim())) {
      try {
        const page = await newBackend.history(key, undefined, [], false, true, { maxChars: 200000, limit: 80 });
        const rows = (page && page.rows) || [];
        const scoped = sliceRowsForTarget(rows, t, isLatest);
        if (scoped.length) {
          process = extractProcess(scoped);
          if (process.finalText) {
            // A capped history projection must not replace its complete live final.
            // Otherwise committed history stays authoritative (including corrections).
            const marker = '...(truncated)...';
            const committed = process.finalText.trimEnd();
            const prefix = committed.endsWith(marker) ? committed.slice(0, -marker.length).trimEnd() : '';
            const moreComplete = prefix && fullText.startsWith(prefix) && fullText.length > prefix.length &&
              !fullText.trimEnd().endsWith(marker);
            if (!moreComplete) fullText = process.finalText;
          }
        }
      } catch {}
    }
    t.status = t.cancelledByUser && state !== 'final' ? 'cancelled' : (state === 'final' ? 'done' : (state === 'error' ? 'error' : 'cancelled'));
    t.error = t.cancelledByUser && state !== 'final' ? '' : (error || '');
    if (process) t.steps = process.steps;
    if (state === 'final' && (t.stage === 'discuss' || t.stage === 'solution' || !t.stage)) {
      const parsed = extractMentions(fullText, getMembers(), t.memberId);
      t.mentions = parsed.mentions;
      t.mentionAll = parsed.mentionAll;
    }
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
    try { await maybeAdvancePipeline(r); } catch (e) { if (r.pipeline) { r.pipeline.stage = 'failed'; r.pipeline.error = String((e && e.message) || e); r.pipeline.finishedAt = Date.now(); save(); } }
  }

  async function ensureSession(m) {
    const key = memberKey(m);
    let info = null;
    try { const d = await newBackend.call('sessions.describe', { key }, 15000); info = d.session || d; } catch {}
    if (!info || !info.sessionId) {
      const body = { key, label: 'GenTeam:' + m.name };
      if (m.model && m.model !== 'auto') body.model = m.model;
      if (THINKING_LEVELS.includes(m.thinking)) body.thinkingLevel = m.thinking;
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
      if (THINKING_LEVELS.includes(m.thinking) && info.thinkingLevel !== m.thinking) {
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
        const re = new RegExp('@' + escapeRe(name) + '(?![A-Za-z0-9_])', 'i');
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
      const re = new RegExp('@' + escapeRe(name) + '\\s*', 'ig');
      out = out.replace(re, '');
    }
    return out.trim();
  }

  function stageTargets(r, stage, discussRound) {
    return (r.targets || []).filter(t => (t.stage || 'solution') === stage && (discussRound == null || (t.discussRound || 1) === discussRound));
  }
  function isTerminal(t) { return !!t && ['done', 'error', 'cancelled'].includes(t.status); }
  function pipelineMember(id) { return getMembers().find(m => m.id === id && m.enabled !== false) || null; }

  function formatDiscussTranscript(r, { upToWave = null, maxMsgChars = MAX_DISCUSS_MSG_CHARS, maxTotalChars = MAX_DISCUSS_BUNDLE_CHARS } = {}) {
    const members = getMembers();
    const allDisc = stageTargets(r, 'discuss').filter(t => upToWave == null || (t.discussRound || 1) <= upToWave);
    if (!allDisc.length) return '';
    const waves = [...new Set(allDisc.map(t => t.discussRound || 1))].sort((a, b) => a - b);
    const sections = [];
    let used = 0;
    for (const w of waves) {
      const lines = ['[第 ' + w + ' 轮互聊]'];
      const note = r.pipeline && r.pipeline.discussNotes && r.pipeline.discussNotes[w];
      if (note) lines.push('（用户引导：' + note + '）');
      const items = allDisc.filter(t => (t.discussRound || 1) === w);
      for (const t of items) {
        const txt = artifactFullText(t);
        const targetNames = (t.mentions || []).map(id => '@' + memberLabel(id, members)).join(' ');
        const hdr = t.memberName + '（' + t.memberId + '）' + (t.mentionAll ? ' → @所有智能体' : (targetNames ? ' → ' + targetNames : ''));
        if (t.status === 'done' && txt) lines.push('\n- ' + hdr + '：\n' + clipText(txt, maxMsgChars));
        else lines.push('\n- ' + hdr + ' [未完成]：' + (t.error || '无有效发言'));
      }
      const block = lines.join('\n');
      if (maxTotalChars && used + block.length > maxTotalChars && sections.length) {
        sections.unshift('…（更早互聊轮次因长度上限已省略）');
        break;
      }
      sections.push(block);
      used += block.length;
    }
    return sections.join('\n\n');
  }

  function buildRoundBundle(r, { includeDiscuss = false, maxSolChars = 0 } = {}) {
    const solutions = stageTargets(r, 'solution');
    const parts = ['原始任务：\n' + String((r.pipeline && r.pipeline.task) || r.user || '').trim()];
    if (r.attachments && r.attachments.length) {
      parts.push('用户附件（当前主机可读取，图片也已作为图像附件提供）：\n' + r.attachments.map(a => '- ' + a.name + '（' + a.mime + '，' + a.size + ' bytes）: ' + a.path).join('\n'));
    }
    parts.push('以下是全体成员第 1 阶段独立提交的发言/方案（彼此未参考）：');
    for (const t of solutions) {
      const txt = artifactFullText(t);
      if (t.status === 'done' && txt) parts.push('\n--- ' + t.memberName + '（' + t.memberId + '，' + (t.model || 'unknown') + '）---\n' + (maxSolChars ? clipText(txt, maxSolChars) : txt));
      else parts.push('\n--- ' + t.memberName + '（' + t.memberId + '）[未完成] ---\n' + (t.error || '无有效回答'));
    }
    if (includeDiscuss) {
      const transcript = formatDiscussTranscript(r);
      if (transcript) parts.push('\n=== 第 2 阶段：成员互聊讨论纪要 ===\n' + transcript);
    }
    return parts.join('\n');
  }

  function buildDiscussBundle(r, currentWave) {
    const parts = ['原始议题/任务：\n' + String((r.pipeline && r.pipeline.task) || r.user || '').trim()];
    if (r.attachments && r.attachments.length) {
      parts.push('用户附件（当前主机可读取，图片也已作为图像附件提供）：\n' + r.attachments.map(a => '- ' + a.name + '（' + a.mime + '，' + a.size + ' bytes）: ' + a.path).join('\n'));
    }
    const solutions = stageTargets(r, 'solution');
    parts.push('以下是第 1 阶段各成员的初始发言（已按单条长度适度截断供讨论参考）：');
    let used = parts.join('\n').length;
    for (const t of solutions) {
      const txt = artifactFullText(t);
      const block = (t.status === 'done' && txt)
        ? '\n--- ' + t.memberName + '（' + t.memberId + '）---\n' + clipText(txt, MAX_DISCUSS_SOL_CHARS)
        : '\n--- ' + t.memberName + '（' + t.memberId + '）[未完成] ---\n' + (t.error || '无有效回答');
      if (used + block.length > MAX_DISCUSS_BUNDLE_CHARS) {
        parts.push('\n…（部分初始发言因总长度上限已省略）');
        break;
      }
      parts.push(block);
      used += block.length;
    }
    if (currentWave > 1) {
      const remain = Math.max(4000, MAX_DISCUSS_BUNDLE_CHARS - used);
      const transcript = formatDiscussTranscript(r, { upToWave: currentWave - 1, maxMsgChars: MAX_DISCUSS_MSG_CHARS, maxTotalChars: remain });
      if (transcript) parts.push('\n以下是此前的成员互聊记录：\n' + transcript);
    }
    return parts.join('\n');
  }

  function buildMentionedNotice(r, member, currentWave) {
    if (currentWave <= 1) return { replyTo: [], block: '' };
    const prev = stageTargets(r, 'discuss', currentWave - 1).filter(t => t.status === 'done');
    const hits = prev.filter(t => t.memberId !== member.id && (t.mentionAll || (Array.isArray(t.mentions) && t.mentions.includes(member.id))));
    if (!hits.length) return { replyTo: [], block: '' };
    const replyTo = hits.map(t => t.memberId);
    const lines = ['【刚刚 @ 了你的成员消息，请优先直接回应】'];
    for (const t of hits) {
      const tag = t.mentionAll && !(t.mentions || []).includes(member.id) ? '（@所有智能体）' : '（@你）';
      lines.push('- ' + t.memberName + tag + '：' + clipText(artifactFullText(t), 500));
    }
    return { replyTo, block: lines.join('\n') };
  }

  function buildDiscussPrompt(r, member, currentWave, mentionedNotice, extraPrompt) {
    const members = getMembers().filter(m => m.enabled !== false);
    const peers = members.filter(m => m.id !== member.id).map(m => '@' + m.name).join('、');
    const p = r.pipeline || {};
    const instr = String(member.instructions || '').slice(0, 800);
    const parts = [
      `[GenTeam 圆桌互聊 · 第 ${currentWave} 轮]`,
      `你是 ${member.name}（${member.role}）。${instr ? '\n身份约束：' + instr : ''}`,
      peers ? `当前群聊里的其他成员：${peers}` : '',
      '',
      buildDiscussBundle(r, currentWave),
    ];
    if (extraPrompt) {
      parts.push('', '【用户本轮追问/引导】\n' + extraPrompt);
    }
    if (mentionedNotice && mentionedNotice.block) {
      parts.push('', mentionedNotice.block);
    }
    parts.push(
      '',
      '互聊规则：',
      '1. 请直接与其他成员对话交流：赞同、反驳、补充、追问或指出盲点时，请使用 `@成员名` 点名对方（例如 ' + (peers ? peers.split('、').slice(0, 2).join(' ') : '@Grok') + '）。',
      '2. 如果其他成员的观点修正了你的想法，请明确说出来；不要重复抄写你自己第 1 阶段的完整发言。',
      '3. 保持群聊交流风格，简洁高密度，控制在 150–450 字；不要启动子代理，不要向外转派，不要编造数据或来源。',
      currentWave >= 2
        ? '4. 如果某个分歧已经收敛且无需再追问，可以简短确认共识，不必为了发言而强行 `@` 所有人。'
        : '4. 聚焦最值得讨论的 1–3 个分歧点、互补点或关键风险，可直接向最相关的成员发起追问。',
      p.mode === 'chat' ? '5. 本轮为自由互聊模式，直接对同伴和用户说话即可。' : '5. 讨论结束后，后续会由复核/终稿成员结合本次互聊纪要进行汇总。'
    );
    return parts.filter(x => x !== null && x !== undefined).join('\n');
  }

  function buildReviewPrompt(r, reviewer) {
    const hasDiscuss = stageTargets(r, 'discuss').length > 0;
    return [
      hasDiscuss ? '[GenTeam 互聊评审 · 第 3 阶段：独立复核]' : '[GenTeam 三段式评审 · 第 2 阶段：独立复核]',
      '你是 ' + reviewer.name + '，现在担任独立复核员。请基于下面材料复核所有成员的独立方案' + (hasDiscuss ? '及成员互聊讨论过程' : '') + '；不要再次转派，也不要启动子代理。',
      '',
      buildRoundBundle(r, { includeDiscuss: true }),
      '',
      '复核规则：',
      '1. 你本人也提交了第 1 阶段方案；不得自审。请将你自己的方案标注为「作者自述，未独立复核」，只独立复核其他成员。',
      '2. 重点找出：共识、主要分歧' + (hasDiscuss ? '（包括互聊中已被修正或仍僵持的观点）' : '') + '、事实错误、逻辑漏洞、无证据断言、遗漏风险、与用户约束冲突之处。',
      '3. 结论必须可核查；明确区分已核验与未核验；不要编造数据或来源。',
      '4. 输出结构化 Markdown，包含：共识、主要分歧、问题清单（标明成员）、重要遗漏与风险、建议取舍、给最终汇总者 Astra 的建议。',
      '5. 控制在 2000–3000 字，信息密度优先。'
    ].join('\n');
  }
  function buildSummaryPrompt(r, summarizer) {
    const hasDiscuss = stageTargets(r, 'discuss').length > 0;
    const reviews = stageTargets(r, 'review').map(t => artifactFullText(t)).filter(Boolean).join('\n\n');
    return [
      hasDiscuss ? '[GenTeam 互聊评审 · 第 4 阶段：最终报告]' : '[GenTeam 三段式评审 · 第 3 阶段：最终报告]',
      '你是 ' + summarizer.name + '。请基于以下全部材料，直接向用户输出唯一最终报告；不要再次转派，也不要只复述复核报告。',
      '',
      buildRoundBundle(r, { includeDiscuss: true }),
      '',
      '=== ' + (pipelineMember((r.pipeline && r.pipeline.reviewerId) || 'carbon')?.name || 'Carbon') + ' 独立复核报告 ===',
      reviews || '（复核无有效输出）',
      '',
      '输出要求：',
      '1. 先给明确结论/推荐方案；',
      '2. 说明采纳和否决了哪些成员意见' + (hasDiscuss ? '（及互聊中形成的关键修正）' : '') + '及理由；',
      '3. 列出关键分歧、风险、未核验项；',
      '4. 给出可执行下一步与优先级；',
      '5. 用中文 Markdown，控制在 2500–4000 字；不要声称完成了未验证的事项。'
    ].join('\n');
  }

  function selectNextDiscussMembers(r, nextWave, overrideScope) {
    const participants = new Set(stageTargets(r, 'solution').map(t => t.memberId));
    const allEnabled = getMembers().filter(m => m.enabled !== false && (!participants.size || participants.has(m.id)));
    const pool = allEnabled.length ? allEnabled : getMembers().filter(m => m.enabled !== false);
    if (nextWave <= 1) return { members: pool, reason: 'all' };
    const scope = overrideScope || (r.pipeline && r.pipeline.discussRouting) || 'mentioned';
    if (scope === 'all') return { members: pool, reason: 'all' };
    const prev = stageTargets(r, 'discuss', nextWave - 1).filter(t => t.status === 'done');
    if (prev.some(t => t.mentionAll)) return { members: pool, reason: 'mention_all' };
    const mentioned = new Set();
    for (const t of prev) {
      for (const id of (t.mentions || [])) {
        if (id !== t.memberId) mentioned.add(id);
      }
    }
    const chosen = pool.filter(m => mentioned.has(m.id));
    if (!chosen.length) return { members: [], reason: 'no_mentions' };
    return { members: chosen, reason: 'mentioned' };
  }

  async function dispatchDiscussWave(r, wave, members, extraPrompt) {
    const p = r.pipeline;
    p.stage = 'discuss';
    p.discussWave = wave;
    if (!p.discussStartedAt) p.discussStartedAt = Date.now();
    if (extraPrompt) {
      p.discussNotes = p.discussNotes || {};
      p.discussNotes[wave] = String(extraPrompt).trim().slice(0, 2000);
    }
    const bases = members.map(m => {
      const notice = buildMentionedNotice(r, m, wave);
      return {
        member: m,
        notice,
        target: {
          memberId: m.id,
          memberName: m.name,
          emoji: m.emoji || '👤',
          model: m.model || '',
          stage: 'discuss',
          discussRound: wave,
          stageLabel: '② 互聊 R' + wave,
          replyTo: notice.replyTo,
          mentions: [],
          mentionAll: false,
          runId: '',
          runIds: [],
          status: 'running',
          text: '',
          steps: [],
          error: '',
          at: Date.now(),
          updatedAt: Date.now(),
        },
      };
    });
    for (const b of bases) r.targets.push(b.target);
    save();
    await Promise.all(bases.map(async ({ member, notice, target }) => {
      try {
        const key = await ensureSession(member);
        target.sessionKey = key;
        let s = null;
        try { const d = await newBackend.call('sessions.describe', { key }, 15000); s = d.session || d; } catch {}
        const prompt = buildDiscussPrompt(r, member, wave, notice, extraPrompt);
        const params = { sessionKey: key, message: prompt, idempotencyKey: 'gtpipe-' + r.id + '-d' + wave + '-' + member.id };
        const chatAttachments = buildChatAttachments(r.attachments);
        if (chatAttachments.length) params.attachments = chatAttachments;
        if (s && s.hasActiveRun) params.queueMode = 'followup';
        const d = await newBackend.call('chat.send', params, 120000);
        target.runId = d.runId || d.id || '';
        if (target.runId) target.runIds = [...new Set([...(target.runIds || []), target.runId])].slice(-16);
        target.updatedAt = Date.now();
        if (target.cancelledByUser && target.runId) {
          try { await newBackend.abort(key, target.runId, s && s.sessionId); } catch {}
        }
      } catch (e) {
        target.status = 'error';
        target.error = String((e && e.message) || e);
        target.updatedAt = Date.now();
      }
    }));
    save();
    return bases.map(b => b.target);
  }

  async function dispatchPipelineStage(r, stage, member, prompt, suffix) {
    const hasDiscuss = stageTargets(r, 'discuss').length > 0;
    const stageLabel = stage === 'review'
      ? (hasDiscuss ? '③ 独立复核' : '② 独立复核')
      : (hasDiscuss ? '④ 最终报告' : '③ 最终报告');
    const target = { memberId: member.id, memberName: member.name, emoji: member.emoji || '👤', model: member.model || '', stage, stageLabel, runId: '', runIds: [], status: 'running', text: '', steps: [], error: '', at: Date.now(), updatedAt: Date.now() };
    r.targets.push(target);
    save();
    try {
      const key = await ensureSession(member);
      target.sessionKey = key;
      let s = null;
      try { const d = await newBackend.call('sessions.describe', { key }, 15000); s = d.session || d; } catch {}
      const params = { sessionKey: key, message: prompt, idempotencyKey: 'gtpipe-' + r.id + '-' + suffix };
      const chatAttachments = buildChatAttachments(r.attachments);
      if (chatAttachments.length) params.attachments = chatAttachments;
      if (s && s.hasActiveRun) params.queueMode = 'followup';
      const d = await newBackend.call('chat.send', params, 120000);
      target.runId = d.runId || d.id || '';
      if (target.runId) target.runIds = [...new Set([...(target.runIds || []), target.runId])].slice(-16);
      target.updatedAt = Date.now();
      if (target.cancelledByUser && target.runId) {
        try { await newBackend.abort(key, target.runId, s && s.sessionId); } catch {}
      }
      save();
      return target;
    } catch (e) {
      target.status = 'error'; target.error = String((e && e.message) || e); target.updatedAt = Date.now(); save();
      return target;
    }
  }

  async function maybeAdvancePipeline(r) {
    const p = r && r.pipeline;
    if (!p || !p.enabled || p.stage === 'cancelled') return;
    if (advancing.has(r.id)) return;
    advancing.add(r.id);
    try {
      const mode = p.mode || 'review';
      const targetDiscussRounds = p.mode ? Number(p.discussRounds || 0) : 0;
      while (true) {
        if (p.stage === 'cancelled') return;
        if (p.stage === 'solutions') {
          const sols = stageTargets(r, 'solution');
          if (!sols.length || !sols.every(isTerminal)) return;
          const ok = sols.filter(t => t.status === 'done' && artifactFullText(t));
          if (!ok.length) { const allCan = sols.every(t => t.status === 'cancelled'); p.stage = allCan ? 'cancelled' : 'failed'; p.error = allCan ? '已手动停止' : '全员未产生有效方案'; p.finishedAt = Date.now(); save(); return; }
          if (targetDiscussRounds > 0) {
            const next = selectNextDiscussMembers(r, 1, 'all');
            if (next.members.length >= 2) {
              const dispatched = await dispatchDiscussWave(r, 1, next.members);
              if (dispatched.some(t => t.status === 'running')) return;
              continue;
            }
            p.discussEndedReason = 'single_member';
          }
          if (mode === 'chat') { p.stage = 'done'; p.finishedAt = Date.now(); save(); return; }
          const reviewer = pipelineMember(p.reviewerId || 'carbon');
          if (!reviewer) { p.stage = 'failed'; p.error = '复核成员不可用：' + (p.reviewerId || 'carbon'); p.finishedAt = Date.now(); save(); return; }
          p.stage = 'review'; p.reviewStartedAt = Date.now(); save();
          const target = await dispatchPipelineStage(r, 'review', reviewer, buildReviewPrompt(r, reviewer), 'review');
          if (target && target.status === 'running') return;
          continue;
        }
        if (p.stage === 'discuss') {
          const wave = Math.max(1, Number(p.discussWave || 1));
          const waveTargets = stageTargets(r, 'discuss', wave);
          if (!waveTargets.length || !waveTargets.every(isTerminal)) return;
          if (p.afterManualWave === 'done' && wave >= targetDiscussRounds) {
            p.stage = 'done'; p.discussEndedReason = 'manual_done'; p.finishedAt = Date.now(); save(); return;
          }
          if (wave < targetDiscussRounds) {
            const next = selectNextDiscussMembers(r, wave + 1);
            if (next.members.length > 0) {
              const dispatched = await dispatchDiscussWave(r, wave + 1, next.members);
              if (dispatched.some(t => t.status === 'running')) return;
              continue;
            }
            p.discussEndedReason = 'no_mentions';
          } else {
            p.discussEndedReason = p.discussEndedReason || 'max_rounds';
          }
          if (mode === 'chat') { p.stage = 'done'; p.finishedAt = Date.now(); save(); return; }
          const reviewer = pipelineMember(p.reviewerId || 'carbon');
          if (!reviewer) { p.stage = 'failed'; p.error = '复核成员不可用：' + (p.reviewerId || 'carbon'); p.finishedAt = Date.now(); save(); return; }
          p.stage = 'review'; p.reviewStartedAt = Date.now(); save();
          const target = await dispatchPipelineStage(r, 'review', reviewer, buildReviewPrompt(r, reviewer), 'review');
          if (target && target.status === 'running') return;
          continue;
        }
        if (p.stage === 'review') {
          const revs = stageTargets(r, 'review');
          if (!revs.length || !revs.every(isTerminal)) return;
          if (!revs.some(t => t.status === 'done' && artifactFullText(t))) { const allCan = revs.every(t => t.status === 'cancelled'); p.stage = allCan ? 'cancelled' : 'failed'; p.error = allCan ? '已手动停止' : '复核阶段未产生有效报告'; p.finishedAt = Date.now(); save(); return; }
          const summarizer = pipelineMember(p.summarizerId || 'astra');
          if (!summarizer) { p.stage = 'failed'; p.error = '终稿成员不可用：' + (p.summarizerId || 'astra'); p.finishedAt = Date.now(); save(); return; }
          p.stage = 'summary'; p.summaryStartedAt = Date.now(); save();
          const target = await dispatchPipelineStage(r, 'summary', summarizer, buildSummaryPrompt(r, summarizer), 'summary');
          if (target && target.status === 'running') return;
          continue;
        }
        if (p.stage === 'summary') {
          const sums = stageTargets(r, 'summary');
          if (!sums.length || !sums.every(isTerminal)) return;
          if (!sums.some(t => t.status === 'done' && artifactFullText(t))) { const allCan = sums.every(t => t.status === 'cancelled'); p.stage = allCan ? 'cancelled' : 'failed'; p.error = allCan ? '已手动停止' : '最终报告阶段未产生有效输出'; p.finishedAt = Date.now(); save(); return; }
          p.stage = 'done'; p.finishedAt = Date.now(); save(); return;
        }
        return;
      }
    } catch (e) {
      p.stage = 'failed'; p.error = String((e && e.message) || e); p.finishedAt = Date.now(); save();
    } finally { advancing.delete(r.id); }
  }

  async function send({ message, files, uploadedFiles, allMode, discussRounds, discussRouting }) {
    const st = load();
    const state = team.teamState(dataDir);
    const members = state.members || [];
    let text = String(message || '').trim();
    const incomingFiles = Array.isArray(files) ? files.slice(0, 20) : [];
    const incomingRefs = Array.isArray(uploadedFiles) ? uploadedFiles.slice(0, 20) : [];
    if (!text && !incomingFiles.length && !incomingRefs.length) throw Error('消息为空');
    if (text.length > 8000) throw Error('消息过长（最多 8000 字）');
    const targets = resolveTargets(text, members);
    if (!targets.length) throw Error('没有可用的团队成员');
    const red = team.redact(text);
    if (red.redacted) text = red.text;
    const clean = stripMentions(text, members) || text;
    const isAll = /@(所有智能体|all)(?![A-Za-z0-9_])/i.test(text);
    const roundId = 'r-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const attachments = saveTeamFiles(roundId, incomingFiles, incomingRefs);
    const attachBlock = attachmentPathsText(attachments);
    const baseText = clean || (attachments.length ? '请查看附件。' : '');
    const memberText = attachBlock ? baseText + '\n\n' + attachBlock : baseText;
    const mode = isAll ? normalizeAllMode(allMode) : '';
    const roundsCfg = isAll ? normalizeDiscussRounds(discussRounds, mode) : 0;
    const routingCfg = isAll ? normalizeDiscussRouting(discussRouting) : 'mentioned';
    const pipeline = isAll ? {
      enabled: true,
      mode,
      discussRounds: roundsCfg,
      discussRouting: routingCfg,
      discussWave: 0,
      discussEndedReason: '',
      stage: 'solutions',
      task: baseText,
      reviewerId: mode === 'chat' ? '' : 'carbon',
      summarizerId: mode === 'chat' ? '' : 'astra',
      startedAt: Date.now(),
      discussStartedAt: null,
      reviewStartedAt: null,
      summaryStartedAt: null,
      finishedAt: null,
      error: '',
    } : null;
    const round = { id: roundId, at: Date.now(), user: text, redacted: !!red.redacted, attachments, targets: [], ...(pipeline ? { pipeline } : {}) };
    const stage1Label = mode === 'chat' ? '① 全员开场' : '① 独立方案';
    const bases = targets.map(m => ({ memberId: m.id, memberName: m.name, emoji: m.emoji || '👤', model: m.model || '', ...(isAll ? { stage: 'solution', stageLabel: stage1Label } : {}), mentions: [], mentionAll: false, runId: '', runIds: [], status: 'running', text: '', steps: [], error: '', at: Date.now(), updatedAt: Date.now() }));
    round.targets = bases;
    st.rounds.push(round);
    if (st.rounds.length > 80) st.rounds.splice(0, st.rounds.length - 80);
    save();
    await Promise.all(targets.map(async (m, idx) => {
      const base = bases[idx];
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
          const body = { team: alias, submissionId, message: memberText, create: false };
          const plan = await team.prepare(newBackend, body);
          if (s) {
            const cur = [s.modelProvider, s.model].filter(Boolean).join('/');
            if (cur !== plan.model && s.model !== plan.model) {
              await newBackend.call('sessions.patch', { key, model: plan.model, expectedSessionId: s.sessionId }, 30000);
              try { const d = await newBackend.call('sessions.describe', { key }, 15000); s = d.session || d; } catch {}
            }
          }
          msg = team.wrap(memberText, plan, s, submissionId);
          base.skill = 'genteam';
          base.skillAlias = alias;
        } else if (isAll && mode === 'chat') {
          const instr = String(m.instructions || '').slice(0, 900);
          const peers = targets.filter(x => x.id !== m.id).map(x => '@' + x.name).join('、');
          msg = '[GenTeam 团队群聊 · 圆桌互聊开场]\n成员：' + m.name + '（' + m.role + '）\n身份指令：' + instr + (peers ? '\n其他在场成员：' + peers : '') + '\n发言要求：先简洁表达你的观点/立场（建议 150–400 字），可以直接用 `@成员名` 点名你想追问或讨论的同伴。随后大家会进入多轮互聊。\n\n[用户消息]\n' + memberText;
        } else if (isAll && mode === 'discuss' && roundsCfg > 0) {
          const instr = String(m.instructions || '').slice(0, 1200);
          msg = '[GenTeam 团队群聊 · 第 1 阶段独立作答]\n成员：' + m.name + '（' + m.role + '）\n身份指令：' + instr + '\n提示：本阶段请独立给出你的方案与依据；下一阶段你会看到其他成员的回答并进行圆桌互聊。\n\n[用户消息]\n' + memberText;
        } else {
          const instr = String(m.instructions || '').slice(0, 1200);
          msg = '[GenTeam 团队群聊]\n成员：' + m.name + '（' + m.role + '）\n身份指令：' + instr + '\n\n[用户消息]\n' + memberText;
        }
        const params = { sessionKey: key, message: msg, idempotencyKey: 'gtmsg-' + round.id + '-' + m.id };
        const chatAttachments = buildChatAttachments(attachments);
        if (chatAttachments.length) params.attachments = chatAttachments;
        if (active) params.queueMode = 'followup';
        const d = await newBackend.call('chat.send', params, 120000);
        base.runId = d.runId || d.id || '';
        if (base.runId) base.runIds = [...new Set([...(base.runIds || []), base.runId])].slice(-16);
        if (base.cancelledByUser && base.runId) {
          try { await newBackend.abort(key, base.runId, s && s.sessionId); } catch {}
        }
      } catch (e) {
        base.status = 'error'; base.error = e.message; base.updatedAt = Date.now();
      }
    }));
    save();
    if (isAll) { try { await maybeAdvancePipeline(round); } catch {} }
    return round;
  }

  async function continueDiscussion({ roundId, prompt, scope }) {
    const st = load();
    const r = st.rounds.find(x => x.id === roundId);
    if (!r) throw Error('未找到该群聊轮次');
    if (!r.pipeline && !/@(所有智能体|all)(?![A-Za-z0-9_])/i.test(r.user || '')) {
      throw Error('仅 @所有智能体 轮次支持继续互聊');
    }
    if ((r.targets || []).some(t => t.status === 'running')) {
      throw Error('该轮次仍有成员正在运行，请等待完成后再继续互聊');
    }
    const red = prompt ? team.redact(String(prompt).trim()) : { text: '', redacted: false };
    const extraPrompt = red.text.slice(0, 2000);
    if (!r.pipeline) {
      r.pipeline = {
        enabled: true,
        mode: 'chat',
        discussRounds: 0,
        discussRouting: 'mentioned',
        discussWave: 0,
        discussEndedReason: '',
        stage: 'done',
        task: stripMentions(r.user || '', getMembers()) || String(r.user || ''),
        reviewerId: '',
        summarizerId: '',
        startedAt: r.at || Date.now(),
        discussStartedAt: null,
        reviewStartedAt: null,
        summaryStartedAt: null,
        finishedAt: null,
        error: '',
      };
    }
    const p = r.pipeline;
    const sols = stageTargets(r, 'solution');
    if (!sols.some(t => t.status === 'done' && artifactFullText(t))) {
      throw Error('没有可用的初始发言作为互聊上下文');
    }
    const prevWaves = stageTargets(r, 'discuss').map(t => t.discussRound || 1);
    const nextWave = (prevWaves.length ? Math.max(...prevWaves) : 0) + 1;
    const reqScope = scope === 'mentioned' ? 'mentioned' : (scope === 'all' ? 'all' : (nextWave > 1 ? 'mentioned' : 'all'));
    let next = selectNextDiscussMembers(r, nextWave, reqScope);
    if (!next.members.length && reqScope === 'mentioned') {
      throw Error('上一轮没有成员 @ 其他人，请使用「全员再聊 1 轮」');
    }
    if (!next.members.length) {
      throw Error('没有可参与互聊的启用成员');
    }
    p.enabled = true;
    p.mode = p.mode || 'chat';
    p.discussRounds = nextWave;
    p.afterManualWave = 'done';
    p.discussEndedReason = '';
    p.error = '';
    p.finishedAt = null;
    save();
    await dispatchDiscussWave(r, nextWave, next.members, extraPrompt);
    try { await maybeAdvancePipeline(r); } catch {}
    return r;
  }

  async function reconcileRunning() {
    const st = load();
    const now = Date.now();
    const pending = [];
    for (const r of st.rounds.slice(-20)) {
      for (const t of r.targets || []) {
        if (!t || t.status !== 'running' || !t.runId) continue;
        const key = t.sessionKey || ('agent:main:genteam:' + t.memberId);
        if (now - (t.at || r.at || 0) < 5000) continue;
        if (now - (lastReconcile.get(key) || 0) < 5000) continue;
        pending.push({ key, t });
      }
    }
    if (!pending.length) return;
    const byKey = new Map();
    for (const item of pending) { if (!byKey.has(item.key)) byKey.set(item.key, []); byKey.get(item.key).push(item.t); }
    await Promise.all([...byKey.entries()].map(async ([key, targets]) => {
      lastReconcile.set(key, Date.now());
      try {
        if (!subs.has(key) && typeof newBackend.subscribe === 'function') {
          const off = await newBackend.subscribe(key, o => onEvent(key, o), true, false);
          subs.set(key, off);
        }
      } catch {}
      let active = true;
      try {
        const d = await newBackend.call('sessions.describe', { key }, 10000);
        const s = (d && (d.session || d)) || {};
        active = !!s.hasActiveRun;
      } catch { return; }
      if (active) return;
      let rows = [];
      try {
        const page = await newBackend.history(key, undefined, [], false, true, { maxChars: 200000, limit: 80 });
        rows = (page && page.rows) || [];
      } catch { return; }
      for (const t of targets) {
        const scoped = sliceRowsForTarget(rows, t, false);
        if (!scoped.length) continue;
        const proc = extractProcess(scoped);
        if (proc.finalText) await finishRun(key, t.runId, 'final', proc.finalText);
      }
    }));
  }

  async function abortOneTarget(t) {
    const key = t.sessionKey || ('agent:main:genteam:' + t.memberId);
    const runId = t.lastRunId || t.runId || '';
    t.cancelledByUser = true;
    t.status = 'cancelled';
    t.error = '';
    t.updatedAt = Date.now();
    if (!runId) return { memberId: t.memberId, aborted: true, pendingStart: true };
    let sessionId = '';
    try {
      const d = await newBackend.call('sessions.describe', { key }, 10000);
      const s = (d && (d.session || d)) || {};
      sessionId = s.sessionId || '';
      if (s.hasActiveRun === false) {
        return { memberId: t.memberId, runId, aborted: false, alreadyEnded: true };
      }
    } catch (e) {
      return { memberId: t.memberId, runId, aborted: false, error: String((e && e.message) || e) };
    }
    if (!sessionId) return { memberId: t.memberId, runId, aborted: false, error: '未获取到会话 ID' };
    try {
      let res;
      if (typeof newBackend.abort === 'function') res = await newBackend.abort(key, runId, sessionId);
      else res = await newBackend.call('chat.abort', { sessionKey: key, runId, sessionId, userInitiated: true });
      const ok = !(res && res.aborted === false);
      return { memberId: t.memberId, runId, aborted: ok, alreadyEnded: !ok };
    } catch (e) {
      return { memberId: t.memberId, runId, aborted: false, error: String((e && e.message) || e) };
    }
  }

  async function abort({ roundId, memberId, runId, cancelPipeline } = {}) {
    const st = load();
    const r = roundId ? st.rounds.find(x => x.id === roundId) : [...st.rounds].reverse().find(x => (x.targets || []).some(t => t.status === 'running'));
    if (!r) throw Error('未找到该群聊轮次');
    const allRunning = (r.targets || []).filter(t => t.status === 'running');
    let picked = allRunning;
    if (runId || memberId) {
      picked = allRunning.filter(t => {
        if (runId && (t.runId === runId || t.lastRunId === runId || (Array.isArray(t.runIds) && t.runIds.includes(runId)))) return true;
        if (!runId && memberId && t.memberId === memberId) return true;
        return false;
      });
    }
    if (!picked.length) {
      return { ok: true, aborted: 0, alreadyEnded: 0, cancelled: [], round: r };
    }
    const stopAll = (!runId && !memberId) || !!cancelPipeline;
    if (stopAll && r.pipeline && r.pipeline.enabled && !['done', 'failed', 'cancelled'].includes(r.pipeline.stage)) {
      r.pipeline.stage = 'cancelled';
      r.pipeline.error = '已手动停止';
      r.pipeline.finishedAt = Date.now();
    }
    save();
    const results = await Promise.all(picked.map(t => abortOneTarget(t)));
    // If single-member stop leaves no running targets and no valid outputs in current stage, mark pipeline cancelled.
    if (r.pipeline && r.pipeline.enabled && !['done', 'failed', 'cancelled'].includes(r.pipeline.stage)) {
      const stillRunning = (r.targets || []).some(t => t.status === 'running');
      if (!stillRunning) {
        const stStage = r.pipeline.stage === 'solutions' ? 'solution' : r.pipeline.stage;
        const stageTs = stageTargets(r, stStage);
        if (stageTs.length && !stageTs.some(t => t.status === 'done' && artifactFullText(t))) {
          r.pipeline.stage = 'cancelled';
          r.pipeline.error = '已手动停止';
          r.pipeline.finishedAt = Date.now();
        }
      }
    }
    save();
    const aborted = results.filter(x => x.aborted).length;
    const alreadyEnded = results.filter(x => x.alreadyEnded).length;
    return { ok: true, aborted, alreadyEnded, cancelled: results, round: r };
  }

  async function getState() {
    await reconcileRunning().catch(() => {});
    const st = load();
    const s = team.teamState(dataDir);
    return {
      rounds: st.rounds.slice(-50),
      members: (s.members || []).map(m => ({ id: m.id, name: m.name, emoji: m.emoji || '👤', role: m.role, model: m.model, thinking: m.thinking, enabled: m.enabled !== false }))
    };
  }
  return {
    send,
    continueDiscussion,
    abort,
    getState,
    _resolveTargets: resolveTargets,
    _extractProcess: extractProcess,
    _extractMentions: extractMentions,
  };
};
