# MyLuLu 试用反馈

从 v0.2 交付开始记录实际问题。先处理无法回复、重复回复或会话丢失，再按影响和频率挑选改进。记录脱敏复现步骤，省略私人聊天和密钥。

## 真实反馈

暂无。每次新增一行，修复后在原行补上回归结果。

| 日期与版本 | 场景和复现步骤 | 期望与实际 | 影响和频率 | 下一步 | 回归结果 |
| --- | --- | --- | --- | --- | --- |

## 本轮已复现并回归的缺陷（E8）

| 日期与版本 | 场景和复现步骤 | 期望与实际 | 影响和频率 | 下一步 | 回归结果 |
| --- | --- | --- | --- | --- | --- |
| 2026-12-28 / E8.1 | 临时私聊 `/remember` 保存唯一标记；在明确 @ 机器人的群聊分别 `/memory` 和普通提问 | 期望群聊不读私人记忆；旧实现群 `/memory` 返回私人条目，普通/定时 DSH 提示含 `MEMORY.md` 标记 | 高，群聊中可能泄露私人记忆 | 群聊改用 `group:v2` 会话键、只读 `SOUL.md`、禁工具 plain profile，记忆命令仅提示私聊 | `test/e8-regressions.test.ts` 通过：断言实际 prompt、session、plainAsk 和工作目录 |
| 2026-12-28 / E8.2 | 设置旧 session，启动定时 DSH 并暂停在模型返回前，再提交 `/new`，放行定时轮次 | 期望 `/new` 后映射为空、下一次不带旧 ID；旧实现两条队列各自运行，定时轮次把旧 session 写回 | 中，定时任务与手动聊天竞态 | 手动消息与定时 DSH 共用同一 `ConversationQueue` 和会话键函数，`/new` 排在旧轮次后 | `test/e8-regressions.test.ts` 通过：可控 Promise 时序、并发串行、失败恢复、跨会话独立 |
| 2026-12-28 / E8.3 | 同一群线程 A 创建计划，B `/schedules`、B `/unschedule <A-ID>`，群主时间线同样操作 | 期望 B/群主看不到、删不掉；旧实现只按 chatId 过滤，B 可列出并删除 A 计划 | 中，跨线程计划串用 | 计划 list/remove 按 chat+thread 精确匹配，群主无线程只匹配无线程；内部 tick 仍扫描全部到期计划 | `test/e8-regressions.test.ts` 通过：跨线程隔离、重启恢复、tick 全量触发、私聊旧记录兼容 |

本轮 E9–E11 的工具、项目注册表和技能仅有离线/本机验证；真实飞书验收仍待用户操作，未把模拟结果写成真机通过。

## 独立验收发现并已回归的问题（R1–R5，2026-12-28）

五项均为模拟 Worker/工具请求复现，不代表真实模型或真机事故；修复后仍以本人飞书真机验收为最终证据。

