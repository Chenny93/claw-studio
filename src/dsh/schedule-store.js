// 只读 DeepSeek Harness 的定时任务存储（dsh-schedule 的 JSON 后端）
//   <DSH_HOME>/storages/schedule.json
// 仅做读取和格式映射，便于 Claw Studio 的定时任务面板展示；
// 新增/修改/立即运行等写入仍由 DSH 自己（dsh web 的「自动化任务」或 Agent 的 schedule_* 工具）负责。
'use strict';
const fs = require('fs'), path = require('path');

function schedulePath(dshHome) { return path.join(dshHome, 'storages', 'schedule.json'); }

function hhmmss(t) {
  const m = String(t || '').match(/^(\d{2}):(\d{2})/);
  return m ? { h: +m[1], m: +m[2] } : null;
}

function toStudioSchedule(rec) {
  if (!rec || typeof rec !== 'object') return null;
  switch (rec.kind) {
    case 'cron': return { kind: 'cron', expr: rec.expression, tz: rec.timeZone };
    case 'every': return { kind: 'every', everyMs: (rec.everySeconds || 0) * 1000 };
    case 'at': return { kind: 'at', at: rec.scheduledAt };
    case 'after': return { kind: 'at', at: rec.scheduledAt };
    case 'daily': { const t = hhmmss(rec.time); return t ? { kind: 'cron', expr: t.m + ' ' + t.h + ' * * *', tz: rec.timeZone } : null; }
    case 'weekly': {
      const t = hhmmss(rec.time); if (!t) return null;
      const dows = (rec.weekdays || []).map(d => d === 7 ? 0 : d).sort().join(',');
      return { kind: 'cron', expr: t.m + ' ' + t.h + ' * * ' + (dows || '*'), tz: rec.timeZone };
    }
    case 'rrule': return { kind: 'rrule', rrule: rec.rrule };
    default: return null;
  }
}

function readSchedule(dshHome) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(schedulePath(dshHome), 'utf8')); }
  catch { return { exists: false, tasks: [], path: schedulePath(dshHome) }; }
  const table = raw && raw.tables && raw.tables.tasks && typeof raw.tables.tasks === 'object' ? raw.tables.tasks : {};
  const tasks = [];
  for (const [key, row] of Object.entries(table)) {
    if (!row || typeof row !== 'object' || !row.record) continue;
    const rec = row.record;
    const status = row.status === 'paused' || row.status === 'ended' || row.status === 'inactive' ? row.status : 'active';
    const enabled = status === 'active';
    const sched = toStudioSchedule(rec);
    const last = row.lastDelivery || (row.deliveryHistory && row.deliveryHistory.records && row.deliveryHistory.records[row.deliveryHistory.records.length - 1]) || null;
    const lastAt = last ? Date.parse(last.deliveredAt || '') : NaN;
    const nextAt = enabled ? Date.parse(rec.scheduledAt || '') : NaN;
    const target = row.target || {};
    const targetKind = target.kind || (row.sessionId ? 'session' : 'new_once');
    const history = (row.deliveryHistory && Array.isArray(row.deliveryHistory.records) ? row.deliveryHistory.records : []).slice();
    if (last && !history.some(x => x && x.messageId === last.messageId)) history.push(last);
    const runs = history.filter(Boolean).map(x => ({
      runAtMs: Date.parse(x.deliveredAt || '') || 0,
      ts: Date.parse(x.deliveredAt || '') || 0,
      status: 'ok',
      summary: '已投递' + (x.targetSessionId ? '到会话 ' + x.targetSessionId : ''),
      deliveryStatus: 'delivered',
      runId: null,
      targetSessionId: x.targetSessionId || '',
    })).sort((a, b) => b.runAtMs - a.runAtMs);
    tasks.push({
      id: rec.id || key,
      name: rec.title || rec.id || key,
      enabled,
      schedule: sched || { kind: 'unknown', raw: rec.kind },
      sessionTarget: targetKind === 'session' ? 'main' : 'isolated',
      dshTarget: targetKind,
      wakeMode: 'now',
      payload: { kind: 'agentTurn', message: rec.prompt || '' },
      delivery: { mode: 'none' },
      state: {
        lastRunAtMs: Number.isFinite(lastAt) ? lastAt : undefined,
        lastRunStatus: last ? 'ok' : undefined,
        lastError: undefined,
        nextRunAtMs: Number.isFinite(nextAt) ? nextAt : undefined,
      },
      dshStatus: status,
      runs,
    });
  }
  tasks.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return { exists: true, tasks, path: schedulePath(dshHome) };
}

function cronJobs(dshHome) {
  const r = readSchedule(dshHome);
  const jobs = r.tasks.map(t => { const { runs, ...job } = t; return job; });
  return { jobs, unsupported: false, readOnly: true, source: 'dsh-schedule', path: r.path,
    hint: 'DeepSeek Harness 的定时任务为只读展示；请在 dsh web 的「自动化任务」页面或让 Agent 用 schedule_* 工具创建/修改/运行。' };
}

function cronRuns(dshHome, id) {
  const t = readSchedule(dshHome).tasks.find(x => x.id === id);
  return t ? t.runs : [];
}

module.exports = { schedulePath, toStudioSchedule, readSchedule, cronJobs, cronRuns };
