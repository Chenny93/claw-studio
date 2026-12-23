const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const createTeamChat = require('./genteam-chat');

function mk({ rowsRef, members }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtchat-'));
  const subs = new Map(), sent = [], rowsByKey = new Map();
  let seq = 0;
  const roster = members || [{ id: 'spark', name: 'Spark', emoji: '⚡', role: 'Commander', model: 'auto', enabled: true }];
  const nb = {
    async call(method, params) {
      if (method === 'sessions.describe') return { session: { sessionId: 'sid-' + params.key, key: params.key, hasActiveRun: false } };
      if (method === 'sessions.create') return { ok: true };
      if (method === 'sessions.patch') return { ok: true };
      if (method === 'chat.send') { const runId = 'r' + (++seq); sent.push({ ...params, runId }); return { runId }; }
      throw Error('unexpected ' + method);
    },
    async subscribe(key, fn) { subs.set(key, fn); return () => subs.delete(key); },
    async history(key) { return { rows: rowsRef ? rowsRef.rows : (rowsByKey.get(key) || []) }; },
  };
  const team = {
    teamState: () => ({ members: roster }),
    redact: t => ({ text: String(t), redacted: false }),
    options: async () => ({ commanders: [{ alias: 'neon', id: 'google-vertex/gemini-4-neon', available: true }], roles: ['scout'] }),
    prepare: async () => ({ alias: 'neon', model: 'google-vertex/gemini-4-neon', roles: ['scout'] }),
    wrap: t => t,
  };
  const chat = createTeamChat({ dataDir: dir, newBackend: nb, team, uploadDir: path.join(dir, 'uploads') });
  return { chat, dir, subs, sent, rowsByKey, members: roster };
}
const tick = (ms = 40) => new Promise(r => setTimeout(r, ms));
const threeMembers = () => [
  { id: 'spark', name: 'Spark', emoji: '⚡', role: 'Commander-in-Chief / 总指挥', model: 'requesty/muse-spark-1.3', thinking: 'medium', enabled: true },
  { id: 'carbon', name: 'Carbon', emoji: '♟️', role: 'Strategist / 战略家', model: 'google-vertex/gemini-4-carbon', thinking: 'high', enabled: true },
  { id: 'astra', name: 'Astra', emoji: '🧠', role: 'Decision-Maker / 决策者', model: 'requesty/openai/gpt-6.3-astra', thinking: 'high', enabled: true },
];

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
  cb({ event: 'chat', payload: { runId: 'r1', state: 'final', message: { content: [{ type: 'text', text: 'scout 子任务已派出，等待回执。' }] } } });
  await tick();
  let st = await chat.getState(); let t = st.rounds.at(-1).targets[0];
  assert.equal(t.status, 'done'); assert.equal(t.text, 'scout 子任务已派出，等待回执。');
  assert.equal(t.steps.length, 1); assert.deepEqual(t.steps[0].tools, ['exec']);
  assert.equal(JSON.stringify(t.steps).includes('secret'), false, 'tool args/results are never stored');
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

test('extractMentions parses names/ids case-insensitively, ignores self and code spans, detects @所有智能体', () => {
  const { chat } = mk({ members: threeMembers() });
  const members = threeMembers();
  const res = chat._extractMentions('我同意 @carbon 的看法，也想问 @ASTRA。忽略 `@spark` 和 ```\n@astra\n```，还有 @所有智能体！', members, 'spark');
  assert.deepEqual(res.mentions, ['carbon', 'astra']);
  assert.equal(res.mentionAll, true);
  const res2 = chat._extractMentions('这里只提到 @spark 自己', members, 'spark');
  assert.deepEqual(res2.mentions, []);
  assert.equal(res2.mentionAll, false);
});

