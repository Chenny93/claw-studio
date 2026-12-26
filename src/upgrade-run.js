#!/usr/bin/env node
'use strict';
// Autonomous upgrade + safe feature application + regression/E2E verification + rollback runner
// for official OpenClaw and DeepSeekHarness (@deepseek-ai/dsh).
// Usage: node upgrade-run.js [--check-only] [--apply-if-available] [--component openclaw|dsh|node|all] [--force]
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const platform = require('./platform');
const { createUpgradeMonitor, isNewerVersion } = require('./upgrade-monitor');

const R = process.env.CS_RUNTIME || platform.runtimeDir();
const DATA = process.env.CLAW_STUDIO_DATA_DIR || platform.defaultDataDir();
const STUDIO_HOME = process.env.CLAW_STUDIO_HOME || path.resolve(__dirname, '..');
const STUDIO_SRC = path.join(STUDIO_HOME, 'src');
const LOG = path.join(R, 'upgrade-pipeline.log');
const LOCK_FILE = path.join(DATA, 'upgrade-run.lock');
const STUDIO_PORT = Number(process.env.CLAW_STUDIO_PORT || 28900);

const NODE = (platform.isWin
  ? [path.join(R, 'node', 'node.exe')]
  : [path.join(R, 'node', 'bin', 'node'), path.join(R, 'node', 'node')]
).find(p => fs.existsSync(p)) || process.execPath;
const NPM_CLI = [
  path.join(R, 'node', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  path.join(path.dirname(NODE), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find(p => fs.existsSync(p));

const argv = process.argv.slice(2);
const flag = name => argv.includes(name);
const argVal = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const CHECK_ONLY = flag('--check-only');
const APPLY_IF_AVAIL = flag('--apply-if-available');
const FORCE = flag('--force');
const COMPONENT = argVal('--component', 'all');

const mon = createUpgradeMonitor({ runtimeDir: R, dataDir: DATA, studioDir: STUDIO_SRC });

function log(msg) {
  const line = new Date().toISOString() + ' ' + msg + '\n';
  try { fs.appendFileSync(LOG, line, 'utf8'); } catch {}
  try { process.stdout.write(line); } catch {}
}

function readJson(p, fb = null) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fb; }
}

function writeJson(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  try {
    const fd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeFileSync(fd, String(process.pid) + ' ' + new Date().toISOString());
    fs.closeSync(fd);
    return true;
  } catch {
    try {
      const txt = fs.readFileSync(LOCK_FILE, 'utf8');
      const pid = Number(txt.split(/\s+/)[0]);
      if (pid && pid !== process.pid) {
        try { process.kill(pid, 0); return false; } catch {}
      }
      // stale lock
      fs.unlinkSync(LOCK_FILE);
      const fd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeFileSync(fd, String(process.pid) + ' ' + new Date().toISOString());
      fs.closeSync(fd);
      return true;
    } catch { return false; }
  }
}

function releaseLock() {
  try { fs.unlinkSync(LOCK_FILE); } catch {}
}

function runtimeEnv() {
  const e = Object.assign({}, process.env, {
    OPENCLAW_STATE_DIR: path.join(R, 'state'),
    OPENCLAW_CONFIG_PATH: path.join(R, 'state', 'openclaw.json'),
    npm_config_cache: path.join(R, '.npm-cache'),
  });
  platform.addToPath([path.join(R, 'node', 'bin'), path.join(R, 'node')], e);
  delete e.ELECTRON_RUN_AS_NODE;
  try {
    for (const l of fs.readFileSync(path.join(R, 'state', '.env'), 'utf8').split(/\r?\n/)) {
      const m = l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m && !e[m[1]]) e[m[1]] = m[2];
    }
  } catch {}
  return e;
}

