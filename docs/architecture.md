# MyLuLu 架构 · 单人飞书助手

[实施计划](implementation-plan.md)定义任务和验收顺序。[思维导图](architecture-mindmap.svg)展示各模块如何配合。此处接口用于交接；当前实现和验收状态以[交接记录](handoff.md)为准。

## 一条消息的路径

```text
本人飞书私聊 / 被 @ 的群聊
  → 官方 SDK 长连接 → 提取文字或附件、过滤重复消息
  → 附件下载到 ~/.mylulu/inbox/<message-id>/
  → v0.1 固定回复 ───────────────────────────┐
  → 当前会话共享队列（ConversationQueue，私聊 / 群线程） │
       ├─ /new → 先清除会话项目/任务引用（标记已重置），再清除会话映射 → 回复提示 │
       ├─ /projects、/project、/skills、/skill（仅私聊；群聊项目/技能执行拒绝） │
       ├─ /task → 仅私聊 → 项目注册表解析 → WorkerDispatcher（群聊统一拒绝） │
       └─ 普通消息 → 读取 sessionId          │
                  → 私聊：本机 DSH + --patch MyLuLu 原生工具 overlay │
                    工具桥（127.0.0.1 随机端口 + 每轮 token）→ tools/runtime │
                    → 取得会话快照（pendingAction/候选，清理过期待选） │
                    → 纯目标解析（固定候选顺序/明确目标/上下文引用，不写上下文） │
                    → 隔离 plain DSH 语义复核（完整快照+selection，失败关闭） │
                    → ActionGuard 稳定来源键/目标幂等 + 业务执行 │
                    → 成功后更新引用；拒绝/失败保持原上下文 │
                    → BusinessOperations / WorkerDispatcher / Scheduler │
                      / MemoryStore / ProjectStore / SkillStore │
                    → 自然语言：启动/停止/查询、记忆、项目、计划、技能、重置 │
                  → 群聊/定时：plain overlay（无文件/命令工具），仅公开 SOUL │
                  → 保存 sessionId（本轮自然重置成功时不回写旧映射）→ 最终文字 │
   → /task 等 Worker 命令（仅私聊）→ 项目解析 → WorkerDispatcher │
        → 从 HEAD baseCommit 创建独立 worktree → Codex / DSH Worker │
        → tasks.json 持久化 → 卡片/文本通知/结果 │
   → /schedule 等计划命令 / 工具 schedule_create → Scheduler → DSH/Worker │
   → 任务卡片按钮 → 当前 chat/thread 校验 → 停止/结果 │
  ← 飞书原聊天/线程 ← SDK 文本/卡片 ←──────────┘
```

每次仅启动一种模式。回声模式独立于 DSH，正式模式直接使用本机模型配置并可按需启动 Codex/DSH Worker。进程退出或电脑休眠时无法保证收发。支持重启后继续已完成的 DSH 对话、查询已保存的 Worker 任务和恢复计划状态；不承诺恢复中断中的生成、离线消息、跨进程去重或自动续跑 Worker。入口使用单实例锁，launchd 服务也通过同一入口启动正式模式。

## 自然语言交互分工（N1–N4）

```text
飞书文字 ─┬─ 整条有效命令 → 本地命令解析 ─────────────┐
          └─ 自然语言 → DSH 结合会话上下文理解         │
                        ├─ 回答或追问 → 飞书           │
                        └─ 具名工具 + 结构化参数 ─────┤
飞书按钮 ─── 回调解析 ────────────────────────────────┤
                                                     ↓
                         运行时绑定 chat/thread/sourceMessageId
                         → 隔离只读语义复核（失败关闭）
                         → 候选固定顺序 / 明确目标核对
                         → ActionGuard 来源键 + 目标冲突 + 重放
                         → BusinessOperations / 已有服务
                         → 真实结果 → 文字/卡片/通知
```