test('@all review mode runs independent solutions, Carbon review, then Astra final report', async () => {
  const { chat, subs, sent, rowsByKey } = mk({ members: threeMembers() });
  const round = await chat.send({
    message: '@所有智能体 给我 400 万目标方案',
    allMode: 'review',
    files: [
      { name: 'evidence.txt', mime: 'text/plain', b64: Buffer.from('evidence content').toString('base64') },
      { name: 'shot.png', mime: 'image/png', b64: Buffer.from('fakepng').toString('base64') },
    ],
  });
  assert.equal(round.attachments.length, 2);
  assert.equal(round.pipeline.mode, 'review');
  assert.equal(round.pipeline.discussRounds, 0);
  assert.equal(round.pipeline.stage, 'solutions');
  const answers = { spark: 'SPARK_ANSWER', carbon: 'CARBON_SELF_ANSWER', astra: 'ASTRA_ANSWER' };
  for (const t of round.targets) {
    rowsByKey.set(t.sessionKey, [{ role: 'user', text: 'task', ts: 1 }, { role: 'assistant', intermediate: false, text: answers[t.memberId], ts: 2 }]);
    const call = sent.find(x => x.sessionKey === t.sessionKey && String(x.idempotencyKey).endsWith('-' + t.memberId));
    assert.ok(call);
    assert.match(call.message, /\[Attached files\]/);
    assert.equal(call.attachments.length, 1);
    subs.get(t.sessionKey)({ event: 'chat', payload: { runId: call.runId, state: 'final', message: { content: [{ type: 'text', text: answers[t.memberId] }] } } });
    await tick(60);
  }
  let st = await chat.getState(); let r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'review');
  const reviewSend = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-review');
  assert.ok(reviewSend);
  assert.match(reviewSend.message, /SPARK_ANSWER/);
  assert.match(reviewSend.message, /CARBON_SELF_ANSWER/);
  assert.match(reviewSend.message, /ASTRA_ANSWER/);
  assert.match(reviewSend.message, /不得自审/);
  rowsByKey.set('agent:main:genteam:carbon', [{ role: 'user', text: 'review', ts: 3 }, { role: 'assistant', intermediate: false, text: 'REVIEW_REPORT', ts: 4 }]);
  subs.get('agent:main:genteam:carbon')({ event: 'chat', payload: { runId: reviewSend.runId, state: 'final', message: { content: [{ type: 'text', text: 'REVIEW_REPORT' }] } } });
  await tick(70);
  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'summary');
  const sumSend = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-summary');
  assert.ok(sumSend);
  assert.match(sumSend.message, /REVIEW_REPORT/);
  rowsByKey.set('agent:main:genteam:astra', [{ role: 'user', text: 'summary', ts: 5 }, { role: 'assistant', intermediate: false, text: 'FINAL_REPORT', ts: 6 }]);
  subs.get('agent:main:genteam:astra')({ event: 'chat', payload: { runId: sumSend.runId, state: 'final', message: { content: [{ type: 'text', text: 'FINAL_REPORT' }] } } });
  await tick(60);
  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'done');
  assert.equal(r.targets.find(t => t.stage === 'summary').text, 'FINAL_REPORT');
});