function httpGetJson(urlPath, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: STUDIO_PORT, path: urlPath, timeout: timeoutMs }, res => {
      let b = '';
      res.on('data', d => b += d);
      res.on('end', () => {
        try {
          const j = JSON.parse(b);
          if (res.statusCode >= 400) return reject(new Error(j.error || ('HTTP ' + res.statusCode)));
          resolve(j);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

function httpPostJson(urlPath, body = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port: STUDIO_PORT,
      path: urlPath,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: timeoutMs,
    }, res => {
      let b = '';
      res.on('data', d => b += d);
      res.on('end', () => {
        try { resolve(JSON.parse(b || '{}')); } catch { resolve({ raw: b }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

function hasRecentOpenClawActivity(idleWindowSec) {
  if (!idleWindowSec || idleWindowSec <= 0) return false;
  const idx = readJson(path.join(R, 'state', 'agents', 'main', 'sessions', 'sessions.json'), {});
  const cutoff = Date.now() - idleWindowSec * 1000;
  for (const [k, v] of Object.entries(idx || {})) {
    if (!v || k.includes('studio-selftest')) continue;
    if ((v.updatedAt || 0) > cutoff) return true;
  }
  return false;
}

function runUnitTests() {
  const files = [];
  for (const dir of [STUDIO_SRC, path.join(STUDIO_SRC, 'dsh')]) {
    try {
      for (const n of fs.readdirSync(dir)) {
        if (n.endsWith('.test.js')) files.push(path.join(dir, n));
      }
    } catch {}
  }
  const r = spawnSync(NODE, ['--test', ...files], {
    cwd: STUDIO_SRC,
    env: runtimeEnv(),
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const out = ((r.stdout || '') + '\n' + (r.stderr || '')).trim();
  const passMatch = out.match(/[ℹ#]\s*pass\s+(\d+)/);
  const failMatch = out.match(/[ℹ#]\s*fail\s+(\d+)/);
  return {
    name: 'Claw Studio 单元测试',
    ok: r.status === 0,
    detail: passMatch ? `pass ${passMatch[1]}, fail ${failMatch ? failMatch[1] : 0}（${files.length} 个测试文件）` : (r.status === 0 ? '通过' : out.slice(-300)),
  };
}

async function runSelftest(backend, deep = true) {
  const url = `/api/selftest?backend=${encodeURIComponent(backend)}${deep ? '&deep=1' : ''}`;
  try {
    const r = await httpGetJson(url, 120000);
    const s = r.summary || { ok: 0, warn: 0, fail: 0 };
    const failedNames = (r.results || []).filter(x => x.status === 'fail').map(x => x.name + ':' + x.detail).join('; ');
    return {
      name: backend === 'new' ? 'OpenClaw 自检 + E2E 对话' : 'DSH 自检 + E2E 对话',
      ok: Number(s.fail || 0) === 0,
      detail: `ok ${s.ok} / warn ${s.warn} / fail ${s.fail}${failedNames ? '（' + failedNames.slice(0, 220) + '）' : ''}`,
    };
  } catch (e) {
    return {
      name: backend === 'new' ? 'OpenClaw 自检 + E2E 对话' : 'DSH 自检 + E2E 对话',
      ok: false,
      detail: '调用失败：' + e.message,
    };
  }
}

async function waitForStudioUp(timeoutSec = 30) {
  for (let i = 0; i < timeoutSec; i++) {
    try { await httpGetJson('/api/ping', 3000); return true; } catch {}
    await sleep(1000);
  }
  return false;
}

async function relaunchStudioAndWait() {
  try { await httpPostJson('/api/relaunch', {}); } catch {}
  await sleep(2500);
  return waitForStudioUp(45);
}

async function waitForOpenClawRpcReady(timeoutSec = 90) {
  const deadline = Date.now() + timeoutSec * 1000;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const r = await httpGetJson('/api/selftest?backend=new', 20000);
      const s = r && r.summary;
      if (s && Number(s.fail || 0) === 0) return { ok: true, result: r };
      lastErr = ((r && r.results) || []).filter(x => x.status === 'fail').map(x => x.name + ':' + x.detail).join('; ');
    } catch (e) {
      lastErr = e.message;
    }
    await sleep(3000);
  }
  return { ok: false, error: lastErr || 'gateway rpc ready timeout' };
}

async function upgradeOpenClaw(info, cfg) {
  const t0 = Date.now();
  const from = info.current;
  const target = info.latest;
  const tests = [];
  const autoApplied = [];
  const reviewRequired = [...((info.preview && info.preview.reviewRequired) || [])];
  const highlights = [...((info.preview && info.preview.highlights) || [])];
  const releaseUrl = info.release && info.release.url;

  if (!FORCE && hasRecentOpenClawActivity(cfg.idleWindowSec)) {
    log('[openclaw] skip: active session within ' + cfg.idleWindowSec + 's');
    return { skipped: true, reason: '检测到最近有活跃会话，已延迟至下次空闲窗口升级' };
  }

  log(`[openclaw] start upgrade ${from} -> ${target}`);
  mon.writeRunState({ state: 'running', component: 'openclaw', phase: 'oc-update', message: `正在升级 OpenClaw ${from} → ${target}（备份/安装/doctor/启动/健康检查）…`, startedAtMs: t0 });

  const r = spawnSync(NODE, [path.join(STUDIO_SRC, 'oc-update-run.js'), R, target], {
    cwd: STUDIO_SRC,
    env: runtimeEnv(),
    encoding: 'utf8',
    timeout: 2400000,
    maxBuffer: 32 * 1024 * 1024,
  });

  const st = readJson(path.join(R, 'oc-update-status.json'), {});
  if (r.status !== 0 || st.state !== 'done') {
    const err = st.error || ('oc-update-run exit ' + r.status);
    log(`[openclaw] upgrade failed: ${err}`);
    return mon.appendHistory({
      component: 'openclaw',
      channel: cfg.openclawChannel,
      policy: cfg.featurePolicy,
      from,
      to: target,
      status: st.rolledBack ? 'rolled_back' : 'failed',
      rolledBack: Boolean(st.rolledBack),
      backup: st.backup || null,
      durationMs: Date.now() - t0,
      releaseUrl,
      analysis: info.analysis || null,
      highlights,
      autoApplied,
      reviewRequired,
      tests: [{ name: 'OpenClaw 升级与健康检查', ok: false, detail: err }],
      error: err,
    });
  }

  tests.push({
    name: 'OpenClaw 安装 + doctor + 网关健康检查',
    ok: true,
    detail: st.health ? `models=${st.health.models}, sessions=${st.health.sessions}` : 'health ok',
  });

  if (cfg.featurePolicy === 'safe_auto') {
    autoApplied.push('已执行 openclaw doctor --fix --non-interactive 与 config validate');
    if (info.preview && Array.isArray(info.preview.autoApplicable)) {
      for (const a of info.preview.autoApplicable) {
        if (!autoApplied.includes(a) && !/doctor --fix/.test(a)) autoApplied.push(a);
      }
    }
  }

  // MUST relaunch Claw Studio FIRST so it loads the updated @openclaw/gateway-client connector
  // and establishes a clean WebSocket session to the restarted gateway before E2E regression tests.
  mon.writeRunState({ state: 'running', component: 'openclaw', phase: 'relaunch', message: '正在重启 Claw Studio 加载新版连接器并等待网关 RPC 就绪…', startedAtMs: t0 });
  await relaunchStudioAndWait();
  const rpcReady = await waitForOpenClawRpcReady(90);
  if (!rpcReady.ok) {
    log('[openclaw] gateway RPC readiness warning before selftest: ' + rpcReady.error);
  }

  mon.writeRunState({ state: 'running', component: 'openclaw', phase: 'regression', message: '正在运行全量单元测试与 OpenClaw E2E 回归验证…', startedAtMs: t0 });
  const unitRes = runUnitTests();
  tests.push(unitRes);
  const e2eRes = await runSelftest('new', true);
  tests.push(e2eRes);

  const allPassed = tests.every(t => t.ok);
  let status = allPassed ? 'passed' : 'failed';
  let rolledBack = false;
  let error = allPassed ? null : tests.filter(t => !t.ok).map(t => `${t.name}: ${t.detail}`).join(' | ');

  // If post-upgrade regression failed and we have a backup, roll back package & state automatically!
  if (!allPassed && st.backup && fs.existsSync(path.join(st.backup, 'openclaw.json'))) {
    mon.writeRunState({ state: 'running', component: 'openclaw', phase: 'rollback', message: '回归测试未通过，正在自动回滚 OpenClaw 至 ' + from + '…', startedAtMs: t0 });
    log('[openclaw] regression failed, rolling back to ' + from);
    try {
      spawnSync(NODE, [path.join(STUDIO_SRC, 'oc-update-run.js'), R, from], {
        cwd: STUDIO_SRC,
        env: runtimeEnv(),
        encoding: 'utf8',
        timeout: 1800000,
      });
      const after = mon.installedOpenClaw();
      rolledBack = after === from;
      if (rolledBack) status = 'rolled_back';
      // Ensure Claw Studio reloads the rolled-back connector cleanly as well
      await relaunchStudioAndWait();
    } catch (e) {
      log('[openclaw] rollback error: ' + e.message);
    }
  }

  const rec = mon.appendHistory({
    component: 'openclaw',
    channel: cfg.openclawChannel,
    policy: cfg.featurePolicy,
    from,
    to: st.to || target,
    status,
    rolledBack,
    backup: st.backup || null,
    durationMs: Date.now() - t0,
    releaseUrl,
    analysis: info.analysis || null,
    highlights,
    autoApplied,
    reviewRequired,
    tests,
    error,
    needStudioRelaunch: allPassed,
  });

  if (allPassed) {
    log('[openclaw] passed all tests (Claw Studio already reloaded with updated connector)');
    mon.writeRunState({ state: 'done', component: 'openclaw', phase: 'done', message: `OpenClaw ${from} → ${st.to || target} 升级与回归全部通过`, startedAtMs: t0 });
  }
  return rec;
}

async function isDshBusy() {
  try {
    const b = await httpGetJson('/api/backends', 5000);
    return Boolean(b && b.dsh && b.dsh.runtimes > 0);
  } catch {
    return false;
  }
}

function restartServicesForNode() {
  if (platform.isWin) return;
  const env = Object.assign({}, process.env, {
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || ('/run/user/' + (process.getuid ? process.getuid() : 1000)),
  });
  if (!env.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=' + env.XDG_RUNTIME_DIR + '/bus';
  spawnSync('systemctl', ['--user', 'restart', 'claw-gateway.service'], { env, encoding: 'utf8', timeout: 60000 });
  spawnSync('sleep', ['3']);
  spawnSync('systemctl', ['--user', 'restart', 'claw-studio.service'], { env, encoding: 'utf8', timeout: 60000 });
  const aliyun = spawnSync('systemctl', ['--user', 'is-active', '--quiet', 'aliyun-watch.service'], { env, timeout: 10000 });
  if (aliyun.status === 0) {
    spawnSync('systemctl', ['--user', 'restart', 'aliyun-watch.service'], { env, encoding: 'utf8', timeout: 30000 });
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function pruneOldNodeBackups(runtimeDir, keep = 2) {
  try {
    const entries = fs.readdirSync(runtimeDir)
      .filter(n => n.startsWith('node.bak.'))
      .map(n => ({ name: n, full: path.join(runtimeDir, n), mtime: fs.statSync(path.join(runtimeDir, n)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(keep)) {
      fs.rmSync(old.full, { recursive: true, force: true });
      log('[node] pruned old backup ' + old.name);
    }
  } catch {}
}

async function upgradeNode(info, cfg) {
  const t0 = Date.now();
  const from = info.current;
  const target = info.latest;
  const tests = [];
  const autoApplied = [];
  const releaseUrl = (info.release && info.release.url) || `https://nodejs.org/en/blog/release/v${target}`;
  const highlights = [...((info.preview && info.preview.highlights) || [])];

  if (platform.isWin) {
    return { skipped: true, reason: 'Windows 暂不自动替换 Node.js 目录' };
  }
  const arch = process.arch === 'arm64' ? 'arm64' : (process.arch === 'x64' ? 'x64' : null);
  if (!arch) {
    return { skipped: true, reason: '未支持的 CPU 架构: ' + process.arch };
  }
  if (!FORCE && hasRecentOpenClawActivity(cfg.idleWindowSec)) {
    log('[node] skip: active session within ' + cfg.idleWindowSec + 's');
    return { skipped: true, reason: '检测到最近有活跃会话，已延迟至下次空闲窗口升级' };
  }
  if (!APPLY_IF_AVAIL && !FORCE) {
    return { skipped: true, reason: '仅检查模式' };
  }

  log(`[node] start safe LTS sync ${from} -> ${target} (security=${Boolean(info.securityAvailable)})`);
  mon.writeRunState({ state: 'running', component: 'node', phase: 'download', message: `正在下载并校验 Node.js v${target}…`, startedAtMs: t0 });

  const platName = `node-v${target}-linux-${arch}`;
  const tarballName = `${platName}.tar.xz`;
  const dlDir = path.join(R, '.node-dl-' + Date.now());
  const extractedDir = path.join(R, platName);
  const liveDir = path.join(R, 'node');
  const bakDir = path.join(R, `node.bak.${from || 'old'}.${Date.now()}`);
  let swapped = false;

  try {
    fs.mkdirSync(dlDir, { recursive: true });
    const baseUrl = `https://nodejs.org/dist/v${target}`;
    const tarPath = path.join(dlDir, tarballName);
    const shaPath = path.join(dlDir, 'SHASUMS256.txt');
    const c1 = spawnSync('curl', ['-fsSL', '--max-time', '180', '-o', tarPath, `${baseUrl}/${tarballName}`], { encoding: 'utf8' });
    if (c1.status !== 0) throw new Error('下载 Node.js tarball 失败: ' + (c1.stderr || c1.status));
    const c2 = spawnSync('curl', ['-fsSL', '--max-time', '30', '-o', shaPath, `${baseUrl}/SHASUMS256.txt`], { encoding: 'utf8' });
    if (c2.status !== 0) throw new Error('下载 SHASUMS256.txt 失败: ' + (c2.stderr || c2.status));

    const shaLine = fs.readFileSync(shaPath, 'utf8').split(/\r?\n/).find(l => l.trim().endsWith('  ' + tarballName) || l.trim().endsWith(' ' + tarballName));
    if (!shaLine) throw new Error('SHASUMS256.txt 中未找到 ' + tarballName);
    const expected = shaLine.trim().split(/\s+/)[0].toLowerCase();
    const actual = sha256File(tarPath).toLowerCase();
    if (expected !== actual) throw new Error(`SHA256 校验失败: expected ${expected}, got ${actual}`);
    tests.push({ name: 'Node.js 官方包 SHA256 校验', ok: true, detail: actual.slice(0, 16) + '…' });
    autoApplied.push(`已通过 SHA256 校验下载 ${tarballName}`);

    if (fs.existsSync(extractedDir)) fs.rmSync(extractedDir, { recursive: true, force: true });
    const ex = spawnSync('tar', ['-xJf', tarPath, '-C', R], { encoding: 'utf8', timeout: 120000 });
    if (ex.status !== 0) throw new Error('解压 Node.js 失败: ' + (ex.stderr || ex.status));

    // Preserve corepack shims (pnpm/pnpx/yarn/yarnpkg)
    for (const shim of ['pnpm', 'pnpx', 'yarn', 'yarnpkg']) {
      const srcShim = path.join(liveDir, 'bin', shim);
      const dstShim = path.join(extractedDir, 'bin', shim);
      if (fs.existsSync(srcShim) && !fs.existsSync(dstShim)) {
        const targetLink = fs.lstatSync(srcShim).isSymbolicLink() ? fs.readlinkSync(srcShim) : null;
        if (targetLink) fs.symlinkSync(targetLink, dstShim);
      }
    }

    const verCheck = spawnSync(path.join(extractedDir, 'bin', 'node'), ['-v'], { encoding: 'utf8', timeout: 10000 });
    const gotVer = (verCheck.stdout || '').trim();
    if (verCheck.status !== 0 || gotVer !== 'v' + target) {
      throw new Error(`新二进制版本异常: ${gotVer || verCheck.stderr}`);
    }

    mon.writeRunState({ state: 'running', component: 'node', phase: 'swap', message: `正在原子切换 Node.js ${from} → ${target} 并重启服务…`, startedAtMs: t0 });
    fs.renameSync(liveDir, bakDir);
    try {
      fs.renameSync(extractedDir, liveDir);
      swapped = true;
    } catch (e) {
      fs.renameSync(bakDir, liveDir);
      throw e;
    }
    autoApplied.push(`原子切换至 Node.js v${target}（回滚备份：${path.basename(bakDir)}）`);

    restartServicesForNode();
    await relaunchStudioAndWait();
    const rpcReady = await waitForOpenClawRpcReady(90);
    tests.push({ name: '服务重启与网关 RPC 就绪', ok: rpcReady.ok, detail: rpcReady.ok ? 'ready' : (rpcReady.error || 'timeout') });

    mon.writeRunState({ state: 'running', component: 'node', phase: 'regression', message: '正在运行单元测试与 OpenClaw E2E 回归验证…', startedAtMs: t0 });
    const unitRes = runUnitTests();
    tests.push(unitRes);
    const e2eRes = await runSelftest('new', true);
    tests.push(e2eRes);

    const allPassed = tests.every(t => t.ok);
    let status = allPassed ? 'passed' : 'failed';
    let rolledBack = false;
    let error = allPassed ? null : tests.filter(t => !t.ok).map(t => `${t.name}: ${t.detail}`).join(' | ');

    if (!allPassed && swapped && fs.existsSync(bakDir)) {
      mon.writeRunState({ state: 'running', component: 'node', phase: 'rollback', message: `回归测试未通过，正在回滚 Node.js 至 ${from}…`, startedAtMs: t0 });
      log('[node] regression failed, rolling back to ' + from);
      const failedDir = path.join(R, `node.failed.${target}.${Date.now()}`);
      fs.renameSync(liveDir, failedDir);
      fs.renameSync(bakDir, liveDir);
      fs.rmSync(failedDir, { recursive: true, force: true });
      restartServicesForNode();
      await relaunchStudioAndWait();
      rolledBack = mon.installedNode() === from;
      if (rolledBack) status = 'rolled_back';
    } else if (allPassed) {
      pruneOldNodeBackups(R, 2);
      log(`[node] passed all tests (${from} -> ${target})`);
    }

    return mon.appendHistory({
      component: 'node',
      channel: info.channel,
      policy: cfg.featurePolicy,
      from,
      to: mon.installedNode() || target,
      status,
      rolledBack,
      backup: bakDir,
      durationMs: Date.now() - t0,
      releaseUrl,
      analysis: null,
      highlights,
      autoApplied,
      reviewRequired: [],
      tests,
      error,
    });
  } catch (e) {
    log('[node] upgrade error: ' + e.message);
    if (swapped && fs.existsSync(bakDir) && !fs.existsSync(extractedDir)) {
      try {
        const failedDir = path.join(R, `node.failed.${target}.${Date.now()}`);
        if (fs.existsSync(liveDir)) fs.renameSync(liveDir, failedDir);
        fs.renameSync(bakDir, liveDir);
        fs.rmSync(failedDir, { recursive: true, force: true });
        restartServicesForNode();
      } catch {}
    }
    return mon.appendHistory({
      component: 'node',
      channel: info.channel,
      policy: cfg.featurePolicy,
      from,
      to: target,
      status: swapped ? 'rolled_back' : 'failed',
      rolledBack: swapped && mon.installedNode() === from,
      backup: fs.existsSync(bakDir) ? bakDir : null,
      durationMs: Date.now() - t0,
      releaseUrl,
      analysis: null,
      highlights,
      autoApplied,
      reviewRequired: [],
      tests: tests.concat([{ name: 'Node.js 安全升级', ok: false, detail: e.message }]),
      error: e.message,
    });
  } finally {
    try { fs.rmSync(dlDir, { recursive: true, force: true }); } catch {}
    try { if (fs.existsSync(extractedDir)) fs.rmSync(extractedDir, { recursive: true, force: true }); } catch {}
  }
}

function rollbackDsh(pkgDir, bakDir, fromVer) {
  fs.copyFileSync(path.join(bakDir, 'package.json'), path.join(pkgDir, 'package.json'));
  if (fs.existsSync(path.join(bakDir, 'package-lock.json'))) {
    fs.copyFileSync(path.join(bakDir, 'package-lock.json'), path.join(pkgDir, 'package-lock.json'));
  }
  spawnSync(NODE, [NPM_CLI, 'install', '@deepseek-ai/dsh@' + fromVer, '--no-fund', '--no-audit'], {
    cwd: pkgDir,
    env: runtimeEnv(),
    encoding: 'utf8',
    timeout: 600000,
  });
  const helper = path.join(pkgDir, 'node_modules', '@deepseek-ai', 'dsh-subprocess-local', 'scripts', 'ensure-spawn-helper.mjs');
  if (fs.existsSync(helper)) spawnSync(NODE, [helper], { cwd: pkgDir, env: runtimeEnv() });
}

async function upgradeDsh(info, cfg) {
  const t0 = Date.now();
  const from = info.current;
  const target = info.latest;
  const pkgDir = path.join(R, 'dsh-pkg');
  const tests = [];
  const autoApplied = [];
  const reviewRequired = [...((info.preview && info.preview.reviewRequired) || [])];
  const highlights = [...((info.preview && info.preview.highlights) || [])];
  const releaseUrl = info.release && info.release.url;

  if (!fs.existsSync(path.join(pkgDir, 'package.json'))) {
    return { skipped: true, reason: '未找到 dsh-pkg 目录' };
  }
  if (!FORCE && await isDshBusy()) {
    log('[dsh] skip: active dsh runtime in use');
    return { skipped: true, reason: '检测到活跃的 DSH 运行时，已延迟至下次空闲窗口升级' };
  }

  const ts = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-');
  const bakDir = path.join(R, 'backups', 'dsh-upgrade-' + ts);
  fs.mkdirSync(bakDir, { recursive: true });
  fs.copyFileSync(path.join(pkgDir, 'package.json'), path.join(bakDir, 'package.json'));
  if (fs.existsSync(path.join(pkgDir, 'package-lock.json'))) {
    fs.copyFileSync(path.join(pkgDir, 'package-lock.json'), path.join(bakDir, 'package-lock.json'));
  }

  log(`[dsh] start upgrade ${from} -> ${target} (backup ${bakDir})`);
  mon.writeRunState({ state: 'running', component: 'dsh', phase: 'install', message: `正在升级 DeepSeekHarness ${from} → ${target}…`, startedAtMs: t0 });

  const inst = spawnSync(NODE, [NPM_CLI, 'install', '@deepseek-ai/dsh@' + target, '--no-fund', '--no-audit'], {
    cwd: pkgDir,
    env: runtimeEnv(),
    encoding: 'utf8',
    timeout: 600000,
    maxBuffer: 32 * 1024 * 1024,
  });

  if (inst.status !== 0) {
    const err = 'npm install 失败（exit ' + inst.status + '）：' + ((inst.stderr || inst.stdout || '').slice(-400));
    log('[dsh] install failed: ' + err);
    try { rollbackDsh(pkgDir, bakDir, from); } catch {}
    return mon.appendHistory({
      component: 'dsh',
      channel: cfg.dshChannel,
      policy: cfg.featurePolicy,
      from,
      to: target,
      status: 'rolled_back',
      rolledBack: mon.installedDsh() === from,
      backup: bakDir,
      durationMs: Date.now() - t0,
      releaseUrl,
      analysis: info.analysis || null,
      highlights,
      autoApplied,
      reviewRequired,
      tests: [{ name: 'DSH 包安装', ok: false, detail: err }],
      error: err,
    });
  }

  const installedAfter = mon.installedDsh() || target;

  // Safe feature application step
  if (cfg.featurePolicy === 'safe_auto') {
    mon.writeRunState({ state: 'running', component: 'dsh', phase: 'apply', message: '正在应用 DSH 安全兼容配置（allowScripts / spawn-helper / 缓存安全校验）…', startedAtMs: t0 });
    try {
      const pjPath = path.join(pkgDir, 'package.json');
      const pj = readJson(pjPath, {});
      pj.allowScripts = pj.allowScripts || {};
      const subKey = '@deepseek-ai/dsh-subprocess-local@' + installedAfter;
      pj.allowScripts[subKey] = true;
      writeJson(pjPath, pj);
      autoApplied.push(`已更新 dsh-pkg allowScripts：${subKey}`);
    } catch (e) {
      log('[dsh] allowScripts update warning: ' + e.message);
    }

    const helper = path.join(pkgDir, 'node_modules', '@deepseek-ai', 'dsh-subprocess-local', 'scripts', 'ensure-spawn-helper.mjs');
    if (fs.existsSync(helper)) {
      const hr = spawnSync(NODE, [helper], { cwd: pkgDir, env: runtimeEnv(), encoding: 'utf8' });
      tests.push({ name: 'ensure-spawn-helper 可执行位修复', ok: hr.status === 0, detail: hr.status === 0 ? 'ok' : (hr.stderr || 'exit ' + hr.status) });
      if (hr.status === 0) autoApplied.push('已运行 ensure-spawn-helper 修复 node-pty 权限');
    }

    const patchFile = path.join(STUDIO_SRC, 'dsh', 'deepseek-models.patch.yml');
    try {
      const pt = fs.readFileSync(patchFile, 'utf8');
      const cacheSafe = /systemPromptUpdate:\s*in-history/.test(pt) && /toolUpdate:\s*addition-only/.test(pt);
      tests.push({ name: 'DSH 缓存安全 patch 声明校验', ok: cacheSafe, detail: cacheSafe ? 'in-history + addition-only 完好' : '缺少缓存安全声明' });
      if (cacheSafe) autoApplied.push('已确认 deepseek-models.patch.yml 缓存安全策略兼容');
    } catch (e) {
      tests.push({ name: 'DSH 缓存安全 patch 声明校验', ok: false, detail: e.message });
    }
  }

  // Full regression & E2E verification
  mon.writeRunState({ state: 'running', component: 'dsh', phase: 'regression', message: '正在运行全量单元测试与 DSH E2E 回归验证…', startedAtMs: t0 });
  const unitRes = runUnitTests();
  tests.push(unitRes);
  const e2eRes = await runSelftest('dsh', true);
  tests.push(e2eRes);

  const allPassed = tests.every(t => t.ok);
  let status = allPassed ? 'passed' : 'failed';
  let rolledBack = false;
  let error = allPassed ? null : tests.filter(t => !t.ok).map(t => `${t.name}: ${t.detail}`).join(' | ');

  if (!allPassed) {
    mon.writeRunState({ state: 'running', component: 'dsh', phase: 'rollback', message: '回归测试未通过，正在自动回滚 DSH 至 ' + from + '…', startedAtMs: t0 });
    log('[dsh] regression failed, rolling back to ' + from);
    try {
      rollbackDsh(pkgDir, bakDir, from);
      rolledBack = mon.installedDsh() === from;
      if (rolledBack) status = 'rolled_back';
    } catch (e) {
      log('[dsh] rollback failed: ' + e.message);
    }
  }

  return mon.appendHistory({
    component: 'dsh',
    channel: cfg.dshChannel,
    policy: cfg.featurePolicy,
    from,
    to: installedAfter,
    status,
    rolledBack,
    backup: bakDir,
    durationMs: Date.now() - t0,
    releaseUrl,
    analysis: info.analysis || null,
    highlights,
    autoApplied,
    reviewRequired,
    tests,
    error,
  });
}

(async () => {
  if (!acquireLock()) {
    log('skip: another upgrade-run process holds lock');
    console.log(JSON.stringify({ status: 'skipped', reason: 'locked' }));
    process.exit(0);
  }
  const summary = { at: new Date().toISOString(), mode: CHECK_ONLY ? 'check' : (APPLY_IF_AVAIL ? 'auto' : 'manual'), results: {} };
  try {
    mon.writeRunState({ state: 'running', component: COMPONENT, phase: 'check', message: '正在检查官方 Node.js、OpenClaw 与 DeepSeekHarness 最新版本…', startedAt: new Date().toISOString(), startedAtMs: Date.now() });
    const st = await mon.check({ force: true });
    const cfg = st.config;

    if (CHECK_ONLY) {
      summary.components = {
        node: { current: st.components.node.current, latest: st.components.node.latest, available: st.components.node.available, securityAvailable: st.components.node.securityAvailable, channel: st.components.node.channel },
        openclaw: { current: st.components.openclaw.current, latest: st.components.openclaw.latest, available: st.components.openclaw.available },
        dsh: { current: st.components.dsh.current, latest: st.components.dsh.latest, available: st.components.dsh.available, channel: cfg.dshChannel },
      };
      mon.writeRunState({ state: 'idle', component: COMPONENT, phase: 'checked', message: '巡检完成（只读模式）', lastSummary: summary.components });
      log('check-only done: ' + JSON.stringify(summary.components));
      console.log(JSON.stringify(summary));
      return;
    }

    if (APPLY_IF_AVAIL && !cfg.autoUpgrade && !FORCE) {
      mon.writeRunState({ state: 'idle', component: COMPONENT, phase: 'disabled', message: '自动升级开关已关闭，仅完成版本巡检' });
      console.log(JSON.stringify({ status: 'skipped', reason: 'autoUpgrade disabled' }));
      return;
    }

    const targets = COMPONENT === 'all' ? ['node', 'openclaw', 'dsh'] : [COMPONENT];
    let didAnything = false;
    for (const c of targets) {
      const info = st.components[c];
      if (!info || !isNewerVersion(info.current, info.latest)) {
        summary.results[c] = { skipped: true, reason: '已是最新版 ' + (info && info.current || '?') };
        log(`[${c}] up-to-date (${info && info.current})`);
        continue;
      }
      if (APPLY_IF_AVAIL && c === 'node' && cfg.nodeAutoUpgrade === false && !FORCE) {
        summary.results[c] = { skipped: true, reason: 'nodeAutoUpgrade 已关闭' };
        log(`[node] skipped (nodeAutoUpgrade disabled, available ${info.latest})`);
        continue;
      }
      didAnything = true;
      summary.results[c] = c === 'node'
        ? await upgradeNode(info, cfg)
        : (c === 'openclaw' ? await upgradeOpenClaw(info, cfg) : await upgradeDsh(info, cfg));
    }

    mon.writeRunState({
      state: 'idle',
      component: COMPONENT,
      phase: didAnything ? 'done' : 'up-to-date',
      message: didAnything ? '升级流水线执行完毕' : '所有监控组件均已是最新版本',
      lastRunAt: new Date().toISOString(),
    });
    console.log(JSON.stringify(summary));
  } catch (e) {
    log('!!! upgrade-run error: ' + e.message);
    mon.writeRunState({ state: 'error', component: COMPONENT, phase: 'error', message: e.message, error: e.message });
    console.log(JSON.stringify({ status: 'error', error: e.message }));
    process.exitCode = 1;
  } finally {
    releaseLock();
  }
})();
