// Claw Studio 守护进程：用独立 Node 运行 server.js，崩溃/被杀后自动重启。
// 不依赖 Genspark Claw.exe —— Claw 升级时安装程序会结束所有 Claw 进程，但不会碰这里。
// 用法：node supervise.js        （launch.ps1 自动调用）
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), net = require('net');
const PORT = +(process.env.CLAW_STUDIO_PORT || process.env.CS_PORT || 28900);
const LOGDIR = path.join(process.env.LOCALAPPDATA || '.', 'ClawStudio');
fs.mkdirSync(LOGDIR, { recursive: true });
const log = m => { try { fs.appendFileSync(path.join(LOGDIR, 'supervisor.log'), new Date().toISOString() + ' ' + m + '\n'); } catch {} };
const portBusy = () => new Promise(r => { const s = net.connect(PORT, '127.0.0.1'); s.once('connect', () => { s.destroy(); r(true); }); s.once('error', () => r(false)); });

let fails = 0, child = null, stopping = false;
async function start() {
  if (await portBusy()) { log('port ' + PORT + ' already served by another process; supervisor exits'); process.exit(0); }
  const out = fs.openSync(path.join(LOGDIR, 'server.out.log'), 'a'), err = fs.openSync(path.join(LOGDIR, 'server.err.log'), 'a');
  const t0 = Date.now();
  child = spawn(process.execPath, [path.join(__dirname, 'server.js')], { cwd: __dirname, stdio: ['ignore', out, err], windowsHide: true, env: process.env });
  log('server started pid=' + child.pid + ' node=' + process.version);
  child.on('exit', (code, sig) => {
    child = null; if (stopping) return;
    fails = Date.now() - t0 < 10000 ? fails + 1 : 0;   // 10 秒内就退出 = 启动失败
    log('server exited code=' + code + ' sig=' + sig + ' fails=' + fails);
    if (fails >= 5) { log('giving up after 5 quick failures; see server.err.log'); process.exit(1); }
    setTimeout(start, Math.min(30000, 1000 * 2 ** fails));
  });
}
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { stopping = true; if (child) child.kill(); process.exit(0); });
start();
