# MyLuLu 实施计划 · 飞书优先

当前开发入口见 [E8 至 E11 统一实施与验收](execution-plan-e8-e11.md)。本页保留飞书 MVP 至 P9 的实施历史，实际进度与真机验收记录见 [交接记录](handoff.md)。

目标是让本人在飞书私聊里直接使用本机 DSH。先验证消息能来回传递，再验证连续对话和重启续聊。通过 v0.2 后开始日常使用，后续按遇到的问题排期。

开始前读 [工程约束](../AGENTS.md)、[架构](architecture.md) 和 [交接记录](handoff.md)。本文定义交付内容，交接记录是唯一进度表。下面的文件和接口是实施约定；当前实现与验收状态见交接记录。

## 交付顺序

| 阶段 | 任务 | 用户可以做什么 | 完成依据 |
| --- | --- | --- | --- |
| v0.1 飞书连通 | F1 → F2 → F3 → F4 | 给机器人发文字并收到固定回复 | 真实私聊收到一次回复，未安装或未配置 DSH 也能运行 |
| v0.2 可用 MVP | D1 → D2，S1 可独立实施，最后 M1 → M2 | 用自然语言连续对话，重启续聊，输入 `/new` 换话题 | 真实飞书到 DSH 的多轮及重启测试通过 |
| v0.3 试用迭代 | U1 | 改善日常使用中最影响体验的问题 | 复现问题，改动后用同一场景回归 |

优先完成 F 系列。缺少飞书配置时继续完成离线收发测试和 S1，能运行本机 DSH 时也可做 D1、D2。交接时保留未通过的真实验收项，恢复条件后从该项继续。一个 Agent 可以顺序执行全部任务。拆分执行时由 F1 确定公共类型、npm 脚本和依赖，M1 负责合并主入口，避免多人同时改入口或同时启动同一个飞书应用。

## v0.1 先收到一条真实回复

### F1 · 最小工程

