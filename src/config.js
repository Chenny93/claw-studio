// Claw Studio — 自动探测 Genspark Claw 的安装与数据位置（Windows）；Linux 使用独立模式目录。
// 可用环境变量覆盖：CS_RUNTIME、CLAW_STATE_DIR、CLAW_STUDIO_DATA_DIR、CLAW_LOG_DIR、CLAW_STUDIO_PORT、CLAW_GW_PORT、CS_OPENCLAW_PORT
const fs = require('fs'), path = require('path'), os = require('os');
const platform = require('./platform');
const IS_WIN = platform.isWin;

const APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const RUNTIME_DIR = platform.runtimeDir();
const CLAW_ROOT = IS_WIN ? path.join(APPDATA, 'Genspark Claw') : path.join(os.homedir(), '.config', 'Genspark Claw');

function findStateDir() {
  if (process.env.CLAW_STATE_DIR) return process.env.CLAW_STATE_DIR;
  if (!IS_WIN) return null;
  const users = path.join(CLAW_ROOT, 'users');
  let best = null, bestT = 0;
  try {
    for (const d of fs.readdirSync(users)) {
      const p = path.join(users, d), cfg = path.join(p, 'openclaw.json');
      if (!fs.existsSync(cfg)) continue;
      // 多账号时选最近使用的（sessions.json 最新修改）
      let t = fs.statSync(cfg).mtimeMs;
      try { t = Math.max(t, fs.statSync(path.join(p, 'agents', 'main', 'sessions', 'sessions.json')).mtimeMs); } catch {}
      if (t > bestT) { best = p; bestT = t; }
    }
  } catch {}
  return best;
}

const STATE = findStateDir() || (IS_WIN ? path.join(LOCALAPPDATA, 'ClawStudio', 'genspark-empty') : path.join(RUNTIME_DIR, 'state'));
if (!fs.existsSync(path.join(STATE, 'openclaw.json'))) {
  console.log(IS_WIN ? '[Claw Studio] 未检测到 Genspark Claw 用户数据，将以独立模式运行（官方 OpenClaw / DeepSeek Harness）。' : '[Claw Studio] 独立模式（官方 OpenClaw / DeepSeek Harness），状态目录：' + STATE);
}

function readGenclaw() { try { return JSON.parse(fs.readFileSync(path.join(STATE, 'genclaw.json'), 'utf8')); } catch { return {}; } }

function findClawExe() {
  if (!IS_WIN) return null;   // Genspark Claw 桌面端仅 Windows
  if (process.env.CLAW_EXE && fs.existsSync(process.env.CLAW_EXE)) return process.env.CLAW_EXE;
  const g = readGenclaw();
  if (g.cli && g.cli.nodeBinary && fs.existsSync(g.cli.nodeBinary)) return g.cli.nodeBinary;
  for (const p of [path.join(LOCALAPPDATA, 'Programs', 'Genspark Claw', 'Genspark Claw.exe'), 'C:\\Program Files\\Genspark Claw\\Genspark Claw.exe'])
    if (fs.existsSync(p)) return p;
  return null;
}

function findWorkspace() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(STATE, 'openclaw.json'), 'utf8'));
    const w = cfg && cfg.agents && cfg.agents.defaults && cfg.agents.defaults.workspace;
    if (w) return w;
  } catch {}
  try {
    const t = fs.readFileSync(path.join(STATE, 'openclaw.json'), 'utf8');
    const m = t.match(/workspace["']?\s*:\s*["']([^"']+)["']/);
    if (m) return m[1].replace(/\\\\/g, '\\');
  } catch {}
  return path.join(STATE, 'workspace');
}

const CLAW_EXE = findClawExe();
const DATA_DIR = platform.ensureDir(platform.defaultDataDir());
const LOGDIR = process.env.CLAW_LOG_DIR || (IS_WIN ? path.join(CLAW_ROOT, 'logs') : path.join(DATA_DIR, 'logs'));

module.exports = {
  IS_WIN,
  RUNTIME_DIR,
  STATE,
  SDIR: path.join(STATE, 'agents', 'main', 'sessions'),
  WORKSPACE: findWorkspace(),
  LOGDIR,
  CLAW_ROOT,
  CLAW_EXE,
  ASAR: CLAW_EXE ? path.join(path.dirname(CLAW_EXE), 'resources', 'app.asar') : null,
  UPD_DIR: IS_WIN ? path.join(LOCALAPPDATA, 'genclaw-updater', 'pending') : path.join(DATA_DIR, 'updater-pending'),
  GW_PORT: () => +(process.env.CLAW_GW_PORT || readGenclaw().port || (IS_WIN ? 28815 : 28816)),
  PORT: +(process.env.CLAW_STUDIO_PORT || 28900),
  DATA_DIR,   // Studio 自己的数据（改名/置顶、自检结果、上传文件）
};
