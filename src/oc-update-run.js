// Detached runner: npm install -> stop gateway -> back up state -> doctor --fix -> config validate -> start -> health check.
// Any failure rolls back (old package + old state) and restarts the old gateway.
// usage: node oc-update-run.js <runtimeDir> <version|latest>
const fs = require('fs'), path = require('path'), net = require('net'), { spawnSync, execSync } = require('child_process');
const R = process.argv[2] || 'D:\\claw-runtime', TARGET = process.argv[3] || 'latest';
const STATUS = path.join(R, 'oc-update-status.json'), LOG = path.join(R, 'oc-update.log');
const node = path.join(R, 'node', 'node.exe'), npm = path.join(R, 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js');
const OC = path.join(R, 'openclaw'), ocMjs = path.join(OC, 'node_modules', 'openclaw', 'openclaw.mjs'), CONN = path.join(R, 'connector');
const PORT = 28816, TASK = 'ClawStudio Independent OpenClaw Gateway';
const ts = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13).replace('T', '-');
const log = m => fs.appendFileSync(LOG, new Date().toISOString() + ' ' + m + '\n');
const ver = p => { try { return JSON.parse(fs.readFileSync(p, 'utf8')).version; } catch { return null; } };
const st = o => fs.writeFileSync(STATUS, JSON.stringify(Object.assign({ at: Date.now() }, o), null, 1));
function env() {
  const e = Object.assign({}, process.env, { OPENCLAW_STATE_DIR: path.join(R, 'state'), OPENCLAW_CONFIG_PATH: path.join(R, 'state', 'openclaw.json'),
    npm_config_cache: path.join(R, '.npm-cache'), PATH: path.join(R, 'node') + ';' + process.env.PATH });
  delete e.ELECTRON_RUN_AS_NODE;
  try { for (const l of fs.readFileSync(path.join(R, 'state', '.env'), 'utf8').split(/\r?\n/)) { const m = l.match(/^([^=]+)=(.*)$/); if (m) e[m[1]] = m[2]; } } catch {}
  return e;
}
function run(args, cwd, t = 900e3) {
  log('$ ' + args.map(a => path.basename(a)).join(' '));
  const r = spawnSync(node, args, { cwd, env: env(), encoding: 'utf8', timeout: t, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  log(((r.stdout || '').slice(-3000) + (r.stderr || '').slice(-3000)).trim());
  if (r.status !== 0) throw new Error(path.basename(args[0]) + ' ' + (args[1] || '') + ' 失败（exit ' + r.status + '），详见 ' + LOG);
  return r.stdout || '';
}
const portUp = p => new Promise(r => { const s = net.connect(p, '127.0.0.1'); s.once('connect', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Find the gateway's PID with netstat (no PowerShell child process => nothing can flash on screen).
const listenPids = () => { try { return [...new Set(execSync('netstat -ano -p TCP', { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)
  .filter(l => l.includes('127.0.0.1:' + PORT + ' ') && /LISTENING/.test(l)).map(l => l.trim().split(/\s+/).pop()))]; } catch { return []; } };
async function stopGateway() {
  try {
    for (const pid of listenPids()) { try { execSync('taskkill /PID ' + pid + ' /T /F', { stdio: 'ignore', windowsHide: true }); } catch {} }
  } catch {}
  for (let i = 0; i < 20 && await portUp(PORT); i++) await sleep(1000);
  await sleep(3000);
}
async function startGateway() {
  try { execSync(`schtasks /Run /TN "${TASK}"`, { stdio: 'ignore', windowsHide: true }); }
  catch { spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe'), ['--headless', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(R, 'start-gateway-if-down.ps1')], { stdio: 'ignore', windowsHide: true }); }
  for (let i = 0; i < 72; i++) { await sleep(5000); if (await portUp(PORT)) return true; }
  return false;
}
async function health() {
  const { createNewGateway } = await import('file:///' + path.join(CONN, 'gw-new.mjs').replace(/\\/g, '/'));
  const g = createNewGateway({ port: PORT }); let last;
  for (let i = 0; i < 12; i++) {
    try {
      await g.connect();
      const m = await g.call('models.list', {}, 60000);
      const s = await g.call('sessions.list', { limit: 5, archived: 'all' }, 60000);
      return { models: (m.models || []).length, sessions: s.totalCount };
    } catch (e) { last = e; await sleep(10000); }
  }
  throw new Error('健康检查失败：' + (last && last.message));
}
const mirror = (a, b) => spawnSync('robocopy', [a, b, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/XD', 'logs', 'tmp', 'media'], { windowsHide: true });

(async () => {
  const from = ver(path.join(OC, 'node_modules', 'openclaw', 'package.json'));
  const connFrom = ver(path.join(CONN, 'node_modules', '@openclaw', 'gateway-client', 'package.json'));
  const BAK = path.join(R, 'state.bak.' + ts + '-pre-' + from);
  const pkgBak = path.join(OC, 'package.json.bak.' + ts), lockBak = path.join(OC, 'package-lock.json.bak.' + ts);
  let phase = 'backup', installed = false, stopped = false, to = null;
  const S = (state, extra) => st(Object.assign({ state, phase, from, to, target: TARGET, backup: BAK }, extra));
  try {
    S('running'); log('=== upgrade ' + from + ' -> ' + TARGET);
    fs.copyFileSync(path.join(OC, 'package.json'), pkgBak); try { fs.copyFileSync(path.join(OC, 'package-lock.json'), lockBak); } catch {}
    phase = 'install'; S('running');
    run([npm, 'install', 'openclaw@' + TARGET, '--no-fund', '--no-audit'], OC); installed = true;
    to = ver(path.join(OC, 'node_modules', 'openclaw', 'package.json'));
    try { run([npm, 'install', '@openclaw/gateway-client@' + to, '@openclaw/gateway-protocol@' + to, '--no-fund', '--no-audit'], CONN); }
    catch (e) { log('connector stays on ' + connFrom + ': ' + e.message); }
    phase = 'stop'; S('running'); await stopGateway(); stopped = true;
    mirror(path.join(R, 'state'), BAK); log('state backup -> ' + BAK);
    phase = 'doctor'; S('running'); run([ocMjs, 'doctor', '--fix', '--non-interactive'], R, 1800e3);
    phase = 'validate'; S('running'); run([ocMjs, 'config', 'validate'], R);
    phase = 'start'; S('running'); if (!await startGateway()) throw new Error('新版网关 6 分钟内没有启动');
    phase = 'health'; S('running'); const h = await health();
    S('done', { health: h, needRelaunch: true }); log('=== done ' + JSON.stringify(h));
  } catch (e) {
    log('!!! failed at ' + phase + ': ' + e.message); S('rolling-back', { error: e.message });
    try {
      if (installed) {
        await stopGateway();
        fs.copyFileSync(pkgBak, path.join(OC, 'package.json')); try { fs.copyFileSync(lockBak, path.join(OC, 'package-lock.json')); } catch {}
        run([npm, 'install', 'openclaw@' + from, '--no-fund', '--no-audit'], OC);
        if (connFrom) try { run([npm, 'install', '@openclaw/gateway-client@' + connFrom, '@openclaw/gateway-protocol@' + connFrom, '--no-fund', '--no-audit'], CONN); } catch {}
      }
      if (stopped && fs.existsSync(path.join(BAK, 'openclaw.json'))) { await stopGateway(); mirror(BAK, path.join(R, 'state')); log('state restored from ' + BAK); }
      if (!await portUp(PORT)) await startGateway();
      S('failed', { error: e.message, rolledBack: true, current: ver(path.join(OC, 'node_modules', 'openclaw', 'package.json')) });
    } catch (e2) { log('!!! rollback failed: ' + e2.message); S('failed', { error: e.message, rollbackError: e2.message }); }
  }
  process.exit(0);
})();
