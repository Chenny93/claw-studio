const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), { EventEmitter } = require('node:events');
const { createApp } = require('./server');
const scheduleStore = require('./schedule-store');
const configMod = require('./config');

function tmpHome(prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); return d; }
function fakeConfig(home) {
  return { DSH_HOME: home, SESSIONS_ROOT: path.join(home, 'sessions'), ATTACH_ROOT: path.join(home, 'att'), SKILL_DIRS: [], DSH_BIN: null, DSH_SOURCE: null,
    PROFILE: 'sdk', PROVIDER: 'deepseek-official', MODEL: 'deepseek-flash', WORKSPACE: home, PORT: 0, DATA_DIR: path.join(home, 'data'),
    build: () => fakeConfig(home), launchSpec: () => ({ command: 'x', args: [], env: {} }) };
}
function writeLog(home, id, events) {
  const dir = path.join(home, 'sessions', 'proj', id); fs.mkdirSync(dir, { recursive: true });
  const lines = [JSON.stringify({ type: 'session', version: 1, id, createdAt: 1 })].concat(events.map((e, i) => JSON.stringify(Object.assign({ seq: i + 1, time: 1000 + i }, e))));
  fs.writeFileSync(path.join(dir, 'session.jsonl'), lines.join('\n') + '\n');
}
function fakeRuntimeClass(counter) {
  return class FakeRuntime extends EventEmitter {
    constructor(o) { super(); this.o = o; this.state = 'stopped'; this.opened = new Set(); this.status = new Map(); this.serverInfo = { name: 'fake', version: '0' }; this.ready = null; counter.spawned++; }
    start() { this.state = 'ready'; this.ready = Promise.resolve({ serverInfo: this.serverInfo }); return this.ready; }
    async prompt(id) { await this.start(); this.opened.add(id); return { kind: 'prompt', messageId: 'm-' + id }; }
    isRunning(id) { return this.status.get(id) === 'running'; }
    async stop() { this.state = 'stopped'; this.ready = null; this.emit('stopped'); }
  };
}

test('DSH final answer reconciles from durable session log on idle', async () => {
  const home = tmpHome('dsh-final-'); const C = fakeConfig(home);
  writeLog(home, 'a', [
    { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'durable answer' }] } } },
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ]);
  const counter = { spawned: 0 }; const app = createApp({ config: C, runtimeFactory: o => new (fakeRuntimeClass(counter))(o), idleMs: 60000 });
  const I = app.internals; const chats = []; const off = I.subscribe(o => { if (o.event === 'chat') chats.push(o.payload); });
  const e = I.runtimeFor('a');
  I.runs.set('a', { runId: 'r1', startedAt: Date.now(), text: 'partial' });
  e.rt.emit('notification', 'session.status', { sessionId: 'a', status: 'running' });
  e.rt.emit('notification', 'session.status', { sessionId: 'a', status: 'idle' });
  const finals = chats.filter(c => c.state === 'final');
  assert.equal(finals.length, 1); assert.equal(finals[0].message.content[0].text, 'durable answer');
  e.rt.emit('notification', 'session.status', { sessionId: 'a', status: 'idle' });
  assert.equal(chats.filter(c => c.state === 'final').length, 1, 'no duplicate final');
  off(); await app.shutdown();
});

test('DSH command completion uses session.query.completed finalResponse', async () => {
  const home = tmpHome('dsh-query-'); const app = createApp({ config: fakeConfig(home), runtimeFactory: o => new (fakeRuntimeClass({ spawned: 0 }))(o), idleMs: 60000 });
  const I = app.internals; const chats = []; const off = I.subscribe(o => { if (o.event === 'chat') chats.push(o.payload); });
  const e = I.runtimeFor('b'); I.runs.set('b', { runId: 'r2', startedAt: Date.now(), text: '' });
  e.rt.emit('notification', 'session.query.completed', { sessionId: 'b', commandId: 'c1', finishReason: 'completed', finalResponse: 'command done' });
  const finals = chats.filter(c => c.state === 'final');
  assert.equal(finals.length, 1); assert.equal(finals[0].message.content[0].text, 'command done');
  off(); await app.shutdown();
});