| 编号 | 复现与修复前问题 | 修复 | 回归结果 |
| --- | --- | --- | --- |
| R1 | 群聊/私聊工具调用中，模型对“教我怎么用 /task”“不要停止任务”“不要记住这条偏好”“如何创建每日提醒？先别设置”“帮我解释‘停掉刚才的任务’这句话”等仍可执行副作用；否定/引用/教学判断不完整 | `src/tools/request-policy.ts` 按当前轮原始用户消息和具体动作检查教学、提问、引用、否定与肯定意图；停止动作按分句识别目标并支持“不要停 A，停 B”；Worker 指令保留用户原始限制（如“不要提交”）；拒绝/允许均测试业务调用、任务状态、计划和文件内容 | `test/r1-intent.test.ts` 4 项通过；原有 182 项功能回归通过 |
| R2 | 同一来源消息的两个并发/重试 `worker_start` 在首条账本落盘前可通过参数摘要各启动一次；同源不同目标可能冒用前一个成功结果；账本丢失/写失败后缺少业务回查 | 稳定动作键改为运行时范围+来源消息+操作，目标元数据单独存储；同步登记 in-flight，后到相同目标复用结果、不同目标澄清；任务/计划来源字段和记忆内容回查业务记录；计划触发时刻仍由 Scheduler 按计划 ID+时间独立去重 | `test/r2-idempotency.test.ts` 4 项通过：并发真实 worktree/任务/通知数量、账本丢失/写失败、计划/记忆/停止重复、每日跨日独立触发 |
| R3 | 群聊 `/task` 可用私人别名解析并启动 Worker、显示绝对路径；项目卡片/通知/旧群项目计划也会向群泄露路径或结果 | 群内 `/task`、`/status`、`/result`、`/stop`、`/project`、项目型 `/schedule`、`/skill` 执行在解析项目前统一提示“项目操作请在私聊中使用”；群 Skill 列表仍提示私聊；自然语言群聊使用无工具 plain overlay，不注入项目/技能目录；群任务卡片/按钮拒绝、通知/纯文本回退抑制；旧群项目计划标记 `paused`，不执行、群列表不展示；普通群 DSH 提醒保留 | `test/r3-group-projects.test.ts` 5 项通过；更新旧群 Worker 策略测试并保留底层线程隔离覆盖 |
| R4 | `/new` 后会话引用虽删除，但 `resolveTask` 仍按历史唯一任务或模型传入的旧 ID 推断，模糊“停掉刚才那个任务”会误停旧任务；引用清除失败仍回复成功 | `conversation-context` 新增 `referencesCleared` 标记，`/new` 先清引用并标记重置，再清会话映射；重置后无当前引用时不按历史唯一候选推断，模型自行补出但用户未明确提到的旧 ID 被拒绝，用户明确编号仍可访问；引用清除失败返回失败且不清会话映射；新任务 B 重新建立引用，切换聊天/重建运行时保持隔离 | `test/r4-reference-reset.test.ts` 3 项通过；原有 E10 /new 和线程测试通过 |
| R5 | 直接 `worker_start` 指定 `daily-report`（对话型技能）仍会把技能正文拼进 Worker 指令并启动，绕过 `skill_read` 类型限制 | `workerStart` 在派发前重读可信技能元数据，只有 `类型：项目` 可作 Worker 技能；空白/未知/损坏/缺少类型拒绝；`skill_read` 写同轮策略且新增 pending skill 检查屏障，显式对话技能后同轮省略/换名/并发读取均不能绕过；`/skill`、自然语言、直接工具调用行为统一，热更新下一轮生效且不继承错误限制 | `test/r5-skill-type.test.ts` 5 项通过；`test/tools-e9.test.ts` 原有技能/工具覆盖保留 |

本轮修复基线 **182/182**，修复后全量 **204/204** 通过；`npm run build`、`git diff --check` 通过。真实本机 CLI 与飞书验收记录见[交接记录](handoff.md)。

## 自然语言交互复验与修复（N1–N5，2026-12-28）

以下问题均使用临时 Bot Home、临时 Git 仓库、合成文本/附件和模拟写操作复现；真实模型语义探针与真实 Worker 结果单独列在[交接记录](handoff.md)，真实飞书流程仍待本人验收。