test('@all default (discuss) runs solutions -> peer chat -> Carbon review -> Astra summary with discussion transcript', async () => {
  const { chat, subs, sent, rowsByKey } = mk({ members: threeMembers() });
  const round = await chat.send({ message: '@所有智能体 讨论是否先做 SaaS 工具' });
  assert.equal(round.pipeline.mode, 'discuss');
  assert.equal(round.pipeline.discussRounds, 1);
  assert.equal(round.pipeline.stage, 'solutions');

  const sols = { spark: 'SPARK_SOL', carbon: 'CARBON_SOL', astra: 'ASTRA_SOL' };
  for (const t of round.targets) {
    rowsByKey.set(t.sessionKey, [{ role: 'user', text: 'task', ts: 1 }, { role: 'assistant', intermediate: false, text: sols[t.memberId], ts: 2 }]);
    const call = sent.find(x => x.idempotencyKey === 'gtmsg-' + round.id + '-' + t.memberId);
    subs.get(t.sessionKey)({ event: 'chat', payload: { runId: call.runId, state: 'final', message: { content: [{ type: 'text', text: sols[t.memberId] }] } } });
    await tick(60);
  }

  let st = await chat.getState(); let r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'discuss');
  assert.equal(r.pipeline.discussWave, 1);
  const discTargets = r.targets.filter(t => t.stage === 'discuss' && t.discussRound === 1);
  assert.equal(discTargets.length, 3);

  const discMsgs = {
    spark: '@Carbon 我补充了成本边界，你怎么看？',
    carbon: '@Astra 你的上线节奏太激进。',
    astra: '@Spark 同意先验证小闭环。',
  };
  // Verify stale duplicate event for Stage 1 spark does NOT overwrite Stage 1 output.
  const sparkSolCall = sent.find(x => x.idempotencyKey === 'gtmsg-' + round.id + '-spark');
  rowsByKey.set('agent:main:genteam:spark', [{ role: 'user', text: 'disc', ts: 3 }, { role: 'assistant', intermediate: false, text: 'STALE_SHOULD_NOT_OVERWRITE', ts: 4 }]);
  subs.get('agent:main:genteam:spark')({ event: 'chat', payload: { runId: sparkSolCall.runId, state: 'final', message: { content: [{ type: 'text', text: 'STALE' }] } } });
  await tick(30);
  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.targets.find(t => t.memberId === 'spark' && t.stage === 'solution').text, 'SPARK_SOL');

  for (const t of discTargets) {
    const call = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-d1-' + t.memberId);
    assert.ok(call);
    assert.match(call.message, /SPARK_SOL/);
    assert.match(call.message, /CARBON_SOL/);
    assert.match(call.message, /ASTRA_SOL/);
    rowsByKey.set(t.sessionKey, [{ role: 'user', text: 'disc', ts: 5 }, { role: 'assistant', intermediate: false, text: discMsgs[t.memberId], ts: 6 }]);
    subs.get(t.sessionKey)({ event: 'chat', payload: { runId: call.runId, state: 'final', message: { content: [{ type: 'text', text: discMsgs[t.memberId] }] } } });
    await tick(60);
  }

  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'review');
  const sparkDisc = r.targets.find(t => t.memberId === 'spark' && t.stage === 'discuss');
  assert.deepEqual(sparkDisc.mentions, ['carbon']);

  const reviewSend = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-review');
  assert.ok(reviewSend);
  assert.match(reviewSend.message, /成员互聊讨论纪要/);
  assert.match(reviewSend.message, /@Carbon 我补充了成本边界/);
  assert.match(reviewSend.message, /@Astra 你的上线节奏太激进/);

  rowsByKey.set('agent:main:genteam:carbon', [{ role: 'user', text: 'rev', ts: 7 }, { role: 'assistant', intermediate: false, text: 'REV_WITH_DISCUSS', ts: 8 }]);
  subs.get('agent:main:genteam:carbon')({ event: 'chat', payload: { runId: reviewSend.runId, state: 'final', message: { content: [{ type: 'text', text: 'REV_WITH_DISCUSS' }] } } });
  await tick(70);

  const sumSend = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-summary');
  assert.ok(sumSend);
  assert.match(sumSend.message, /REV_WITH_DISCUSS/);
  assert.match(sumSend.message, /成员互聊讨论纪要/);
  rowsByKey.set('agent:main:genteam:astra', [{ role: 'user', text: 'sum', ts: 9 }, { role: 'assistant', intermediate: false, text: 'FINAL_WITH_DISCUSS', ts: 10 }]);
  subs.get('agent:main:genteam:astra')({ event: 'chat', payload: { runId: sumSend.runId, state: 'final', message: { content: [{ type: 'text', text: 'FINAL_WITH_DISCUSS' }] } } });
  await tick(60);

  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'done');
  assert.equal(r.targets.find(t => t.stage === 'summary').text, 'FINAL_WITH_DISCUSS');
});