- **DSH 协调器**只负责从原话、可见候选、上下文和工具返回判断意图，按需提交具名工具请求或直接回答/追问；它不能指定 chatId，也不能用自由 shell 或自行声称已授权。
- **只读语义复核器** `src/tools/intent-reviewer.ts` 每次使用新的 plain DSH 会话（无任何工具），只输出 `{allow, reason?, clarify?}`。调用失败、非法 JSON 或 `allow=false` 时不执行副作用；明确允许后仍要经过运行时目标/范围/去重核对。`src/tools/request-policy.ts` 保留为无复核器时的本地兜底，不承担自然语言同义词的唯一判断。
- **会话上下文** `src/runtime/conversation-context.ts` 保存当前会话最近任务/项目/记忆/技能引用、固定顺序候选、待补全动作、最近附件与重置标记。`src/runtime/candidate-selection.ts` 支持“第几个/2/最后一个/前一个”、名称描述和取消语；取消或切换话题时清除未执行选择。用户指定目标与模型提交不一致时拒绝，候选已结束时不替换为另一任务。
- **共享业务操作** `src/runtime/operations.ts` 让私聊 `/task`、`/schedule`、卡片/按钮与自然语言工具复用同一 Worker/计划/会话重置实现；`src/tools/action-guard.ts` 以运行时范围 + 来源消息 + 操作为稳定键，同步登记 in-flight 并关联 `tool-actions.json` 账本，目标不同则澄清，账本丢失/重启先回查业务记录。私聊 `/task`、`/schedule` 也记录来源消息；同一来源重放不会重复创建任务、worktree、通知或计划。
- **动作范围**：Worker 启动/停止、计划创建/取消、记忆保存/忘记、项目登记/别名/后端/移除、自然语言新对话均走工具与运行时约束；查询、列表、技能读取为只读。技能显式名称/别名在工具前绑定本轮策略，只有类型为“项目”的技能可派发 Worker；`session_reset` 清映射/引用/候选/待关联附件而不停任务、不删项目/记忆/计划，并在当轮结束后不回写旧 sessionId。附件后续自然语言委托与 `/task` 共用 10 分钟上下文窗口并只消费一次。

## 第二轮验收修复分工（P0–P2）

- **快照与目标解析**：`resolveTaskTarget` 是纯解析器，只读任务列表/详情与调用前取得的 `ConversationReferences` 快照，不修改 `lastTaskId`、`lastProject`、`lastSkill`、候选或 `pendingAction`。任务目标优先级为：用户明确选择的候选（固定展示顺序）→ 用户原话点名的任务 ID/描述 → 有明确指代（“刚才那个”等）时的 `lastTaskId` → 唯一可见任务；多个运行中任务且没有明确目标时必须澄清。模型传入的 `taskId` 只用于与解析结果核对，不能自行成为目标。任务展示/候选统一按创建顺序（`/status` 命令保持其原列表顺序），因此用户看到的“第一个/第二个”与运行时一致；插入新任务不会改变已保存的候选编号。
- **复核快照**：每个副作用工具入口先调用 `snapshot()` 并修剪超过 10 分钟的待选；`reviewAction` 使用该快照，不重新读取已被解析阶段修改的状态。复核上下文包含 `pendingAction`、`pendingOperation`、完整候选、`selection`（运行时按固定候选顺序解析的本轮选择）、最近引用和 `referencesCleared`；项目复核目标还包含规范项目名、`projectAliases` 和路径，避免把已登记别名误判为不同项目。复核拒绝、异常或非法输出时失败关闭，不写任何会话引用。
- **执行与引用更新**：`worker_stop`/`worker_start`/`schedule_create`/`schedule_delete`/`memory_write`/`memory_forget`/`project_manage`/`session_reset` 只有在复核通过且业务服务返回成功后才更新引用：任务停止/启动后写 `lastTaskId`，项目登记/别名/设置/查看后写 `lastProject`，记忆保存写 `lastMemoryContent`、忘记后清理对应引用；失败、拒绝、目标冲突、参数不合法均保持原上下文。停止成功后消费 `pendingAction` 但保留候选列表，便于“第一个任务怎么样了”等后续指代；查询不会消费停止待选，裸序号选择不会跨动作解释。
- **项目登记原子性**：`project_manage add` 同时解析 `name/path/alias/aliases/backend/description`；`ProjectStore.add` 在 `projects.json` 锁内统一校验名称/别名冲突（含大小写不敏感与重复项）、描述长度和真实 Git 根/HEAD，构造完整记录后一次 `saveMap`/原子替换。任何字段失败都不写文件、不留下半登记项目；成功后别名可直接用于 Worker 项目解析，显式后端覆盖默认后端，重启保留所有字段。重置后模型猜测的项目/任务不会被自动接受，用户原话需明确点名名称、别名或路径。
- **澄清生命周期与候选动作绑定**：`pendingAction` 在目标解析、复核与执行完成前保持；取消、明确切换话题、`/new`、自然语言重置或超过 10 分钟 TTL 才清除。`isBareCandidateSelection` 仅当整条消息是“第二个/最后一个/补测试那个”等纯选择时生效：若 `pendingAction.action` 与当前工具动作不一致，运行时要求澄清而不是停止/删除；显式动作说法交语义复核判断。`referencesContextualTask` 只决定停止动作是否可使用 `lastTaskId` 作为上下文目标，不构成动作授权。`worker_status` 结果附带按展示顺序的 `tasks` 摘要，便于真实模型回答“有几个任务在运行”。

