# MyLuLu 统一执行文档

这份文档交给一个执行 Agent 使用。目标是从当前可用的飞书 + DSH + Codex MVP 继续完成后续能力。Orca Worker 不在本轮范围内。

执行 Agent 需要逐阶段完成、测试、更新 `docs/handoff.md`，再进入下一阶段。不要把设计完成、离线测试通过和真实飞书验收混在一起记录。

## 0. 当前基线

开始前确认以下事实。若工作区已经有实现，保留现有修改并从未完成项继续。

- 飞书私聊长连接和文本回复已完成。
- DSH Coordinator 已使用独立的 `mylulu-bot` Profile。
- DSH 多轮会话、重启恢复和 `/new` 已完成。
- `SOUL.md`、`MEMORY.md`、`/remember`、`/memory`、`/forget` 已完成。
- Codex Worker 已实现，使用独立 Git worktree 和 `tasks.json`。
- 现有自动化测试应保持全部通过，当前基线为 85 项。
- Codex Worker 的真实飞书命令仍需用户确认。
- 当前可能有一个正式 `npm start` 进程，禁止启动第二个飞书监听进程。

开始命令如下：

```sh
cd /Users/hh/Desktop/joker/MyLuLu
export ORCA_BACKGROUND_LAUNCH=1
npm run build
npm test
```

如果基线失败，先记录原因并修复回归，再进入新阶段。

## 1. 必须遵守的边界

- 只修改 `/Users/hh/Desktop/joker/MyLuLu`。
- 保持 `/Users/hh/Desktop/joker/orca` 不变。
- 复用已安装的 `dsh` 和 `codex`，不要复制或修改它们的源代码。
- 不修改已有 `desktop`、`acp`、`headless` DSH Profile。
- Coordinator 使用 `mylulu-bot`，DSH Worker 使用后续新增的 `mylulu-worker`。
- 所有凭证来自环境或宿主凭证库，不把密钥、聊天原文、原始事件或 `.env` 写入仓库。
- 单人本地使用，不增加登录、配对、角色、审批或复杂权限系统。
- 长驻、定时任务和 Worker 都必须有离线测试。
- 只有真实飞书或真实本机命令验证过的能力，才能在交接中标记为真实完成。
- 每阶段结束必须运行 `npm run build` 和 `npm test`。

## 2. 阶段总览

```text
E0  基线与 Codex 飞书验收
  -> E1  DSH Worker 与统一 Worker 后端
  -> E2  Worker 主动进度通知
  -> E3  macOS launchd 后台常驻
  -> E4  一次性与每日定时任务
  -> E5  飞书任务卡片
  -> E6  飞书附件
  -> E7  飞书群聊与线程
```

每阶段都必须保留普通文本聊天、会话恢复、长期记忆和既有 Codex Worker 回归测试。

## 3. E0 · 基线与 Codex 飞书验收

### 目标

确认当前 Codex Worker 已经能从飞书使用。这个阶段不增加新架构。

### 真机操作

在真实飞书私聊中依次验证：

```text
/task <项目绝对路径> :: 创建一个临时的健康检查函数并补充测试
/status
/status <任务 ID>
/result <任务 ID>
/stop <任务 ID>
```

使用测试仓库或安全的临时项目，不能直接让 Worker 修改 MyLuLu 主工作区。

### 验收

- `/task` 立即返回任务 ID。
- Codex 只修改独立 worktree。
- 原项目工作区保持干净。
- `/status` 能看到状态变化。
- `/result` 能看到结果摘要和 worktree 路径。
- `/stop` 能终止运行中的任务。
- 失败、超时和重启后的 `needs-review` 状态可查询。

将真实结果写入 `docs/handoff.md`。通过前不要把 E0 标记为完成。

## 4. E1 · DSH Worker 与统一 Worker 后端

### 目标

让 DSH 同时承担 Coordinator 和 Worker 两种角色，Codex 与 DSH 使用同一套任务生命周期。

### 运行隔离

Coordinator 保持现有配置：

```text
DSH_PROFILE=mylulu-bot
DSH_HOME=~/.dsh/mylulu-bot
BOT_HOME=~/.mylulu
```

DSH Worker 新增独立配置：

