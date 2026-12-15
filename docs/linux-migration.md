# Claw Studio Linux 迁移方案（Alibaba Cloud Linux 4 LTS）

目标实例：阿里云中国香港 D 可用区，`ecs.e-c1m4.2xlarge`（8 vCPU / 32 GiB），Alibaba Cloud Linux 4 LTS 64 位，公网 `47.76.165.144`，私网 `172.21.174.62`，系统盘 ESSD 256 GiB，公网带宽 100 Mbps 按使用流量，实例 ID `i-j6c5ruc42du8bu9aiih`。

> 说明：实例详情截图只显示系统盘；部署前先在控制台确认是否已购/挂载数据盘（建议 1 TiB ESSD）。若没有，后续在控制台创建并挂载数据盘，再按“数据盘”一节初始化。

## 1. 架构总览

Windows 版本的 Windows 专属层（PowerShell、计划任务、conhost、explorer/cmd 启动、Win32 进程查询）在 Linux 上替换为：

| 能力 | Windows 原实现 | Linux 新实现 |
|---|---|---|
| 数据目录 | `D:\claw-runtime` + `%LOCALAPPDATA%\ClawStudio` | `/opt/claw-runtime` + `/var/lib/claw-studio`（可环境变量覆盖） |
| 网关守护 | 计划任务 + PowerShell `run-gateway.ps1` | systemd user service `claw-gateway.service` + `run-gateway.sh` |
| Studio 守护 | `launch.ps1` → `supervise.js` | systemd user service `claw-studio.service` → `run-studio.sh` → `supervise.js` |
| 进程列表/创建时间 | PowerShell `Get-CimInstance Win32_Process` | `/proc/<pid>/stat` + `/proc/stat` btime |
| 结束进程树 | `taskkill /T /F` | `/proc` 递归子进程 + SIGTERM/SIGKILL |
| 打开文件/链接 | `explorer.exe` / `cmd start` / `rundll32` | `xdg-open` |
| 目录选择器 | PowerShell WinForms | zenity（仅图形会话）；远程无 GUI 时返回取消，可手动输入路径 |
| 更新器 | schtasks/conhost/robocopy/netstat | `systemctl --user restart claw-gateway.service` / `ss` / `fs.cpSync` |
| 连接器 | `platform: 'win32'` | 按 `process.platform` 上报（linux） |
| 访问方式 | 本机浏览器 `--app` 窗口 | 本地浏览器经 SSH 隧道 / Tailscale / Cloudflare Tunnel 访问 `127.0.0.1:28900` |

服务只监听 `127.0.0.1`（28900 Studio、28816 OpenClaw Gateway）；阿里云安全组不要放行这两个端口，也不要暴露 3389（Linux 无 RDP）。

### 目录布局

```
/opt/claw-studio/              Claw Studio 源码（src、deploy、docs）
/opt/claw-runtime/             运行目录
  node/                        Linux Node.js 运行时（bin/node、lib/node_modules）
  openclaw/                    官方 OpenClaw 安装目录（Linux 上重新 npm install）
  connector/                   gw-new.mjs + node_modules（Linux 上重新 npm install）
  dsh/                         DeepSeek Harness 源码（Linux 上重新 pnpm install）
  state/                       OpenClaw 状态（openclaw.json、.env、agents、media 等）
  workspace/                   工作区
  dsh-home/                    DSH 数据
  bin/run-gateway.sh           Linux 网关启动脚本
/var/lib/claw-studio/          Studio 自有数据（settings.json、uploads、meta.json）
```

### 关键环境变量（systemd 单元内已设置）

| 变量 | 值 | 用途 |
|---|---|---|
| `CS_RUNTIME` | `/opt/claw-runtime` | 运行目录（Node、OpenClaw、connector、dsh、state） |
| `CLAW_STATE_DIR` | `/opt/claw-runtime/state` | 官方 OpenClaw 状态目录 |
| `CLAW_STUDIO_DATA_DIR` | `/var/lib/claw-studio` | Studio 数据目录 |
| `CLAW_STUDIO_PORT` | `28900` | Studio Web UI 端口 |
| `CS_OPENCLAW_PORT` | `28816` | 独立 OpenClaw 网关端口 |
| `OPENCLAW_STATE_DIR` | `/opt/claw-runtime/state` | 见 `run-gateway.sh` |
| `OPENCLAW_CONFIG_PATH` | `/opt/claw-runtime/state/openclaw.json` | 同上 |

`.env` 中的 `DEEPSEEK_API_KEY`、`OPENROUTER_API_KEY` 等由启动脚本逐行读入环境，避免进入 systemd 单元文件。

## 2. 已完成的代码改动

