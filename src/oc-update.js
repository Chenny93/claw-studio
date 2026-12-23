// Official OpenClaw (independent runtime) update: check npm registry, run the upgrade in a detached runner (auto-rollback on failure).
const fs = require('fs'), path = require('path'), https = require('https'), { spawn } = require('child_process');
const platform = require('./platform');
module.exports = function ocUpdate({ runtimeDir = platform.runtimeDir() } = {}) {
  const STATUS = path.join(runtimeDir, 'oc-update-status.json');
  const startedAt = Date.now();
  const readStatus = () => {
    const s = rd(STATUS);
    if (s && s.state === 'done' && s.needRelaunch && s.at && startedAt > s.at) {
      const next = Object.assign({}, s, { needRelaunch: false, relaunchedAt: startedAt });
      try { fs.writeFileSync(STATUS, JSON.stringify(next, null, 1)); } catch {}
      return next;
    }
    return s;
  };
  const rd = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const current = () => (rd(path.join(runtimeDir, 'openclaw', 'node_modules', 'openclaw', 'package.json')) || {}).version || null;
  const vnum = v => String(v || '0').split(/[.-]/).slice(0, 3).map(Number).reduce((a, x) => a * 10000 + (x || 0), 0);
  let cache = null;
  const getJson = url => new Promise((res, rej) => {
    const req = https.get(url, { timeout: 15000, headers: { accept: 'application/vnd.npm.install-v1+json' } }, r => {
      let b = ''; r.on('data', d => b += d); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    });
    req.on('error', rej); req.on('timeout', () => req.destroy(new Error('timeout')));
  });
  async function check(force) {
    if (!force && cache && Date.now() - cache.t < 3600e3) return Object.assign({}, cache.v, { current: current(), status: readStatus() });
    const cur = current(); let latest = null, error = null;
    try { const j = await getJson('https://registry.npmjs.org/openclaw'); latest = j['dist-tags'] && j['dist-tags'].latest; } catch (e) { error = e.message; }
    const v = { current: cur, latest, available: !!(cur && latest && vnum(latest) > vnum(cur)), error, checkedAt: Date.now() };
    cache = { t: Date.now(), v }; return Object.assign({}, v, { status: readStatus() });
  }
  function start(target) {
    const s = rd(STATUS);
    if (s && (s.state === 'running' || s.state === 'rolling-back') && Date.now() - (s.at || 0) < 30 * 60e3) throw new Error('升级已在进行中');
    const nodeCandidates = platform.isWin ? [path.join(runtimeDir, 'node', 'node.exe')] : [path.join(runtimeDir, 'node', 'bin', 'node'), path.join(runtimeDir, 'node', 'node')];
    const node = nodeCandidates.find(p => fs.existsSync(p)) || process.execPath;
    const env = Object.assign({}, process.env); delete env.ELECTRON_RUN_AS_NODE;
    // NOT detached on purpose: a detached process has no console, so every console tool it runs (npm, doctor, robocopy, taskkill)
    // would create its own window. Inheriting the server's hidden console keeps all of them invisible. unref() lets the runner
    // outlive the server (Windows does not kill children when the parent exits).
    const p = spawn(fs.existsSync(node) ? node : process.execPath, [path.join(__dirname, 'oc-update-run.js'), runtimeDir, target || 'latest'],
      { detached: false, stdio: 'ignore', windowsHide: true, env });
    p.unref(); cache = null; return { started: true, pid: p.pid };
  }
  return { check, start, status: readStatus };
};