```text
DSH_PROFILE=mylulu-worker
DSH_HOME=~/.dsh/mylulu-worker
```

Coordinator 和 Worker 不共享 session。每个任务使用独立 Git worktree、独立 DSH session 和独立任务记录。

### 代码任务

- 定义 `WorkerBackend`、`WorkerSpec`、`WorkerHandle`、`WorkerStatus`、`WorkerResult`。
- 把现有 Codex 实现接入 `WorkerDispatcher`，保持既有命令兼容。
- 新增 `DshWorkerBackend`。
- DSH Worker 使用 `dsh --profile mylulu-worker --json`。
- DSH Worker 的 cwd 固定为任务 worktree。
- 任务描述通过 stdin 或已验证的参数传入，禁止拼接 shell 命令。
- `tasks.json` 增加 `backend` 和 `workerSessionId` 字段。
- 扩展命令：

```text
/task --backend=dsh <项目路径> :: <任务描述>
/task --backend=codex <项目路径> :: <任务描述>
/status [任务 ID]
/stop <任务 ID>
/result <任务 ID>
```

### 离线验收

- 用临时 Git 仓库和假的 DSH 可执行文件测试启动、成功、失败、停止和超时。
- 确认 DSH Worker 只在独立 worktree 读写。
- 确认原项目和 Bot Home 没有改动。
- 确认任务状态可跨进程读取。
- 确认未完成任务重启后标记 `needs-review`，不会自动重跑。
- 保持现有 Codex 测试全部通过。

### 真实验收

用临时 Git 仓库执行无害任务：

```text
创建一个文本文件，写入 DSH_WORKER_OK，然后运行一个本地测试命令。不要访问其他目录。
```

确认 DSH Worker 返回 session ID、最终结果和正确状态。真实结果写入交接文档。

## 5. E2 · Worker 主动进度通知

### 目标

任务完成后自动回复原始飞书会话，减少手动执行 `/status` 和 `/result`。

### 代码任务

- 抽象 `TaskNotifier`，注入原始 `chatId` 和任务 ID。
- `/task` 启动后立即发送任务编号和状态。
- 长任务最多发送一次等待提示，避免定时刷屏。
- Worker 完成、失败、停止或变为 `needs-review` 时主动发送一次最终消息。
- 在任务记录中保存最小的通知状态，避免重复通知。
- 通知失败不能重新运行 Worker，也不能覆盖任务结果。
- 先使用纯文本，任务卡片放在 E5。

### 验收

- 启动任务后自动收到启动消息。
- 任务结束后无需 `/result` 即收到结果摘要。
- 失败和停止各收到一条明确消息。
- 重复完成事件只发送一条通知。
- 发送失败时仍能用 `/result` 查到结果。

## 6. E3 · macOS launchd 后台常驻

### 目标

让 MyLuLu 在用户登录后自动启动，异常退出后恢复，并保持单实例。

### 代码任务

- 增加 launchd 用户服务模板，例如 `com.jokersdh.mylulu.plist`。
- 增加 `npm run service:install`。
- 增加 `npm run service:uninstall`。
- 增加 `npm run service:status`。
- 服务启动正式模式，不启动 Echo 模式。
- 工作目录固定为 MyLuLu 项目。
- 日志写入 `~/.mylulu/logs/`。
- 凭证不写入 plist，继续从环境或受保护凭证文件读取。
- 通过单实例锁或等效机制防止重复监听。
- 设置重启退避，避免失败时快速循环拉起。
- 服务运行遵守 `ORCA_BACKGROUND_LAUNCH=1`，不打开桌面窗口。

### 验收

- 手动安装后服务能启动正式 Bot。
- 登录后能自动启动并连接飞书。
- 进程异常退出后能重新启动。
- 卸载命令能移除服务。
- 手动停止不会造成两个实例同时运行。
- 日志不包含凭证、聊天原文和完整堆栈。

## 7. E4 · 定时任务

### 第一版范围

只实现一次性任务和每日任务：

```text
/schedule 2026-12-30 09:00 :: 生成昨日工作摘要
/schedule daily 09:00 :: 检查 MyLuLu 的测试状态
/schedules
/unschedule <任务 ID>
```