test('@all chat mode routes round 2 only to @-mentioned agents and stops early when no mentions remain', async () => {
  const { chat, subs, sent, rowsByKey } = mk({ members: threeMembers() });
  const round = await chat.send({ message: '@所有智能体 来聊聊产品定位', allMode: 'chat', discussRounds: 3, discussRouting: 'mentioned' });
  assert.equal(round.pipeline.mode, 'chat');
  assert.equal(round.pipeline.discussRounds, 3);

  for (const t of round.targets) {
    rowsByKey.set(t.sessionKey, [{ role: 'user', text: 'open', ts: 1 }, { role: 'assistant', intermediate: false, text: t.memberId + '_OPEN', ts: 2 }]);
    const call = sent.find(x => x.idempotencyKey === 'gtmsg-' + round.id + '-' + t.memberId);
    assert.match(call.message, /圆桌互聊开场/);
    subs.get(t.sessionKey)({ event: 'chat', payload: { runId: call.runId, state: 'final', message: { content: [{ type: 'text', text: t.memberId + '_OPEN' }] } } });
    await tick(60);
  }

  // Wave 1: only Astra is @-mentioned by Spark.
  const w1Texts = {
    spark: '@Astra 你的定位够不够窄？',
    carbon: '我觉得方向挺清楚。',
    astra: '我先看看大家怎么说。',
  };
  let st = await chat.getState(); let r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'discuss');
  for (const t of r.targets.filter(x => x.stage === 'discuss' && x.discussRound === 1)) {
    const call = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-d1-' + t.memberId);
    rowsByKey.set(t.sessionKey, [{ role: 'user', text: 'd1', ts: 3 }, { role: 'assistant', intermediate: false, text: w1Texts[t.memberId], ts: 4 }]);
    subs.get(t.sessionKey)({ event: 'chat', payload: { runId: call.runId, state: 'final', message: { content: [{ type: 'text', text: w1Texts[t.memberId] }] } } });
    await tick(60);
  }

  // Wave 2: ONLY Astra should be woken, with replyTo=['spark'].
  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'discuss');
  assert.equal(r.pipeline.discussWave, 2);
  const w2Targets = r.targets.filter(x => x.stage === 'discuss' && x.discussRound === 2);
  assert.deepEqual(w2Targets.map(x => x.memberId), ['astra']);
  assert.deepEqual(w2Targets[0].replyTo, ['spark']);
  const astraW2Call = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-d2-astra');
  assert.match(astraW2Call.message, /刚刚 @ 了你的成员消息/);
  assert.match(astraW2Call.message, /你的定位够不够窄/);

  // Astra replies with NO @-mentions -> early convergence to 'done' (skips wave 3 and skips review/summary!).
  rowsByKey.set('agent:main:genteam:astra', [{ role: 'user', text: 'd2', ts: 5 }, { role: 'assistant', intermediate: false, text: '同意先聚焦单一垂直场景。', ts: 6 }]);
  subs.get('agent:main:genteam:astra')({ event: 'chat', payload: { runId: astraW2Call.runId, state: 'final', message: { content: [{ type: 'text', text: '同意先聚焦单一垂直场景。' }] } } });
  await tick(60);

  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'done');
  assert.equal(r.pipeline.discussEndedReason, 'no_mentions');
  assert.equal(r.targets.some(t => t.stage === 'review'), false);
  assert.equal(r.targets.some(t => t.stage === 'summary'), false);

  // Manual continuation: continueDiscussion adds Wave 3 with user steering prompt!
  await chat.continueDiscussion({ roundId: round.id, prompt: '请补充定价建议', scope: 'all' });
  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'discuss');
  assert.equal(r.pipeline.discussWave, 3);
  const w3Targets = r.targets.filter(x => x.stage === 'discuss' && x.discussRound === 3);
  assert.equal(w3Targets.length, 3);
  const sparkW3Call = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-d3-spark');
  assert.match(sparkW3Call.message, /请补充定价建议/);
  for (const t of w3Targets) {
    const call = sent.find(x => x.idempotencyKey === 'gtpipe-' + round.id + '-d3-' + t.memberId);
    rowsByKey.set(t.sessionKey, [{ role: 'user', text: 'd3', ts: 7 }, { role: 'assistant', intermediate: false, text: 'PRICING_' + t.memberId, ts: 8 }]);
    subs.get(t.sessionKey)({ event: 'chat', payload: { runId: call.runId, state: 'final', message: { content: [{ type: 'text', text: 'PRICING_' + t.memberId }] } } });
    await tick(60);
  }
  st = await chat.getState(); r = st.rounds.at(-1);
  assert.equal(r.pipeline.stage, 'done');
});

