# MyLuLu 整体架构设计

MyLuLu 是运行在个人 Mac 上的飞书个人 Agent。它使用 DSH 作为协调器，使用 DSH、Codex 和 Computer Executor 执行任务。飞书是主要入口，终端、团队聊天和其他来源属于可选 Source。

本文是整体设计的主文档。具体实施顺序见 [实施计划](implementation-plan.md)、[统一执行文档](execution-plan.md) 和 [自然语言实施文档](execution-plan-natural-language.md)。当前交接状态见 [handoff.md](handoff.md)。

本文参考了 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的领域模型和执行模型。该仓库声明自己是研究原型，MyLuLu 只吸收其中的设计思想，不复制源码，也不把 GitHub 团队协作模型强行带入个人版本。

## 1. 目标

MyLuLu 最终要提供一个可以远程使用的个人电脑助手：

- 通过飞书自然语言聊天。
- 记住用户明确保存的偏好和项目上下文。
- 查看和操作用户指定的电脑目录。
- 在需要隔离时使用 Git worktree 执行项目任务。
- 在需要直接操作电脑时使用 Computer Executor。
- 让 DSH、Codex 和未来其他执行器共享同一套任务生命周期。
- 任务运行期间接收后续消息，完成后把结果送回原始会话。
- 需要时提供团队聊天入口，默认仍按单人使用设计。

## 2. 设计原则

### 2.1 协调和执行分离

DSH Coordinator 负责理解请求、选择操作、追问缺失信息和汇总结果。它不直接修改项目，也不直接运行任意 shell。

Executor 负责实际工作。每个任务有自己的 Session、工作目录和生命周期。

### 2.2 用户可以用自然语言

用户可以说：

```text
帮我检查一下 Desktop 里的项目
继续刚才的任务
把第二个任务停掉
每天早上九点提醒我检查测试
```

斜杠命令和卡片按钮作为确定性入口保留。三种入口最终调用同一套业务操作。

### 2.3 权限由运行时掌握

模型可以理解意图和提出工具请求。运行时负责确认：

- 目标会话、线程和来源消息。
- 用户是否明确要求执行副作用。
- 任务目标是否与用户原话一致。
- 当前 Executor 是否有权访问目标目录。
- 请求是否已经执行过。

Prompt 不能替代运行时约束。副作用执行成功后才能更新上下文引用。

### 2.4 少打扰，明确汇报

- 简单回答直接回复。
- 操作请求只确认一次。
- 长任务只在启动、需要用户处理、完成或失败时通知。
- 正常状态不刷屏。
- 失败必须明确说明，没有结果不能说已完成。

## 3. Superagent 启发的领域模型

```text
Source
  → Trigger
  → Thread
  → Eval / Decision
  → Mandate
  → Ticket
  → Assignment
  → Executor Session
  → Report
  → Outbox
  → 原始聊天渠道
```

### Source

消息或事件来源。当前主要是 Feishu，未来可以是 GitHub、Webhook 或团队入口。

Source 负责连接、事件游标、事件解析、消息去重、线程映射和回复地址。

### Trigger

一条不可变的输入事件，例如一条飞书消息、一个附件事件或一个定时触发。Trigger 具有稳定 ID，重复接收只产生一次业务效果。

### Thread

一组有顺序的消息。私聊是一条 Thread，群聊按 chat 和 thread 划分。一个 Thread 可以关联多个 Ticket。

### Eval

对新输入的判断过程。它可以由 DSH Coordinator 结合上下文完成，也可以直接走确定性命令解析。

Eval 的结果是：

- 直接回答。
- 追问缺失信息。
- 查询已有状态。
- 接受一个新任务。
- 继续已有 Ticket。
- 停止已有 Ticket。
- 忽略或拒绝操作。

### Mandate

一次任务获得的工作范围。个人模式里 Mandate 记录来源消息、目标目录、后端、工作模式和用户明确限制。团队模式里还可以记录规则版本和允许的 Source。

### Ticket

用户可以持续追踪的工作单元。Ticket 是 MyLuLu 的核心任务对象，替代当前只记录进程的简单任务模型。

建议字段：

```ts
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
  mandate: TicketMandate
  assignmentId?: string
  lastReport?: WorkerReport
  createdAt: string
  updatedAt: string
}
```