test('DSH warm runtime reuse and abort isolation', async () => {
  const home = tmpHome('dsh-pool-'); const counter = { spawned: 0 };
  const app = createApp({ config: fakeConfig(home), runtimeFactory: o => new (fakeRuntimeClass(counter))(o), idleMs: 60000 });
  const I = app.internals;
  const a = I.runtimeFor('a'), b = I.runtimeFor('b');
  assert.equal(a.rt, b.rt, 'idle runtimes reused across sessions'); assert.equal(counter.spawned, 1);
  a.shared.busy = 'a'; const c = I.runtimeFor('c');
  assert.notEqual(c.rt, a.rt, 'busy runtime never shared'); assert.equal(counter.spawned, 2);
  I.runs.set('c', { runId: 'rc', startedAt: Date.now(), text: 'hi' });
  c.rt.emit('notification', 'session.status', { sessionId: 'c', status: 'running' });
  c.rt.emit('notification', 'session.status', { sessionId: 'c', status: 'idle' });
  assert.equal(I.pool.has('c'), false); assert.equal(c.shared.busy, null);
  const d = I.runtimeFor('d'); assert.equal(d.rt, c.rt, 'warm runtime reused after idle');
  assert.equal(await I.abortSession('a'), true);
  assert.equal(a.rt.state, 'stopped'); assert.equal(I.runtimes.has(c.shared), true, 'abort only stops own runtime');
  await app.shutdown();
});

test('DSH schedule store is shown read-only with structured jobs', () => {
  const home = tmpHome('dsh-sched-'); fs.mkdirSync(path.join(home, 'storages'), { recursive: true });
  fs.writeFileSync(path.join(home, 'storages', 'schedule.json'), JSON.stringify({ unit: { name: 'schedule', version: 2 }, tables: { tasks: {
    'deploy-check': { record: { id: 'deploy-check', kind: 'cron', title: 'Deploy check', prompt: 'Check deploy', expression: '*/15 9-17 * * 1-5', timeZone: 'Asia/Shanghai', scheduledAt: '2099-01-01T01:00:00.000Z' },
      target: { kind: 'new_once' }, status: 'active', lastDelivery: { scheduledAt: '2026-10-21T01:00:00.000Z', deliveredAt: '2026-10-21T01:00:02.000Z', messageId: 'm1', targetSessionId: 'sess-1' },
      deliveryHistory: { records: [], earlierRecordsUnavailable: false, earlierRecordsPruned: false } },
    'paused-one': { record: { id: 'paused-one', kind: 'every', title: 'Paused', prompt: 'Ping', everySeconds: 300, scheduledAt: '2099-01-01T01:00:00.000Z' }, target: { kind: 'new' }, status: 'paused' },
  } } }));
  const r = scheduleStore.cronJobs(home);
  assert.equal(r.readOnly, true); assert.equal(r.unsupported, false); assert.equal(r.jobs.length, 2);
  const j = r.jobs.find(x => x.id === 'deploy-check');
  assert.deepEqual(j.schedule, { kind: 'cron', expr: '*/15 9-17 * * 1-5', tz: 'Asia/Shanghai' });
  assert.equal(j.enabled, true); assert.equal(j.state.lastRunStatus, 'ok');
  assert.equal(r.jobs.find(x => x.id === 'paused-one').enabled, false);
  const runs = scheduleStore.cronRuns(home, 'deploy-check');
  assert.equal(runs.length, 1); assert.equal(runs[0].status, 'ok'); assert.match(runs[0].summary, /sess-1/);
});

test('DSH config collects model patch, built-in patches, and user patch dir in order', () => {
  const home = tmpHome('dsh-cfg-'); const cfg = configMod.build({ DSH_HOME: path.join(home, 'home'), CS_DATA_DIR: path.join(home, 'data') });
  fs.mkdirSync(path.join(cfg.DATA_DIR, 'dsh-patches'), { recursive: true });
  fs.writeFileSync(path.join(cfg.DATA_DIR, 'dsh-patches', '20-user.patch.yml'), '[]\n');
  const ps = configMod.collectPatches(cfg, {});
  assert.ok(ps.some(p => p.endsWith('deepseek-models.patch.yml')));
  assert.ok(ps.some(p => p.endsWith(path.join('patches', '00-claw-studio.patch.yml'))));
  assert.ok(ps.some(p => p.endsWith(path.join('dsh-patches', '20-user.patch.yml'))));
  const args = configMod.launchSpec(cfg, { DSH_BIN: '/fake/bin.js', DSH_HOME: cfg.DSH_HOME }).args;
  assert.equal(args.filter(a => a === '--patch').length, ps.length);
});
