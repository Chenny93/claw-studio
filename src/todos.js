// Cross-session to-do extractor and persistent dashboard store.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');

const NO_TASK = /(?:暂无|没有|无|尚未有|不存在|已无)(?:任何)?(?:进行中的|未完成的|其他)?(?:待办|任务|阻塞|未完成|pending)|无新增待办|无其他阻塞|无阻塞|暂无待办|没有待办|无待办任务|无未完成任务|(?:无|暂无|没有)(?:任何)?(?:待处理|进行中)|没有需要你|无需你|无需手动|无需操作/i;
const DONE_ONLY = /^(?:已|刚才|现在|当前)?(?:确认|核对|完成|修复|解决|部署|升级|验证|更新|搞定|处理|实现|创建|清理|关闭|删除|记录|分析|整合)/;
const DONE_MARK = /(?:已整合|已实现|已清理|已核对|已分析|已记录|已完成|已修复|已解决|已验证|已部署|已升级|已更新|已创建|已关闭|已删除|已清空|测试通过|保持不变|已确认无误|已就绪|已实盘运行|正在处理中)/;
const NEEDS = /(?:待|需要|需|下一步|剩余|还剩|建议|可选|确认是否|未完成|阻塞|请|继续)/;

function cleanText(s) {
  return String(s || '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
}
function normalize(s) {
  return cleanText(s).toLowerCase().replace(/^[\s\-*•\d.、)）]+/, '').replace(/[，。；;：:,.!?！？"'“”‘’()（）\[\]【】]/g, '').replace(/\s+/g, '');
}
function extractItems(text) {
  const msg = String(text || ''), out = [];
  for (const m of msg.matchAll(/^\s*(?:[-*]|\d+[.)])\s*\[ \]\s+(.+)$/gm)) {
    const t = cleanText(m[1]); if (t && !NO_TASK.test(t)) out.push(t);
  }
  for (const m of msg.matchAll(/^\s*☐\s*(.+)$/gm)) {
    const t = cleanText(m[1]); if (t && !NO_TASK.test(t)) out.push(t);
  }
  const labelRe = /(?:\*\*|__)?(?:待办提醒|待办任务提醒|待办事项|当前待办|剩余待办|后续待办|待办)(?:\*\*|__)?\s*[：:]\s*/gi;
  let m;
  while ((m = labelRe.exec(msg))) {
    let rest = msg.slice(labelRe.lastIndex);
    const nextLab = rest.search(/\n?\s*(?:\*\*|__)?(?:待办提醒|待办任务提醒|待办事项|当前待办|剩余待办|后续待办|待办)(?:\*\*|__)?\s*[：:]/i);
    if (nextLab > 0) rest = rest.slice(0, nextLab);
    const blank = rest.search(/\n\s*\n/);
    if (blank >= 0) rest = rest.slice(0, blank);
    rest = rest.slice(0, 1200).replace(/\*\*|__|`/g, '');
    const parts = rest.split(/(?:\r?\n)+|[；;]|。|(?:\.\s+)/).map(cleanText).filter(Boolean);
    for (let p of parts) {
      p = p.replace(/^[-*•\d.、)）]+\s*/, '').trim();
      if (p.length < 4 || p.length > 500) continue;
      if (NO_TASK.test(p)) continue;
      if (/^(?:如(?:有)?需要|如有需要|随时告诉我|无其他|当前无|目前无)/.test(p)) continue;
      if ((DONE_ONLY.test(p) || DONE_MARK.test(p) || /^已/.test(p)) && !NEEDS.test(p)) continue;
      out.push(p);
    }
  }
  return [...new Set(out)];
}

module.exports = function createTodoStore({ dataDir, newBackend }) {
  const FILE = path.join(dataDir, 'todos.json');
  let cache = null, scanning = null;

  function load() {
    if (!cache) {
      try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { cache = {}; }
      if (!Array.isArray(cache.items)) cache.items = [];
      if (!cache.sessions || typeof cache.sessions !== 'object') cache.sessions = {};
    }
    return cache;
  }
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2));
    fs.renameSync(tmp, FILE);
  }
  function idFor(norm) { return crypto.createHash('sha1').update(norm).digest('hex').slice(0, 16); }

  async function readAllRows(key) {
    const rows = []; let cursor;
    for (let i = 0; i < 8; i++) {
      const page = await newBackend.history(key, cursor, [], false, false);
      rows.push(...(page.rows || []));
      if (!page.olderCursor || page.olderCursor === cursor) break;
      cursor = page.olderCursor;
    }
    return rows;
  }

  async function scan() {
    if (scanning) return scanning;
    scanning = (async () => {
      const db = load();
      const sessions = (await newBackend.listSessions()).filter(s => s && s.key && s.hasMessages !== false);
      const cacheMap = db.sessions;
      let scanned = 0, reused = 0, failed = 0, idx = 0;
      const concurrency = 4;
      async function worker() {
        while (idx < sessions.length) {
          const s = sessions[idx++], key = s.key, stamp = s.updatedAt || 0;
          const old = cacheMap[key];
          if (old && old.updatedAt === stamp) { reused++; continue; }
          try {
            const rows = await readAllRows(key);
            const found = [];
            for (const row of rows) {
              if (!row || row.intermediate) continue;
              if (row.role !== 'assistant' && row.role !== 'user') continue;
              const ts = Number(row.ts) || 0;
              for (const text of extractItems(row.text || '')) {
                const n = normalize(text);
                if (n && n.length >= 2) found.push({ text, norm: n, ts, role: row.role });
              }
            }
            cacheMap[key] = { updatedAt: stamp, title: s.label || s.topic || s.preview || key, items: found };
            scanned++;
          } catch { failed++; }
        }
      }
      await Promise.all(Array.from({ length: concurrency }, worker));
      const oldById = new Map((db.items || []).map(it => [it.id, it]));
      const merged = new Map();
      for (const [key, entry] of Object.entries(cacheMap)) {
        for (const it of entry.items || []) {
          const id = idFor(it.norm);
          let rec = merged.get(id);
          if (!rec) {
            rec = { id, text: it.text, norm: it.norm, firstSeenAt: it.ts || Date.now(), lastSeenAt: it.ts || 0, occurrences: 0, source: { sessionKey: key, title: entry.title || key, ts: it.ts || 0, role: it.role || 'assistant' }, sessions: new Set() };
            merged.set(id, rec);
          }
          rec.occurrences++;
          rec.sessions.add(key);
          if ((it.ts || 0) >= (rec.lastSeenAt || 0)) {
            rec.lastSeenAt = it.ts || 0;
            rec.text = it.text;
            rec.source = { sessionKey: key, title: entry.title || key, ts: it.ts || 0, role: it.role || 'assistant' };
          }
        }
      }
      const items = [];
      for (const rec of merged.values()) {
        const old = oldById.get(rec.id);
        items.push({
          id: rec.id, text: rec.text, norm: rec.norm,
          status: old && old.status === 'done' ? 'done' : 'open',
          firstSeenAt: old && old.firstSeenAt ? old.firstSeenAt : rec.firstSeenAt,
          lastSeenAt: rec.lastSeenAt, occurrences: rec.occurrences, sessionCount: rec.sessions.size,
          source: rec.source, doneAt: old && old.doneAt ? old.doneAt : null,
        });
      }
      items.sort((a, b) => (a.status === 'open' ? 0 : 1) - (b.status === 'open' ? 0 : 1) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
      db.items = items;
      db.sessions = cacheMap;
      db.lastScanAt = Date.now();
      db.lastScanSummary = { totalSessions: sessions.length, scanned, reused, failed };
      cache = db; save();
    })().finally(() => { scanning = null; });
    await scanning;
    return getState();
  }

  function getState() {
    const db = load(), items = db.items || [];
    return {
      items, openCount: items.filter(i => i.status !== 'done').length, doneCount: items.filter(i => i.status === 'done').length,
      lastScanAt: db.lastScanAt || null, lastScanSummary: db.lastScanSummary || null, scanning: !!scanning,
    };
  }
  function setStatus(id, status) {
    const db = load(), it = (db.items || []).find(x => x.id === id);
    if (!it) throw Error('待办不存在或已更新，请重新扫描');
    it.status = status === 'done' ? 'done' : 'open';
    it.doneAt = status === 'done' ? Date.now() : null;
    save(); return getState();
  }
  function remove(id) {
    const db = load(); const before = (db.items || []).length;
    db.items = (db.items || []).filter(x => x.id !== id);
    if (db.items.length === before) throw Error('待办不存在');
    save(); return getState();
  }
  return { getState, scan, setStatus, remove, _extractItems: extractItems };
};
