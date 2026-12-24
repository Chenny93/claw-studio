const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const createStarDive = require('./stardive');

test('status-first never screenshots and foreground mode is locked by default', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sd = createStarDive({ dataDir: dir, newBackend: null });
  const st = await sd.status();
  assert.equal(st.settings.mode, 'dry-run');
  assert.equal(st.settings.foregroundConsent, false);
  assert.equal(st.hasSnapshot, false);
  await assert.rejects(() => sd.updateSettings({ mode: 'foreground' }), /前台模式默认锁定/);
  const st2 = await sd.updateSettings({ foregroundConsent: true, mode: 'foreground' });
  assert.equal(st2.settings.mode, 'foreground');
  const st3 = await sd.updateSettings({ foregroundConsent: false });
  assert.equal(st3.settings.mode, 'dry-run');
});

test('mode safety gates block mutating/coordinate ops outside permitted modes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sd = createStarDive({ dataDir: dir, newBackend: null });
  assert.throws(() => sd._validateStepsForMode('guide', [{ op: 'click', label: 'OK' }]), /禁止执行/);
  assert.throws(() => sd._validateStepsForMode('dry-run', [{ op: 'fill', label: 'Q', value: 'x' }]), /禁止执行/);
  assert.throws(() => sd._validateStepsForMode('background', [{ op: 'clickAt', x: 10, y: 20 }]), /拒绝前台\/坐标操作/);
  assert.throws(() => sd._validateStepsForMode('background', [{ op: 'click', label: 'OK', desktop: true }]), /拒绝全屏\/桌面级操作/);
  assert.doesNotThrow(() => sd._validateStepsForMode('background', [{ op: 'fill', label: '搜索', value: '杭州' }, { op: 'click', label: '搜索' }]));
  assert.doesNotThrow(() => sd._validateStepsForMode('foreground', [{ op: 'clickAt', x: 10, y: 20 }, { op: 'key', key: 'Enter' }]));
});

test('redaction strips typed text and values before saving history', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-red-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sd = createStarDive({ dataDir: dir, newBackend: null });
  const f = sd._redactStep({ op: 'fill', label: 'Password', value: 'super-secret-123' });
  assert.equal(f.value, undefined);
  assert.match(f.valuePreview, /已隐藏输入/);
  const ty = sd._redactStep({ op: 'type', text: 'sk-1234567890' });
  assert.equal(ty.text, undefined);
  assert.match(ty.textPreview, /已隐藏输入/);
});

test('offline FixtureApp flow supports guide, background approval, execution, stop, and history', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-fx-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sd = createStarDive({ dataDir: dir, newBackend: null });
  await sd.updateSettings({ useMock: true, model: 'local-fixture', mode: 'guide' });

  // Guide: never produces mutating steps, produces bounding box annotations
  const g = await sd.plan({ instruction: '搜索框在哪儿，不要点击', useLocalFixturePlanner: true });
  assert.equal(g.awaitingApproval, false);
  assert.equal(g.entry.status, 'guided');
  assert.equal(g.entry.steps.length, 0);
  assert.ok(g.entry.annotations.length >= 1);

  // Background: executes directly without blocking approval card
  await sd.updateSettings({ mode: 'background' });
  const p = await sd.plan({ instruction: '筛选杭州并打开第二张', useLocalFixturePlanner: true });
  assert.equal(p.awaitingApproval, false);
  assert.equal(p.entry.status, 'done');
  assert.equal(p.entry.receipts.length, 2);
  assert.match(p.entry.receipts[1].detail, /西湖日落/);

  // Second action also executes directly; stop when idle returns stopped=false
  const p2 = await sd.plan({ instruction: '打开我的收藏', useLocalFixturePlanner: true });
  assert.equal(p2.awaitingApproval, false);
  assert.equal(p2.entry.status, 'done');
  const stopRes = await sd.stop();
  assert.equal(stopRes.stopped, false);
  const hist = sd.getHistory({ q: '收藏' });
  assert.equal(hist.items[0].status, 'done');
});