新增：
- `src/platform.js`：跨平台路径（runtime/data dir）、打开文件/链接、pid 创建时间、进程树终止、监听端口 PID、PATH 注入。
- `src/attach.js`：`[Attached files]` 与图片路径解析，同时支持 POSIX（`/opt/...`）和 Windows（`D:\...`）路径。
- `src/attach.test.js`：路径解析与平台工具单测。
- `deploy/linux/`：`install.sh`、`bin/run-gateway.sh`、`bin/run-studio.sh`、两个 systemd 用户服务单元。

修改（均保持 Windows 行为不变）：
- `src/config.js`：Linux 默认 STATE=`/opt/claw-runtime/state`、DATA_DIR=`/var/lib/claw-studio`（或 `CLAW_STUDIO_DATA_DIR`）；Genspark 探测仅在 Windows 启用。
- `src/server.js`：所有 PowerShell/taskkill/cmd/explorer/rundll32 调用改走 `platform`；`STUDIO_DATA` 改用 `C.DATA_DIR`；附件路径改用 `attach`；`NEW_RT` 改用 `platform.runtimeDir()`；`userEnv` 在 Linux 不调用 reg.exe。
- `src/backend-new.js`：runtimeDir/title 缓存路径跨平台；附件过滤支持 POSIX 路径。
- `src/backend-dsh.js`、`src/dsh/config.js`：路径与 Node PATH 跨平台。
- `src/gw.js`、`gw-new.mjs`（`runtime-setup/` 与 `D:\claw-runtime\connector\` 两份）：token 文件用 `path.join`；客户端 platform 动态取值；connector 默认 runtime 路径区分平台。
- `src/supervise.js`：日志目录改用平台数据目录。
- `src/oc-update.js`、`src/oc-update-run.js`：Linux 使用 Linux Node 路径、`ss` 查监听 PID、进程树终止、`systemctl --user` 重启网关、`fs.cpSync` 备份。
- `src/selftest.js`：Linux 跳过 Genspark 桌面专用检查（不执行 cmd.exe/reg.exe）。

本地已通过：
- 全部 JS 语法检查（`node --check`）；
- 单元测试 `node --test src/attach.test.js src/backend-new.test.js src/genteam.test.js src/rulecheck.test.js src/secretscan.test.js`：14/14 通过；
- Windows 下 `server.js` 冒烟启动（备用端口 28951，`/api/ping` 200）。

## 3. 在阿里云 ECS 上部署

### 3.1 基础准备（root 登录后）

```bash
# 系统更新、基础工具
dnf -y update
dnf -y install tar unzip rsync curl ca-certificates

