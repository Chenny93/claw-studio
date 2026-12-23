// DeepSeek Harness 后端适配层（内嵌挂载 dsh/ 子模块，不依赖 Genspark Claw）
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const platform = require('./platform');

module.exports = function createDshBackend({ runtimeDir = platform.runtimeDir() } = {}) {
  const envCache = new Map();
  function userEnv(name) {
    if (process.env[name]) return process.env[name];
    const c = envCache.get(name);
    if (c && Date.now() - c.at < 30000) return c.val;
    let val = '';
    if (process.platform === 'win32') {
      try {
        const out = cp.execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'),
          ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
        const m = out.match(/REG_(?:EXPAND_)?SZ\s+(.+)/);
        if (m) val = m[1].trim();
      } catch {}
    }
    envCache.set(name, { at: Date.now(), val });
    return val;
  }

  function validSource(dir) {
    return Boolean(dir && fs.existsSync(path.join(dir, 'apps', 'cli', 'src', 'bin.ts'))
      && fs.existsSync(path.join(dir, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs')));
  }

  function packageVersionFor(file) {
    try {
      let dir = path.dirname(fs.realpathSync(file));
      for (let i = 0; i < 8; i++) {
        const pj = path.join(dir, 'package.json');
        if (fs.existsSync(pj)) {
          const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
          if (j && j.name === '@deepseek-ai/dsh' && j.version) return j.version;
        }
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
    } catch {}
    return null;
  }

  function findDshSource() {
    if (validSource(process.env.DSH_SOURCE)) return path.resolve(process.env.DSH_SOURCE);
    const rt = path.join(runtimeDir, 'dsh');
    if (validSource(rt)) return rt;
    try {
      const tmp = path.join(os.tmpdir(), 'xrepo', 'dsh');
      for (const n of fs.readdirSync(tmp)) {
        const p = path.join(tmp, n);
        if (validSource(p)) return p;
      }
    } catch {}
    return null;
  }

  function dshEnv() {
    const hasRt = fs.existsSync(runtimeDir);
    const home = process.env.DSH_HOME || (hasRt ? path.join(runtimeDir, 'dsh-home') : path.join(os.homedir(), '.dsh'));
    const dataDir = process.env.CS_DSH_DATA_DIR || (hasRt ? path.join(runtimeDir, 'state', 'claw-studio-dsh') : path.join(platform.defaultDataDir(), 'dsh'));
    const ws = process.env.CS_DSH_WORKSPACE || (fs.existsSync(path.join(runtimeDir, 'workspace')) ? path.join(runtimeDir, 'workspace') : path.join(home, 'workspace'));
    const src = findDshSource();
    const key = userEnv('DEEPSEEK_API_KEY');
    if (key && !process.env.DEEPSEEK_API_KEY) process.env.DEEPSEEK_API_KEY = key;
    const e = Object.assign({}, process.env, { DSH_HOME: home, CS_DATA_DIR: dataDir, CS_WORKSPACE: ws });
    platform.addToPath([path.join(runtimeDir, 'node'), path.join(runtimeDir, 'node', 'bin')], e);
    if (src) e.DSH_SOURCE = src;
    if (key) e.DEEPSEEK_API_KEY = key;
    return e;
  }

  function available() {
    if (process.env.DSH_BIN && fs.existsSync(process.env.DSH_BIN)) return true;
    if (findDshSource()) return true;
    const hasRt = fs.existsSync(path.join(runtimeDir, 'dsh-home'));
    return hasRt;
  }

  let app = null;
  function getApp() {
    if (app) return app;
    const dshCfg = require('./dsh/config');
    const { createApp } = require('./dsh/server');
    const base = dshCfg.build(dshEnv());
    const cfg = Object.assign({}, base, { build: dshCfg.build, launchSpec: c => dshCfg.launchSpec(c, dshEnv()) });
    app = createApp({ config: cfg });
    return app;
  }

  function status() {
    const src = findDshSource();
    const e = dshEnv();
    let pkgVer = null;
    if (src) { try { pkgVer = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version; } catch {} }
    if (!pkgVer && process.env.DSH_BIN) pkgVer = packageVersionFor(process.env.DSH_BIN);
    return {
      installed: available(),
      state: available() ? 'ready' : 'not-installed',
      hasKey: Boolean(e.DEEPSEEK_API_KEY),
      version: pkgVer,
      home: e.DSH_HOME,
      source: src,
      runtimes: app ? (app.internals.runtimes ? app.internals.runtimes.size : app.internals.pool.size) : 0,
    };
  }

  function hasRoute(method, pathname) {
    const k = (method === 'HEAD' ? 'GET' : method) + ' ' + pathname;
    if (k === 'GET /' || k === 'GET /api/ping') return false;
    return Boolean(getApp().routes && getApp().routes[k]);
  }

  async function handle(u, res, req) {
    const k = (req.method === 'HEAD' ? 'GET' : req.method) + ' ' + u.pathname;
    const fn = getApp().routes[k];
    if (!fn) throw Object.assign(new Error('not found'), { status: 404 });
    return fn(u, res, req);
  }

  async function shutdown() {
    if (!app) return;
    const a = app; app = null;
    await a.shutdown().catch(() => {});
  }

  return { available, status, hasRoute, handle, shutdown };
};