test('connects to live cua-flow HTTP mock for Windows windows/observe/screenshot', async (t) => {
  const calls = [];
  const srv = http.createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, platform: 'win32' }));
    }
    if (req.method !== 'POST' || req.url !== '/command') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'not-found' }));
    }
    const ch = [];
    req.on('data', d => ch.push(d));
    req.on('end', () => {
      const b = JSON.parse(Buffer.concat(ch).toString('utf8'));
      calls.push(b);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (b.op === 'windows') return res.end(JSON.stringify({ ok: true, windows: [{ pid: 100, window_id: 200, app_name: 'Notepad', title: 'notes.txt' }] }));
      if (b.op === 'observe') return res.end(JSON.stringify({ ok: true, snapshotId: 's1', count: 1, elements: [{ role: 'textfield', label: 'Editor', value: '', actions: ['set_value'], frame: { x: 10, y: 20, width: 300, height: 200 } }] }));
      if (b.op === 'screenshot') return res.end(JSON.stringify({ ok: true, mimeType: 'image/png', imageBase64: 'iVBORw0KGgo=' }));
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-cua-'));
  t.after(async () => { await new Promise(ok => srv.close(ok)); fs.rmSync(dir, { recursive: true, force: true }); });
  const sd = createStarDive({ dataDir: dir, newBackend: null });
  const port = srv.address().port;
  const st = await sd.updateSettings({ cuaUrl: 'http://127.0.0.1:' + port, useMock: false });
  assert.equal(st.cua.online, true);
  assert.equal(st.cua.platform, 'win32');
  const wins = await sd.listWindows();
  assert.equal(wins.windows.length, 1);
  await sd.updateSettings({ target: wins.windows[0] });
  const obs = await sd.observe({ includeScreenshot: true });
  assert.equal(obs.isMock, false);
  assert.equal(obs.count, 1);
  assert.ok(obs.imageDataUrl.startsWith('data:image/png;base64,'));
  assert.ok(calls.some(c => c.op === 'screenshot' && c.pid === 100 && c.window_id === 200));
});

test('stardive-pcm-worklet downsamples 48kHz float audio to 16kHz PCM16LE', () => {
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, 'stardive-pcm-worklet.js'), 'utf8');
  let Ctor = null;
  class AudioWorkletProcessor { constructor() { this.port = { onmessage: null, postMessage: (buf) => posted.push(new Int16Array(buf)) }; } }
  const posted = [];
  vm.runInNewContext(src, { AudioWorkletProcessor, sampleRate: 48000, registerProcessor: (name, cls) => { assert.equal(name, 'stardive-pcm-processor'); Ctor = cls; } });
  const proc = new Ctor();
  // Feed 6144 samples @ 48kHz -> 2048 samples @ 16kHz -> emits 1 chunk
  const input = new Float32Array(6144).fill(0.5);
  proc.process([[input]]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].length, 2048);
  assert.ok(posted[0][0] > 16000 && posted[0][0] < 16500);
});