| 编号 | 复现与修复前问题 | 修复 | 回归结果 |
| --- | --- | --- | --- |
| N1 | 仅靠本地中文关键词无法稳定区分询问/否定/引用/教学和明确委托，也未对工具提案做独立语义复核；部分自然同义说法会被本地规则误拒 | 新增隔离 plain DSH 只读语义复核器（严格 JSON、失败关闭）；生产路径由复核器判断授权，本地 `request-policy` 保留为无复核器兜底；保留群聊、目标、去重和技能类型硬约束；Worker 保留“不要提交/别改文件”等限制；目标不一致拒绝。补只读不调用复核器及异常失败关闭测试 | `test/n1-semantics.test.ts` 2 项、`test/n1-reviewer.test.ts` 4 项、`test/r1-intent.test.ts` 4 项通过；复核拒绝/异常时 Worker/计划/记忆实际调用数为 0 |
| N2 | 多任务/多提醒时模型可能猜目标；候选顺序曾按查询时列表重排；用户取消后待选可能残留；切换话题/无工具回复时旧候选仍可被后续“第二个”命中 | 保存展示顺序与稳定 ID；`candidate-selection` 解析序号/名称/取消；明确点名与模型参数冲突拒绝；候选已结束报告真实状态而不替换；`/new` 后要求重新选定；取消/切换话题和重置清理待选；`conversation-context` 新增候选、待补全动作、最近记忆、最近附件 | `test/n2-disambiguation.test.ts` 5 项通过：修复前多候选可能误停/换目标，修复后 `stops=['task-test']` 且 `task-code` 保持 running；模型提交错误目标时停止数为 0；取消/换题后待选为空 |
| N3 | 私聊 `/task`、`/schedule` 不带来源消息，重建处理器后重放会重复创建；命令/按钮/工具执行路径分散；显式“日报/代码审查”在模型省略或换名 `skill` 时可能绕过类型限制；`worker_stop` 等工具说明让模型面对歧义时直接问而无法展示候选 | 新增 `ActionGuard` 与 `BusinessOperations` 共享来源键/目标/业务服务；私聊命令也带 `sourceMessageId` 并登记重放；技能元数据增加中文别名，工具调用前绑定显式技能并强制类型；补齐候选式工具说明；`schedule_list` 指向 `schedule_delete`。修复前私聊 `/task`/`/schedule` 重放会各多产生 1 个任务/计划及重复启动通知，修复后各保持 1 个 | `test/n3-shared-operations.test.ts` 2 项通过：真实临时 Git/调度存储下重建处理器重放，任务数 1、worktree 1、启动/终态通知各 1、计划 1；不同 messageId 才生成第二份；`test/n3-skill-binding.test.ts` 通过 |
| N4 | 缺少自然语言记忆忘记、项目登记/别名/后端/移除、提醒取消、技能列表、新对话工具；自然语言重置后当前轮仍把旧 sessionId 写回；最近附件只能用于 `/task` | 新增 5 个工具并接入原存储/校验；扩展计划/记忆候选；附件存会话上下文并用于自然语言后续委托，使用/重置后清除；`BusinessOperations` 记录本轮重置，`runDshTurn` 成功重置后不回写旧映射；项目/计划目标与模型参数冲突拒绝 | `test/n4-natural-language-actions.test.ts` 6 项通过：记忆保存→读取→忘记、项目 add/alias/show/set/remove、计划 list/delete、技能列表、重置清引用且保留任务/项目/记忆、附件只消费一次、处理器级重置后 session 为空 |
| N5 | 离线通过不足以证明真实模型理解同义表达，也不能替代真实 Worker/定时与飞书验证 | 用临时 DSH_HOME/Bot Home/临时 Git 仓库运行真实 DSH 语义探针（模拟写操作）与真实 DSH/Codex Worker、真实一次性定时触发；逐项区分真实结果与待人工确认项 | 离线 **224/224**；真实 DSH 10 组语义场景通过（含 2 个独立任务、候选“第二个”、日报不启动 Worker、记忆/项目/提醒/重置/附件/群聊）；真实 DSH/Codex Worker 均 completed、baseCommit 正确、worktree 标记正确、主仓库干净；真实 DSH 定时触发一次 `N5_SCHEDULE_OK`、`lastStatus=completed`、发送数 1；真实飞书联合流程待本人验收 |

**当前测试总量**：基线 182 → R1–R5 后 204 → N1–N5 后 **224/224** 通过（新增 N1 语义 2、N1 reviewer 4、N2 5、N3 共享操作 2、N3 技能绑定 1、N4 6 等，并更新少量既有断言以匹配来源消息/候选语义）。`npm run build`、`git diff --check` 通过；工作区未提交修改和未跟踪文件保留，不清理、不回退、不自动推送。未开发 E12，未修改 Orca 或既有 `desktop`/`acp`/`headless`/`dsh-tui`/`mylulu-*` 文件。

## 第二轮独立验收修复（P0–P2，2026-12-28）

以下问题由独立验收使用真实工具桥/模拟写操作和真实 DSH 连续对话复现；修复后保留原有 224 项回归并新增 15 项针对性测试，总计 **239/239** 通过。