test('uploadedFiles accepts staged .zip in GenTeam, rejects escapes, and skips image attachment payload', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-zip-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-out-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  const uploadDir = path.join(dir, 'uploads');
  const staged = path.join(uploadDir, 'staged');
  fs.mkdirSync(staged, { recursive: true });
  const zipPath = path.join(staged, 'bundle.zip');
  fs.writeFileSync(zipPath, Buffer.from('PK\x03\x04abc123'));
  const badPath = path.join(outside, 'secret.txt');
  fs.writeFileSync(badPath, 'no');

  const sent = [];
  const team = {
    teamState: () => ({ members: [{ id: 'helium', name: 'Helium', emoji: '⚛️', model: 'google-vertex/gemini-helium', role: 'Lead', enabled: true, instructions: '' }] }),
    redact: s => ({ text: s, redacted: false }),
  };
  const newBackend = {
    call: async (method, params) => {
      if (method === 'sessions.describe') return { session: { sessionId: 's1', hasActiveRun: false } };
      if (method === 'chat.send') { sent.push(params); return { runId: 'r-zip-1' }; }
      return {};
    },
    subscribe: async () => () => {},
    transcript: async () => [],
  };
  const chat = createTeamChat({ dataDir: dir, newBackend, team, uploadDir });
  const round = await chat.send({
    message: '@Helium analyze this zip',
    uploadedFiles: [{ path: zipPath, name: 'bundle.zip', mime: 'application/x-zip-compressed', size: 1 }],
  });
  assert.equal(round.attachments.length, 1);
  assert.equal(round.attachments[0].size, 10);
  assert.equal(round.attachments[0].path, zipPath);
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /\[Attached files\]/);
  assert.ok(sent[0].message.includes(zipPath));
  assert.equal(sent[0].attachments, undefined);
  await assert.rejects(() => chat.send({ message: '@Helium x', uploadedFiles: [{ path: badPath, name: 'secret.txt' }] }), /附件引用无效/);
});

test('queued GenTeam rounds with empty final event text still backfill exact reply by runId', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-qback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const subs = new Map();
  const rows = [];
  let seq = 0;
  const team = {
    teamState: () => ({ members: [{ id: 'helium', name: 'Helium', emoji: '⚛️', model: 'google-vertex/gemini-helium', role: 'Lead', enabled: true, instructions: '' }] }),
    redact: s => ({ text: s, redacted: false }),
  };
  const newBackend = {
    call: async (method, params) => {
      if (method === 'sessions.describe') return { session: { sessionId: 's1', hasActiveRun: seq > 0 } };
      if (method === 'chat.send') {
        const rid = params.idempotencyKey;
        seq++;
        rows.push({ role: 'user', inputRun: rid, text: params.message, ts: seq });
        return { runId: rid };
      }
      return {};
    },
    subscribe: async (key, fn) => { subs.set(key, fn); return () => subs.delete(key); },
    history: async () => ({ rows: rows.slice() }),
  };
  const chat = createTeamChat({ dataDir: dir, newBackend, team, uploadDir: path.join(dir, 'up') });
  const r1 = await chat.send({ message: '@Helium first' });
  const r2 = await chat.send({ message: '@Helium second' });
  const rid1 = r1.targets[0].runId, rid2 = r2.targets[0].runId;
  rows.push({ role: 'assistant', runId: rid1, intermediate: false, text: 'REPLY_FIRST', ts: 10 });
  rows.push({ role: 'assistant', runId: rid2, intermediate: false, text: 'REPLY_SECOND', ts: 20 });
  // Emit empty final events just like OpenClaw does when content is omitted in the event payload.
  subs.get('agent:main:genteam:helium')({ event: 'chat', payload: { runId: rid1, state: 'final', message: { content: [] } } });
  await new Promise(r => setTimeout(r, 40));
  subs.get('agent:main:genteam:helium')({ event: 'chat', payload: { runId: rid2, state: 'final', message: { content: [] } } });
  await new Promise(r => setTimeout(r, 40));
  const st = await chat.getState();
  const got1 = st.rounds.find(x => x.id === r1.id).targets[0];
  const got2 = st.rounds.find(x => x.id === r2.id).targets[0];
  assert.equal(got1.text, 'REPLY_FIRST');
  assert.equal(got2.text, 'REPLY_SECOND');
});