Ticket 状态：

```text
queued → running → waiting → completed
                  ├→ blocked
                  ├→ failed
                  └→ stopped
```

`needs-review` 表示进程重启时任务尚未完成，需要检查工作目录后决定是否继续。

### Assignment

Ticket 的一次执行绑定。一个 Ticket 可以因重试、恢复或后端切换产生多个 Assignment，但同一时间只能有一个运行中的 Assignment。

### Executor

实际执行任务的进程和 Session。Executor 读取 Ticket 的工作范围，执行命令，返回 Report，不决定用户是否授权新的工作。

### Report

Executor 的结构化结果：

- `progress`
- `waiting`
- `ready`
- `blocked`
- `failed`
- `dropped`

Report 还可以包含需要用户回答的问题、测试结果、变更摘要和产物位置。

### Subscription

Ticket 对 Thread 的订阅关系。任务运行期间，原始 Thread 的后续消息可以送到该 Ticket。相关 Thread 可以只作为上下文订阅，不自动获得执行授权。

### Channel

Thread 的写入端。Feishu 私聊、群线程、未来的 GitHub 评论都通过 Channel 回复。

### Outbox

所有回复、卡片更新和任务通知都经过 Outbox。Outbox 负责稳定消息 ID、顺序、重试、失败记录和断线后恢复，避免重复发送或丢失结果。

## 4. 总体架构

```text
                         Feishu / Team Source / Future Source
                                      │
                              Source Adapter
                         Trigger / Thread / Channel
                                      │
                             MyLuLu Runtime
             ┌────────────────────────┼────────────────────────┐
             │                        │                        │
        Conversation Store       Eval / Router              Outbox
      session + thread refs    DSH Coordinator          text / card / retry
             │                        │                        │
             │                 Coordinator Tools              │
             │                        │                        │
             └─────────────── Ticket Manager ──────────────────┘
                                      │
                             Assignment Dispatcher
                  ┌──────────────────┼──────────────────┐
                  │                  │                  │
             DSH Executor       Codex Executor     Computer Executor
                  │                  │                  │
            dsh session        isolated worktree    user-selected cwd
            worker profile      workspace mode      computer mode
                                      │
                                Report / Result
```

## 5. Coordinator

### 5.1 DSH Coordinator

当前配置：

```text
DSH_PROFILE=mylulu-bot
DSH_HOME=~/.dsh/mylulu-bot
BOT_HOME=~/.mylulu
```

Coordinator 的职责：

- 读取 SOUL、MEMORY、项目、技能和当前 Thread 上下文。
- 区分普通回答、只读查询和副作用操作。
- 解析项目、任务、计划、记忆和技能指代。
- 调用具名 Coordinator Tool。
- 把任务交给 Ticket Manager。
- 汇总 Executor Report。

Coordinator 不直接获得项目 shell、任意文件写入和自由命令工具。私聊轮次使用 MyLuLu 的工具插件和隔离语义复核器。群聊和定时普通 DSH 轮次使用 plain overlay，只读取公开人格。

### 5.2 工具调用

当前具名工具包括：

- `worker_start`
- `worker_status`
- `worker_result`
- `worker_stop`
- `schedule_create`
- `schedule_list`
- `schedule_delete`
- `memory_read`
- `memory_write`
- `memory_forget`
- `project_manage`
- `skill_list`
- `skill_read`
- `session_reset`

工具请求必须携带运行时绑定的 Scope，模型不能指定 chat、thread、来源消息或 shell。工具执行复用 `BusinessOperations`、`ActionGuard`、`ToolActionLedger` 和现有存储。

## 6. Executor 与电脑操作模式

### 6.1 Workspace Executor

适合代码开发和需要隔离的项目工作。

- 目标通常是 Git 仓库。
- 从已提交的 HEAD 创建独立 worktree。
- 主工作区未提交内容不可见。
- 任务改动保留在 worktree。
- 不自动合并、推送或删除 worktree。

Codex 和 DSH Worker 当前属于这种模式。

### 6.2 Computer Executor

适合直接查看和操作用户指定的电脑目录，当前分为两个内部模式，共用 `backend=computer` / `accessMode=computer` 入口，由运行时按任务复杂度自动选择：