| 编号 | 修复前复现结果 | 修复 | 回归结果 |
| --- | --- | --- | --- |
| P0 未授权操作污染会话上下文 | 两个运行任务 A/B，用户问“任务已经停止了吗？”模型误提停止 B，复核拒绝后 `lastTaskId` 已被目标解析提前改为 B；随后“停一下任务”会直接停 B。本轮新回归修复前复现：拒绝后 `lastTaskId='task-b'` 而非 `task-a`；模糊停止时模型传入 `taskId=task-b` 被当作目标并准备执行。 | 目标解析改为纯函数 `resolveTaskTarget`，只读任务和调用前快照；目标解析/语义复核/业务执行/引用更新分离。复核拒绝或业务失败时不改 `lastTaskId`、`lastProject`、`lastSkill`、`lastMemoryContent`。停止/启动成功后写引用；停止成功消费待办但保留已展示候选。模型 `taskId` 只用于一致性核对，多个运行中任务且无明确选择/提及/指代时澄清；模型猜测不能成为用户选择。项目/计划/记忆工具使用同样快照、复核后写入和后成功清理原则；重置后模型猜测的项目也不接受。 | `test/p0-context-integrity.test.ts` 3 项通过；修复前 3 项中 2 项失败（上下文被改为 task-b、模糊停止接受猜测），修复后 3/3。`test/p1-clarification-snapshot.test.ts`、`test/n2-disambiguation.test.ts`、R4 回归保持通过。 |
| P1 多轮澄清上下文提前清除 | 目标解析阶段 `rememberTask` 提前清除 `pendingAction`，语义复核器收到时缺少 pendingAction/候选/本轮选择；裸“第二个”在查询候选后可被误用于停止/删除；过期待选未清理；真实 DSH 首轮回放还发现候选顺序按 Worker 列表“最新在前”而用户看到创建顺序，导致“停掉第二个”错位；复核器因不认识项目别名误拒 `worker_start`。 | 每次工具入口先取会话快照并修剪 10 分钟过期待选；复核上下文增加 pendingAction、pendingOperation、完整候选、selection；复核/执行完成前不提前清 pending，拒绝时保留原上下文。候选按用户可见的创建顺序展示（`/status` 保持自身顺序），新任务插入不改变已保存编号。裸序号选择绑定 `pendingAction.action`，查询候选与停止/删除候选分离；显式动作说法交语义复核。任务状态结果附带有序 `tasks` 摘要；复核目标加入 `projectName`、`projectAliases`、`projectPath`，别名不再误判为目标冲突。 | `test/p1-clarification-snapshot.test.ts` 8 项通过（复核时 pendingAction/candidates 仍在、拒绝保留、查询候选不触发停止、待选不被查询消费、`最后一个`/`补测试那个`/插入任务顺序、记忆/计划/项目动作绑定、过期清理）；真实 DSH 负例与连续对话均通过。 |
| P2 自然语言项目登记字段遗漏 | `ProjectAddInput` 和 `project_manage` 工具 schema 无 `aliases`；`project_manage add` 只传 `name/path/backend/description`，完全丢弃 `alias`/`aliases`，持久化结果 aliases 为空；一次请求不能同时完成登记+别名+默认后端，字段冲突存在只登记一半的风险。 | `ProjectAddInput`/`ProjectStore.add` 支持多个别名；`ProjectStore.add` 在锁内统一校验名称/别名冲突、重复别名、描述和真实 Git 根/HEAD 后一次原子写入。`project_manage` 解析 `alias`、`aliases`、`backend`、`description`，拒绝非法别名列表/后端，复核目标携带别名；成功后更新 `lastProject` 并清待选。原生 schema 增加 `aliases` 数组并更新说明；`/project` 命令语法保持不变。 | `test/p2-project-add-fields.test.ts` 4 项通过：Store 原子字段/重启/冲突回滚；自然语言 add 持久化别名/后端/描述并由别名解析 DSH 默认与 Codex 显式覆盖；冲突不改变注册表/引用；schema 包含 aliases。修复前别名不持久化/无法解析且 schema 缺字段，修复后 4/4；真实 DSH 连续对话中登记 demo/别名演示项目/默认 DSH 通过。 |

