const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const createTeamChat = require('./genteam-chat');

function mk({ rowsRef }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtchat-'));
  const subs = new Map();
  const nb = {
    async call(method, params) {
      if (method === 'sessions.describe') return { session: { sessionId: 'sid-' + params.key, key: params.key, hasActiveRun: false } };
      if (method === 'sessions.create') return { ok: true };
      if (method === 'sessions.patch') return { ok: true };
      if (method === 'chat.send') return { runId: 'r1' };
      throw Error('unexpected ' + method);
    },
    async subscribe(key, fn) { subs.set(key, fn); return () => subs.delete(key); },
    async history() { return { rows: rowsRef.rows }; },
  };
  const team = { teamState: () => ({ members: [{ id: 'spark', name: 'Spark', emoji: '⚡', role: 'Commander', model: 'auto', enabled: true }] }), redact: t => ({ text: String(t), redacted: false }), options: async () => ({ commanders: [{ alias: 'neon', id: 'google-vertex/gemini-4-neon', available: true }], roles: ['scout'] }), prepare: async () => ({ alias: 'neon', model: 'google-vertex/gemini-4-neon', roles: ['scout'] }), wrap: t => t };
  const chat = createTeamChat({ dataDir: dir, newBackend: nb, team });
  return { chat, dir, subs };
}
const tick = () => new Promise(r => setTimeout(r, 20));

test('GenTeam stores final separately from collapsible steps and follows up subagent-woken runs', async () => {
  const rowsRef = { rows: [
    { role: 'user', text: '@Spark 复核 400 万方案', ts: 1000 },
    { role: 'assistant', intermediate: true, text: '正在派 scout 复核导出文章', ts: 1100, tools: [{ name: 'exec', args: '{"command":"ls"}', result: 'secret' }] },
    { role: 'assistant', intermediate: false, text: 'scout 子任务已派出，等待回执。', ts: 1200, tools: [] },
  ] };
  const { chat, subs } = mk({ rowsRef });
  const round = await chat.send({ message: '@Spark 复核 400 万方案' });
  assert.equal(round.targets.length, 1); assert.equal(round.targets[0].status, 'running');
  const key = round.targets[0].sessionKey; assert.equal(key, 'agent:main:genteam:spark');
  const cb = subs.get(key); assert.equal(typeof cb, 'function');
  // First run ends after dispatching subagent: final is only the interim text.
  cb({ event: 'chat', payload: { runId: 'r1', state: 'final', message: { content: [{ type: 'text', text: 'scout 子任务已派出，等待回执。' }] } } });
  await tick();
  let st = await chat.getState(); let t = st.rounds.at(-1).targets[0];
  assert.equal(t.status, 'done'); assert.equal(t.text, 'scout 子任务已派出，等待回执。');
  assert.equal(t.steps.length, 1); assert.deepEqual(t.steps[0].tools, ['exec']);
  assert.equal(JSON.stringify(t.steps).includes('secret'), false, 'tool args/results are never stored');
  // Subagent completion wakes the same session with a NEW runId; GenTeam must update the same round.
  rowsRef.rows = [
    { role: 'user', text: '@Spark 复核 400 万方案', ts: 1000 },
    { role: 'assistant', intermediate: true, text: '正在派 scout 复核导出文章', ts: 1100, tools: [{ name: 'exec' }] },
    { role: 'assistant', intermediate: false, text: 'scout 子任务已派出，等待回执。', ts: 1200, tools: [] },
    { role: 'assistant', intermediate: true, text: 'scout 回执已收到，继续派 builder', ts: 1300, tools: [{ name: 'dispatch_action' }] },
    { role: 'assistant', intermediate: false, text: '这是最终完整报告：结论……', ts: 1400, tools: [] },
  ];
  cb({ event: 'chat', payload: { runId: 'r2', state: 'final', message: { content: [{ type: 'text', text: '这是最终完整报告：结论……' }] } } });
  await tick();
  st = await chat.getState(); t = st.rounds.at(-1).targets[0];
  assert.equal(t.status, 'done'); assert.equal(t.text, '这是最终完整报告：结论……');
  assert.equal(t.steps.length, 3);
  assert.deepEqual(t.runIds, ['r1', 'r2']);
  assert.equal(st.rounds.length, 1, 'follow-up run updates the same round');
});
