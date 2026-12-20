// Claw Studio 配置：DeepSeek Harness 底座
// 环境变量：DSH_HOME（默认 ~/.dsh）、DSH_BIN（dsh 可执行入口 .js；缺省用 npx @deepseek-ai/dsh）、
//           CS_PROVIDER / CS_MODEL（默认 deepseek-official / deepseek-flash）、CS_WORKSPACE、CLAW_STUDIO_PORT
'use strict';
const path = require('path'), os = require('os'), fs = require('fs');
const platform = require('../platform');

function build(env = process.env) {
  const LOCALAPPDATA = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const defaultData = env.CLAW_STUDIO_DATA_DIR || env.CS_DATA_DIR || platform.defaultDataDir();
  const DSH_HOME = path.resolve(env.DSH_HOME || path.join(os.homedir(), '.dsh'));
  const DATA_DIR = path.resolve(env.CS_DATA_DIR || defaultData);
  return {
    DSH_HOME,
    SESSIONS_ROOT: path.join(DSH_HOME, 'sessions'),
    ATTACH_ROOT: path.join(DSH_HOME, 'attachments', 'v1'),
    SKILL_DIRS: [path.join(DSH_HOME, 'skills'), path.join(os.homedir(), '.agents', 'skills')],
    DSH_BIN: env.DSH_BIN || null,
    DSH_SOURCE: env.DSH_SOURCE ? path.resolve(env.DSH_SOURCE) : null, // DSH 源码仓库根目录（未编译时用）
    PROFILE: env.CS_PROFILE || 'sdk',
    PROVIDER: env.CS_PROVIDER || 'deepseek-official',
    MODEL: env.CS_MODEL || 'deepseek-flash',
    WORKSPACE: path.resolve(env.CS_WORKSPACE || path.join(DSH_HOME, 'workspace')),
    PORT: +(env.CLAW_STUDIO_PORT || 28900),
    DATA_DIR,
  };
}

// 收集 --patch 叠加文件（按应用顺序：模型目录 → 内置 patches/ → 用户目录 CS_DSH_PATCH_DIR）
function collectPatches(cfg, env = process.env) {
  const out = [], seen = new Set();
  const add = f => { try { if (!fs.statSync(f).isFile()) return; const p = path.resolve(f); if (!seen.has(p)) { seen.add(p); out.push(p); } } catch {} };
  add(path.join(__dirname, 'deepseek-models.patch.yml'));
  const dirs = [path.join(__dirname, 'patches'), env.CS_DSH_PATCH_DIR || path.join(cfg.DATA_DIR, 'dsh-patches')];
  for (const d of dirs) {
    let names; try { names = fs.readdirSync(d).filter(n => /\.ya?ml$/i.test(n)).sort(); } catch { continue; }
    for (const n of names) add(path.join(d, n));
  }
  return out;
}

// 怎么启动 dsh 运行时：显式 DSH_BIN → node <bin>；否则 npx -y @deepseek-ai/dsh
function launchSpec(cfg, env = process.env) {
  // 官方 DeepSeek 模型目录（v4-pro / flash / flash-vision-exp），走用户自己的 DEEPSEEK_API_KEY
  const patches = collectPatches(cfg, env);
  const args = ['--profile', cfg.PROFILE, ...patches.flatMap(p => ['--patch', p])];
  const e = Object.assign({}, env, { DSH_HOME: cfg.DSH_HOME });
  if (cfg.DSH_BIN) return { command: process.execPath, args: [cfg.DSH_BIN, ...args], env: e };
  // 源码仓库：照搬官方 packages/sdk/client/src/launch.ts 的源码启动方式
  if (cfg.DSH_SOURCE) {
    const R = cfg.DSH_SOURCE, cli = path.join(R, 'apps', 'cli');
    const loader = require('url').pathToFileURL(path.join(R, 'node_modules', 'tsx', 'dist', 'esm', 'index.mjs')).href;
    e.TSX_TSCONFIG_PATH = path.join(cli, 'tsconfig.json');
    return { command: process.execPath, args: ['--import', loader, path.join(cli, 'src', 'bin.ts'), ...args, '--patch', path.join(cli, 'src', 'sdk-source.cordis.patch.yml')], env: e, cwd: R };
  }
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  return { command: npx, args: ['-y', '@deepseek-ai/dsh', ...args], env: e, shell: process.platform === 'win32' };
}

const cfg = build();
try { fs.mkdirSync(cfg.DATA_DIR, { recursive: true }); } catch {}
module.exports = Object.assign({ build, launchSpec, collectPatches }, cfg);