**第二轮真实验证结果**：真实 DSH（临时 DSH_HOME/Bot Home/临时 Git，真实 Coordinator + 只读复核器，模拟 Worker/计划）连续 12 步 + 负例 + 未文档化同义表达共 **58/58** 项检查通过，15 次复核均 allow、无 warning；真实 DSH/Codex Worker 均在临时仓库 `completed`、基准提交正确、worktree 标记正确、主仓库干净；真实 DSH 一次性计划受控触发 1 次 `N5_SCHEDULE_OK`、`lastStatus=completed`、sendCount=1。真实飞书连续流程仍待本人真机验收。

**当前测试总量**：基线 182 → R1–R5 后 204 → N1–N5 后 224 → 第二轮 P0–P2 后 **239/239** 通过（新增 P0 3、P1 8、P2 4；原 224 项全部保留）。`npm run build`、`git diff --check` 通过；工作区修改/未跟踪文件保留，不清理、不回退、不自动推送；未开发 E12–E15，未修改 Orca 或既有 DSH profiles。

## 下一阶段 C1–C5 实施与验收（2026-12-30）

按照 [Computer Executor 与 Ticket 实施计划](execution-plan-ticket-computer.md) 完成 C1–C5；原有功能回归保留，当前全量 **298/298** 通过。本轮不是独立验收发现的事故，而是下一阶段架构交付；真实验收和未验证项如下。

| 阶段 | 修改文件与测试 | 实现结果 | 离线结果 | 真实本机结果 | 真实飞书/未验项 |
| --- | --- | --- | --- | --- | --- |
| C1 Computer Executor | `src/workers/computer.ts`、`src/workers/types.ts`、`dispatcher.ts`、`src/config.ts`、`src/index.ts`、`src/runtime/operations.ts`、`src/tools/runtime.ts`、`src/tools/request-policy.ts`、`src/tools/intent-reviewer.ts`、`dsh-plugins/mylulu-tools/lib/index.js`；`test/c1-computer-executor.test.ts` 9 项 | 非 Git/Desktop 风格/带空格/绝对/`~/` 路径；list/read/write/command 结构化操作；真实路径解析、穿越/符号链接逃逸/不存在/文件非目录拒绝；禁止 shell 解释器；进程组停止与超时；独立 `mylulu-computer` profile；结果记录工作目录、修改摘要、命令结果、实际路径/来源消息/目录范围；Computer 不建 worktree，Workspace 保留 worktree | 9/9；全量 298/298 | 临时目录真实列表/创建/读取/修改/无害命令/停止全部通过，主项目 git status 与 Bot Home 关键状态文件前后一致；独立 profile 真实无害提示返回 `COMPUTER_PROFILE_OK`；真实 DSH 自然语言列表、创建/读取文件、继续任务检查日志通过 | **待真机验收**：Desktop 下目录列举、临时目录创建/读取/修改、继续/停止/结果查询；**未验证** macOS 完全磁盘访问权限（TCC）和登录后 launchd 自启 |
| C2 Ticket / Assignment | `src/tickets/types.ts`、`views.ts`、`store.ts`、`router.ts`、`index.ts`、`src/workers/types.ts`、`store.ts`、`dispatcher.ts`、`src/runtime/worker-format.ts`、`task-card.ts`、`bot.ts`；`test/c2-tickets.test.ts` 6 项 | Ticket/Assignment/Mandate/WorkerReport；tasks.json 兼容与历史默认字段；单运行 Assignment；重试/后端切换新 Assignment 且保留 Report；等待/阻塞 Report 与后续恢复；重启 needs-review 不重跑；原 `/task` `/status` `/stop` `/result` 与卡片兼容 | 6/6；全量 298/298 | 真实 DSH/Codex Worker 临时仓库回归均 completed、baseCommit 正确、worktree 标记正确、主仓库干净；真实 Computer 任务与 Ticket 字段/Report 核对通过 | **待真机验收**：命令/卡片/自然语言查询使用 Ticket 状态、失败/等待/停止显示、重启后查询；真实飞书通知去重待确认 |
| C3 统一 Outbox | `src/runtime/outbox.ts`、`src/index.ts`、`src/runtime/bot.ts`、`src/runtime/task-notifier.ts` 兼容保留、`src/schedules/executor.ts`、`scheduler.ts`、`types.ts`；`test/c3-outbox.test.ts` 20 项、`test/c3-outbox-integration.test.ts` 1 项 | 稳定消息 ID/key；普通回复、任务通知、计划回执、卡片创建/更新统一；错误分类/退避重试；断线保留；channel-gone；同 Ticket 终态一次；卡片失败文本回退；重启恢复；投递失败不重跑 Worker；`runChannel` 集成 Outbox 并验证普通回复失败后重启继续投递 | 21/21；全量 298/298 | 真实 DSH/Codex Worker、真实定时触发和 launchd 启动通过；Outbox 失败/重试/恢复通过注入 transport 的真实模块集成测试验证 | **待真机验收**：真实飞书断线重试、卡片失败回退、Thread 删除/不可达 `channel-gone`、重启待投递恢复；真实故障注入未做 |
| C4 后续消息与订阅 | `src/tickets/router.ts`、`src/workers/dispatcher.ts`、`src/runtime/bot.ts`、`src/runtime/task-card.ts`、`src/workers/types.ts`；`test/c4-ticket-followup.test.ts` 9 项 | 原 Thread 订阅；运行中补充需求（交互 `sendFollowUp` 直投；非交互排队并在同 Ticket 新 Assignment 续跑）；等待/阻塞恢复；上下文不授权；`/new` 不停 Ticket 且后续模糊继续需澄清；明确停止只作用目标；结束/停止不复活；多 Ticket/多线程隔离；结束后普通后续交回 Coordinator；显式继续/后端切换新 Assignment | 9/9；全量 298/298 | 真实 DSH 自然语言“继续刚才的任务，并补充检查日志”触发同 Ticket 新 Assignment，并读取 `app.log` 输出 `LOG_LINE_OK`；真实直接停止任务验证通过 | **待真机验收**：真实飞书“继续刚才的任务，并补充检查日志”“停掉刚才的任务”“把结果发给我”；真实 Thread 跨线程消息隔离需操作真实群线程确认 |
| C5 可选团队 Source | `src/sources/types.ts`、`policy.ts`、`feishu.ts`、`index.ts`；`test/c5-sources.test.ts` 12 项 | Source/Trigger/Thread/SourcePolicy/AdmissionDecision/SourceRegistry；Feishu 个人适配；allowedSenders、chatScope、mentionOnly、observe/auto、teamAutoAccept 预留；所有者/白名单/chat 范围/空内容/附件/持久化剥离；未配置 owner 时 fail-closed；团队自动接单默认关闭 | 12/12；全量 298/298 | 仅离线接口/策略验证（C5 本轮不改变个人 Feishu 处理链、不启动团队监听） | **未启用/待未来验收**：真实团队聊天 Source、跨平台身份映射、复杂审批、GitHub Source、Orca Worker；本轮明确不实现 |