| 模式 | 实现 | 适用场景 | 执行方式 |
| --- | --- | --- | --- |
| computer-ops | `ComputerBackend`（`src/workers/computer.ts`） | 列目录、读/写单文件、运行一个明确命令 | 低风险结构化快速路径：Node 直接按 `list/read/write/command` 操作；命令 `command`+`args`、`shell:false`，拒绝 shell 解释器；不启动模型 |
| computer-dsh | `DshComputerBackend`（`src/workers/dsh-computer.ts`） | 检查项目、读取日志、运行测试、根据结果继续修改等多步自主任务 | 真正启动 `dsh --profile mylulu-computer --json -`，使用独立 `~/.dsh/mylulu-computer`、每个 Ticket 独立 DSH Session、cwd 固定为该 Ticket 的 `workDirectory`；支持同一 Session 的后续消息 |

- 目标可以是任意目录，不要求 Git；cwd 由用户明确指定或通过项目注册表解析。
- 两种模式都可以操作 Desktop、Documents、Downloads 和其他用户目录；路径真实解析，拒绝不存在、路径穿越和符号链接逃逸。
- 任务仍然拥有 Ticket、Assignment、超时、停止、Report、Outbox 和重启 `needs-review` 恢复。
- `computer-dsh` 的 DSH Session ID 写入当前 Assignment 与 Ticket；运行中 follow-up 进入同一 Executor Session（同 Assignment 下一轮），Assignment 结束后明确“继续刚才的任务”创建新 Assignment 并恢复原 Session。DSH Session 失败时进入 blocked/failed，保留 `workDirectory`。
- Report 状态为 waiting/blocked/ready/failed/dropped：waiting 可由 DSH `ask_user_question` 无回答或最终文本 `MYLULU_REPORT` marker 映射；blocked 来自 DSH `blocked` 终止原因或 marker；failed 来自错误事件/非零退出/协议错误；dropped 来自用户停止或 aborted。
- 运行环境使用独立配置：

```text
DSH_PROFILE=mylulu-computer
DSH_HOME=~/.dsh/mylulu-computer
```

Computer Executor 运行在当前 macOS 用户身份下。要访问 Desktop、Documents、Downloads 等受 TCC 保护的目录，需要给真正运行 Node、DSH 和 Codex 的程序授予“完全磁盘访问权限”。默认不把 MyLuLu 进程提升为 root。root 会扩大误操作范围，也不能绕过所有 macOS 系统保护。computer-ops 的本地命令禁止 shell 解释器；computer-dsh 是用户授权的独立 DSH Agent Session，可在 Ticket cwd 内自主使用 DSH 文件/命令工具，但仍受 DSH profile、工作目录和 macOS 用户权限约束，Coordinator 自身不获得工具或 shell。

### 6.3 Executor 工具权限

Executor 的工具集合由后端决定：

| Executor | 工具能力 | 工作目录 |
| --- | --- | --- |
| DSH Coordinator | 只读协调器工具 | `~/.mylulu` |
| DSH Worker | 项目工具、shell、后台任务 | Ticket worktree |
| Codex Worker | Codex CLI 和项目工具 | Ticket worktree |
| Computer ops | 结构化 list/read/write/command；拒绝 shell 解释器 | Ticket `workDirectory` |
| Computer DSH | 独立 `mylulu-computer` DSH Session 的文件/命令工具，多步自主执行 | Ticket `workDirectory`（固定 cwd） |

执行环境、权限和工具集合在 Ticket 创建时记录，不通过普通聊天文本动态扩大。

## 7. Ticket 执行生命周期

```text
用户消息
  → Trigger 入库
  → Thread 排队
  → Eval 识别意图
  → 创建或继续 Ticket
  → 创建 Assignment
  → prepare 工作目录
  → 启动 Executor Session
  → 投递 Input
  → Executor 返回 Report
  → Outbox 通知用户
  → Ticket 完成 / 等待 / 失败 / 停止
```

### 7.1 新任务

1. Coordinator 解析项目、工作模式、后端和用户限制。
2. Runtime 复核来源、目标和幂等键。
3. Ticket Manager 原子保存 Ticket。
4. Dispatcher 创建 Workspace 或 Computer 工作目录。
5. Executor 启动独立 Session。
6. Outbox 发送一次启动通知。