# 创建专用用户
id claw >/dev/null 2>&1 || useradd --create-home --shell /bin/bash claw
```

安装 Node.js 24 Linux x64（本机版本 v24.22.3）到运行目录，使 `/opt/claw-runtime/node/bin/node` 存在：

```bash
mkdir -p /opt/claw-runtime/node
# 从 nodejs.org 下载 node-v24.22.3-linux-x64.tar.xz，然后：
tar -xJf node-v24.22.3-linux-x64.tar.xz --strip-components=1 -C /opt/claw-runtime/node
/opt/claw-runtime/node/bin/node -v   # 应输出 v24.22.3
```

### 3.2 数据盘（若已购数据盘）

```bash
lsblk -f   # 确认数据盘设备（如 /dev/vdb）
mkfs.ext4 /dev/vdb
mkdir -p /opt/claw-runtime
mount /dev/vdb /opt/claw-runtime
# 用 blkid /dev/vdb 取 UUID，写入 /etc/fstab：
# UUID=<uuid> /opt/claw-runtime ext4 defaults,nofail 0 2
```

> 若数据盘未购买：在 ECS 控制台创建 ESSD 数据盘并挂载到同一实例，再执行上面步骤；或先用系统盘 256 GiB（state+workspace 目前约 1.4 GiB，但视频/媒体会增长，建议加数据盘）。

### 3.3 迁移运行数据（不要直接复制 Windows 的 node_modules）

在本地 Windows 打包并上传（经 Tailscale/SCP/OSS 或阿里云控制台文件传输）：
- 需要复制：`D:\claw-runtime\state`（含 `openclaw.json`、`.env`、agents、media、claw-studio、claw-studio-dsh 等）、`D:\claw-runtime\workspace`、`D:\claw-runtime\dsh-home`。
- 需要复制源码：`D:\claw-runtime\dsh`（不带 node_modules）、`D:\claw-runtime\openclaw\package*.json`、`D:\claw-runtime\connector`（`gw-new.mjs`、`package*.json`）。
- 不要复制：`D:\claw-runtime\node`（Windows exe）、各家 `node_modules`（含 Windows 原生二进制，如 esbuild/tsx 会依赖平台包）。
- Studio 数据：复制本地 `C:\Users\<你>\AppData\Local\ClawStudio\settings.json`（确认包含 `"backend":"new"`）、`meta.json`、`uploads`（可选）到 `/var/lib/claw-studio/`。
- 安全：`chmod 600 /opt/claw-runtime/state/.env`；不要把私钥/密钥输出到日志或聊天。

在 ECS 上安装 Linux 依赖（Node 24 / npm）：

```bash
cd /opt/claw-runtime/openclaw && npm install --omit=dev --no-audit --no-fund
cd /opt/claw-runtime/connector && npm install --no-audit --no-fund
cd /opt/claw-runtime/dsh && corepack enable && pnpm install --frozen-lockfile
```

（若官方 OpenClaw 已改为全局包或不同结构，以 `openclaw/node_modules/openclaw/openclaw.mjs` 存在为准。）

修正 `state/openclaw.json` 中唯一发现的 Windows 路径：把 `D:\\claw-runtime\\workspace` 改为 `/opt/claw-runtime/workspace`；再全量检查：

```bash
grep -nE '[A-Za-z]:[\\/]' /opt/claw-runtime/state/openclaw.json || true
```

### 3.4 放置 Claw Studio 源码并安装服务

在本地把 `D:\claw-studio` 的 `src`、`deploy`、`docs`、`README.md`、`LICENSE` 上传到 ECS `/opt/claw-studio`（不要带 Windows 的 .git 状态也可；保持 src 完整）。

```bash
cd /opt/claw-studio
bash deploy/linux/install.sh
```

安装脚本会：创建 `claw` 用户、复制源码到 `/opt/claw-studio`、安装启动脚本到 `/opt/claw-runtime/bin`、写 systemd 用户单元到 `/home/claw/.config/systemd/user/`、启用 linger 并启动 `claw-gateway.service` 与 `claw-studio.service`。

### 3.5 启动与验证

```bash
runuser -u claw -- env XDG_RUNTIME_DIR=/run/user/$(id -u claw) systemctl --user status claw-gateway.service claw-studio.service
curl -s http://127.0.0.1:28816/health          # 期望 200
curl -s http://127.0.0.1:28900/api/ping        # 期望 {"ok":true,...}
curl -s 'http://127.0.0.1:28900/api/backends?backend=new'
journalctl --user -u claw-gateway.service -n 100 --no-pager   # 用 claw 用户执行
```

首次连接新网关可能触发设备配对：查看网关日志并按 OpenClaw 要求执行 `openclaw devices approve <id>`（或从 Studio 的配对提示处理）。确认 `/api/backends?backend=new` 中 `new.state=ready`，浏览器经隧道访问 Studio 发一条测试消息。

### 3.6 远程访问（推荐 Tailscale 或 Cloudflare Tunnel）

- Tailscale：ECS 与你的电脑安装并登录同一账号，直接访问 `http://<ECS Tailscale IP>:28900`；SSH 也可只走 Tailscale。
- Cloudflare Tunnel：ECS 安装 cloudflared，映射 `http://127.0.0.1:28900` 到你自己的域名，并加 Cloudflare Access 邮箱白名单。
- 阿里云安全组：仅允许你的管理 IP 访问 SSH（22），**不要**放行 28900/28816；必要时可关闭公网 SSH，改用 Workbench/VNC。

### 3.7 重启自愈检查

```bash
reboot
# 重新登录后 1–2 分钟：
runuser -u claw -- env XDG_RUNTIME_DIR=/run/user/$(id -u claw) systemctl --user is-active claw-gateway.service claw-studio.service
curl -s http://127.0.0.1:28816/health
curl -s http://127.0.0.1:28900/api/ping
```

## 4. 已知限制与注意事项

- Genspark Claw 桌面后端在 Linux 不可用（Windows-only）；Linux 只使用 `new`（官方 OpenClaw）与 `dsh` 后端。相关“积分/更新/gsk/启动器”检查在 Linux 自动跳过。
- Studio 的“打开/显示文件”操作在无桌面 ECS 上调用 xdg-open 不会弹出可见窗口（返回成功但无桌面效果）；文件仍可通过浏览器下载/预览。
- 文件夹选择器在无图形会话的 ECS 上返回取消；请直接使用前端的手动路径输入（或新建对话时在 Web 表单里填路径）。
- 历史会话里旧的 Windows 路径（D:\...）在 Linux 上不会存在；新会话/新附件会使用 POSIX 路径。如需让旧会话附件可访问，需另行迁移并在 openclaw 配置中改写。
- `/opt/claw-runtime/state`、`/var/lib/claw-studio` 需要归 `claw` 用户所有；`.env` 权限 600。
- 网关/Studio 都只监听 127.0.0.1；必须通过隧道访问，不能直接把 28900 暴露公网。
- 首次启动前确认 `settings.json` 的 `backend` 为 `"new"`（否则默认可能沿用旧 Genspark 路由）。