**C1–C5 真实验证环境与边界**：
- 临时 DSH_HOME 复制 Coordinator profile 用于自然语言探针，临时 Bot Home、临时目录和临时 Git 仓库；探针结束清理，未触碰正式 Bot Home 的任务/计划/上下文文件（正式服务部署前后单独核对）。
- Computer Executor 真实验证只使用 `mktemp` 临时目录（含 Desktop 风格与带空格路径）；验证列表、创建、读取、修改、本地命令和停止；停止后进程组回收。
- 独立 `~/.dsh/mylulu-computer/profiles/mylulu-computer` 已创建且未改动 `mylulu-bot`/`mylulu-worker`/`desktop`/`acp`/`headless`；真实无害提示通过。
- 真实 DSH Coordinator 自然语言 Computer 探针：`列出 <临时目录> 下的目录，只读` → completed 且列出文件；`在 <临时目录> 中创建 computer-real.txt 写入 COMPUTER_OK，然后读取` → completed 文件内容正确；`继续刚才的任务，并补充检查日志` → 同 Ticket 第 2 个 Assignment completed 并读取 `app.log` 输出 `LOG_LINE_OK`。该探针中“停掉刚才的任务”发生在任务已完成后，模型正确说明没有运行中任务；真实停止另由 Computer Executor 验证脚本覆盖。
- 真实 DSH/Codex Worker 与真实 DSH 一次性定时触发仍通过；正式 launchd 服务在部署前确认无 `tasks.json`/`schedules.json`/`outbox.json` 在途状态后单实例重载（最终 PID/锁/日志见[交接记录](handoff.md)）。