## 最小代码边界

| 文件 | 负责 | 外部依赖 |
| --- | --- | --- |
| `src/index.ts` | 选择模式，组合处理函数，启动和停止进程 | Node.js |
| `src/config.ts` | 读取当前模式所需配置，展开用户目录 | 环境或宿主凭证库 |
| `src/channels/feishu.ts` | 连接、解析私聊/群聊/附件、线程回复、卡片 API、去重 | 官方 Node SDK |
| `src/runtime/bot.ts` | 固定回复或按聊天顺序调用模型，处理 /new 和错误 | 注入下列函数 |
| `src/runtime/session.ts` | 加载和保存聊天映射 | 本地 JSON 文件 |
| `src/agents/dsh/index.ts` | 启动单轮子进程，转换 JSON 事件，超时清理 | 已安装的 dsh |
| `src/memory/store.ts` | 初始化、限长读取和原子更新人格/记忆文件 | 本地 Markdown |
| `src/workers/codex.ts` | Codex 后端与兼容旧用法的 `CodexWorkerManager` 包装 | Codex CLI |
| `src/workers/store.ts` | 持久化任务状态、校验和重启恢复标记 | 本地 JSON 文件 |
| `src/workers/dispatcher.ts` | 统一 Worker 调度、后端选择、worktree、线程归属与任务收尾 | 本地 git、注入后端 |
| `src/workers/dsh.ts` | DSH Worker 后端（独立 profile/session、进程组停止） | 已安装的 dsh |
| `src/workers/process.ts` | 进程组启动/停止与环境清理 | Node.js |
| `src/runtime/task-card.ts` | 任务卡片生成、按钮回调解析和卡片操作 | 飞书卡片 API |
| `src/runtime/task-notifier.ts` | 启动/等待/最终通知、卡片更新与纯文本回退 | 注入 TaskTransport |
| `src/schedules/scheduler.ts` | 一次性/每日计划、时区、去重、补执行和结果回发 | 本地 JSON 文件 |
| `src/attachments/store.ts` | 附件下载、类型/大小限制、inbox 和清理 | 飞书消息资源 API |
| `src/service/launchd.ts` | launchd plist 生成、安装、卸载、状态 | macOS launchctl |
| `src/runtime/lock.ts` | `$BOT_HOME/mylulu.lock` 单实例锁 | Node.js |
| `src/runtime/scope.ts` | 统一对话范围、群聊 `group:v2` 会话键与私聊键 | 无 |
| `src/runtime/conversation-queue.ts` | 手动与定时 DSH 共用的按会话串行队列 | 无 |
| `src/runtime/conversation-context.ts` | 每会话最近项目/任务/记忆/技能引用、候选、待补全动作、最近附件与重置标记；`/new` 写入重置标记；提供过期待选修剪（10 分钟 TTL）及项目/记忆引用清理 | 本地 JSON 文件 |
| `src/runtime/candidate-selection.ts` | 固定候选顺序的序号/名称/取消解析、纯选择判断与上下文指代判断；不按查询时新排序重取 | 无 |
| `src/runtime/operations.ts` | 命令/工具共用的 Worker 启动、计划创建、自然语言重置业务操作与来源重放 | 注入 Worker/Scheduler/Project/Skill/Context/Sessions |
| `src/tools/intent-reviewer.ts` | 隔离 plain DSH 的只读语义复核、严格 JSON 解析与失败关闭 | 注入 Ask |
| `src/tools/bridge.ts` | 回环 HTTP 工具桥、每轮随机 token、调用次数上限 | Node.js http |
| `src/tools/runtime.ts` | 14 个具名工具的业务实现、纯目标解析、复核快照/引用后更新、候选动作绑定、技能类型与显式技能绑定、群聊边界、来源幂等、附件/重置、状态任务摘要 | 注入 Worker/Scheduler/Memory/Project/Skill/Operations |
| `src/tools/request-policy.ts` | 无复核器时的本地意图/否定/引用/教学/停止目标兜底，以及显式停止目标解析 | 无 |
| `src/tools/action-ledger.ts` | 稳定来源动作键 + 目标元数据的幂等账本 `tool-actions.json` | 本地 JSON 文件 |
| `src/tools/action-guard.ts` | 同步 in-flight + 账本联合的来源键/目标冲突保护，命令/卡片/工具共用 | 注入 ToolActionLedger |
| `src/projects/registry.ts` | `projects.json`、Git 根/HEAD 解析、别名冲突和默认后端；`add` 支持一次原子写入多个别名、后端和描述 | 本地 git、JSON 文件 |
| `src/projects/commands.ts` | 私聊 `/projects`、`/project` 命令 | ProjectStore |
| `src/skills/store.ts` | `$BOT_HOME/skills` 发现/按需读取、越界校验、内置示例安装 | 本地 Markdown |
| `src/skills/commands.ts` | `/skills`、`/skill` 解析与技能提示构造 | SkillStore |
| `dsh-plugins/mylulu-tools/lib/index.js` | DSH 原生 ToolDefinition 注册，经 `--patch` 载入 | DSH 0.2.1-rc.2 |
| `resources/dsh/coordinator-plain.patch.yml` | 禁用内置工具的运行时 overlay（不修改 profile 文件） | DSH `--patch` |