## 5. 回滚

保持本地 Windows 环境不动；若 Linux 部署失败：
1. 在 ECS 停止并禁用 `claw-gateway.service`、`claw-studio.service`；
2. 本地重新启用原计划任务 `ClawStudio Independent OpenClaw Gateway`/launch.ps1；
3. 本地继续使用原有 `D:\claw-runtime` 数据。不要同时运行两端网关（端口/状态会分叉）。


## 6. 首次部署实测补充（2026-12-15）

本次在阿里云 ECS（`ecs.e-c1m4.2xlarge`，Alibaba Cloud Linux 4，256 GiB 系统盘、无数据盘）已完成首次部署并验证成功，过程中确认了以下额外步骤：

1. **源码目录必须包含 `skills/`**：`src/genteam.js` 依赖 `../skills/genteam/scripts/board.cjs`；源码归档/安装必须包含 `skills/`。
2. **清理 Windows 代理环境**：本地 `state/.env` 和 `state/openclaw.json` 的 `env.vars` 中有 `HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:15236`、`NODE_USE_ENV_PROXY=1`。Linux 上该代理不存在，会阻断 API 调用；部署时删除这些代理键（保留 `NO_PROXY` 即可）。`openclaw.json` 的 `agents.defaults.workspace` 需改为 `/opt/claw-runtime/workspace`。
3. **Google Vertex ADC**：`GOOGLE_APPLICATION_CREDENTIALS` 原为 Windows 路径；上传 ADC JSON 到 `/opt/claw-runtime/state/gcloud-adc.json`，更新 `.env` 中该变量，并 `chmod 600`。
4. **清除跨机 gateway 所有权租约**：从 Windows 复制 `state/state/openclaw.sqlite` 后，`state_leases` 表仍记录旧主机 `LAPTOP-F7SC8E10` 的 gateway owner，网关会报 “cannot verify Gateway ownership” 拒绝启动。部署前在停止服务状态执行：
   ```bash
   /opt/claw-runtime/node/bin/node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('/opt/claw-runtime/state/state/openclaw.sqlite');db.prepare(\"delete from state_leases where scope='gateway-owner' and lease_key='global'\").run();db.close()"
   ```
5. **权限**：归档解压后目录多为 0777，OpenClaw 会拒绝 world-writable 的凭证目录/插件目录（Client credential directory is unsafe / blocked plugin candidate）。需 `chmod -R go-w /opt/claw-runtime/state /opt/claw-runtime/workspace /opt/claw-runtime/dsh-home /opt/claw-studio /var/lib/claw-studio`，`chmod 700` 保护 state、credentials、client、control、agents 等敏感目录，`.env`/`openclaw.json`/`gcloud-adc.json` 600。
6. **DSH 运行时**：源码仓库缺少 `patches/*.patch`，`pnpm install --frozen-lockfile` 会报 `ERR_PNPM_PATCH_NOT_FOUND`。改用官方 npm 包（固定版本）：
   ```bash
   mkdir -p /opt/claw-runtime/dsh-pkg && cd /opt/claw-runtime/dsh-pkg
   echo '{"name":"claw-dsh-runtime","private":true}' > package.json
   npm install @deepseek-ai/dsh@0.2.3-alpha.4 --no-audit --no-fund
   npm install-scripts approve @deepseek-ai/dsh-subprocess-local koffi node-pty protobufjs
   npm rebuild @deepseek-ai/dsh-subprocess-local koffi node-pty protobufjs
   ```
   systemd 单元已设置 `DSH_BIN=/opt/claw-runtime/dsh-pkg/node_modules/@deepseek-ai/dsh/lib/bin.js`；`backend-dsh.js` 也会自动探测该路径。
7. **npm 11 install scripts**：安装 OpenClaw / DSH 包时 npm 默认不执行依赖 install scripts；需在对应目录执行 `npm install-scripts approve esbuild protobufjs openclaw @google/genai`（或等价列表）后 `npm rebuild <pkgs>`。
8. **AccessKey 使用**：本次通过 Workbench CLI/阿里云 API 使用了临时 RAM AccessKey；部署完成后请在 RAM 控制台禁用/删除该 AccessKey 并轮换密钥。

部署完成后验收结果：`claw-gateway.service` 与 `claw-studio.service` 均为 active；`127.0.0.1:28816/health` 返回 live；`127.0.0.1:28900/api/ping` 返回 ok；`/api/backends?backend=new` 中 `new.state=ready`；模型列表与会话列表可读。