**当前测试总量**：基线 241 → C1 9 + C2 6 + C3 20 + C3 集成 1 + C4 9 + C5 12 → **298/298** 通过。`npm run build`、`git diff --check` 通过；原有 241 项全部保留；未修改 Orca、既有 DSH profiles 或自动提交/推送。真实飞书验收与 macOS TCC/登录自启仍待本人验证。

## DSH Computer Executor 补齐（review-c1-c5，2026-12-30）

按 [C1–C5 验收意见](review-c1-c5.md) 补齐真正的 DSH Computer Executor：保留 `ComputerBackend` 作为 computer-ops 快速路径，新增 `DshComputerBackend`（`computer-dsh`），使用独立 `DSH_HOME=~/.dsh/mylulu-computer` 与 `mylulu-computer` profile、每 Ticket 独立 DSH Session、cwd 固定 Ticket `workDirectory`，通过 `dsh --profile mylulu-computer --json -` 自主多步执行，支持同 Session follow-up、waiting/blocked/ready/failed/dropped Report、停止/超时/进程组回收与重启 needs-review；Coordinator 按显式模式、结构化 operations 和任务复杂度自动选择 ops/dsh，不需要用户知道后端名称。

| 验证项 | 结果 |
| --- | --- |
| 失败测试先行 | 新增 `test/dsh-computer.test.ts` 10 项与假 dsh `test/fixtures/fake-dsh-computer.ts`；首次构建因 `src/workers/dsh-computer.ts` 与 `computerMode`/`computer-dsh` 类型缺失而失败；实现后 10/10 |
| 离线全量 | `npm run build`、`git diff --check` 通过；`npm test` **308/308** 通过（原 298 项全部保留） |
| 真实 Computer DSH | 临时非 Git 目录、真实 `~/.dsh/mylulu-computer`/`mylulu-computer` profile：单条复杂任务完成列目录→创建 `computer-dsh-ok.txt`→读取→运行 `node check.cjs`→测试通过后创建 `summary.txt`→汇报；`backend=computer-dsh`、`ready` Report、实际文件与测试输出 `DSH_COMPUTER_TEST_PASS` 正确，仅新增 1 个 Session 目录 |
| 真实同 Session follow-up | 明确“继续刚才的任务”创建第 2 个 Assignment，仍使用同一 DSH Session ID（Session 目录数不增加），再次读取/运行测试成功且未修改文件 |
| 边界 | 无 worktree；主项目 `git status` 与正式 Bot Home 状态文件前后一致；未修改既有 DSH profiles/Orca；真实停止/超时/进程组由假 dsh 可控进程组测试验证 |
| 仍未验证 | 真实飞书 Computer ops/DSH 连续流程、桌面 TCC 授权、真实飞书 Outbox 断线重试/卡片回退/Thread 消失、退出后重新登录 launchd 自启 |

**当前测试总量**：298 → 新增 DSH Computer 10 项 → **308/308** 通过。DSH Computer 真实本机结果与部署 PID 见[交接记录](handoff.md)。

## 候选改进

下列场景是待观察的假设，不计入 MVP 验收。

| 如果出现 | 优先尝试 |
| --- | --- |
| 经常忘记启动或异常退出 | launchd 用户服务、启动失败提示 |
| 等待期间不清楚是否收到 | 慢请求才提示思考中，按需支持 /stop |
| 长回答发送失败 | 优先按段落切分并按序发送 |
| 经常重复说明偏好 | 先试 SOUL.md，再评估是否需要长期记忆 |
| 经常需要发图、发文件 | 先支持最常用的附件类型 |
| 需要在飞书安排项目开发 | P4 已实现独立工作区中的 Codex Worker；后续按反馈改进完成通知、合并与 worktree 清理 |
| JSON 文件难以管理任务和投递 | 评估 SQLite 与可靠发件箱 |
| 需要频繁使用多个本地项目 | 使用 E10 `/project` 注册名称/别名；私有技能通过 `/skills` 管理 |