test('foreground window-scoped clickAt activates window first and retries once on foreground_unavailable', async (t) => {
  const ops = [];
  let clickCount = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, platform: 'win32' })); }
    const ch = [];
    req.on('data', d => ch.push(d));
    req.on('end', () => {
      const b = JSON.parse(Buffer.concat(ch).toString('utf8'));
      ops.push(b.op);
      res.writeHead(b.op === 'clickAt' && clickCount === 0 ? 422 : 200, { 'Content-Type': 'application/json' });
      if (b.op === 'windows') return res.end(JSON.stringify({ ok: true, windows: [{ pid: 10, window_id: 20, app_name: 'chrome.exe', title: 'Chrome' }] }));
      if (b.op === 'observe') return res.end(JSON.stringify({ ok: true, snapshotId: 's1', count: 0, elements: [] }));
      if (b.op === 'screenshot') return res.end(JSON.stringify({ ok: true, mimeType: 'image/png', imageBase64: 'iVBORw0KGgo=' }));
      if (b.op === 'clickAt') {
        clickCount++;
        if (clickCount === 1) return res.end(JSON.stringify({ ok: false, error: 'CUA_DRIVER_ERROR: click_at: foreground_unavailable' }));
        return res.end(JSON.stringify({ ok: true }));
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-fg-'));
  t.after(async () => { await new Promise(ok => srv.close(ok)); fs.rmSync(dir, { recursive: true, force: true }); });
  let lastRunId = '';
  let listener = null;
  const fakeBackend = {
    call: async (method, params) => {
      if (method === 'models.list') return { models: [{ provider: 'google-vertex', id: 'gemini-helium', available: true }] };
      if (method === 'sessions.describe') return { session: { sessionId: 'sd-s1' } };
      if (method === 'chat.send') {
        lastRunId = params.idempotencyKey;
        setTimeout(() => listener && listener({ event: 'chat', payload: { runId: lastRunId, state: 'final', message: { content: [{ type: 'text', text: JSON.stringify({ explanation: 'click', annotations: [], steps: [{ op: 'clickAt', x: 100, y: 120, pid: 10, window_id: 20 }] }) }] } } }), 10);
        return { runId: lastRunId };
      }
      return {};
    },
    subscribe: async (_k, fn) => { listener = fn; return () => { listener = null; }; },
  };
  const sd = createStarDive({ dataDir: dir, newBackend: fakeBackend });
  const port = srv.address().port;
  await sd.updateSettings({ cuaUrl: 'http://127.0.0.1:' + port, shareScope: 'window', target: { pid: 10, window_id: 20, title: 'Chrome', app_name: 'chrome.exe' }, foregroundConsent: true, mode: 'foreground', model: 'auto' });
  const p = await sd.plan({ instruction: 'click button' });
  assert.equal(p.entry.model, 'google-vertex/gemini-helium');
  assert.equal(p.entry.status, 'done');
  assert.deepEqual(ops.filter(o => o === 'activate' || o === 'clickAt'), ['activate', 'clickAt', 'activate', 'clickAt']);
});

test('pickObserveWindow skips overlays/minimized and prefers topmost z_index popup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-pick-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sd = createStarDive({ dataDir: dir, newBackend: null });
  const wins = [
    { pid: 1, window_id: 1, app_name: 'DDPM.Subagent.User.exe', title: 'EAWorkWindow', z_index: 99, minimized: false },
    { pid: 2, window_id: 2, app_name: 'msedge.exe', title: 'Edge 主窗口', z_index: 20, minimized: false },
    { pid: 2, window_id: 3, app_name: 'msedge.exe', title: '使用推荐的浏览器设置', z_index: 25, minimized: false },
    { pid: 3, window_id: 4, app_name: 'notepad.exe', title: 'Minimized', z_index: 50, minimized: true },
  ];
  const picked = sd._pickObserveWindow(wins, null);
  assert.equal(picked.window_id, 3);
});

test('selectPlannerElements preserves dialog action buttons past index 120', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-els-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sd = createStarDive({ dataDir: dir, newBackend: null });
  const els = [];
  for (let i = 0; i < 150; i++) els.push({ role: 'Text', label: 'item-' + i });
  els.push({ role: 'Button', label: '稍后设置', frame: { x: 1400, y: 600, width: 80, height: 32 } });
  els.push({ role: 'Button', label: '关闭', frame: { x: 1470, y: 120, width: 32, height: 32 } });
  const out = sd._selectPlannerElements(els, 120);
  assert.equal(out.length, 120);
  assert.ok(out.some(e => e.label === '稍后设置'), 'must keep 稍后设置');
  assert.ok(out.some(e => e.label === '关闭'), 'must keep 关闭');
});