test('getState reconciles running target after restart when gateway run already completed', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-reconcile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runId = 'gtmsg-r-restart-1-helium';
  fs.writeFileSync(path.join(dir, 'genteam-chat.json'), JSON.stringify({
    rounds: [{
      id: 'r-restart-1',
      at: Date.now() - 60000,
      user: '@Helium build dashboard',
      attachments: [],
      targets: [{
        memberId: 'helium', memberName: 'Helium', emoji: '⚛️', model: 'google-vertex/gemini-helium',
        sessionKey: 'agent:main:genteam:helium', runId, runIds: [runId],
        status: 'running', text: '', steps: [], error: '', at: Date.now() - 60000, updatedAt: Date.now() - 60000
      }]
    }]
  }));
  const team = {
    teamState: () => ({ members: [{ id: 'helium', name: 'Helium', emoji: '⚛️', model: 'google-vertex/gemini-helium', role: 'Lead', enabled: true, instructions: '' }] }),
    redact: s => ({ text: s, redacted: false }),
  };
  let subscribed = false;
  const newBackend = {
    call: async (method) => method === 'sessions.describe' ? { session: { sessionId: 's1', hasActiveRun: false } } : {},
    subscribe: async () => { subscribed = true; return () => {}; },
    history: async () => ({ rows: [
      { role: 'user', inputRun: runId, text: 'build dashboard', ts: 1 },
      { role: 'assistant', runId, intermediate: false, text: 'DASHBOARD_READY', ts: 2 }
    ] }),
  };
  const chat = createTeamChat({ dataDir: dir, newBackend, team, uploadDir: path.join(dir, 'up') });
  const st = await chat.getState();
  const target = st.rounds[0].targets[0];
  assert.equal(subscribed, true);
  assert.equal(target.status, 'done');
  assert.equal(target.text, 'DASHBOARD_READY');
});

test('abort stops single running member and cancels @all pipeline without advancing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-abort-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const subs = new Map();
  const aborted = [];
  const sent = [];
  const members = [
    { id: 'helium', name: 'Helium', emoji: '⚛️', model: 'google-vertex/gemini-helium', role: 'Lead', enabled: true, instructions: '' },
    { id: 'carbon', name: 'Carbon', emoji: '💎', model: 'google-vertex/gemini-carbon', role: 'Reviewer', enabled: true, instructions: '' },
  ];
  const team = { teamState: () => ({ members }), redact: s => ({ text: s, redacted: false }) };
  const newBackend = {
    call: async (method, params) => {
      if (method === 'sessions.describe') return { session: { sessionId: 'sid-' + params.key.split(':').pop(), hasActiveRun: true } };
      if (method === 'chat.send') { sent.push(params); return { runId: params.idempotencyKey }; }
      return {};
    },
    abort: async (key, runId, sessionId) => { aborted.push({ key, runId, sessionId }); return { aborted: true }; },
    subscribe: async (key, fn) => { subs.set(key, fn); return () => subs.delete(key); },
    history: async () => ({ rows: [] }),
  };
  const chat = createTeamChat({ dataDir: dir, newBackend, team, uploadDir: path.join(dir, 'up') });

  // 1) Single-member stop
  const r1 = await chat.send({ message: '@Helium think hard' });
  const t1 = r1.targets[0];
  const res1 = await chat.abort({ roundId: r1.id, memberId: 'helium', runId: t1.runId });
  assert.equal(res1.aborted, 1);
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0].runId, t1.runId);
  assert.equal(aborted[0].sessionId, 'sid-helium');
  // Late error event for cancelled run must stay cancelled without error text.
  subs.get('agent:main:genteam:helium')({ event: 'chat', payload: { runId: t1.runId, state: 'error', errorMessage: 'aborted' } });
  await new Promise(r => setTimeout(r, 30));
  const st1 = await chat.getState();
  const got1 = st1.rounds.find(x => x.id === r1.id).targets[0];
  assert.equal(got1.status, 'cancelled');
  assert.equal(got1.error, '');

  // 2) Whole-round @all stop cancels pipeline and never dispatches review/summary
  const sentBeforeAll = sent.length;
  const r2 = await chat.send({ message: '@所有智能体 compare options', allMode: 'review', discussRounds: 0 });
  assert.equal(sent.length - sentBeforeAll, 2);
  const res2 = await chat.abort({ roundId: r2.id, cancelPipeline: true });
  assert.equal(res2.aborted, 2);
  const st2 = await chat.getState();
  const got2 = st2.rounds.find(x => x.id === r2.id);
  assert.equal(got2.pipeline.stage, 'cancelled');
  assert.ok(got2.targets.every(x => x.status === 'cancelled'));
  assert.equal(sent.length - sentBeforeAll, 2);
});
