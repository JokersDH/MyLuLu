# MyLuLu Computer Executor 与 Ticket 架构实施计划

## 执行目标

在现有 Feishu + DSH Coordinator + DSH/Codex Worker 的基础上，完成 Superagent 启发的下一阶段架构：

```text
Feishu Source
  → DSH Coordinator
  → Ticket
  → Assignment
  → DSH / Codex / Computer Executor
  → Report
  → Outbox
  → 原始 Thread
```

本轮的第一目标是 Computer Executor，让用户可以通过飞书自然语言直接查看和操作用户指定的电脑目录。第二目标是把当前 `tasks.json` Worker 兼容层演进成 Ticket/Assignment 生命周期。第三目标是统一普通回复、任务通知、计划回执和卡片更新的 Outbox。

团队 Source 只保留设计接口，本轮不实现复杂团队权限、审批、GitHub Source 或 Orca Worker。

## 接手要求

开始前读取：

- `AGENTS.md`
- `docs/architecture.md`
- `docs/handoff.md`
- `docs/implementation-plan.md`
- `docs/execution-plan-natural-language.md`
- `docs/lulu-user-guide.md`

当前基线：

- Feishu 私聊、群线程、附件、卡片和 launchd 已有实现。
- DSH Coordinator、DSH Worker、Codex Worker、自然语言工具和项目注册表已实现。
- 当前自动化测试基线为 `241/241`。
- 当前可能有一个正式 launchd 进程，禁止启动第二个飞书监听器。
- 保留所有已有未提交修改，不回退、不清理、不自动推送已有工作。
- `/Users/hh/Desktop/joker/orca` 保持不变。
- 不修改 `desktop`、`acp`、`headless` 等既有 DSH Profile。
- 所有 Agent 命令设置 `ORCA_BACKGROUND_LAUNCH=1`。

开始时记录：

```sh
export ORCA_BACKGROUND_LAUNCH=1
git status --short --branch
git log -1 --oneline
npm run build
npm test
npm run service:status
```

## 设计边界

### Workspace 模式

现有 Codex/DSH Worker 继续使用 Workspace 模式。

- 目标通常是 Git 仓库。
- 从已提交 HEAD 创建独立 worktree。
- 主工作区未提交内容不可见。
- 改动保留在 worktree。
- 不自动合并、推送或删除 worktree。

### Computer 模式

新增 Computer Executor，支持用户指定的任意目录。

- 目标可以是非 Git 目录。
- cwd 由用户明确指定，或由项目注册表解析。
- 可以列目录、读文件、写文件和执行本地命令。
- 使用当前 macOS 用户身份运行。
- 不默认提升 root。
- 需要在 macOS 完全磁盘访问权限中授权实际运行的 Node、DSH 和 Codex 程序。
- 工作范围、目录、来源消息和 Ticket ID 必须记录。
- 普通聊天仍由 Coordinator 处理，不直接开放自由 shell。

推荐新增配置：

```text
COMPUTER_ACCESS_MODE=enabled
COMPUTER_WORKING_ROOT=/Users/hh
DSH_PROFILE=mylulu-computer
DSH_HOME=~/.dsh/mylulu-computer
```

`COMPUTER_WORKING_ROOT` 是默认解析根，不应该限制用户访问已经明确授权的绝对路径。路径必须经过真实路径解析，拒绝不存在路径、路径穿越和无法访问的目标，并把错误返回给用户。

## 阶段 C1 · Computer Executor

### 目标

让用户可以用自然语言操作任意用户目录，不要求目录是 Git 仓库。

### 任务

- 新增 `src/workers/computer.ts`。
- 复用现有进程组、超时、停止和安全错误处理。
- 支持 `backend=computer` 和 `accessMode=computer`。
- `WorkerSpec` 增加：

```ts
type WorkerSpec = {
  backend: 'dsh' | 'codex' | 'computer'
  accessMode: 'workspace' | 'computer'
  projectPath?: string
  workDirectory: string
  instruction: string
  chatId: string
  threadId?: string
  sourceMessageId?: string
}
```