默认使用 DSH，可显式指定 `backend=dsh` 或 `backend=codex`。

### 代码任务

- 使用 `~/.mylulu/schedules.json` 保存计划、时区、下次触发时间和状态。
- 进程内调度器每分钟检查一次到期计划。
- 触发时复用普通 DSH 调用或 Worker Dispatcher。
- 以计划 ID 和触发时间去重。
- 记录最近一次执行结果和错误摘要。
- 重启后只补执行明确允许补执行的计划。
- 调度器异常不能影响普通飞书聊天。

### 验收

- 一次性任务只执行一次。
- 每日任务按指定时区执行。
- 重启不会重复执行同一时间点。
- 删除计划后不再执行。
- 结果主动回到创建计划的 chat。
- 调度状态可跨进程恢复。

## 8. E5 · 飞书任务卡片

### 目标

让 Worker 任务状态和操作在一张卡片里完成。

### 代码任务

- 任务启动、运行、完成、失败和 `needs-review` 时更新同一张卡片。
- 卡片包含任务 ID、后端、状态、项目路径、结果摘要和 worktree 路径。
- 增加停止任务和查看结果按钮。
- 回调绑定任务 ID 和原始 chat。
- 回调重复点击必须幂等，最终状态以 `tasks.json` 为准。
- 卡片发送失败时回退到纯文本通知。

### 验收

- 启动真实 Worker 后看到任务卡片。
- 状态变化更新同一张卡片，不连续创建重复卡片。
- 停止按钮能停止任务。
- 查看结果按钮能返回结果。
- 回调失败或重复点击不会重复启动或停止任务。

## 9. E6 · 飞书附件

### 第一版范围

先支持图片和普通文件，不扩展复杂格式转换。

### 代码任务

- 订阅图片和文件消息事件。
- 下载附件到 `~/.mylulu/inbox/<message-id>/`。
- 限制文件大小和允许的类型。
- 附件不能写入项目主工作区。
- 将附件路径加入 DSH 或 Worker 当前任务上下文。
- 下载失败时不启动 Worker，并返回原因。
- 按保留策略清理临时附件。

### 验收

- 发送图片后，Bot 能在回答中引用该图片。
- 发送文本文件后，Bot 能读取其内容并回答问题。
- 附件路径不会出现在仓库提交中。
- 超过大小或不支持的类型收到清晰提示。
- 下载失败不会产生半启动任务。

## 10. E7 · 飞书群聊与线程

### 第一版范围

群聊只在明确 @MyLuLu 时触发，保持单人使用习惯，不增加角色系统。

### 代码任务

- 接收群聊消息和 @ 信息。
- 没有 @MyLuLu 的消息直接忽略。
- 会话键改为 `chatId + threadId`，与私聊会话隔离。
- Worker 任务同样绑定 chat 和 thread。
- 回复发回原线程。
- 群聊消息去重继续使用 message ID。

### 验收

- 群聊中没有 @MyLuLu 的消息不会触发回答。
- @MyLuLu 后能正确回答。
- 不同线程的 DSH session 不会混用。
- `/status`、`/result`、`/stop` 只能操作当前线程可见的任务。
- 私聊功能不受群聊事件影响。

## 11. 统一测试要求

每阶段都需要：

- TypeScript 编译通过。
- 既有测试全部通过。
- 新增失败路径测试。
- 新增重启和重复事件测试。
- 对真实能力分别记录模拟结果和真机结果。
- 不在测试中使用真实聊天正文和真实凭证。
- 不启动第二个飞书监听进程。

最终检查命令：

```sh
export ORCA_BACKGROUND_LAUNCH=1
npm run build
npm test
git diff --check
```

## 12. 交接要求

执行 Agent 完成每个阶段后必须更新 `docs/handoff.md`：

- 阶段状态
- 修改文件
- 自动化测试数量和结果
- 真实 DSH、Codex 或飞书验收结果
- 尚未验证的能力
- 当前运行进程和启动方式
- 下一阶段入口

没有真实验证的项目写成“离线通过”或“待真机验收”，不要写成“已完成”。

Orca Worker 不在这份执行文档中。后续是否加入 Orca，等 DSH Worker、Codex Worker、通知、常驻和定时任务稳定后再单独评估。