### 7.2 后续消息

用户可以说：

```text
继续刚才的任务
把刚才的检查换成 Codex
刚才发现的错误修一下
把结果发我
```

运行时根据当前 Thread、候选列表、明确任务名和原始消息绑定到 Ticket。目标不明确时询问，不把模型猜出的 ID 当作用户选择。

### 7.3 停止

用户停止 Ticket 后：

- Ticket 记录 `stopped`。
- 当前 Assignment 收到 SIGTERM，再按宽限时间升级到 SIGKILL。
- Outbox 只发送一次停止结果。
- worktree 和电脑目录改动保留。
- 后续普通消息不会自动重新启动同一个 Ticket。

## 8. Source 与团队入口

### 8.1 Personal Feishu Source

当前主入口：

- 私聊文本和附件。
- 明确 @ 的群聊普通对话。
- Thread 和 chat 级别的会话隔离。
- 卡片和按钮回调。
- 定时计划结果回到原始 Thread。

个人模式默认只有本人能触发任务，群聊项目操作保持私聊边界。

### 8.2 Optional Team Source

Superagent 的 Source/Policy 模型可以作为未来团队入口，不影响个人版本。

团队 Source 可以配置：

- Source 是否启用。
- 监听哪些聊天或仓库。
- 仅 @ 还是全部消息。
- 哪些发送者可以发起工作。
- 哪些机器人可以成为候选输入。
- `off`、`observe`、`auto` 三种主动工作模式。

团队模式的最小实现：

```text
Team Source
  → Trigger
  → Admission
  → Eval
  → Decision
  → Ticket / Ignore / Clarify
```

当前不启用团队模式，不引入跨 Source 身份映射和复杂审批。将来可以单独实现 `SourcePolicy`、`AdmissionTable` 和 `PolicyVersion`。

## 9. 自然语言与授权

自然语言由 DSH Coordinator 识别，运行时控制执行。

```text
飞书消息
  → DSH 识别：回答 / 查询 / 委托 / 追问 / 停止
  → 具名工具请求
  → 运行时校验 Scope、目标、Mandate 和幂等
  → Ticket / Scheduler / Memory / Project 服务
```

当前的只读语义复核器仍然保留。它只判断用户原话是否允许某个动作，不拥有任何工具。复核失败、非法 JSON 或目标冲突时失败关闭。

命令和卡片是确定性入口，适合故障恢复和明确操作。自然语言是主要日常入口。三种入口必须共享同一业务服务，避免命令和模型走出两套任务状态。

## 10. 数据与持久化

当前使用本地 JSON 和 Markdown，未来可以迁移到 SQLite，但领域模型不依赖具体存储。

| 数据 | 位置 | 作用 |
| --- | --- | --- |
| DSH session 映射 | `~/.mylulu/sessions.json` | 会话续聊 |
| 长期记忆 | `~/.mylulu/MEMORY.md` | 明确保存的偏好和事实 |
| 人格 | `~/.mylulu/SOUL.md` | Coordinator 基础规则 |
| Ticket | `~/.mylulu/tasks.json` | 兼容 Worker 记录 + Ticket/Assignment/Mandate/Report/订阅/后续消息；旧任务补默认字段 |
| 会话引用 | `~/.mylulu/contexts.json` | 最近项目、任务、候选、附件和重置标记 |
| 操作账本 | `~/.mylulu/tool-actions.json` | 来源操作幂等和重放保护 |
| 计划 | `~/.mylulu/schedules.json` | 一次性、每日计划和执行结果 |
| 项目 | `~/.mylulu/projects.json` | 项目名称、别名、路径和默认后端 |
| Outbox | `~/.mylulu/outbox.json` | 普通回复、任务通知、计划回执、卡片投递的稳定 ID/重试/恢复记录 |
| 附件 | `~/.mylulu/inbox/` | 临时输入和保留期清理 |
| Worker 工作目录 | `~/.mylulu/worktrees/` | 隔离项目任务 |
| Computer 工作目录 | Ticket 指定目录 | 直接电脑操作 |

所有状态文件使用原子写入、结构校验、损坏保留和权限 `600`。后续 Ticket Store 可以继续复用这些稳定字段。

## 11. Outbox 与可靠性

Outbox 是未来需要补强的核心边界。