- Computer Executor 需要有能力执行目录查看、文件读取、文件写入和本地命令。
- 不通过模型自由拼接 shell。命令由结构化工具或受控的 Executor 进程执行。
- 任务启动时保存实际 `workDirectory`，任务结果中返回工作目录、修改摘要和命令测试结果。
- 终止时停止整个进程组。
- 重启时运行中的 Computer Ticket 标记为 `needs-review`，不自动重跑。

### 离线验收

用临时普通目录和临时 Git 仓库分别验证：

- 非 Git 目录可以列出和修改文件。
- Git 目录在 Computer 模式直接工作，不创建 worktree。
- Workspace 模式仍创建独立 worktree。
- 路径带空格可以工作。
- 不存在目录和越界路径被拒绝。
- `/stop` 能终止命令和子进程。
- 任务超时能够回收进程组。
- Bot Home、任务记录和主项目不会被错误覆盖。

### 真实验收

只用临时目录执行：

```text
列出 /Users/hh/Desktop 下的目录，只读，不修改文件。
```

然后：

```text
在 /Users/hh/Desktop/mylulu-computer-test 中创建一个文本文件，写入 COMPUTER_OK，然后读取并汇报内容。
```

确认文件确实出现在目标目录，任务状态和工作目录正确，主项目和 Bot Home 没有额外改动。

## 阶段 C2 · Ticket 与 Assignment

### 目标

把当前 Worker 任务升级为统一 Ticket 生命周期，保持已有命令和自然语言兼容。

### 数据模型

新增或演进 `src/tickets/`，可以先继续使用 JSON 存储。

```ts
type TicketStatus =
  | 'queued'
  | 'running'
  | 'waiting'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'needs-review'

type Ticket = {
  id: string
  source: string
  chatId: string
  threadId?: string
  sourceMessageId?: string
  instruction: string
  projectPath?: string
  workDirectory: string
  accessMode: 'workspace' | 'computer'
  backend: 'dsh' | 'codex' | 'computer'
  status: TicketStatus
  assignmentId?: string
  mandate: {
    requestedBy: string
    sourceMessageId?: string
    scope: string
    userConstraints?: string[]
  }
  lastReport?: WorkerReport
  createdAt: string
  updatedAt: string
}

type Assignment = {
  id: string
  ticketId: string
  executor: string
  sessionId?: string
  status: 'pending' | 'running' | 'ended'
  startedAt?: string
  endedAt?: string
  error?: string
}

type WorkerReport = {
  state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
  summary?: string
  question?: string
  tests?: string
  changedPaths?: string[]
  at: string
}
```

### 任务

- 兼容读取现有 `tasks.json`。
- 为历史任务填充默认 Ticket 字段。
- WorkerDispatcher 创建 Ticket 和 Assignment，而不是只创建进程记录。
- 同一 Ticket 同时只有一个运行中的 Assignment。
- 重试创建新的 Assignment，保留历史 Report。
- 任务后续消息绑定原 Thread 和 Ticket。
- “继续刚才的任务”使用当前 Thread 的 Ticket 引用。
- “换成 Codex/DSH/Computer”只能创建明确的新 Assignment，不能静默替换正在执行的后端。
- `/status`、卡片、自然语言查询使用 Ticket 状态。
- `/stop` 停止当前 Assignment，Ticket 记录停止原因。
- 进程重启后 Ticket 进入 `needs-review`，不自动重跑。

### 验收

- 现有 Codex/DSH Worker 测试全部通过。
- Computer、Codex、DSH 三个后端都使用同一 Ticket 状态接口。
- 任务完成、失败、等待和停止都有结构化 Report。
- 重启后可以查询 Ticket 和最后 Report。
- 后续消息不会错误发送给另一个 Ticket。
- 同一来源重放不会创建第二个 Ticket 或 Assignment。

## 阶段 C3 · 统一 Outbox

