const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createHash } = require('node:crypto');
const createBackend = require('./backend-new');

const chinese = n => '汉'.repeat(n - 4) + '全文完毕';
const digest = s => createHash('sha256').update(s).digest('hex');

// Use the real adapter, including its connector import and event normalization.
async function fixture(t) {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-history-'));
  t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(runtimeDir, 'connector'));
  const file = path.join(runtimeDir, 'connector', 'gw-new.mjs');
  fs.writeFileSync(file, `
    export const fixture = { calls: [], listeners: [], run: 0 };
    export function createNewGateway() {
      return {
        connect: async () => ({}),
        on: fn => { fixture.listeners.push(fn); return () => {}; },
        async call(method, p) {
          if (method === 'sessions.describe') return { sessionId: 'sid', key: p.key, hasActiveRun: false };
          if (method === 'chat.send') return { runId: 'run-' + (++fixture.run) };
          if (method !== 'chat.history') throw Error('unexpected ' + method);
          fixture.calls.push(p);
          const cap = p.maxChars ?? 8000;
          const raw = p.cursor === 'older' ? fixture.older : fixture.text;
          const text = raw.length > cap ? raw.slice(0, cap) + '...(truncated)...' : raw;
          return { sessionId: 'sid', olderCursor: p.cursor ? undefined : 'older', deltaCursor: 'next',
            kind: p.cursor === 'delta' ? 'delta' : 'snapshot',
            messages: [{ role: 'assistant', __openclaw: { id: 'msg', runId: 'run-' + fixture.run },
              content: [{ type: 'text', text }] }] };
        }
      };
    }`);
  const { fixture: gateway } = await import(pathToFileURL(file).href);
  return { backend: createBackend({ runtimeDir }), gateway, runtimeDir };
}

test('history preserves long Chinese replies across initial, older, delta and transcript reads', async t => {
  const { backend, gateway } = await fixture(t);
  const key = 'agent:main:chat-fixture';
  gateway.text = chinese(13786);
  gateway.older = chinese(76543);
  const page = await backend.history(key, undefined, [], true, true);
  assert.equal(page.rows[0].text.length, 13786);
  assert.equal(page.rows[0].text, gateway.text);
  assert.equal(gateway.calls[0].limit, 160);
  assert.equal(page.olderCursor, 'older');
  const older = await backend.history(key, page.olderCursor, ['pending']);
  assert.equal(older.rows[0].text.length, 76543);
  assert.equal(older.rows[0].text, gateway.older);
  assert.deepEqual(gateway.calls.at(-1).inputRunIds, ['pending']);
  assert.equal(gateway.calls.at(-1).cursor, 'older');
  const delta = await backend.history(key, 'delta');
  assert.equal(delta.changed, true);
  assert.equal(delta.deltaCursor, 'next');
  assert.deepEqual(delta.rows, []);
  assert.equal((await backend.transcript(key))[0].text, gateway.text);
  assert.equal(gateway.calls.at(-1).limit, 500);
  assert.ok(gateway.calls.every(p => p.maxChars === 200000));
  for (const [maxChars, expected] of [[1, 8000], [64000.8, 64000], [999999, 500000], ['bad', 200000]]) {
    await backend.history(key, undefined, [], false, false, { limit: 6, maxChars });
    assert.equal(gateway.calls.at(-1).maxChars, expected);
    assert.equal(gateway.calls.at(-1).limit, 6);
  }
});

test('GenTeam stores complete final text and digest, not the clipped projection or preview', async t => {
  const { backend, gateway, runtimeDir } = await fixture(t);
  const root = path.join(runtimeDir, 'outputs');
  const previous = { ...process.env };
  process.env.GENTEAM_OUTPUT_DIR = root;
  process.env.GENTEAM_ARTIFACT_THRESHOLD = '6000';
  let createTeamChat;
  try { createTeamChat = require('./genteam-chat'); }
  finally {
    for (const k of ['GENTEAM_OUTPUT_DIR', 'GENTEAM_ARTIFACT_THRESHOLD']) {
      if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k];
    }
  }
  const team = {
    teamState: () => ({ members: [{ id: 'writer', name: 'Writer', model: 'auto', enabled: true }] }),
    redact: text => ({ text, redacted: false }),
  };
  const chat = createTeamChat({ dataDir: runtimeDir, newBackend: backend, team });
  // A short event must yield to committed history. A complete event must survive
  // when the history projection itself hits the bounded per-block ceiling.
  for (const n of [13786, 76543, 200021]) {
    gateway.text = chinese(n);
    const round = await chat.send({ message: '@Writer 测试' });
    const target = round.targets[0];
    assert.equal(target.status, 'running', target.error);
    const live = n > 200000 ? gateway.text : '短事件';
    const event = { event: 'chat', payload: { sessionKey: target.sessionKey, runId: target.runId,
      state: 'final', message: { content: [{ type: 'text', text: live }] } } };
    for (const fn of gateway.listeners) fn(event);
    await new Promise(resolve => setImmediate(resolve));
    const saved = JSON.parse(fs.readFileSync(path.join(runtimeDir, 'genteam-chat.json'), 'utf8')).rounds.at(-1).targets[0];
    assert.equal(saved.status, 'done');
    assert.equal(saved.fullChars, n);
    assert.equal(saved.artifact.chars, n);
    assert.equal(saved.artifact.sha256, digest(gateway.text));
    assert.ok(saved.artifact.path.startsWith(root + path.sep));
    assert.ok(saved.text.length < n && saved.text.includes('仅预览'));
    const md = fs.readFileSync(saved.artifact.path, 'utf8');
    assert.ok(md.endsWith('\n---\n' + gateway.text + '\n'));
    assert.ok(!md.includes('...(truncated)...'));
  }
  assert.equal(gateway.calls.length, 3);
  assert.ok(gateway.calls.every(p => p.maxChars === 200000 && p.limit === 80));
});
