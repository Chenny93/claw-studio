// Cross-platform helpers shared by Claw Studio (Windows + Linux).
'use strict';
const fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');

const isWin = process.platform === 'win32';
const isLinux = process.platform === 'linux';
const isMac = process.platform === 'darwin';

function runtimeDir() { return process.env.CS_RUNTIME || (isWin ? 'D:\\claw-runtime' : '/opt/claw-runtime'); }

function defaultDataDir() {
  if (process.env.CLAW_STUDIO_DATA_DIR) return path.resolve(process.env.CLAW_STUDIO_DATA_DIR);
  if (process.env.CS_DATA_DIR) return path.resolve(process.env.CS_DATA_DIR);
  if (isWin) return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'ClawStudio');
  const base = process.env.XDG_STATE_HOME || process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'claw-studio');
}

function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch {} return d; }
function isAbsPath(p) { return /^(?:\/|[A-Za-z]:[\\/])/.test(String(p || '')); }
function baseName(p) { return path.basename(String(p || '').replace(/\\/g, '/')); }

function openPath(target, reveal) {
  if (isWin) {
    const c = reveal ? cp.spawn('explorer.exe', ['/select,', target], { detached: true, stdio: 'ignore' }) : cp.spawn('cmd.exe', ['/c', 'start', '""', target], { detached: true, stdio: 'ignore', windowsHide: true });
    c.on('error', () => {}); c.unref(); return;
  }
  const c = cp.spawn(isMac ? 'open' : 'xdg-open', [reveal ? path.dirname(target) : target], { detached: true, stdio: 'ignore' });
  c.on('error', () => {}); c.unref();
}

function openUrl(url) {
  if (isWin) { const c = cp.spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref(); return; }
  const c = cp.spawn(isMac ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }); c.on('error', () => {}); c.unref();
}
function pickDirectory(initial) {
  if (isWin) {
    const ps = `Add-Type -AssemblyName System.Windows.Forms;$f=New-Object System.Windows.Forms.Form;$f.TopMost=$true;$f.ShowInTaskbar=$false;$f.WindowState='Minimized';$f.Show();$f.Hide();$d=New-Object System.Windows.Forms.FolderBrowserDialog;$d.Description='选择 Claw 的工作区文件夹';$d.ShowNewFolderButton=$true;${initial ? "$d.SelectedPath='" + initial.replace(/'/g, "''") + "';" : ''}if($d.ShowDialog($f) -eq 'OK'){[Console]::OutputEncoding=[Text.Encoding]::UTF8;Write-Output $d.SelectedPath}`;
    return new Promise(resolve => {
      cp.execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { encoding: 'utf8', timeout: 600000, windowsHide: false }, (err, out) => resolve((out || '').trim() || null));
    });
  }
  return new Promise(resolve => {
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return resolve(null);
    const args = ['--file-selection', '--directory', '--title=选择 Claw 的工作区文件夹'];
    if (initial) args.push('--filename=' + initial.replace(/\/?$/, '/'));
    cp.execFile('zenity', args, { encoding: 'utf8', timeout: 600000 }, (err, out) => resolve(err ? null : ((out || '').trim() || null)));
  });
}

function pidStartTimes(pids) {
  if (!pids.length) return {};
  const map = {};
  if (isWin) {
    try {
      const out = cp.execFileSync('powershell.exe', ['-NoProfile', '-Command',
        'Get-CimInstance Win32_Process -Filter "' + pids.map(p => 'ProcessId=' + (+p)).join(' or ') + '" | ForEach-Object { "$($_.ProcessId) $([DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds())" }'],
        { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      for (const line of out.split(/\r?\n/)) { const m = line.trim().match(/^(\d+) (\d+)$/); if (m) map[+m[1]] = +m[2]; }
      for (const p of pids) if (!(p in map)) map[p] = null;
    } catch { for (const p of pids) map[p] = undefined; }
    return map;
  }
  let btime = null;
  try { const m = fs.readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)/m); if (m) btime = +m[1]; } catch {}
  if (!btime) { for (const p of pids) map[p] = undefined; return map; }
  for (const p of pids) {
    try {
      const s = fs.readFileSync('/proc/' + (+p) + '/stat', 'utf8');
      const end = s.lastIndexOf(')');
      if (end < 0) { map[p] = null; continue; }
      const f = s.slice(end + 2).split(' ');
      const ticks = +f[19];
      map[p] = Number.isFinite(ticks) ? Math.round((btime + ticks / 100) * 1000) : null;
    } catch (e) { map[p] = (e && (e.code === 'ENOENT' || e.code === 'ESRCH')) ? null : undefined; }
  }
  return map;
}

function linuxChildrenMap() {
  const kids = new Map();
  let names; try { names = fs.readdirSync('/proc'); } catch { return kids; }
  for (const d of names) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const s = fs.readFileSync('/proc/' + d + '/stat', 'utf8');
      const end = s.lastIndexOf(')'); if (end < 0) continue;
      const f = s.slice(end + 2).split(' ');
      const ppid = +f[1]; if (!Number.isFinite(ppid)) continue;
      let arr = kids.get(ppid); if (!arr) kids.set(ppid, arr = []); arr.push(+d);
    } catch {}
  }
  return kids;
}

function killTree(pid, cb) {
  cb = typeof cb === 'function' ? cb : () => {};
  pid = +pid;
  if (!Number.isFinite(pid) || pid <= 0) return cb(new Error('invalid pid'));
  if (isWin) {
    cp.execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err, out, er) => err ? cb(err, String(er || err.message).trim()) : cb(null, ''));
    return;
  }
  const kids = linuxChildrenMap();
  const list = [pid], seen = new Set([pid]);
  for (let i = 0; i < list.length; i++) for (const c of (kids.get(list[i]) || [])) if (!seen.has(c)) { seen.add(c); list.push(c); }
  for (const p of [...list].reverse()) { try { process.kill(p, 'SIGTERM'); } catch {} }
  const timer = setTimeout(() => { for (const p of list) { try { process.kill(p, 'SIGKILL'); } catch {} } }, 800);
  if (timer.unref) timer.unref();
  setImmediate(() => cb(null, ''));
}

function listenPids(port) {
  if (isWin) {
    try {
      return [...new Set(cp.execSync('netstat -ano -p TCP', { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)
        .filter(l => l.includes('127.0.0.1:' + port + ' ') && /LISTENING/.test(l)).map(l => l.trim().split(/\s+/).pop()))];
    } catch { return []; }
  }
  try {
    const out = cp.execSync('ss -ltnpH "sport = :' + (+port) + '"', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000 });
    const s = new Set(); for (const m of out.matchAll(/pid=(\d+)/g)) s.add(m[1]);
    if (s.size) return [...s];
  } catch {}
  return [];
}

function addToPath(dirs, env = process.env) {
  const parts = String(env.PATH || '').split(path.delimiter);
  for (const d of dirs) {
    if (!d || !fs.existsSync(d)) continue;
    if (!parts.some(x => isWin ? x.toLowerCase() === d.toLowerCase() : x === d)) parts.unshift(d);
  }
  env.PATH = parts.join(path.delimiter);
  return env.PATH;
}

module.exports = { isWin, isLinux, isMac, runtimeDir, defaultDataDir, ensureDir, isAbsPath, baseName, openPath, openUrl, pickDirectory, pidStartTimes, killTree, listenPids, addToPath };