### 目标

统一普通 DSH 回复、Worker 通知、计划回执和卡片更新。

### 任务

- 新增 `src/runtime/outbox.ts` 或等效模块。
- 所有输出使用稳定消息 ID。
- 支持文本回复、卡片创建、卡片更新和卡片失败回退。
- 发送失败按错误类型重试。
- 断线期间保留待投递消息。
- 目标 Thread 被删除或不可达时记录 `channel-gone`，不无限重试。
- 同一个 Ticket 状态只发送一次终态通知。
- 普通聊天和任务通知不能相互覆盖。

### 验收

- 模拟飞书发送失败后自动重试。
- 重复完成事件不会重复通知。
- 卡片更新失败回退为文本。
- 进程重启后待投递消息能继续处理。
- Worker 结果落盘和消息投递解耦，投递失败不会重新执行 Worker。

## 阶段 C4 · 后续消息与订阅

### 目标

让 Ticket 在执行期间接收原 Thread 的后续消息。

### 示例

```text
用户：检查 Desktop 里的项目
LuLu：已创建任务 T1

用户：继续刚才的检查，顺便看一下日志
LuLu：已把补充要求交给 T1

用户：停止刚才的任务
LuLu：已停止 T1
```

### 任务

- Thread 记录当前 Ticket 订阅。
- 后续消息先进入 Ticket，再决定是继续执行、询问、交回 Coordinator 或忽略。
- 相关 Thread 只作为上下文时，不自动授予执行权限。
- `/new` 清除当前会话引用，但不自动停止 Ticket。
- 明确停止命令仍然只停止目标 Ticket。
- 任务结束后未处理的后续消息重新交给 Coordinator。

### 验收

- Ticket 执行期间可以收到补充指令。
- 无关 Thread 不会注入任务上下文。
- 多个 Ticket 不会收到彼此的消息。
- 停止后的 Ticket 不会被普通聊天重新唤醒。
- 重启后 Ticket 的订阅和状态可恢复。

## 阶段 C5 · 可选团队 Source

本阶段只做接口和最小配置，不改变个人模式。

- 定义 `Source`、`Trigger`、`Thread` 和 `SourcePolicy` 接口。
- Feishu 个人 Source 适配到 Source 接口。
- 支持未来的团队聊天 Source。
- 增加 allowed sender list、chat scope 和 `observe/auto` 模式的数据结构。
- 当前默认只有本人可以发起任务。
- 不实现跨平台身份映射。
- 不实现复杂审批。
- 不启用团队自动接单。

团队模式只有在个人模式、Computer Executor、Ticket 和 Outbox 稳定后再打开。

## 全量验收

离线先验证：

```sh
export ORCA_BACKGROUND_LAUNCH=1
npm run build
npm test
git diff --check
```

真实本机验证顺序：

1. 临时目录 Computer Executor 读写。
2. 临时 Git 仓库 Workspace Executor。
3. DSH Worker 和 Codex Worker 回归。
4. Ticket 后续消息绑定。
5. Outbox 失败重试。
6. launchd 单实例和服务恢复。

真实飞书验证由用户完成：

```text
列出 Desktop 下的目录，只读，不修改。
在临时目录创建一个文件并读取它。
检查 MyLuLu 项目的测试。
继续刚才的任务，并补充检查日志。
停掉刚才的任务。
把结果发给我。
```

验收报告必须区分离线测试、本机真实 CLI、真实 Computer Executor 和真实飞书结果。没有真实证据的能力标记为“待真机验收”。

## 禁止事项

- 不复制 dsh-superagent 源码。
- 不修改 Orca。
- 不修改已有 DSH Profile。
- 不把 Coordinator 直接变成 root 进程。
- 不让模型通过自由 shell 绕过 Ticket 和运行时范围。
- 不自动合并、推送或删除用户工作目录。
- 不启动第二个飞书监听进程。
- 不把真实凭证、聊天正文或原始事件写入仓库。
