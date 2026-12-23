const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { splitAttached, findImagePaths, resolveUploadedRef, fileSizeOrNull, streamUpload, ABS_PATH_RE } = require('./attach');
const http = require('node:http');
const platform = require('./platform');

test('splitAttached accepts POSIX and Windows absolute paths, drops notes', () => {
  const win = splitAttached('hello\n\n[Attached files]\nD:\\work\\a.png\n/tmp/b.txt\nnot a path\n');
  assert.equal(win.text, 'hello');
  assert.deepEqual(win.files, ['D:\\work\\a.png', '/tmp/b.txt']);
  const none = splitAttached('plain message');
  assert.deepEqual(none.files, []);
  assert.ok(ABS_PATH_RE.test('/opt/claw-runtime/state/x.json'));
  assert.ok(ABS_PATH_RE.test('C:\\Users\\x'));
  assert.ok(!ABS_PATH_RE.test('relative/path'));
});

test('findImagePaths resolves existing Linux/Windows style image paths', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-attach-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const img = path.join(dir, 'shot.png');
  fs.writeFileSync(img, 'x');
  const text = 'see MEDIA:' + img + ' and missing /no/such/file.png plus http://x/y.png';
  const hits = findImagePaths(text);
  assert.deepEqual(hits, [img]);
  assert.equal(platform.baseName('/tmp/a/b.png'), 'b.png');
  assert.equal(platform.baseName('D:\\tmp\\b.png'), 'b.png');
});

test('platform path helpers honor env overrides and path delimiter', () => {
  const oldRt = process.env.CS_RUNTIME, oldData = process.env.CLAW_STUDIO_DATA_DIR;
  try {
    process.env.CS_RUNTIME = path.join(os.tmpdir(), 'rt-x');
    assert.equal(platform.runtimeDir(), process.env.CS_RUNTIME);
    process.env.CLAW_STUDIO_DATA_DIR = path.join(os.tmpdir(), 'data-x');
    assert.equal(platform.defaultDataDir(), process.env.CLAW_STUDIO_DATA_DIR);
    const env = { PATH: '/usr/bin' + path.delimiter + '/bin' };
    platform.addToPath(['/definitely/not/here'], env);
    assert.equal(env.PATH.split(path.delimiter).length, 2);
  } finally {
    if (oldRt === undefined) delete process.env.CS_RUNTIME; else process.env.CS_RUNTIME = oldRt;
    if (oldData === undefined) delete process.env.CLAW_STUDIO_DATA_DIR; else process.env.CLAW_STUDIO_DATA_DIR = oldData;
  }
});

test('resolveUploadedRef allows files inside root, rejects escapes and computes real size', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-up-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-up-out-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  const staged = path.join(root, 'staged');
  fs.mkdirSync(staged, { recursive: true });
  const zip = path.join(staged, 'sample.zip');
  fs.writeFileSync(zip, Buffer.from('PK\x03\x04hello'));
  const outFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(outFile, 'nope');
  const link = path.join(staged, 'escape.txt');
  fs.symlinkSync(outFile, link);

  const ok = resolveUploadedRef({ path: zip, name: 'sample.zip', mime: 'application/zip', size: 999999 }, root);
  assert.equal(ok.size, 9);
  assert.equal(ok.path, path.resolve(zip));
  assert.equal(ok.mime, 'application/zip');
  assert.equal(fileSizeOrNull(zip), 9);
  assert.equal(fileSizeOrNull(path.join(staged, 'missing.zip')), null);
  assert.equal(resolveUploadedRef({ path: outFile, name: 'secret.txt' }, root), null);
  assert.equal(resolveUploadedRef({ path: link, name: 'escape.txt' }, root), null);
  assert.equal(resolveUploadedRef({ path: path.join(root, '..', path.basename(outside), 'secret.txt'), name: 'x' }, root), null);
});

test('streamUpload writes binary payloads and enforces maxBytes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-stream-'));
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (r, code, body) => { r.writeHead(code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(body)); };
    streamUpload(req, res, { rootDir: root, name: u.searchParams.get('name'), mime: u.searchParams.get('mime'), maxBytes: 100, send });
  });
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok));
  t.after(async () => { await new Promise(ok => srv.close(ok)); fs.rmSync(root, { recursive: true, force: true }); });
  const port = srv.address().port;
  const payload = Buffer.from('PK\x03\x04test-zip-bytes');
  const r1 = await fetch(`http://127.0.0.1:${port}/api/upload?name=a.zip&mime=application%2Fzip`, { method: 'POST', body: payload });
  const j1 = await r1.json();
  assert.equal(r1.status, 200);
  assert.equal(j1.ok, true);
  assert.equal(j1.size, payload.length);
  assert.deepEqual(fs.readFileSync(j1.path), payload);
  const r2 = await fetch(`http://127.0.0.1:${port}/api/upload?name=big.zip`, { method: 'POST', body: Buffer.alloc(150, 1) });
  assert.equal(r2.status, 413);
});