- 新建 `package.json`、npm 锁文件、`tsconfig.json`、`.gitignore` 和必要测试。使用本机受支持的 Node.js、TypeScript 和 `@larksuiteoapi/node-sdk`。记录测试过的版本。忽略依赖目录、构建产物、日志及本地凭证文件。
- `src/config.ts` 从环境或宿主凭证库读取 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`。只提示缺失的变量名。不要让接手人将密钥粘进聊天、命令行历史或仓库。
- `src/index.ts` 组合配置、飞书连接和处理函数。提供 `npm run build`、`npm test`、`npm run start:echo`。测试使用假的消息输入和发送函数，无网络、无凭证也能执行。
- 验收时检查干净安装、编译、测试和缺配置启动。缺飞书凭证应明确报错，缺 DSH、模型密钥或专用 Profile 不影响回声模式。

### F2 · 接收私聊

- 在 `src/channels/feishu.ts` 使用飞书国内版官方 SDK 的 `WSClient`、`EventDispatcher` 和消息客户端。注册 `im.message.receive_v1`，由 SDK 维护长连接与重连，无需公网回调地址。
- 取事件中的 `message.chat_id`、`message.message_id`，仅接收 `chat_type=p2p`、`message_type=text` 的用户消息。解析 `message.content` 的 JSON 字符串，读取 `text`。忽略机器人、群聊、非文本和空白消息。异常内容只记录错误类别。
- 消息交给进程内处理函数后尽快结束 SDK 回调。异步错误要有处理路径，不能让慢模型调用拖住事件确认。
- 验收用脱敏样例覆盖中文、换行、双引号、无效 JSON、群聊、图片及机器人消息。只有有效私聊进入处理函数。

### F3 · 文字回复与重复投递

- 暂时由 `src/runtime/bot.ts` 返回固定文本「收到你的消息啦！」。用 SDK 向原 `chat_id` 发送文本，按 SDK 要求序列化内容并检查业务返回码。
- 在安排异步处理前同步登记 `message_id`，同一进程内重复事件只处理一次。用有上限的近期 ID 集合即可，首版不保证进程崩溃后的消息重放。
- 验收时并发提交两次同一 ID，只调用一次发送函数。相同正文、不同 ID 均应回复。模拟发送失败后下一条仍能处理。不要因发送失败重新运行模型。

### F4 · 飞书控制台与真机验收

| 顺序 | 负责人 | 操作和观察 |
| --- | --- | --- |
| 1 | 应用所有者 | 在[飞书开发者后台](https://open.feishu.cn/app)创建或复用企业自建应用，启用机器人，可用范围仅本人。将应用凭证放入本机环境或宿主凭证库。 |
| 2 | 应用所有者 | 开通接收用户发给机器人的单聊消息、以应用身份发送消息所需权限。按当前控制台提示选择，首版无需群聊、通讯录或文件权限。 |
| 3 | 执行 Agent | 启动一份 `start:echo`，保持连接。控制台保存长连接方式时可能要求客户端已在线。 |
| 4 | 应用所有者 | 在事件与回调中选择长连接，订阅 `im.message.receive_v1`，保存并发布可用版本，确认本人可以打开机器人私聊。 |
| 5 | 双方 | 用户在手机或电脑私聊发送「你好」并再发一条不同文字。每条各收到一次固定回复。重启回声进程后再发一条，确认可以继续收发。 |

按实际权限分工。执行 Agent 在有权限时完成可操作项，只有控制台登录、授权或本人发消息等依赖用户的步骤才交给用户。不要索取密钥明文。记录接收、处理、发送各环节的结果和错误码，避免记录聊天正文。测试后关闭本次回声进程，接入 DSH 前确保只有一个监听实例。

## v0.2 在飞书中使用 DSH

### D1 · 本机独立调用

- 先查 `dsh --version` 和帮助，确认本机支持的非交互输入方式、事件格式及专用配置路径。仅在独立的 `DSH_HOME` 下初始化 `mylulu-bot`，加载 headless 组件，显式选择可用服务商和模型。已有专用配置时先检查，避免覆盖。
- 在 `~/.mylulu` 运行无害提示「只回复 LULU_OK」，观察会话事件和最终文本。再用同一会话做两轮临时代号问答。核对原有 desktop、acp、headless 配置未变。
- 仅看到 session 事件不算成功。若服务商拒绝请求，记录脱敏错误、缺少的配置项与下一步，不改其他 Profile，不阻塞飞书回声模式。

### D2 · 封装 DSH

- 在 `src/agents/dsh/index.ts` 实现单轮 `ask`。使用 `spawn` 和参数数组调用已安装的 `dsh --profile mylulu-bot --json`，续聊附加 `--session-id`。按 D1 验证过的方式传入原文，禁止拼接 shell 命令。
- 按实际协议缓冲分段输出，区分 stdout 事件与 stderr 诊断，处理末尾无换行。返回有效的会话 ID 和最终文字。新会话缺 ID、空回答、错误事件、异常退出和超时均走失败分支。
- 超时终止本次子进程并释放当前轮次。用本地模拟进程或脱敏事件测试拆包、多事件同包、缺 final、超时和特殊字符输入。不能保存包含真实对话或凭证的测试样本。

### S1 · 最小会话文件

- 在 `src/runtime/session.ts` 实现读取、设置与清除。文件路径为 `~/.mylulu/sessions.json`，只保存聊天与 DSH 会话的对应关系。缺文件按空映射处理。
- 成功拿到模型结果后，先保存有效会话 ID 再发送回复。单进程串行写入，使用同目录临时文件替换。损坏文件保留原件并提示恢复方式，避免静默覆盖。
- 用临时 Bot Home 测试首次启动、重新加载、两个聊天互不干扰、删除单个映射和损坏文件。测试不得改动真实会话。

### M1 · 合并到飞书入口

- 增加 `npm start` 作为正式对话入口，保留 `npm run start:echo` 供排障。正常模式配置失败应说明原因，不能静默转回固定回复。
- 同一私聊的消息按收到顺序串行处理，先取映射再调用 DSH。仅需简单的 Promise 队列，失败后下一轮仍可继续。无需引入队列服务或任务调度框架。
- 仅当去除首尾空白后整条消息等于 `/new` 时，按顺序删除当前聊天映射并回复「已开启新对话」。下一条不带旧 ID，不删除 DSH 历史文件。
- 模型失败时保留原映射，返回简短可操作提示。会话确实失效时提示 `/new`。发送失败只记录投递错误。禁止把堆栈、凭证和原始事件回发给用户。
- 在 README 补齐安装、配置项、运行、停止、切回回声、重启与常见错误。明确日常使用期间本机需要保持进程运行和网络连接。

### M2 · MVP 验收

| 场景 | 操作 | 期望结果 | 验证方式 |
| --- | --- | --- | --- |
| 首次对话 | 发「请把本轮临时代号设为青松 47，只回答收到」 | 收到模型答复，首次生成会话映射 | 真机 |
| 追问 | 发「刚才的临时代号是什么」 | 给出青松 47，沿用相同会话 | 真机 |
| 进程重启 | 正常停止后以同一 Bot Home 重启，再追问 | 不重新输入代号也能回答 | 真机 |
| 新对话 | 发 `/new`，再发新问题 | 指令本身不调用模型，下一轮创建不同会话 ID | 真机及离线 |
| 连续发送 | 第一条尚未返回时提交第二条 | 第二条使用第一条生成的会话，不覆盖彼此 | 离线及真机 |
| 重复与异常 | 重放同一事件，再模拟超时或无 final，随后提交正常输入 | 重复事件不重复调用，异常有提示，下一轮仍能答复 | 离线 |

完成以上验收并交代当前启动方式和已知限制后交付用户试用。回声成功仅代表 v0.1。没有真实凭证或真机结果时，在交接记录中明确写出未验证的场景。

## U1 · 按反馈迭代

将试用中的具体问题写进 [反馈清单](backlog.md)。优先解决无法使用、重复回复、上下文丢失等问题。每次选一个高频或影响大的场景，先复现，再改动并回归 M2 相关用例。没有真实需求时不提前构建新模块。

## 后续实施路线 · 排除 Orca

P4 Codex Worker 已经实现，真实临时 Git 仓库验证通过，飞书端还需要本人实际发送命令确认。下面的阶段建立在 P4 之上，暂不实现 Orca Worker。每个阶段先完成离线测试，再做真实环境验收，完成后才进入下一阶段。

### P4-R · Codex Worker 飞书验收

这是后续开发的入口条件，不增加新架构。

- 在真实飞书中验证 `/task`、`/status`、`/stop` 和 `/result`。
- 确认任务只写独立 worktree，原项目工作区保持不变。
- 确认 Codex 失败、超时、停止和进程重启后的 `needs-review` 状态符合预期。
- 把真实结果写入 `docs/handoff.md`，没有通过的场景进入 `docs/backlog.md`。

验收完成后，P4 Codex Worker 才算可交付能力。当前任务不会主动发送完成通知，用户需要轮询 `/status` 或 `/result`。

### P5 · DSH Worker 与统一 Worker 后端

目标是让 DSH 既能作为协调器，也能作为独立 Worker 执行项目任务。

#### 设计

- Coordinator 使用 `mylulu-bot`，Worker 使用独立的 `mylulu-worker`。
- Coordinator 和 Worker 不共享 DSH session。
- 每个 Worker 任务拥有独立 Git worktree 和独立 DSH session。
- Codex 和 DSH 共用任务状态、飞书命令和 worktree 生命周期。
- 首版保留显式后端选择，不让模型自动猜测后端。

#### 实现

- 定义 `WorkerBackend`、`WorkerSpec`、`WorkerHandle`、`WorkerStatus` 和 `WorkerResult`。
- 把现有 `CodexWorkerManager` 接到统一 `WorkerDispatcher`。
- 新增 `DshWorkerBackend`，使用 `dsh --profile mylulu-worker --json`。
- 配置独立 `DSH_HOME=~/.dsh/mylulu-worker`，凭证继续来自宿主 DSH 凭证库。
- DSH Worker 的工作目录固定为任务 worktree，提示词通过 stdin 传入。
- 任务记录增加 `backend`、`workerSessionId` 和后端错误摘要。
- 扩展命令为 `/task --backend=dsh` 和 `/task --backend=codex`。

#### 验收

- 在临时 Git 仓库中用 DSH Worker 修改一个测试文件并运行测试。
- 原项目工作区没有变化，改动只出现在任务 worktree。
- DSH Worker 可以查询状态、停止、读取结果和处理超时。
- MyLuLu 重启后不会自动重复运行未完成的 DSH 任务。
- Codex 现有测试和真实验证继续通过。

### P6 · 主动进度通知

目标是任务完成后主动回复原始飞书会话，减少手动轮询。

#### 设计

- 任务启动时发送一次任务编号和当前状态。
- 任务运行较慢时最多发送一次等待提示，不按固定间隔刷屏。
- 任务完成、失败、停止或需要人工检查时主动发送最终消息。
- 重启后标记为 `needs-review` 的任务不自动发送重复通知。
- 通知使用原始 `chatId` 和任务 ID 去重。

#### 实现

- 将 `WorkerManager.onComplete` 改为注入 `TaskNotifier`。
- 在消息投递层增加任务通知方法，复用现有文本发送接口。
- 为通知保存最小的 `lastNotifiedStatus`，避免同一状态重复发送。
- 任务结果继续保留在 `tasks.json`，通知失败不重跑 Worker。
- 先使用纯文本，卡片放到 P9 实现。

#### 验收

- `/task` 立即收到启动回复。
- 任务完成后无需 `/result` 就能收到结果摘要。
- 失败和停止各收到一条明确消息。
- 模拟重复完成事件只发送一次通知。
- 飞书发送失败时任务状态不被改写，用户仍可用 `/result` 查询。

### P7 · macOS 后台常驻

目标是让 MyLuLu 在用户登录后自动启动，并保持单实例运行。

#### 实现

- 增加 `launchd` 用户服务模板，例如 `com.jokersdh.mylulu.plist`。
- 增加 `npm run service:install`、`npm run service:uninstall` 和 `npm run service:status`。
- 服务启动正式模式，工作目录为 MyLuLu 项目，日志写入 `~/.mylulu/logs/`。
- 凭证继续从环境或 `~/.mylulu/feishu-credentials.json` 读取，不写入 plist。
- 使用单实例锁或启动前检查，避免 Echo 和正式模式同时运行。
- 设置异常退出后的退避重启，避免连续快速拉起。
- 保留 `ORCA_BACKGROUND_LAUNCH=1`，不打开或聚焦桌面窗口。

#### 验收

- 用户登录后服务自动启动并连接飞书。
- 手动停止后服务不会立即反复拉起，卸载命令可以清理服务。
- 进程异常退出后能够重启，且不会出现两个监听实例。
- 日志不包含凭证、聊天正文或完整堆栈。

### P8 · 定时任务

目标是让用户通过飞书创建一次性或周期性任务，并复用现有 DSH/Worker 执行链路。

#### 第一版范围

- 一次性任务，例如 `/schedule 2026-12-30 09:00 :: 生成昨日工作摘要`。
- 每日任务，例如 `/schedule daily 09:00 :: 检查 MyLuLu 的测试状态`。
- `/schedules` 查看任务。
- `/unschedule <任务 ID>` 删除任务。
- 每个计划指定 `backend=dsh` 或 `backend=codex`，默认使用 DSH。

#### 实现

- 使用 `~/.mylulu/schedules.json` 保存计划、时区、下次触发时间和状态。
- 进程内调度器每分钟检查一次到期计划，不引入外部队列。
- 触发时生成普通 DSH 轮次或 Worker 任务，复用现有任务状态和通知机制。
- 以计划 ID 和触发时间去重，重启后只补执行明确允许补执行的计划。
- 记录最近一次执行结果和错误摘要。

#### 验收

- 一次性计划只执行一次。
- 每日计划在指定时区执行，重启不会重复触发同一时间点。
- 删除计划后不再触发。
- 执行结果主动发送回创建计划的 chat。
- 调度器异常不会影响普通飞书对话。

### P9 · 飞书卡片、附件和群聊

这一阶段拆成三个可独立交付的子阶段，先做对任务最有帮助的卡片。

#### P9-A · 任务卡片

- 任务启动、运行、完成、失败和需要检查时更新同一张卡片。
- 卡片提供查看结果和停止任务按钮。
- 回调只绑定任务 ID 和原始 chat，不新增复杂权限系统。
- 回调重复点击必须幂等，按钮状态以 `tasks.json` 为准。

验收是启动一个真实 Worker，卡片能显示状态变化，停止按钮能结束任务，最终结果能回到原聊天。

#### P9-B · 附件

- 接收飞书图片和文件消息。
- 下载到 `~/.mylulu/inbox/<message-id>/`，不写入项目仓库。
- 限制单文件大小和允许的类型，超过限制返回文字提示。
- 将附件路径作为当前任务上下文交给 DSH 或 Worker。
- 任务结束后按保留策略清理临时附件。

验收是发送一张图片或一个文本文件，Bot 能识别附件并在回答中使用其内容。下载失败不启动 Worker。

#### P9-C · 群聊

- 只处理明确 @MyLuLu 的消息。
- 按 `chatId` 和 thread 信息隔离 DSH 会话与计划；R3 起 Worker 项目任务、项目技能和项目卡片仅限私聊，群聊不再执行项目操作。
- 回复带回原线程，忽略没有 @ 的普通群消息。
- 群聊沿用单人应用的简单模型，不引入角色和审批系统。

验收是群聊中只有 @MyLuLu 的消息触发回答，线程之间的 DSH 会话和任务互不混淆。

## E8–E11 · 群聊隔离、协调器工具、项目注册表与本地技能

执行入口为 [E8 至 E11 统一实施与验收](execution-plan-e8-e11.md)。以下为已落地实现，详细验收状态见[交接记录](handoff.md)。

- **E8**：统一 `ConversationScope`/会话键；群聊使用 `group:v2` 新会话键、只读公开 `SOUL.md`、使用禁用内置工具的 plain overlay 和 `$BOT_HOME/public` 工作目录；群聊记忆/项目/技能命令只提示私聊；手动与定时 DSH 共用 `ConversationQueue`，修复 `/new` 与定时轮次竞态；计划列表/删除/工具按 chat+thread 过滤，内部 tick 仍扫描全部到期计划。回归 `test/e8-regressions.test.ts`。
- **E9**：实测 DSH 0.2.1-rc.2 原生 `ctx.tools.register` 和 `--patch` overlay；新增无依赖 `dsh-plugins/mylulu-tools`，注册 `worker_start`、`worker_status`、`worker_stop`、`worker_result`、`schedule_create`、`schedule_list`、`memory_read`、`memory_write`、`skill_read`；`src/tools/bridge.ts` 回环随机端口+每轮 token 绑定会话，`src/tools/runtime.ts` 复用现有业务服务，来源消息幂等账本防重；群聊/定时/技能正文不获得递归副作用能力。测试 `test/tools-e9.test.ts`。
- **E10**：`$BOT_HOME/projects.json` 项目注册表、别名与默认后端；`/projects`、`/project add/alias/set/show/remove` 仅私聊；`/task`、`/schedule` 与自然语言工具共用解析器；Worker task 记录 `baseCommit`，worktree 从该提交创建，主工作区未提交改动不可见；`/new` 清会话引用但保留注册表。测试 `test/projects-e10.test.ts`。
- **E11**：`$BOT_HOME/skills/<name>/SKILL.md` 本地技能发现与按需读取，热更新、8,000 字符截断、名称/真实路径校验防越界、内置 `code-review`/`daily-report`/`project-analysis` 不覆盖用户文件；`/skills`、`/skill` 仅私聊；自然语言只提供名称/用途目录，按需 `skill_read`；项目类技能经 E9 `worker_start` 派发 Worker，非项目技能不能启动 Worker，正文不增加工具权限。测试 `test/skills-e11.test.ts`。

**R1–R5 收尾修复（2026-12-28）**：按 [收尾修复与联合验收](execution-plan-e8-e11-fixes.md) 修复意图误触发、同源并发重放、群聊项目泄露、`/new` 旧任务指代和技能类型绕过。R3 起项目操作（含 `/task`/`/status`/`/result`/`/stop`、项目计划、项目技能、项目卡片按钮和群任务通知）仅限本人私聊；群聊保留普通 DSH 对话、线程回复、`/new` 与普通 DSH 提醒，旧群项目计划暂停且不展示/不重触发。R1/R2/R4/R5 的运行时边界已写入架构和交接记录，测试基线上轮 182 项、本轮 204 项通过。

## N1–N5 · 飞书自然语言交互

执行入口为 [自然语言交互实施文档](execution-plan-natural-language.md)。目标是让本人在私聊中用中文自然表达完成日常操作，同时保留全部斜杠命令、卡片和既有边界；以下为已落地的实现与验证。

- **N1 语义判断**：新增 `src/tools/intent-reviewer.ts`，生产路径用隔离 plain DSH（无工具、每次新会话）只读复核副作用工具提案，要求严格 JSON；复核拒绝、非法输出或调用失败时失败关闭。`src/tools/runtime.ts` 的 `decideIntent` 在有复核器时以语义复核为语义层，保留群聊/目标/去重/技能类型等确定性约束；无复核器的离线回退使用 `src/tools/request-policy.ts` 的本地规则。Worker 指令追加用户原始限制；停止目标支持“不要停 A，停 B”及明确目标与模型参数不一致拒绝。回归：`test/n1-semantics.test.ts`、`test/n1-reviewer.test.ts`（含只读不触发复核、异常失败关闭、自然同义词由复核器放行）；`test/r1-intent.test.ts` 保留。
- **N2 指代、候选与澄清**：`src/runtime/conversation-context.ts` 保存固定顺序候选、待补全动作、最近记忆/附件；新增 `src/runtime/candidate-selection.ts` 解析编号/序号（“第二个/2/最后一个/前一个”）、名称描述、取消语和歧义。`resolveTask`/`workerStop`/记忆/计划/项目操作先核对用户明确目标和候选；多任务先列候选，用户回复序号/名称后只停止展示时的目标；候选已结束报告真实状态；取消或切换话题清除待选。回归：`test/n2-disambiguation.test.ts`（5 项，含无工具调用轮次的取消/换题清理）。
- **N3 共享执行路径与重放**：新增 `src/tools/action-guard.ts` 与 `src/runtime/operations.ts`，命令、卡片/按钮和工具复用同一源键/目标/业务服务；私聊 `/task`、`/schedule` 也记录来源消息并支持重建处理器后重放。技能元数据增加可选中文别名，运行时在工具调用前绑定显式技能并强制类型限制（对话型不能派发 Worker）；技能列表/读取复用原热更新和安全校验。回归：`test/n3-shared-operations.test.ts`（真实临时仓库/调度存储，私聊命令重放只产生 1 个任务/计划及 1 组通知）、`test/n3-skill-binding.test.ts`（模型省略/换名/冲突也不能绕过显式技能）。
- **N4 自然语言日常动作**：新增工具 `session_reset`、`memory_forget`、`project_manage`、`schedule_delete`、`skill_list`，并完善 `worker_status/result/stop` 的候选语义；`MemoryStore.list`、项目注册表校验、技能列表和会话重置全部复用原有存储。自然语言新对话清会话映射、引用、候选和待关联附件而不停任务/不删项目/记忆/计划；修复处理器在自然语言重置后仍把旧 sessionId 写回的问题。附件最近上下文可用于后续自然语言委托并只消费一次。回归：`test/n4-natural-language-actions.test.ts`（6 项，含记忆/项目/提醒/技能/重置/附件和处理器级重置）。
- **N5 验证与交接**：离线 `npm test` 现为 **224/224**；真实本机临时 DSH/Bot Home/合成仓库探针覆盖 10 组语义场景（查询、限制委托、候选停止、日报、记忆、项目、提醒、重置、附件、群聊），真实 DSH 与 Codex Worker 均在独立临时仓库完成并保持主工作区干净，真实 DSH 一次性计划受控触发一次并只发送一次。真实飞书连续流程仍需本人按执行文档操作确认；详见[交接记录](handoff.md)。

**N1–N5 验收边界**：语义复核只判断授权与目标，不自行执行、不扩大运行时范围；模拟 Worker/计划/记忆只用于语义探针，不代表真实飞书投递；真实飞书、真实附件下载/群聊 @ 与人工连续流程一律标记待真机验收。

## 第二轮验收修复 · P0–P2

独立验收复现的上下文污染、多轮澄清快照丢失和项目登记字段遗漏已修复，原有 224 项测试保留并新增 15 项针对性回归，当前离线 **239/239** 通过。

- **P0 上下文完整性**：`src/tools/runtime.ts` 的 `resolveTaskTarget` 为纯解析；目标解析/复核/执行/引用更新分离；被拒绝/失败的副作用不更新 `lastTaskId`/`lastProject`/`lastSkill`/`lastMemoryContent`。多个运行中任务无明确目标时必须澄清，模型猜测的 taskId 不能成为选择；项目/计划/记忆复用相同原则。回归：`test/p0-context-integrity.test.ts` 3 项。
- **P1 澄清快照与动作绑定**：工具入口先取 `ConversationReferences` 快照并清理 10 分钟过期待选；复核上下文携带 pendingAction、pendingOperation、候选、selection、最近引用；复核/执行完成前不清 pending，失败保持原状态。候选按用户可见的创建顺序展示并保存稳定 ID，裸选择绑定待办操作，查询候选不授权停止/删除；任务状态结果附带有序任务摘要；项目复核目标包含规范名/别名/路径；记忆/计划/项目选择复用相同原则。回归：`test/p1-clarification-snapshot.test.ts` 8 项。
- **P2 项目登记原子性**：`ProjectStore.add` 支持 `aliases` 并统一冲突/Git 校验后一次原子写入；`project_manage` 解析并持久化 `name/path/alias/aliases/backend/description`，schema 增加 `aliases`；别名可用于 Worker 解析、显式后端优先、重启保留字段。回归：`test/p2-project-add-fields.test.ts` 4 项。
- **真实本机验证**：真实 DSH 连续 12 步对话 + 同义表达 + 负例共 58/58 项检查通过；真实 DSH/Codex Worker 临时仓库完成且主工作区干净；真实 DSH 定时触发一次。真实飞书连续流程仍待本人验收。

## 后续顺序总览

```text
P4-R  Codex Worker 飞书验收
  → P5  DSH Worker 与统一后端
  → P6  主动进度通知
  → P7  macOS 后台常驻
  → P8  定时任务
  → P9-A 任务卡片
  → P9-B 附件
  → P9-C 群聊
  → E8 群聊隔离 / 共享队列 / 线程计划
  → E9 协调器原生工具
  → E10 项目注册表与默认后端
  → E11 本地 Markdown 技能
  → N1–N5 中文自然语言交互（语义复核、候选消歧、共享操作、日常动作、联合验证）
  → 第二轮验收修复 P0–P2（上下文完整性、澄清快照、项目登记字段）
```

每个阶段都要保留现有飞书文本对话、会话恢复、长期记忆和 Codex Worker 回归测试。N1–N5 交付时 224 项离线测试通过，第二轮 P0–P2 修复后当前全套 **239** 项通过；真实本机语义探针、真实 Worker 和真实定时触发结果见交接记录，真实飞书仍待本人验收。Orca Worker 不在本路线中，后续是否需要由真实使用需求决定。