它负责：

- 文本回复。
- 卡片创建和更新。
- Worker 启动、等待、完成、失败和停止通知。
- 消息稳定 ID。
- 失败重试。
- Feishu 断线后的等待。
- 目标 Thread 消失后的丢弃记录。
- 同一结果只发送一次。

当前 `TaskNotifier` 已覆盖任务通知和卡片回退。后续可以把普通 DSH 回复、计划回执和 Ticket Report 都纳入统一 Outbox。

## 12. 管理与可观测性

Superagent 的 Panel 设计对 MyLuLu 的启发是：管理界面只显示需要用户处理的状态。

未来可以提供本地 Panel 或飞书状态页，至少包含：

- 需要用户回答的问题。
- 运行中的 Ticket。
- 阻塞和失败的 Ticket。
- 等待人工检查的 worktree。
- Source 连接状态。
- Outbox 失败消息。
- Worker 槽位和最近执行结果。

健康状态不主动刷屏。错误需要有恢复动作，例如重试、停止、查看目录或重新连接。

## 13. 模块映射

| 领域概念 | 当前模块 | 状态/后续方向 |
| --- | --- | --- |
| Source | `src/channels/feishu.ts`、`src/sources/` | 个人 Feishu Source 适配与 SourcePolicy/Registry 已实现；团队 Source 仅预留接口和策略，默认关闭 |
| Trigger | Feishu event + message ID；`src/sources/feishu.ts` 转换 | 个人事件转换/持久化剥离已实现；恢复游标仍为后续能力 |
| Thread | `src/runtime/scope.ts`、Ticket `subscription`、`src/tickets/router.ts` | chat+thread 隔离、Ticket 订阅与后续消息路由已实现 |
| Eval | DSH Coordinator + `intent-reviewer.ts` | 语义复核和失败关闭已实现；独立 Eval/Decision 记录仍可后续扩展 |
| Ticket | `src/workers/store.ts`、`src/tickets/types.ts`/`views.ts`/`store.ts` | 兼容 `tasks.json` 的 Ticket/Mandate/Report/订阅存储已实现 |
| Assignment | `src/workers/dispatcher.ts` | 单运行 Assignment、重试新 Assignment、等待/阻塞恢复、重启 needs-review 已实现 |
| Executor | `src/workers/dsh.ts`、`codex.ts`、`computer.ts`、`dsh-computer.ts`、`computer-mode.ts` | Workspace DSH/Codex、Computer ops 快速路径和真正的 DSH Computer Session 已实现；Coordinator 自身不获得自由 shell |
| Report | Ticket `reports`/`lastReport`，`WorkerResult.report` | 结构化 progress/waiting/ready/blocked/failed/dropped 已实现 |
| Subscription | Ticket `subscription`/`followUps`、`src/tickets/router.ts` | 原 Thread 订阅、补充需求、上下文不授权、结束后交回 Coordinator 已实现 |
| Outbox | `src/runtime/outbox.ts` 接入 `src/index.ts` | 普通回复、任务通知、计划回执、卡片更新/失败回退已统一；重试/恢复/去重已实现 |
| Policy | 当前单人边界和运行时校验、`src/sources/policy.ts` | 个人模式保持不变；allowedSenders/chatScope/observe/auto 仅预留，teamAutoAccept 默认关闭 |

## 14. 实施路线

### 已完成