共享约定可以直接放入相应模块，使用函数即可。

```ts
type Incoming = {
  chatId: string
  messageId: string
  text: string
  attachments?: { kind: 'image' | 'file'; path: string; fileName: string; size: number }[]
  chatType?: 'group'
  threadId?: string
}
type SendText = (chatId: string, text: string) => Promise<void>
type Ask = (text: string, sessionId?: string) =>
  Promise<{ text: string; sessionId: string }>
type Sessions = {
  get(chatId: string): Promise<string | undefined>
  set(chatId: string, sessionId: string): Promise<void>
  clear(chatId: string): Promise<void>
}
```

飞书消息 ID 仅用于去重；私聊会话键是 `chatId`，群主时间线会话键是 `group:v2:<chatId>`，群线程会话键是 `group:v2:<chatId>:thread:<threadId>`（E8 起使用新键隔离旧群会话），DSH 会话 ID 用于恢复模型上下文。`~/.mylulu/sessions.json` 示例仅含占位值。

```json
{
  "chat-example": "session-example"
}
```

## 本地运行边界

- 飞书应用在平台设置为仅本人可用。MyLuLu 支持私聊和明确 @ 机器人的群聊（包括群线程），无登录、配对、角色或审批模块。应用若对外开放，其他可发消息者也能调用本机 DSH。当前设计只适用于个人范围。
- 应用凭证仅由飞书客户端使用。DSH 从环境或宿主凭证库获得模型凭证，避免把飞书密钥传给子进程。不在仓库、会话文件和日志里复制凭证或聊天原文。
- 使用独立的 `DSH_HOME=~/.dsh/mylulu-bot`，通过 `--profile mylulu-bot` 启动。Node 以实际绝对路径传入目录。协调器工作目录是 `~/.mylulu`，仅用于对话，不在项目目录执行编辑。
- 首轮调用 `dsh --profile mylulu-bot --json`，续聊追加 `--session-id <id>`。提示输入位置与字段名按本机版本核实。每轮进程可退出，完整上下文由专用 DSH 目录管理。
- 同一会话（私聊或群线程）内的消息按会话键排队，`/new` 排在前一轮之后；手动消息和定时 DSH 共用 `ConversationQueue`，不同群线程互不阻塞。群聊只处理 mentions 中 `open_id` 等于机器人自身、且 key 不是 `@_all` 的消息；回复通过飞书 reply API 带回原线程。群聊只读公开 `SOUL.md`，不读 `MEMORY.md`；群聊和定时 DSH 使用禁用了文件、shell、技能、子代理等内置工具的 plain overlay，群聊工作目录为 `$BOT_HOME/public`。R3 起群聊项目操作只在私聊开放：群内 `/task`、`/status`、`/result`、`/stop`、`/project`、项目型 `/schedule`、项目技能和项目卡片按钮在解析项目/别名或启动 Worker 前统一拒绝“项目操作请在私聊中使用”；群任务通知和文本回退不再向群发送，旧群项目计划在启动时标记 `paused` 且不执行，群列表不展示项目计划。普通群 DSH 对话、线程隔离与不涉及项目的 DSH 提醒保留。
- 私聊普通轮次使用 `--patch` 生成的 `coordinator-tools.patch.yml`：禁用内置工具并插入仓库 `mylulu-tools` 原生插件。每轮在 `127.0.0.1` 随机端口启动/复用桥接，随机 token 由运行时绑定 chat/thread/sourceMessageId；工具参数不能指定聊天、线程或 shell。`tools/runtime` 在副作用前取得完整会话快照并调用隔离 plain DSH 只读语义复核器：教学、提问、引用、否定与“先讲方案”只答复/澄清；复核失败或非法输出失败关闭；复核输入包括 pendingAction、原始待办意图、候选和本轮选择。目标解析为纯函数，不写上下文；只有复核通过且业务成功后才会更新 `lastTaskId`/`lastProject`/`lastSkill`/`lastMemoryContent`，被拒绝/失败的操作保持原引用。无复核器的本地回退使用 `request-policy`。Worker 指令保留原始消息中的限制（如“不要提交”“别改文件”）；停止动作结合目标解析与“不要停 A，停 B”核对，只允许明确授权目标，多个运行中任务无明确目标时必须澄清，模型猜测的 taskId 不能成为选择。自然语言新对话成功后，当轮不会把旧 DSH sessionId 写回。副作用以运行时范围、来源消息、稳定操作标识为键，参数目标用于冲突检测；同源并发/重试复用正在执行或已落地结果，目标不同则澄清。账本写失败/重启先核对任务、计划、记忆业务记录。`/new` 成功后写入引用重置标记；此后不按历史唯一候选或模型推断旧 ID，需明确任务编号，新任务重新建立当前引用；引用清除失败时不报告成功也不误清会话映射。
- `skills` 元数据在真正 Worker 派发前重新读取且只允许 `类型：项目` 的技能；对话型/未知/空白/损坏/缺少类型拒绝；同轮已选对话技能后，即使省略或更换 `skill` 参数、并发读取也保持限制；下一轮不继承。计划列表/创建按 chat+thread 作用域，记忆工具仅私聊且需明确用户请求，项目/技能目录只在私聊提示中提供。
- Worker 命令（`/task`、`/status`、`/stop`、`/result`）由协调器解析，不调用 DSH。WorkerDispatcher 按显式 `backend` 选择 Codex 或 DSH；每个任务从项目 `HEAD` 创建 detached worktree，任务描述经 stdin 传入，不拼接 shell 命令。`tasks.json` 原子保存后端、workerSessionId、任务 ID、chat/thread 归属、路径、描述、状态、结果、错误摘要、卡片消息 ID 和通知状态；任务按 chat+thread 隔离查询。运行中任务在重启后标记为 `needs-review`，不自动重跑。
- DSH Worker 使用 `~/.dsh/mylulu-worker`、`--profile mylulu-worker` 和独立 session，复用宿主 DSH 凭证库但不复用 Coordinator 的 profile/session。Worker 的启动卡片、进度提示和最终结果通过 TaskNotifier 更新同一条卡片消息，卡片失败回退纯文本；停止、完成、失败和 needs-review 最终状态只通知一次。改动的审查、合并和 worktree 清理仍留给用户。
- 附件只会保存到 `$BOT_HOME/inbox/<message-id>/`（大小和类型受限制，默认保留 24 小时），不会写入项目工作区。图片/文件消息把本地路径交给 DSH；最近一次附件保存在会话上下文，10 分钟内可附加到下一个 `/task` 或自然语言 `worker_start`，使用或重置后清除；下载失败不会启动 Worker。清理定时器在进程内运行。通道层按会话键串行附件下载与消息入队，后发文字不会越过先发附件，不同群线程互不阻塞。
- 定时计划保存在 `$BOT_HOME/schedules.json`，Scheduler 每分钟检查下一次触发时间；按计划 ID+触发时间去重（不同触发时刻独立），默认跳过错过的时间，`catchup=true` 只补最近一次。群线程创建的计划保存 `chatType/threadId/sourceMessageId`；普通群 DSH 提醒允许并回原线程，项目型（codex 或 project=…）群请求在 bot 入口拒绝。旧群项目计划在 Scheduler.start 时标记 `paused`，不迁移/删除/重触发，群 `/schedules` 过滤不展示。用户 `/schedules`/`/unschedule` 和工具 `schedule_list`/`schedule_create` 按 chat+thread 精确过滤，群主无线程只匹配无线程；调度器内部 tick 仍扫描全部到期计划。调度器错误不会中断消息入口。
- 项目注册表保存在 `$BOT_HOME/projects.json`；私聊 `/project` 命令登记/解析名称、别名、真实 Git 根、默认后端和描述，名称/别名冲突拒绝，未知/失效/歧义不猜路径。`/task`、`/schedule` 和自然语言工具共用 `BusinessOperations`/解析器；私聊命令也带来源消息和重放保护；群聊在解析别名/读取项目元数据前拦截项目操作。`project_manage add` 在运行时和 `ProjectStore.add` 双重校验后一次原子写入 `alias/aliases/backend/description`，冲突不产生残缺记录；登记或查看成功后更新 `lastProject`，移除时清理对应项目引用，重置后模型猜测的项目需用户原话明确点名才可操作。WorkerDispatcher 在创建 detached worktree 前记录 `baseCommit`，从该 HEAD 提交创建，主工作区未提交改动不可见。`/new` 或自然语言 `session_reset` 清当前会话引用/候选/待关联附件（写重置标记），不删除注册表、记忆、计划或历史任务。
- 技能位于 `$BOT_HOME/skills/<name>/SKILL.md`；启动时把 `resources/skills` 的示例安装到缺失位置且不覆盖用户文件，每次读取热更新。单技能正文限 8,000 Unicode 字符；名称校验与真实路径校验防止路径穿越和目录外符号链接。`/skills`/`/skill` 仅私聊且群内 `/skill` 拒绝；技能目录只向私聊模型提供名称/用途，正文按需 `skill_read`；只有可信元数据为项目型的技能可作为 Worker 技能（派发前重读），对话技能同轮不可通过省略/换名绕过，项目类技能通过 `worker_start` 交给 Worker，正文仅步骤，不能增加工具权限。
- 入口先取得 `$BOT_HOME/mylulu.lock`，已有存活实例时拒绝打开第二个飞书长连接。macOS launchd 服务通过 `service:install` 生成 plist（RunAtLoad、KeepAlive、ThrottleInterval 60、日志到 `$BOT_HOME/logs/`，不包含凭证），`service:uninstall` 清理。
- 进程收到 SIGINT/SIGTERM 时先关闭飞书入口、等待聊天内的 DSH/回复任务，再停止调度器、附件清理定时器和运行中的 Worker 进程组并等待退出。`tasks.json`、`schedules.json`、inbox 和 worktree 不自动删除。

## 试用后再扩展

先按[反馈清单](backlog.md)和[N1–N5 自然语言执行文档](execution-plan-natural-language.md)收集真实飞书验收反馈。P3 记忆、P4 Codex Worker、P5 DSH Worker/统一后端、P6 通知、P7 launchd、P8 定时任务、P9 卡片/附件/群聊以及 E8 群聊隔离/共享队列/线程计划、E9 原生工具、E10 项目注册表、E11 本地技能以及 N1–N5 自然语言交互的代码路径已落地，当前离线 239/239；真实本机 DSH 语义探针与 Worker 已验证；真实飞书中的卡片按钮、附件、群聊 @/线程、连续自然语言任务、项目别名和技能流程仍需本人真机确认。Orca 不在本轮范围，仍只能作为后续可选执行后端，通过 CLI 调用，不导入或修改其源码。
