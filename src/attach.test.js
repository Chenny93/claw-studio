const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { splitAttached, findImagePaths, ABS_PATH_RE } = require('./attach');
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