- Feishu Source、私聊和群线程。
- DSH Coordinator。
- DSH/Codex Workspace Worker。
- 长期记忆、项目注册表和 Skills。
- 任务通知、卡片、附件和定时任务。
- 自然语言工具、语义复核、目标消歧和幂等保护。
- macOS launchd 单实例运行。
- **C1 Computer Executor**：computer-ops 非 Git/Desktop 风格/带空格/绝对/`~/` 路径、结构化 list/read/write/command、路径穿越与 shell 解释器拒绝、进程组停止/超时；新增 computer-dsh **DshComputerBackend**：独立 `~/.dsh/mylulu-computer`/`mylulu-computer` profile、每 Ticket 独立 DSH Session、cwd 固定 Ticket workDirectory、自主多步执行、同 Session follow-up、waiting/blocked/ready/failed/dropped Report、停止/超时/进程组/needs-review。
- **C2 Ticket/Assignment**：`tasks.json` 兼容 Ticket/Mandate/Assignment/Report/订阅，单运行 Assignment、重试新 Assignment、历史 Report 保留、显式后端切换、等待/阻塞恢复、重启 needs-review；DSH Computer Session ID 写入 Assignment 并在重试/续跑时恢复。
- **C3 统一 Outbox**：`outbox.json` 稳定消息 ID、普通回复/任务通知/计划回执/卡片更新、错误分类重试、断线保留、`channel-gone`、终态与计划幂等、卡片失败文本回退、重启恢复，投递失败不重跑 Worker。
- **C4 后续消息与订阅**：原 Thread 订阅、运行中补充需求、交互直投/非交互新 Assignment 续跑、相关 Thread 仅上下文不授权、`/new` 不停 Ticket、明确停止只作用目标、多 Ticket/多线程隔离、结束后交回 Coordinator、重启恢复；DSH Computer 运行中 follow-up 同 Assignment 同 Session，结束后明确继续新建 Assignment 恢复原 Session。
- **C5 可选团队 Source**：Source/Trigger/Thread/SourcePolicy、Feishu 个人 Source 适配、allowedSenders/chatScope/observe/auto 预留、默认仅本人可发起、团队自动接单默认关闭。

### 下一阶段

1. **本地管理视图**
   - 显示需要用户处理的 Ticket、失败、阻塞、等待、Outbox 失败/`channel-gone` 和连接状态。

2. **可选团队入口**
   - 在个人模式、Computer、Ticket 和 Outbox 稳定后，再显式启用团队 Source。
   - allowed list、chat scope、mentionOnly、observe/auto、AdmissionTable/PolicyVersion 和独立审批策略。
   - 仍不默认开启团队自动接单。

3. **真实飞书验收与 macOS 权限**
   - 用户本人真机验证 Computer 目录操作、继续/停止/结果查询、卡片、附件、群聊 @、Outbox 断线重试和计划回执。
   - 验证完全磁盘访问权限与退出重新登录后的 launchd 自启。

4. **后续执行器/存储加固**
   - 评估 SQLite/管理面板，保留现有本地 JSON 恢复与备份策略。
   - Orca 仍不作为当前依赖。

## 14.1 C1–C5 实现说明（当前构建）

