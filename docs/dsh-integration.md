# DeepSeek Harness 集成说明（Claw Studio）

本文记录 2026-12-20 对 DSH 后端的 5 项增强，均只作用于 `backend=dsh`（不影响官方 OpenClaw / GenTeam 后端）。

## 1. 回合完成状态以持久事件为准
- 监听 SDK 的 `session.query.completed`（命令型输入如 `/plan`、`/goal`），使用其中的 `finalResponse` / `finishReason`。
- 普通提问在 `session.status=idle` 时从 DSH 的持久会话日志（`session.jsonl`）回读最近一轮的 `assistant/message` 与 `turn/end`（错误/中止原因），而不是只依赖实时增量的累积文本。
- 每个 run 只允许 finalize 一次，避免重复 final；实时通知漏事件时最终回复仍完整。

## 2. 缓存安全上下文
- DSH 自身把动态运行时信息（时间、工作目录）作为缓存安全的 `PromptContext`（追加在历史之后的 user 角色快照），只有变化时才写入；系统提示词保持稳定前缀。
- Claw Studio 不向 DSH 注入每轮变化的系统提示词；自检新增「缓存安全上下文」检查，确认 `deepseek-models.patch.yml` 里默认 `deepseek-flash` 声明了 `systemPromptUpdate: in-history` 与 `toolUpdate: addition-only`。
- 现有 `/api/ctxcost`、`/api/perf` 已按 DSH 事件统计 `cacheReadTokens` / `cacheWriteTokens` 并在前端显示命中率。

## 3. 暖运行时复用（单活跃回合隔离）
- 运行时不按“每个 session 一个进程”常驻，而是按模型保活一个暖进程池：
  - 同一时刻每个运行时只服务一个活跃回合，`/api/abort` 只停当前会话所在的运行时，不影响其他会话。
  - 回合结束（idle）后会话从运行时脱离，进程按 `IDLE_MS` 保留在暖池，下一轮或同模型的另一个会话可直接复用，减少冷启动。
  - 每个会话的工作目录在每次 attach 时同步（`session/working-directory/set`）。

## 4. 定时任务面板只读展示
- 读取 `<DSH_HOME>/storages/schedule.json`（dsh-schedule 的 JSON 后端），把 cron/every/at/daily/weekly/rrule 映射成 Claw Studio 定时任务面板能展示的结构。
- `GET /api/cron` 返回 `readOnly: true, source: 'dsh-schedule', hint`；前端显示“只读”与提示，不再给可点击的操作按钮。
- `GET /api/cron/runs?id=` 返回该任务的投递记录（DSH 的 receipt 只确认投递到会话收件箱，不代表模型执行结果）。
- 创建/修改/立即运行仍由 DSH 自己负责（dsh web 的「自动化任务」或 Agent 的 `schedule_*` 工具）；`POST /api/cron` 返回 501 并说明原因。
- MCP 客户端、Agent Teams、子智能体、沙箱/审批策略由 `@deepseek-ai/dsh-sdk-app` 组合包原生挂载，集成直接沿用。

## 5. 可分层、可版本化的配置 patch
- `src/dsh/config.js` 的 `launchSpec` 按顺序收集并重复传 `--patch`：
  1. `src/dsh/deepseek-models.patch.yml`（官方模型目录，含视觉模型与缓存安全能力声明）
  2. `src/dsh/patches/*.yml`（Claw Studio 内置 patch 层，按文件名字典序）
  3. `CS_DSH_PATCH_DIR` 或 `<DATA_DIR>/dsh-patches/*.yml`（用户自定义层，按文件名字典序）
- 内置层当前为显式空数组 `[]`，需要固定某项 DSH 行为时直接添加带 `id` 的覆盖条目即可；无需改 DSH 源码或 Studio 代码。