- **C1 Computer Executor**：`src/workers/computer.ts` 定义 `ComputerBackend`、`resolveComputerWorkDirectory`、`resolveComputerOperationPath`、`normalizeComputerOperations`、`operationsFromInstruction`，作为 computer-ops 低风险快速路径。`src/workers/dsh-computer.ts` 定义真正的 `DshComputerBackend`：以 `DSH_HOME=~/.dsh/mylulu-computer`、`--profile mylulu-computer --json -` 启动 DSH Agent，cwd 固定为 Ticket `workDirectory`，解析 `session`/`text`/`tool_call`/`tool_result`/`final` 事件；首次会话 ID 写入当前 Assignment 与 Ticket，同 Assignment follow-up 用同一 Session 继续下一轮，Assignment 结束后明确继续时创建新 Assignment 并用 `--session-id` 恢复原 Session。waiting 来自 `ask_user_question` 无回答或 `MYLULU_REPORT` marker，blocked 来自 DSH `blocked` 终止原因/marker，failed 来自错误事件/非零退出/协议错误，dropped 来自用户停止/aborted；`final.reason.completed` 映射 ready。`src/workers/computer-mode.ts` 按显式模式、结构化 operations 与任务复杂度自动选择 ops/dsh。Dispatcher 在 `accessMode=computer` 时不运行 `git`、不创建 worktree，真实解析 `workDirectory` 并写入任务；两种模式都拒绝 `..` 穿越和符号链接逃逸（macOS `/var` 与 `/private/var` 别名按 realpath 处理）；ops 操作路径限制在 Ticket 目录内，command 用 `shell:false` 的可执行文件 + args 并禁止 shell 解释器；DSH 子进程环境清理 FEISHU/LARK/宿主 DSH 变量，不持久化原始 stderr/错误正文。停止/超时复用进程组 SIGTERM→SIGKILL；重启运行中 Computer Ticket 转 needs-review 且不自动重跑。`loadComputerSettings` 提供 `COMPUTER_ACCESS_MODE`、`COMPUTER_WORKING_ROOT`、`COMPUTER_COMMAND_TIMEOUT_MS`、独立 `~/.dsh/mylulu-computer`/`mylulu-computer`；机器本身仍以当前用户运行，TCC 权限需用户在系统设置中授权 Node/DSH/Codex。
- **C2 Ticket/Assignment**：`src/tickets/types.ts` 定义领域类型（含 `computerMode`、`computer-dsh` executor），`views.ts` 从兼容 `WorkerTask` 派生 Ticket，`store.ts` 兼容读写 `tasks.json`（旧记录默认字段），`src/workers/dispatcher.ts` 负责生命周期。每个 Ticket 同时最多一个运行中 Assignment；`retryTicket` 创建新 Assignment 并保留旧 Report；运行中拒绝静默替换后端；`waiting`/`blocked` 结束当前 Assignment 但保留订阅；重启将运行中/等待中任务标记 `needs-review`、结束 Assignment、写 blocked Report 且不重跑。DSH Computer Session ID 通过 `onSessionId` 与结果写入当前 Assignment/Ticket；同 Session 续跑保留 `workerSessionId`，切换不同 Executor 时清理不兼容的旧 Session。原 `/task`、`/status`、`/stop`、`/result` 与任务卡片使用同一状态。
- **C3 Outbox**：`src/runtime/outbox.ts` 持久化 `$BOT_HOME/outbox.json`（原子写、mode 600、损坏保留），消息 ID/key 稳定；可重试错误指数退避，`channel-gone` 为终态；`createOutboxTransport` 适配现有 `TaskTransport`，`createOutboxTaskNotifier` 适配 Dispatcher；`runChannel` 将普通回复、任务通知、计划回执和卡片投递统一接入，Outbox 轮询启动恢复 pending。`src/schedules/*` 追加 scheduleId/trigger 上下文供计划回执幂等键使用。
- **C4 订阅与后续消息**：`src/tickets/router.ts` 在 Coordinator 前处理明确后续/补充/显式 Ticket 目标；按 chat+thread、显式 ID、当前引用或唯一活动 Ticket 解析，歧义时给有序候选并保存 `pendingAction.action='ticket_followup'`。`WorkerDispatcher.followUp` 对支持 `WorkerHandle.sendFollowUp` 的 Executor 直投（DSH Computer 在同一 Assignment 内用同一 DSH Session 继续下一轮），否则排队并在当前 Assignment 完成后于同一 Ticket 启动新 Assignment；`/new` 只清引用；停止/结束 Ticket 不会被普通消息复活；结束后的普通后续交回 Coordinator。已结束 DSH Computer Ticket 明确继续时创建新 Assignment 并恢复原 Session；切换后端只在 Ticket 结束后经 `retryTicket` 创建新 Assignment，运行中明确拒绝。
- **C5 Source 边界**：`src/sources/types.ts`/`policy.ts`/`feishu.ts` 提供可独立测试的 Source 领域层；个人默认策略 fail-closed 且不改变现有 Feishu 个人处理链，团队自动接单默认关闭，仅保留接口/策略/注册表，不接入生产团队监听。未实现复杂审批、跨平台身份映射、GitHub Source 或 Orca Worker。

## 15. 非目标

- 不复制 dsh-superagent 源码。
- 不修改 Orca 源码或把 Orca 作为当前依赖。
- 不把 Coordinator 直接提升成 root。
- Coordinator 不获得自由 shell；用户授权的 Computer DSH Executor 只能在其独立 Ticket cwd/profile 内使用 DSH 工具，不能通过普通聊天绕过 Ticket、工作目录和运行时范围。
- 不为个人模式引入强制审批流程。
- 不在没有用户请求或规则的情况下主动批量操作电脑。
- 不自动合并、推送或删除用户工作目录。

## 16. 架构结论

MyLuLu 应从“飞书聊天 + Worker 命令”演进为：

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

Superagent 最值得吸收的是 Ticket、Assignment、Executor、Source、Thread、Subscription、Report 和 Outbox 的分离。个人模式保持轻量，团队入口作为可选 Source 保留。这样既能满足远程操作整台个人电脑的目标，也能让任务恢复、后续消息、失败处理和结果通知有稳定的生命周期。
