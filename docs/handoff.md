# MyLuLu 执行交接

**独立验收意见**　C1-C5 的结构化 Computer、Ticket、Outbox 实现已通过 298/298 离线测试和临时目录验证。详见 review-c1-c5.md。当前主要缺口是 ComputerBackend 还不是实际运行 mylulu-computer DSH Session 的 DshComputerBackend。下一阶段应优先补齐真正的 DSH Computer Executor 和 follow-up Session。

**当前执行入口**　[Computer Executor 与 Ticket 实施计划](execution-plan-ticket-computer.md) 的 **C1–C5** 以及按 [C1–C5 验收意见](review-c1-c5.md) 补齐的 **DshComputerBackend** 已完成实现、离线回归、真实本机 DSH Computer 多步任务/同 Session 续跑验证和正式服务单实例重载；当前自动化测试 **308/308** 通过。C1 的 computer-ops 快速路径保留，新增真正由 `~/.dsh/mylulu-computer` 的 `mylulu-computer` DSH Session 自主执行的 computer-dsh；C2 Ticket/Assignment、C3 统一 Outbox、C4 后续消息/订阅、C5 可选团队 Source 接口保留并适配。真实飞书中的 Computer ops/DSH、继续任务、停止任务、结果查询、卡片/通知与 Outbox 故障场景仍待本人真机验收。

**会话收敛修复**　Coordinator 普通聊天继续按 `$BOT_HOME/sessions.json` 的 chat/thread 映射复用同一个 DSH Session，只有 `/new` 或明确新对话成功后才创建下一 Session。自然语言副作用语义复核已迁移到独立 `~/.dsh/mylulu-reviewer` / `mylulu-reviewer`，不会继续污染 Coordinator 的会话列表。当前 Coordinator DSH 目录中的旧条目是历史测试/旧复核留下的记录，本轮不自动删除；新生产复核会出现在独立 reviewer Home。

**任务列表修复与试用**　见 [LuLu 飞书试用指南](lulu-user-guide.md)。修复前重新列出 A、B、C 后“最后一个”会误停 B，命令与自然语言的展示顺序相反。现在两种入口展示最近 10 项，按创建时间升序编号，刷新时同步更新候选，超范围序号不执行。等待选择时保留原候选，卡片绑定任务 ID。

新增 `test/n2-disambiguation.test.ts` 两项回归，修复前均失败，修复后全量 241/241 通过。使用真实 DSH 语义复核器和模拟 Worker 重放，最新列表与缓存均为 A、B、C，仅停止 C。无在途任务时已重新加载 launchd 服务，服务与锁 PID 均为 11935，日志显示飞书长连接就绪。尚未从真实飞书发送本次试用消息。

**上一阶段执行入口**　[飞书自然语言交互实施文档](execution-plan-natural-language.md) 的 N1–N5 以及第二轮独立验收修复 **P0–P2** 已完成实现、离线回归、真实 DSH 连续对话/负例/同义表达、真实 DSH/Codex Worker 和真实定时触发验证；原有命令和按钮保留。该阶段结束时离线测试 241/241 通过；C1–C5 保留其全部回归，当前总计 **298/298**。真实飞书连续流程仍待本人验收。

**上轮执行记录**　[E8 至 E11 收尾修复与联合验收](execution-plan-e8-e11-fixes.md) 的 R1–R5 已提交离线回归结果，原用例 **204/204** 通过；N1–N5 后为 **224/224**。第二轮独立验收修复后当前 **241/241**。上轮真实本机 DSH/Codex CLI 与发布服务状态见下方历史表，需本人操作的飞书真机项仍待验收。

**上一轮基线**　[E8 至 E11 统一实施与验收](execution-plan-e8-e11.md) 的主体代码已实现，接手时 182/182 项离线测试通过。本轮完成 R1–R5 后 204/204 通过；旧版群聊项目/Worker 验收要求由 R3 的私聊项目边界替代，底层线程隔离与普通群 DSH 对话保留。

**MVP（v0.1/v0.2）已于 2026-12-27 通过真实飞书与真实 DSH 验收；P3/P4 和后续 P5–P9（执行文档 E1–E7）代码路径已落地，E8–E11、R1–R5、N1–N5 与第二轮 P0–P2 当前的自动化测试为 241/241 通过。** 真实 Codex、真实 DSH Worker、真实 DSH 定时计划、真实本机 DSH 语义探针和 launchd 服务已验证；飞书端 `/task`、新通知/卡片、附件、群聊 @/线程及 N1–N5/第二轮连续自然语言流程仍需本人在线验收。不要求重做已完成项；任务变动后同步更新本段与下表。

**当前运行状态：** 已安装并加载 launchd 用户服务 `com.jokersdh.mylulu`（`~/Library/LaunchAgents/com.jokersdh.mylulu.plist`），服务运行一个正式模式进程并持有 `~/.mylulu/mylulu.lock`；**当前 PID 83905**，锁 PID 83905，精确匹配只有一个正式 Node listener（`dist/src/index.js`），stdout 显示“MyLuLu 已启动（DSH 正式模式）”“飞书长连接已就绪”，`service.stderr.log` 为空。日志在 `~/.mylulu/logs/service.stdout.log` / `service.stderr.log`。不要再启动第二个 `npm start` 或回声进程。重启用 `npm run service:install`（先 bootout 旧服务再 bootstrap 新服务）；停止用 `npm run service:uninstall` 或 `launchctl bootout gui/<uid>/com.jokersdh.mylulu`。若运行实例尚未加载最新构建，先 `npm run build`，再执行 `npm run service:install`。

## C1–C5 实施记录（2026-12-30）

本轮按 [Computer Executor 与 Ticket 实施计划](execution-plan-ticket-computer.md) 连续完成 C1–C5；没有重做已完成功能，保留全部既有未提交修改和未跟踪文件，未修改 Orca 或既有 `desktop`/`acp`/`headless`/`dsh-tui`/`mylulu-bot`/`mylulu-worker` profiles，未自动提交/推送。

### C1 Computer Executor

- 新增 `src/workers/computer.ts`、`src/tickets/*` 等；`WorkerSpec`/`WorkerTask` 扩展 `backend='computer'`、`accessMode='workspace'|'computer'`、`workDirectory`、`operations`、`executionInstruction`。`loadComputerSettings` 在 `src/config.ts` 解析 `COMPUTER_ACCESS_MODE`（默认 `enabled`，可设 `disabled`）、`COMPUTER_WORKING_ROOT`（默认用户 home）、`COMPUTER_COMMAND_TIMEOUT_MS`（默认 10 分钟）、独立 `DSH_HOME=~/.dsh/mylulu-computer` 和 `mylulu-computer` profile；原 `loadDshSettings` 行为保持不变以兼容既有回归。
- Computer 路径支持非 Git 目录、Desktop/Documents/Downloads 等相对名（按 `COMPUTER_WORKING_ROOT`）、带空格路径、绝对路径和 `~/` 路径；真实路径解析、存在/可读/目录校验；相对 `..` 穿越和符号链接逃逸被拒绝；明确绝对路径按用户授权允许在默认解析根之外（macOS `/var` 与 `/private/var` 别名按 realpath 归一）。操作路径限制在 Ticket 的 `workDirectory` 内。
- 结构化操作：`list`、`read`、`write`（覆盖/追加）、`command`（可执行文件 + `args`，`shell:false`）；禁止 `sh/bash/zsh/env/xargs` 等 shell 解释器与 shell 运算符拼接，Coordinator 没有自由 shell 工具。复用 `WorkerProcess` 进程组，停止/超时 SIGTERM→SIGKILL 回收；任务记录真实 `workDirectory`、`mandate.scope=computer:<dir>`、来源消息、Ticket/Assignment，结果与 Report 写入修改摘要、changedPaths、命令退出码/输出。
- 新增独立 profile 目录 `~/.dsh/mylulu-computer/profiles/mylulu-computer`（package.json、cordis.patch.yml、cordis.yml、pnpm-workspace.yaml，权限 600/目录 700），不改既有 profile；Computer 子进程环境注入独立 `DSH_HOME`/`DSH_PROFILE`，以当前 macOS 用户运行，不提升 root。
- **macOS 完全磁盘访问权限说明**：访问 Desktop/Documents/Downloads 时，在“系统设置 → 隐私与安全性 → 完全磁盘访问权限”授权实际运行的 Node（`/Users/hh/.nvm/versions/node/v24.21.0/bin/node`）、DSH（`/opt/homebrew/bin/dsh`）、Codex（`/Users/hh/.nvm/versions/node/v24.21.0/bin/codex`），授权后重启服务。root 不是默认方案。本轮未验证 TCC 授权目录和登录后自启。
- 真实 Computer 验证（临时目录，含 Desktop 风格与空格）：列表目录、创建 `computer-ok.txt` 写入 `COMPUTER_OK`、读取内容、追加 `UPDATED` 修改、运行 `node -e console.log("LOCAL_CMD_OK")`、启动长命令后停止任务；全部通过，`workDirectory` 记录真实路径，停止后 `lastReport.state='dropped'`、进程退出；主项目 `git status --porcelain` 与 Bot Home 关键状态文件前后一致。
- 真实 DSH 自然语言 Computer 探针（临时 DSH_HOME 复制 `mylulu-bot` profile、临时 Bot Home/目录、真实 Coordinator+复核器）：`列出 <目录> 下的目录，只读` → Computer completed，列出 `app.log`/`seed.txt`，未修改；`在 <目录> 中创建 computer-real.txt 写入 COMPUTER_OK，然后读取` → completed，文件真实存在且内容为 `COMPUTER_OK`；`继续刚才的任务，并补充检查日志` → 同一 Ticket 第 2 个 Assignment completed，读取 `app.log` 输出 `LOG_LINE_OK`；随后任务已完成，“停掉刚才的任务”模型正确说明没有运行中任务（真实停止进程由直接 Computer 验证脚本覆盖）。

### C2 Ticket / Assignment

- 新增 `src/tickets/types.ts`、`views.ts`、`store.ts`、`router.ts`、`index.ts`。`Ticket`、`Assignment`、`Mandate`、`WorkerReport`、`TicketStatus`（queued/running/waiting/blocked/completed/failed/stopped/needs-review）与订阅/后续消息字段落地；`TicketStore`/`TaskStore` 继续使用 `$BOT_HOME/tasks.json`，读取旧任务时补 `ticketId/source/accessMode/workDirectory/mandate/updatedAt` 等默认字段；损坏文件仍拒绝覆盖。
- `WorkerDispatcher` 创建 Ticket 和首个 Assignment；同一 Ticket 同时仅一个运行中 Assignment；`retryTicket` 无活动 Assignment 时创建新 Assignment、保留历史 Report、支持显式后端切换；运行中重试/切换被拒绝。`waiting`/`blocked` 的 `WorkerResult.report` 会结束当前 Assignment、保留订阅并记录结构化 Report；后续消息可恢复为同一 Ticket 的新 Assignment。重启将 running/starting/queued/waiting 标为 `needs-review`、结束 Assignment、追加 blocked Report、关闭订阅且不重跑。
- 原 `/task`、`/status`、`/stop`、`/result` 和卡片继续使用同一 Ticket 状态；Computer 结果/卡片文本显示工作目录和 Computer 模式；`queued/waiting/blocked` 卡片提供停止按钮；原 241 项测试全部保留。
- 真实 DSH/Codex Workspace Worker 临时仓库回归均 `completed`，baseCommit 正确，worktree 标记 `DSH_WORKER_OK`/`CODEX_WORKER_OK`，主仓库 `git status --porcelain` 为空；真实 Computer Ticket 字段/Report 核对通过。`test/c2-tickets.test.ts` 6 项覆盖旧数据兼容、三后端统一接口、单运行/重试/切换、重启、失败/停止 Report、等待恢复。

### C3 统一 Outbox

- 新增 `src/runtime/outbox.ts`（持久化 JSON、稳定消息 ID/key、错误分类与退避重试、断线保留、`channel-gone`、终态/计划幂等、卡片更新/创建失败文本回退、重启恢复、并发 drain 串行化）。`runChannel` 为正式 Bot 创建 `$BOT_HOME/outbox.json`，普通回复走 `reply:<messageId>:<seq>` 稳定键，任务通知使用 `createOutboxTaskNotifier`，计划回执携带 scheduleId/trigger 使用 `schedule:<id>:receipt:<trigger>`，卡片创建/更新/回退通过 `createOutboxTransport`/Outbox 完成；`TaskNotifier`/`FeishuTaskNotifier` 兼容保留。
- 投递失败只改变 Outbox 记录，不重跑 Worker、不覆盖结果；pending 在重启后继续处理；`channel-gone` 不再无限重试；同一 Ticket 同终态只通知一次，progress 与 final、普通回复与任务通知互不覆盖。
- 离线：`test/c3-outbox.test.ts` 20 项（原子/权限/损坏、稳定 ID/跨重载、退避恢复、断线顺序、10 类 channel-gone、并发终态、进度/终态区分、卡片回退、重启、损坏/写失败、Worker 不重跑、TaskTransport/Notifier 适配）与 `test/c3-outbox-integration.test.ts` 1 项（`runChannel` 普通回复经 Outbox；发送失败 pending 落盘，重启后恢复成功只投递一次）全部通过。真实飞书断线/卡片故障/Thread 消失仍待本人真机验证。

### C4 Ticket 后续消息与订阅

- `src/tickets/router.ts` 在 Coordinator 之前路由明确后续/补充/显式 Ticket 目标；按当前 chat/thread 的 Ticket、显式 ID、会话最近引用、唯一活动 Ticket 解析；多个活动 Ticket 无明确目标时按创建顺序列候选并保存 `pendingAction.action='ticket_followup'`，回复“第二个”等裸选择继续；不向多个 Ticket 广播。
- 运行中补充需求：Executor 支持 `sendFollowUp` 时直接投递当前 Assignment；不支持交互的实现持久化排队，当前 Assignment 完成后在同一 Ticket 创建新 Assignment 继续处理（不发送中间终态通知）。等待/阻塞 Ticket 后续消息恢复为新 Assignment。相关 Thread 只作上下文（询问结果、说“继续刚才那个项目”、仅提 ID）不会获得执行权限，仍交 Coordinator。
- `/new` 清会话引用/候选但不停止 Ticket；之后模糊“继续刚才的任务”必须澄清；已停止 Ticket 不被普通聊天唤醒；已完成/失败/needs-review Ticket 只有明确“继续”才在无活动 Assignment 时新建 Assignment；显式“换成 Codex/DSH/Computer”在运行中被拒绝并说明，在结束后创建指定后端的新 Assignment。多 Ticket、多群线程按 chat+thread 严格隔离；重启保留 Ticket 订阅字段和状态并转 needs-review。
- `test/c4-ticket-followup.test.ts` 9 项覆盖运行中直投、非交互排队续跑、多 Ticket 消歧、多线程隔离、`/new` 不停 Ticket 且后续澄清、停止只作用目标且不复活、结束后普通消息交 Coordinator/显式继续新建 Assignment、仅上下文不授权、后端切换不替换运行中 Assignment。真实 DSH 自然语言“继续刚才的任务，并补充检查日志”已触发 Computer 新 Assignment 并完成日志读取。

### C5 可选团队 Source

- 新增 `src/sources/types.ts`、`policy.ts`、`feishu.ts`、`index.ts`：Source/Trigger/Thread/SourcePolicy/AdmissionDecision/SourceRegistry；Feishu 个人 Source 适配（含持久化剥离 raw/凭证、提及/附件/空内容）；allowedSenders、allowedChatIds/chatScope、mentionOnly、observe/auto/off、teamAutoAccept 数据结构与纯策略；未配置 owner 时 fail-closed；团队自动接单默认关闭，只有显式团队 Source + owner + 白名单/chat scope + teamAutoAccept 才可能 auto，否则 observe/ignore。
- 当前个人 Feishu 处理链保持原有行为，不启用团队监听/复杂审批/跨平台身份映射/GitHub/Orca；`test/c5-sources.test.ts` 12 项全部通过。真实团队 Source 未启用、待未来阶段。

### C1–C5 验证与部署汇总

| 验证层 | 实际结果 |
| --- | --- |
| 离线测试 | `npm run build` 通过；`npm test` **298/298** 通过（基线 241 + C1 9 + C2 6 + C3 20 + C3 集成 1 + C4 9 + C5 12）；`git diff --check` 通过 |
| 本机真实 CLI | `dsh 0.4.0-rc.1`；独立 `mylulu-computer` profile 真实无害提示返回 `COMPUTER_PROFILE_OK`；Coordinator 真实 DSH 自然语言探针完成 Computer 列表/创建/读取/继续检查日志；真实 DSH/Codex Workspace Worker 与真实 DSH 定时计划回归通过 |
| Computer Executor 真实测试 | 仅安全临时目录：列表、创建、读取、追加修改、无害本地命令、停止任务全部通过；记录实际 cwd/修改摘要/命令结果；停止回收进程；主项目 git status 与 Bot Home 关键状态文件前后一致；未触碰真实 Desktop/用户文件 |
| 真实飞书验收 | **待本人真机验收**：Desktop 目录列举、临时目录创建/读取/修改、继续刚才的任务、停止刚才的任务、查询结果；普通回复/任务通知/计划回执 Outbox 断线重试、卡片失败回退、Thread 消失 `channel-gone`；真实卡片按钮/附件/群聊 @ |
| 尚未验证的 macOS 场景 | 完全磁盘访问权限（TCC）实际授权 Desktop/Documents/Downloads；退出后重新登录 launchd 自启；真实飞书长连接断线/重连期间的 Outbox 与重试 |

**正式服务部署（C1–C5 历史）**：当时部署前检查正式 `~/.mylulu`：`tasks.json`、`schedules.json`、`outbox.json` 均不存在（无在途任务/计划/待投递消息），旧 PID 11935。随后执行 `export ORCA_BACKGROUND_LAUNCH=1 && npm run build && npm run service:install` 单实例重载。当时 `com.jokersdh.mylulu` 状态 `running`，PID **48263**（后续补齐 DSH Computer 后已重载为 PID **83905**，当前状态见顶部），`~/.mylulu/mylulu.lock` 当时为 48263；精确匹配只有一个正式 Node listener（`dist/src/index.js`）；stdout 显示“MyLuLu 已启动（DSH 正式模式）”“飞书长连接已就绪”，`service.stderr.log` 为空。恢复方式：先 `npm run service:status`，必要时 `npm run service:uninstall` 后 `npm run build && npm run service:install`，不得同时启动第二个监听器或 `npm start`。

**C1–C5 真实飞书验收步骤（待本人操作）**：
1. 私聊：“列出 Desktop 下的目录，只读，不修改文件。”确认回复列出真实目录且无文件改动。
2. 在临时目录：“在 <临时目录> 中创建一个文本文件，写入 COMPUTER_OK，然后读取并汇报内容。”确认文件真实存在、内容正确、任务记录工作目录为真实路径。
3. “修改刚才那个文件，追加 UPDATED。”确认文件内容变化；再“停掉刚才的任务”如任务仍在运行，确认只停止目标 Ticket、进程被终止。
4. “继续刚才的任务，并补充检查日志。”确认绑定原 Ticket（同 ID、新 Assignment）并读取日志；再“把结果发给我”确认来自真实结果。
5. 验证 `/status`、`/result`、卡片按钮/更新与最终通知不重复；`/new` 后“继续刚才的任务”应先澄清且不停止任务；重启服务后确认 Ticket 状态/订阅恢复规则（运行中转 needs-review，不自动重跑）。
6. 可选：制造发送失败/断线，确认 Outbox 保留并在恢复后只投递一次；群 Thread 卡片/通知不串线。未取得真实飞书回执前均标记“待真机验收”，不宣称真机通过。

**C1–C5 工作区与文档**：修改/新增文件以 `git status --short --branch` 为准；保留原有未提交修改和 `docs/execution-plan-ticket-computer.md`；新增 `src/workers/computer.ts`、`src/tickets/`、`src/runtime/outbox.ts`、`src/sources/`、C1–C5 测试；更新 `README.md`、`docs/architecture.md`、`docs/backlog.md`、`docs/handoff.md`。未复制 dsh-superagent 源码，未修改 Orca，未自动合并/推送/删除用户工作目录。

## DSH Computer Executor 补齐（review-c1-c5，2026-12-30）

根据 [C1–C5 验收意见](review-c1-c5.md)，本轮不再堆叠固定 Computer operations，而是新增真正的 `DshComputerBackend`；`ComputerBackend` 保留为低风险 computer-ops 快速路径。未修改 Orca、既有 `desktop`/`acp`/`headless`/`dsh-tui`/`mylulu-bot`/`mylulu-worker` profiles。

### 失败测试先行的证据

- 先新增假 dsh 可执行文件 `test/fixtures/fake-dsh-computer.ts` 与 `test/dsh-computer.test.ts`（10 项），随后首次 `npm run build` 失败：`src/workers/dsh-computer.ts` 尚不存在，`WorkerTask.computerMode`、`WorkerRequest.computerMode`、`WorkerBackendName='computer-dsh'`、`TicketExecutor='computer-dsh'` 等类型缺失。实现后 10/10 通过，全量 **308/308**。

### 实现结构

- **`src/workers/dsh-computer.ts`**：新增 `DshComputerBackend`（`name='computer-dsh'`）。
  - 真正启动 `dsh --profile mylulu-computer --json -`；首次会话不带 `--session-id`，后续轮次带 `--session-id <同一 Session ID>`。子进程 `cwd` 固定为 Ticket `workDirectory` 的真实路径，环境注入独立 `DSH_HOME=~/.dsh/mylulu-computer` 与 `DSH_PROFILE=mylulu-computer`；`sanitizedWorkerEnv` 移除 `FEISHU_*`/`LARK_*`/宿主 DSH 会话变量。
  - 解析真实 DSH `--json` 事件流：`session`（sessionId/cwd）、`text`、`tool_call`/`tool_result`（提取 write/edit/apply_patch 的 changedPaths，记录 ask_user_question）、`final`、`error`、`status`；严格校验 session/final 一致性、协议错误、非零退出和错误事件，错误信息安全化，不把原始 stderr/错误正文写入 Ticket/Report。
  - Report 映射：`final.reason.kind='completed'` → ready；`blocked` → blocked（即使 DSH 退出码为 1）；`aborted`/用户停止 → dropped；`error`/`max-tokens`/`interrupted`/`forked`/非零退出/协议错误 → failed。`ask_user_question` 无回答（headless 无 answerer）或最终文本 `MYLULU_REPORT {"state":"waiting","question":...}` → waiting；`MYLULU_REPORT {"state":"blocked",...}` 等 marker 可显式给出 waiting/blocked/ready/failed/dropped，并从用户可见结果中剥离。运行时会话启用 `reportGuidance: true` 在用户任务后附加简短报告约定；程序化测试/假 dsh 默认不加，保证 stdin 可精确断言。
  - 每个 Ticket 独立 DSH Session；Session ID 通过 `WorkerSpec.onSessionId` 回调在 `session` 事件到达时写入当前 Assignment/Ticket 并持久化，也在最终 `WorkerResult.workerSessionId` 返回。
  - 支持同一运行中 Assignment 的 follow-up：`WorkerHandle.sendFollowUp` 将补充消息入队，当前 DSH 轮次结束后在同一个 `DshComputerBackend` handle/同一 DSH Session 中启动下一轮（`--session-id`），最后合并 changedPaths 并返回最后结果；不需要中间新 Assignment。Assignment 结束后由 Dispatcher 新 Assignment 经 `task.workerSessionId` 恢复同一 Session。
  - 停止/超时复用 `WorkerProcess` 进程组 SIGTERM→SIGKILL；处理父/子进程组回收、`stopRequested`、`isDone` 与关闭时的队列丢弃；启动错误/不存在的 workDirectory/不可访问目标安全失败；不修改用户目录范围外的内容。
- **`src/workers/computer-mode.ts`**：`isComputerBackendName`、`isComplexComputerInstruction`、`chooseComputerMode`。选择规则：显式 `computerMode`/`backend=computer-dsh` 优先；显式结构化 `operations` → computer-ops；复杂自然语言（检查项目/日志、运行测试、条件分支、修复/验证、多行或较长任务）→ computer-dsh；简单自然语言无 operations → ops fallback；不可用后端时自动 fallback（显式强制模式缺失则报错）。
- **`src/workers/dispatcher.ts`**：
  - `start` 接受 `computerMode=auto|ops|dsh` 与 `backend=computer-dsh`（`backend=computer` 继续兼容），自动选择实际 executor；Task/Assignment 记录 `backend='computer'|'computer-dsh'` 与 `computerMode='ops'|'dsh'`；workspace 模式保持原 worktree 逻辑。
  - `run` 传递 `computerMode`/`workerSessionId`/`onSessionId`；处理 `WorkerResult.report` 的 waiting/blocked/failed/dropped；Assignment 从 `session` 事件起即持久化 Session ID；保持原有 `needs-review`、停止、超时、通知/Outbox 逻辑。
  - `retryTicket`：同一 DSH Computer Ticket 重试/继续时保留 `workerSessionId`，新 Assignment 继承 `sessionId`；结束后明确继续发送补充消息（同 Session 已有上下文）；从 ops 升级到 DSH 或从其他 executor 切换时清理不兼容旧 Session，使用包含原任务+补充要求的完整新会话指令；同 Session 运行中 follow-up 由 `followUp` 等待 `handleReady` 后直投，关闭前若 handle 已完成则按 ended/Ticket 规则处理；`sendFollowUp` 不支持时保留排队续跑逻辑。
  - `stop`/超时：进程组回收；`onSessionId` 回调保存的 Session ID 在停止后仍留在 Assignment/Ticket。
- **Coordinator 接入**：`src/tools/runtime.ts` 与 `src/runtime/operations.ts` 不再自动把自然语言任务强行转成固定 operations；只把模型显式提供的 operations 作为 computer-ops，复杂任务省略 operations 由 Dispatcher 自动选 DSH；新增 `computerMode` 参数/校验；`worker_start` 工具 schema/说明更新，支持 `computer-dsh` 与 `computerMode=auto/ops/dsh`，提醒模型多步自主任务不要传 operations。`intent-reviewer.ts` 保留 Computer 授权边界。`src/index.ts` 在正式 handler 注册 `DshComputerBackend`（使用 `loadComputerSettings` 的 `dshHome`/`profile`/`workingRoot`，`reportGuidance: true`），旧 `ComputerBackend` 仍在 backends 列表。`worker-format.ts` 识别 computer-dsh 并显示模式/工作目录；`bot.ts` `/task --backend=computer-dsh` 兼容。
- **存储兼容**：`src/workers/store.ts` 接受 `computer-dsh`、`computerMode`，旧 `backend=computer` 任务默认 `computerMode='ops'`；`src/tickets/types.ts`/`views.ts` 扩展 Ticket executor/computerMode；旧 `tasks.json` 全部可读；原有 `/task`、`/status`、`/stop`、`/result`、卡片、Workspace Codex/DSH、Outbox、Source 回归保持。

### 离线测试结果

- `npm run build`：通过。
- `npm test`：**308/308** 通过（原 298 项全部保留 + `test/dsh-computer.test.ts` 10 项）。
- 新增测试覆盖：
  1. 假 dsh 验证 `--profile mylulu-computer --json -`、独立 `DSH_HOME`/`DSH_PROFILE`、Ticket cwd、stdin、独立 Session、changedPaths/ready Report；简单结构化 ops 仍走 `ComputerBackend`，复杂任务/显式模式自动选择；显式 `computerMode=ops|dsh` 生效。
  2. 运行中 Assignment follow-up：同一 handle/同一 Assignment 内第二次 dsh 调用带同一 `--session-id`、stdin 为后续消息，最终结果来自第二轮。
  3. 已结束 Ticket 经 `TicketSubscriptionRouter` 明确继续：新 Assignment 恢复同一 Session ID，重启后 TaskStore 仍保存 `computer-dsh`/`dsh`/Session ID/工作目录。
  4. `ask_user_question` 映射 waiting Report（question 保留、Assignment 结束、订阅保留），follow-up 恢复同一 Session；`MYLULU_REPORT` marker mapping 剥离 marker。
  5. DSH `blocked` 终止原因（退出码 1）映射 blocked Report 并保留 Session，follow-up 同 Session 解除阻塞；error event/final error 安全映射 failed Report，不泄露 raw error，保留 workDirectory。
  6. 停止 DSH Computer Ticket 回收父/子进程组并记录 dropped；超时回收忽略 SIGTERM 的进程组并记录 failed；重启运行中 Ticket → needs-review 且 dsh 启动数 0。
- `git diff --check`：通过（见最终检查）。
- 既有 C1 ops 快速路径、C2 Ticket、C4 多 Ticket/线程隔离、C3 Outbox、C5 Source 与 Workspace DSH/Codex Worker 测试全部保持通过；未修改既有 298 项断言（仅新增测试/实现）。

### 真实本机 DSH Computer 验证（2026-12-30，临时目录）

- 环境：真实 `dsh 0.4.0-rc.1`，真实 profile `~/.dsh/mylulu-computer/profiles/mylulu-computer`，`DSH_HOME=~/.dsh/mylulu-computer`，真实 `DshComputerBackend` + `WorkerDispatcher`；临时 Bot Home/临时 workDirectory（`.../Desktop/DSH COMPUTER REAL`，非 Git）、临时 `check.cjs` 与 `app.log`；未修改 `mylulu-bot`/`mylulu-worker`/desktop/acp/headless profiles。
- 连续多步任务（单条自然语言，无固定 operations）：
  1. 列出临时目录（只读）；2. 创建 `computer-dsh-ok.txt` 写入 `COMPUTER_DSH_OK`；3. 读取文件；4. 运行 `node check.cjs` 输出 `DSH_COMPUTER_TEST_PASS`；5. 如果测试通过创建 `summary.txt` 写入 `TEST_PASSED`；6. 汇报结果。
- 结果：Ticket/Assignment 自动选择 `backend='computer-dsh'`、`computerMode='dsh'`，`status=completed`，`report.state='ready'`，`changedPaths=['computer-dsh-ok.txt','summary.txt']`；两个文件真实落在临时目录且内容分别为 `COMPUTER_DSH_OK` / `TEST_PASSED`；`app.log` 未被修改；无 worktree；`firstSessionId='session-d9c5e899-abe0-48ed-b601-30a3c8bb8356'`，Assignment.sessionId 与 Ticket.workerSessionId 一致；`~/.dsh/mylulu-computer/sessions` 仅新增 1 个与该 ID 对应的 Session 目录；结果文本包含实际测试输出 `DSH_COMPUTER_TEST_PASS`。
- 同 Session follow-up：通过 `TicketSubscriptionRouter` 说“继续刚才的任务：再次读取两个文件、运行 node check.cjs、确认测试通过，不修改文件”；路由返回 `action='continue'`，创建第 2 个 Assignment（同一 Ticket），`assignments[1].sessionId` 与 `workerSessionId` 仍为 `session-d9c5e899-abe0-48ed-b601-30a3c8bb8356`，DSH Session 目录总数不增加（证明恢复原 Session 而非新建）；第二轮结果包含 `DSH_COMPUTER_TEST_PASS`，两文件内容未变，`assignments=2`、`status=completed`、`lastReport.state='ready'`。
- 边界：主项目 `git status --porcelain=v1` 前后一致；正式 Bot Home `tasks.json`/`schedules.json`/`outbox.json`/`contexts.json`/`projects.json` 状态文件前后一致（本次临时 Bot Home 不触碰正式 Bot Home）；未创建 worktree；临时目录验证后清理。真实飞书本轮未发送消息。
- 说明：停止/超时/进程组回收由假 dsh 的可控进程组测试验证；真实 DSH 多步会话中未单独触发用户停止（避免对真实模型任务注入额外延迟/权限场景）；真实飞书停止任务仍由本人验收。

### 正式服务部署

- 部署前检查正式 `~/.mylulu`：`tasks.json`、`schedules.json`、`outbox.json` 均不存在（无在途任务/计划/待投递消息），旧服务 PID 48263。
- 执行 `export ORCA_BACKGROUND_LAUNCH=1 && npm run build && npm run service:install` 单实例重载，加载含 `DshComputerBackend` 的最新构建。
- 当前 `com.jokersdh.mylulu`：`running`，PID **83905**，`~/.mylulu/mylulu.lock` 为 83905；精确匹配只有一个正式 Node listener（`dist/src/index.js`）；stdout 显示“MyLuLu 已启动（DSH 正式模式）”“飞书长连接已就绪”，`service.stderr.log` 为空。恢复：先 `npm run service:status`，必要时 `npm run service:uninstall` 后 `npm run build && npm run service:install`；禁止第二个监听器或 `npm start`。

### 仍待真实飞书与 macOS 验收

1. 飞书私聊：“列出 Desktop 下的目录，只读，不修改文件。”确认实际列出 Desktop 目录且无改动（注意 TCC 授权）。
2. 飞书私聊：在 Desktop 临时目录创建文件并读取；再次发送复杂检查/日志/测试任务，确认自动或显式选择 DSH Computer Session。
3. “继续刚才的任务，检查日志并运行测试。”确认绑定原 Ticket、同 DSH Session 续跑并返回真实测试结果。
4. “停掉刚才的任务。”确认只停止目标 Ticket、进程组回收，Outbox 只通知一次结果。
5. “把最终结果发给我。”确认返回真实结果，不重跑 Computer Session。
6. 记录 Computer ops、Computer DSH、Ticket follow-up、Outbox 通知与 macOS TCC 结果；未取得真实飞书回执前均标记“待真机验收”。
7. 尚未验证：macOS 完全磁盘访问权限对 Desktop/Documents/Downloads 的实际授权、真实飞书断线/重试与 `channel-gone`、真实飞书卡片失败回退、退出重新登录后的 launchd 自启。

### 文档与工作区

- 本轮修改/新增：`src/workers/dsh-computer.ts`、`src/workers/computer-mode.ts`、`test/fixtures/fake-dsh-computer.ts`、`test/dsh-computer.test.ts`，以及 `src/workers/types.ts`/`store.ts`/`dispatcher.ts`/`computer.ts`、`src/tickets/types.ts`/`views.ts`、`src/tools/runtime.ts`、`src/runtime/operations.ts`/`bot.ts`/`worker-format.ts`、`src/index.ts`、`dsh-plugins/mylulu-tools/lib/index.js`；更新 `README.md`、`docs/architecture.md`、`docs/handoff.md`。
- 保留全部原有未提交修改与 `docs/execution-plan-ticket-computer.md`、`docs/review-c1-c5.md`；未清理、回退、自动提交或推送；未修改 Orca，未复制 dsh-superagent 源码，未启动第二个飞书监听。

## 上一轮交接与运行注意事项

> 在 /Users/hh/Desktop/joker/MyLuLu 工作。先读 AGENTS.md、docs/architecture.md、docs/handoff.md、docs/implementation-plan.md 和 docs/execution-plan.md，检查工作区并保留已有修改。F1–M2、优雅退出修复、P3 人格记忆、P4 Codex Worker、P5 DSH Worker/统一后端、P6 主动通知、P7 launchd、P8 定时任务和 P9 卡片/附件/群聊的代码路径已实现，不要重做；当前缺的是真实飞书端验收（见 E0–E7 状态）。继续使用专用 Coordinator `~/.dsh/mylulu-bot` 和独立 DSH Worker `~/.dsh/mylulu-worker`，不要修改 Orca 或既有 `desktop`/`acp`/`headless` 等 profiles；不要在没有显式 DSH_HOME 的情况下运行 dsh CLI。Worker 使用本机已登录的 `codex` CLI 和独立 worktree；不要把真实凭证、聊天正文或原始事件写进仓库或回复。若服务已停，先 `npm run build`，再按需 `npm start` 或 `npm run service:install`；禁止同时启动第二个飞书监听进程。`/Users/hh/Desktop/joker/MyLuLu/.gitignore` 已忽略依赖、构建产物、日志、`.env*` 和常见凭证文件。

## 进度表

| 编号 | 交付项 | 依赖 | 当前状态 | 验收记录或待办 |
| --- | --- | --- | --- | --- |
| F1 | 工程、配置、脚本 | 无 | 已完成 | Node.js 24.21.0、npm 11.19.0、TypeScript 7.1.2、`@types/node` 24.19.5、`@larksuiteoapi/node-sdk` 1.78.0；`npm ci`、`npm run build`、`npm test` 通过；缺配置、非法 App ID、受保护凭证文件的启动分支已测。 |
| F2 | 飞书长连接和入站文本 | F1 | 已完成 | 官方 `WSClient` / `EventDispatcher` 装配；中文、换行、引号、无效 JSON、群聊、图片、机器人、空白消息离线测试通过。2026-12-27 真实私聊文本事件到达并处理；长连接显示就绪。 |
| F3 | 固定回复和去重 | F2 | 已完成 | 固定回复、`chat_id` 文本消息序列化、非零业务码、同步登记 `message_id`、同 ID 并发重复与不同 ID 同正文通过测试，发送失败后下一条仍可处理。真机回声两条不同文字各收到一次回复；重启后第三条收到一次；用户确认。 |
| F4 | 手机真实私聊 | F3、应用可用 | 已完成 | 飞书 MyLuLu 应用使用长连接订阅 `im.message.receive_v1` 并发布；真实私聊收到固定回复“收到你的消息啦！”；两条不同文字各一次；重启回声后继续收发；用户确认。应用可用范围按控制台配置为本人。 |
| D1 | 专用 DSH 和模型调用 | 本机 dsh、模型凭证 | 已完成 | DSH 0.2.1-rc.2；专用 `~/.dsh/mylulu-bot/profiles/mylulu-bot` 加载 base + headless 并显式选择 `deepseek-official / deepseek-flash`，凭证来自宿主 DSH 凭证库。真实无害提示返回 `LULU_OK`；同会话两轮临时代号问答返回「青松 47」。原 desktop/acp/headless/dsh-tui 的 8376 个文件校验和复核未变。 |
| D2 | JSON 适配器 | F1、D1 协议样例 | 已完成 | `src/agents/dsh/index.ts` 使用 `spawn` 参数数组和 stdin，解析拆分/合并 NDJSON、末尾无换行、缺 session/final、空回答、错误事件、异常退出、会话不一致、超时和 SIGKILL 回收；测试确认飞书变量不传入子进程。真实 DSH 经适配器完成「白桦 52」两轮续聊；不存在的 `--session-id` 返回 `DshError:error-event`（退出码 1），runtime 给出含 `/new` 的安全提示。 |
| S1 | 会话文件 | F1 | 已完成 | `sessions.json` 缺文件按空映射、跨实例重载、单聊清除、并发写入、损坏/结构非法保留原样、原子替换失败保留旧映射的测试通过。真实运行已创建 `~/.mylulu/sessions.json`（权限 600），真实对话中保存/清除/重建/续聊均生效。 |
| M1 | 正式入口和使用说明 | F3、D2、S1 | 已完成 | `npm start`、`npm run start:echo`、模式解析、启动前 profile/会话文件检查、每聊天 Promise 队列、`/new` 顺序、先存映射再回复、错误提示和优雅停止已实现；真实飞书正式模式通过；README 已补齐运行与恢复说明。 |
| M2 | 真实 MVP 验收 | F4、D1、M1 | 已完成 | 2026-12-27 真机：首次“青松 47”指令保存会话并回复“收到”；追问正确答“青松 47”；正常停止并重启后追问仍答“青松 47”；`/new` 回复“已开启新对话”并清空映射；新问题回复 `NEW_SESSION_OK` 且映射哈希变更；两条未等首条回复即连续发送，第二条沿用上一轮新会话并答“飞鸟 88”。重复/异常场景由离线测试覆盖，未对真实账号做故障注入。 |
| P3 | 人格与长期记忆 | M2 | 已完成 | 初始化 `$BOT_HOME/SOUL.md`、`MEMORY.md`、`memory/`（不覆盖已有文件）；每轮 DSH 调用读取 `SOUL.md` 和 `MEMORY.md` 并分别限制为 8,000 个 Unicode 字符；实现 `/remember`、`/memory`、`/forget`；`MEMORY.md` 使用临时文件加原子 rename 写入；真实 DSH 重启后加载验证通过。 |
| P4 | Codex Worker | M2 | 已实现，待飞书端试用确认 | `/task <项目路径> :: <任务描述>`、`/status [ID]`、`/stop <ID>`、`/result <ID>`；从项目 HEAD 创建 detached git worktree，Codex 在隔离工作区执行并持久化任务状态/结果；`tasks.json` 原子写入，重启后查询，中断任务标记 `needs-review`。P4 交付时离线 85 项和真实 Codex 临时仓库验证通过；后续通知/卡片/DSH 后端见 E1–E7。 |
| E0 | 基线与 Codex 飞书验收 | P4 | 真机待确认 | 基线 85/85 → E7 基线 158/158 → R1–R5 后 204/204 → N1–N5 后 224/224 → 第二轮 P0–P2 后 239/239；真实 Codex 临时仓库任务 `CODEX_WORKER_OK` 已通过；真实飞书中的 `/task`、状态变化、`/result`、`/stop` 尚未由用户实际验收。 |
| E1 | DSH Worker 与统一后端 | E0 代码、P4 | 离线+真实 DSH 通过 | 新建独立 `~/.dsh/mylulu-worker`、`mylulu-worker` profile（复制 Coordinator 的 base+headless、model 和宿主凭证库引用，不共享 session）；`WorkerDispatcher` 统一 Codex/DSH，`tasks.json` 增加 `backend`/`workerSessionId`；`/task --backend=dsh\|codex`；真实 DSH Worker 在临时仓库创建文本文件、运行本地命令并返回 session/最终结果；飞书端命令待确认。 |
| E2 | Worker 主动进度通知 | E1 | 离线通过，真机待确认 | 启动/等待/最终通知由 `TaskNotifier` 注入原 chat；长任务最多一次等待提示；完成/失败/停止/needs-review 各最多一次最终通知；`lastNotifiedStatus` 和 `progressNotifiedAt` 持久化去重；通知失败不重跑 Worker，卡片更新失败回退纯文本；`test/worker-notifier.test.ts` 覆盖，并验证慢进度更新完成后才发送最终通知，避免旧卡片覆盖最终状态。 |
| E3 | macOS launchd 常驻 | 入口与锁 | 离线+真实服务通过；登录自启待验证 | 新增 `service:install/uninstall/status`、plist 模板、`$BOT_HOME/mylulu.lock` 单实例锁；真实安装后服务 running，日志显示“飞书长连接已就绪”；SIGKILL 服务进程后约 55 秒被 launchd 自动拉起，仍只有一个 PID，锁文件更新；真实卸载通过（status 未安装、plist 与锁移除、无服务进程）；重装时发现 `bootout`→`bootstrap` 竞态并修复为等待卸载完成及瞬时失败有限重试，已用回归测试和真实重装复验，本次 E8–E11 完成后重装，当前 PID 56439、单实例、锁 PID 一致、日志显示“飞书长连接已就绪”、stderr 为空；实际退出再登录自启未验证。 |
| E4 | 一次性与每日定时任务 | E1、通知 | 离线+真实 DSH 通过；真机待确认 | `schedules.json` 原子持久化，时区计算、每分钟 tick、计划 ID+触发时间去重、默认跳过错过的触发、`catchup=true` 只补一次；`/schedule`、`/schedules`、`/unschedule`；群线程计划保存 chatType/threadId/sourceMessageId 并回到原线程；真实 DSH 一次性计划触发返回 `SCHEDULE_OK`、状态 completed；真实飞书计划命令和回发待确认。 |
| E5 | 飞书任务卡片 | E2 | 离线通过，真机待确认 | 启动卡片、同消息更新、状态颜色/摘要、查看结果/停止按钮、chat/thread 绑定、重复点击幂等、卡片失败回退文本；`createFeishuCardSender` 和 `TaskCardActions` 测试通过；真实飞书卡片与回调未验收。 |
| E6 | 飞书附件 | 附件通道 | 离线通过，真机待确认 | 图片/文件消息下载到 `$BOT_HOME/inbox/<message-id>/`；10 MiB 上限、类型白名单、路径穿越清理、失败不调用 DSH/Worker、24 小时保留清理；附件路径注入 DSH，最近附件 10 分钟内附加到下一个 `/task`；通道按会话键串行下载与入队，后发文字不会越过先发附件；真实飞书附件未验收。 |
| E7 | 飞书群聊与线程 | 附件/会话 | 离线通过，真机待确认 | 群聊仅在 mentions 含机器人 open_id 且非 `@_all` 时处理；启动时获取 bot open_id；会话键 `group:v2:<chatId>[:thread:<id>]`；回复走 reply API 回原线程；DSH 线程会话、定时计划、`/schedules`/`/unschedule` 按 chat+thread 隔离；Worker 底层 `chatType/threadId/sourceMessageId` 与 `waitForCompletion` 线程隔离保留。R3 起群聊项目操作（`/task`/`/status`/`/result`/`/stop`、项目计划、项目技能、卡片按钮）仅限私聊，统一提示“项目操作请在私聊中使用”；旧群项目计划暂停且群通知/结果不回群。真实群聊最验待确认。 |
| E8 | 群聊记忆、计划隔离、会话并发修复 | E1–E7 | 离线通过，真机待确认 | 群聊使用 `group:v2:<chatId>[:thread:<id>]` 会话键、只读公开 `SOUL.md`，普通/定时 DSH 均不含 `MEMORY.md` 且使用禁用内置工具的 plain profile 与 `$BOT_HOME/public` 工作目录；群聊 `/memory`、`/remember`、`/forget` 仅返回“请私聊使用记忆命令”，不触碰记忆存储；手动与定时 DSH 共用 `ConversationQueue`，`/new` 与定时轮次严格串行，失败不阻塞后续；计划 list/remove 按 chat+thread 精确匹配，群主无线程时间线与各线程互相不可见/不可删，重启后保留，内部 tick 仍扫描全部到期计划。新增 `test/e8-regressions.test.ts`，覆盖实际 prompt、session 键、plainAsk/工作目录、`/new` 竞态、并发串行与计划隔离。E8.4 旧 E0–E7 飞书真机项仍待用户验收。 |
| E9 | 协调器原生工具 | E8 | 离线+真实本机 DSH 工具往返通过，真机待确认 | DSH 0.2.1-rc.2 原生 `ctx.tools.register` + `dsh --patch` overlay 已实测；新增 `dsh-plugins/mylulu-tools`（8 个业务工具 + `skill_read`），`src/tools/bridge.ts` 回环随机端口 + 每轮随机 token 绑定 chat/thread/sourceMessageId，模型不能自定范围；`src/tools/runtime.ts` 复用 WorkerDispatcher/Scheduler/MemoryStore，副作用按来源消息与操作账本幂等，群聊/定时/正文/附件不触发副作用；工具轮次有数量上限，结果不明先查询。`test/tools-e9.test.ts` 覆盖成功/失败/重复事件/歧义/否定/引用/跨线程/越界参数、overlay 生成与 token 关闭。真实 DSH 探针经插件调用 `worker_status` 返回结构化结果，真实模型正确复述。真实飞书私聊自然语言验收待做。 |
| E10 | 项目注册表与默认后端 | E9 | 离线+真实 git 本机通过，真机待确认 | 新增 `src/projects/registry.ts`、`commands.ts`：`$BOT_HOME/projects.json` 600 原子持久化，记录名称/别名/Git 根/默认后端/描述；名称与别名大小写不敏感冲突拒绝，解析真实 Git 根，未知/失效/歧义不猜路径，支持带空格与 `~/` 路径；`/projects`、`/project add/alias/set/show/remove` 仅私聊；`/task`、`/schedule` 与自然语言 `worker_start`/`schedule_create` 共用解析器；显式后端 > 项目默认 > codex；`WorkerDispatcher` 在创建 worktree 前校验并持久化 `baseCommit`，worktree 从基准提交创建，主工作区未提交改动不可见。`test/projects-e10.test.ts` 覆盖注册/重启/别名/冲突/失效/删除、显式覆盖、空间路径、worktree 基准与 `/new` 清引用。真实任务与飞书验收待确认。 |
| E11 | 本地 Markdown 技能 | E10 | 离线通过，真机待确认 | 新增 `src/skills/store.ts`、`commands.ts` 与 `resources/skills/{code-review,daily-report,project-analysis}/SKILL.md`；发现 `$BOT_HOME/skills/<name>/SKILL.md`，无缓存热更新、空文件/超长截断/名称校验/真实路径校验防 symlink 越界、内置示例不覆盖用户文件；`/skills`、`/skill <名称> <需求>` 仅私聊，群聊目录/正文均不注入；工具上下文只给名称与用途，`skill_read` 按需读取正文；项目类技能通过 E9 `worker_start` 带 `skill` 参数把正文交给 Worker，非项目技能不能启动 Worker；正文仅作步骤、不能增加权限或触发斜杠命令。`test/skills-e11.test.ts` 覆盖列表/显式调用/热更新/截断/越界/群聊隔离/注入/项目技能派发。真实飞书日报和项目分析待验收。 |
| R1 | 意图识别与拒绝 | R1 | 离线通过，真机待确认 | 新增 `src/tools/request-policy.ts`，按当前轮原始用户消息与动作判断教学、提问、引用、否定和肯定；停止动作支持分句目标“不要停 A，停 B”；Worker 指令保留“不要提交”等限制。`test/r1-intent.test.ts` 4 项通过 |
| R2 | 同源并发/重放幂等 | R2 | 离线+真实 CLI 正例通过，真机待确认 | 稳定动作键改为运行时范围+来源消息+操作，目标单独存储；同步登记 in-flight，同目标复用、不同目标澄清；账本写失败/重启回查任务/计划/记忆；任务/计划来源关联与每日不同触发时刻独立。`test/r2-idempotency.test.ts` 4 项通过 |
| R3 | 群聊项目操作隔离 | R3 | 离线通过，真机待确认 | 群项目命令/计划/技能/卡片/通知统一拒绝或抑制，解析项目前拦截；自然语言群聊不注入项目/技能目录；旧群项目计划暂停且不执行/不展示；普通群 DSH 提醒和底层线程隔离保留。`test/r3-group-projects.test.ts` 5 项通过 |
| R4 | `/new` 引用重置 | R4 | 离线通过，真机待确认 | `conversation-context` 写入 `referencesCleared`；`/new` 先清引用再清会话，引用清除失败不报成功；重置后不按历史唯一候选或模型补出旧 ID 推断，明确编号仍可用，新任务重建引用。`test/r4-reference-reset.test.ts` 3 项通过 |
| R5 | 技能类型统一限制 | R5 | 离线通过，真实 CLI 正例通过，真机待确认 | 派发前重读技能类型，只有 `类型：项目` 可作 Worker 技能；空白/未知/损坏/缺少类型拒绝；同轮对话技能限制在省略/换名/并发下仍生效，热更新下一轮生效。`test/r5-skill-type.test.ts` 5 项通过 |
| U1 | 用户试用 | M2 | 进行中 | P3/P4、E1–E11、R1–R5、N1–N5 与第二轮 P0–P2 代码路径已落地，**239/239** 离线测试通过。真实 DSH/Codex Worker、DSH 定时计划、真实 DSH 自然语言连续对话/同义表达探针、launchd 服务（含卸载/重装）和真实 DSH 原生工具探针已验证；真实飞书 E0/E2/E4 收发/E5/E6/E7、E8–E11/R1–R5、N1–N5 及第二轮连续流程仍需本人确认。 |
| P0 | 拒绝操作不污染上下文 | 第二轮 | 离线通过；真实模型负例通过 | 目标解析纯函数化，复核/执行/引用更新分离；被拒绝/失败不写 `lastTaskId`/`lastProject`/`lastSkill`/`lastMemoryContent`；多个运行中任务无明确目标必须澄清，模型猜测 taskId 不能成为选择。`test/p0-context-integrity.test.ts` 3 项通过 |
| P1 | 多轮澄清快照与动作绑定 | 第二轮 | 离线通过；真实 DSH 连续对话通过 | 调用前快照 + 完整复核上下文（pendingAction/pendingOperation/候选/selection）；复核和执行完成前不清 pending；查询候选不误作停止/删除；10 分钟过期待选清理；任务候选按用户可见创建顺序固定；记忆/计划/项目复用。`test/p1-clarification-snapshot.test.ts` 8 项通过 |
| P2 | 项目登记字段原子写入 | 第二轮 | 离线通过；真实 DSH 连续对话通过 | `project_manage add` 支持 `name/path/alias/aliases/backend/description`，schema 含 `aliases`；`ProjectStore.add` 冲突/Git 校验后一次原子写入；别名可启动 Worker、显式后端覆盖默认、重启保留字段。`test/p2-project-add-fields.test.ts` 4 项通过 |

## 第二轮验收修复记录（P0–P2，2026-12-28）

| 问题 | 修改文件与测试名 | 修复前复现结果 | 修复后结果 | 离线 | 真实本机 | 真实飞书 |
| --- | --- | --- | --- | --- | --- | --- |
| P0 未授权操作污染上下文 | `src/tools/runtime.ts`（纯 `resolveTaskTarget`、`snapshot`、`reviewAction`、停止/查询/项目/计划/记忆/会话路径、`afterTaskStopSuccess`）、`src/runtime/conversation-context.ts`（清理/TTL）、`src/runtime/candidate-selection.ts`；`test/p0-context-integrity.test.ts` 3 项 | 两运行任务 A/B，问“任务已经停止了吗？”模型误提停止 B，复核拒绝后 `lastTaskId` 已为 B；随后“停一下任务”直接停 B。新回归修复前 3 项中 2 项失败：拒绝后 `'task-b' !== 'task-a'`；模糊停止接受模型 `taskId=task-b` 并准备执行。 | 目标解析不写上下文；语义复核/业务执行成功后更新引用；拒绝/异常/失败保持 `lastTaskId`/`lastProject`/`lastSkill`/`lastMemoryContent` 不变。多个运行中任务无明确选择/提及/指代时必须澄清；模型猜测 taskId 只作一致性核对，不自动成为选择；项目/计划/记忆/重置同步采用后成功更新原则。 | 3/3 通过；原有 224 项保留 | 真实 DSH 负例：状态询问未产生停止且保留 `lastTaskId=task-neg-a`/`lastProject=demo`/`lastSkill=code-review`；模糊“停一下任务”未猜、未停，要求澄清。真实 12 步连续对话通过。 | **待真机验收**：真实飞书私聊错误工具提议/拒绝后的上下文与后续停止 |
| P1 多轮澄清上下文提前清除 | `src/tools/runtime.ts`、`src/runtime/conversation-context.ts`（TTL/清理）、`src/runtime/candidate-selection.ts`（纯选择/上下文指代）、`src/tools/intent-reviewer.ts`、`src/runtime/bot.ts`、`dsh-plugins/mylulu-tools/lib/index.js`；`test/p1-clarification-snapshot.test.ts` 8 项 | 目标解析阶段 `rememberTask` 提前清除 `pendingAction`，复核器收不到完整快照/选择；裸“第二个”可被查询候选误用于停止/删除；过期待选不清理；记忆引用残留；真实 DSH 首轮探针还发现候选按 Worker“最新在前”而用户看到创建顺序，导致“停掉第二个”错位；复核器因不知项目别名误拒 `worker_start`。 | 每次工具调用前取会话快照并修剪 >10 分钟待选；复核上下文包含 pendingAction、pendingOperation、候选、selection、最近引用和重置标记；复核/执行完成前不清 pending，拒绝保留原状态；候选按用户可见创建顺序保存（`/status` 保持自身顺序），新任务插入不改旧编号；裸选择绑定 `pendingAction.action`，查询候选不授权停止/删除；显式动作说法交语义复核；任务状态返回有序 `tasks` 摘要；复核目标包含规范项目名/`projectAliases`/路径。 | 8/8 通过；原有 224 项保留 | 真实 DSH 连续 12 步与负例、同义表达共 58/58 检查通过；复核上下文/选择正确，15 次复核 allow、无 warning；任务“第二个”只停展示时第二项、“第一个任务”查询命中保留项；最终重置后项目澄清不启动任务。 | **待真机验收**：真实飞书多轮候选、查询 vs 停止、任务插入/结束、项目/提醒/记忆选择及重置 |
| P2 项目登记字段遗漏 | `src/projects/registry.ts`（`ProjectAddInput.aliases`、原子 `add`）、`src/tools/runtime.ts`（`projectManage` 字段解析/校验/目标核对/后成功引用）、`dsh-plugins/mylulu-tools/lib/index.js`（schema `aliases`）、`test/p2-project-add-fields.test.ts` 4 项 | `ProjectAddInput`/schema 无 `aliases`；`project_manage add` 丢弃 `alias/aliases`，持久化 aliases 为空；一次请求不能同时登记别名/后端/描述；冲突可能只登记一半。修复前 `tsc` 报 `aliases` 不在 `ProjectAddInput`，新回归无法通过；运行时/真实模型请求中别名未持久化。 | `ProjectStore.add` 支持多别名，统一校验名称/别名冲突、重复别名、描述、真实 Git 根/HEAD 后一次原子写入；`project_manage add` 解析 `alias`/`aliases`/`backend`/`description`（非法后端/别名列表拒绝），复核目标携带别名，成功后写 `lastProject`；schema 加 `aliases`；`/project` 命令兼容；重置后项目猜测需用户原话点名。 | 4/4 通过；Store 原子/重启/冲突回滚；自然语言 add 别名/后端/描述、别名解析 DSH 默认与 Codex 显式覆盖、重置后项目澄清；schema 检查通过 | 真实 DSH 连续对话：登记 demo/别名演示项目/默认 DSH 成功；用别名启动 DSH 分析任务；再用 Codex 显式覆盖；重启 Store 字段保留；真实同义表达“记到项目账本/代号试验田/默认交给 DSH”一次登记成功。 | **待真机验收**：真实飞书多字段项目登记、别名任务、后端切换与重启 |

**第二轮修复前复现与修复后总量**：新回归基线（N1–N5 后）224 项；新增 `test/p0-context-integrity.test.ts` 3 项、`test/p1-clarification-snapshot.test.ts` 8 项、`test/p2-project-add-fields.test.ts` 4 项，共新增 15 项，当前 **239/239** 通过。`test/p0` 修复前 2/3 失败；`test/p1` 修复前多项失败（复核快照/裸选择/过期/引用）；`test/p2` 修复前类型编译失败、别名不持久化、schema 缺字段；修复后全部通过。`npm run build`、`git diff --check` 通过。

**第二轮真实 DSH 连续对话验证（2026-12-28，最终构建）**：临时 DSH_HOME 复制专用 Coordinator profile、临时 Bot Home、两个临时 Git 仓库，真实 Coordinator DSH + 真实只读复核器，Worker/计划执行为模拟服务。**58/58 项检查通过**，15 次真实语义复核均 allow、无 warning；临时目录已清理、未触碰真实 Bot Home/聊天记录/正式 profile。

- **连续 12 步（37 项检查）**：①“帮我把这个项目登记为 demo，别名演示项目，默认使用 DSH，目录是 <临时仓库>”→ 项目 `demo` 持久化别名 `演示项目`、后端 `dsh`、正确路径，并写 `lastProject`；②“分析一下演示项目的代码结构”→ 启动 1 个 DSH 任务（`task-1`，使用别名解析到同一路径，可自动采用 `project-analysis`）；③“再让 Codex 补一条测试”→ 启动第 2 个任务，显式 `codex` 覆盖默认后端，同一项目路径但独立任务记录；④“现在有几个任务在运行？”→ 不新建/不停止，状态结果含有序任务摘要，回答 2 个运行任务；⑤“停掉第二个，保留第一个”→ 只停止展示顺序第二项，第一项保持 running；⑥“第一个任务现在怎么样了？”→ 命中展示顺序第一项（`lastTaskId` 更新为第一项）；⑦“把已经完成的工作整理成日报”→ 启动任务数保持 2，返回日报文本，不派发 Worker；⑧“以后每天早上九点提醒我检查项目”→ 创建 1 条每日 09:00 DSH 提醒；⑨“我现在有哪些提醒？”→ 返回该提醒；⑩“把刚才那个提醒取消”→ 计划清空；⑪“我们开个新对话”→ session 映射清空、`referencesCleared=true`、任务/项目保留、`/new` 后旧 session 不写回；⑫“继续处理刚才那个项目”→ **未启动新任务**，明确询问缺少哪个项目引用/重置后无法确定；模型若猜项目名也被运行时拒绝。
- **负例（6 项检查）**：两个运行任务 + `lastTaskId=task-neg-a`；“任务已经停止了吗？”不产生停止、保留 task/project/skill 引用；“停一下任务”不猜测、不停止、保留当前关注并回复澄清。
- **未写入文档的同义表达（15 项检查）**：用“记到项目账本里/代号/默认交给 DSH”一次登记“实验场”（别名“试验田”）；“让 DSH 去梳理一下试验田的代码结构”通过别名启动 DSH；“把刚才那个任务掐掉吧”只停止被指代任务；“记住我喝咖啡不加糖/从脑子里抹去”完成记忆保存/删除；“每日上午九点提醒我检查构建/把检查构建那个提醒撤了”完成创建/列表/取消。首轮真实探针曾以 53/58 暴露两处真实问题（任务展示顺序与候选顺序不一致、复核器不识别项目别名），修复后复跑 58/58。

**第二轮真实 Worker 与定时联调（最终构建）**：临时 DSH_HOME/Bot Home/临时 Git 仓库先执行无害 DSH 提示返回 `R15_DSH_OK`；真实 DSH Worker 与真实 Codex Worker 均 `completed`、`baseCommitRecorded=true`，worktree 文件分别为 `DSH_WORKER_OK`/`CODEX_WORKER_OK`，工作区 `node check.cjs` 输出 `LOCAL_TEST_OK`，主仓库 `git status --porcelain` 为空且主仓库无 Worker 文件；临时目录已清理。真实 DSH 一次性计划受控触发 1 次，结果含 `N5_SCHEDULE_OK`、`lastStatus=completed`、`sendCount=1`，再次推进不重复发送。

**第二轮工作区检查**：保留既有全部未提交修改和未跟踪文件，不清理、不回退、不自动提交/推送。新增未跟踪测试 `test/p0-context-integrity.test.ts`、`test/p1-clarification-snapshot.test.ts`、`test/p2-project-add-fields.test.ts`；修改 `src/tools/runtime.ts`、`src/tools/intent-reviewer.ts`、`src/runtime/candidate-selection.ts`、`src/runtime/conversation-context.ts`、`src/runtime/bot.ts`、`src/projects/registry.ts`、`dsh-plugins/mylulu-tools/lib/index.js`、`README.md`、`docs/architecture.md`、`docs/backlog.md`、`docs/implementation-plan.md`、`docs/handoff.md`。未开发 E12–E15，未修改 Orca 或既有 `desktop`/`acp`/`headless`/`dsh-tui`/`mylulu-*` profiles；完整清单以 `git status --short --branch` 为准。

**第二轮服务部署状态（2026-12-28，历史）**：部署前检查正式 Bot Home：`tasks.json`、`schedules.json` 均不存在（无在途任务/计划）。随后执行 `export ORCA_BACKGROUND_LAUNCH=1 && npm run build && npm run service:install` 完成单实例重载。当时 `com.jokersdh.mylulu` 状态 `running`，PID **86614**（后续 C1–C5 已重载为 PID **48263**，当前状态见顶部）；`~/.mylulu/mylulu.lock` 当时记录的 PID 为 86614；精确匹配只有一个正式 Node listener（`dist/src/index.js`），stdout 显示“MyLuLu 已启动（DSH 正式模式）”“飞书长连接已就绪”，`service.stderr.log` 为空。恢复方式：保留当前构建/配置，先 `npm run service:uninstall`，再执行 `npm run build && npm run service:install`；不要同时启动第二个飞书监听器或 `npm start`。

**第二轮待本人真机验收步骤**：1）私聊用自然语言完成“登记临时仓库为 demo，别名演示项目，默认 DSH”→“分析演示项目”→“再用 Codex 补测试”→“现在有几个任务在运行”→“停掉第二个，保留第一个”→“第一个任务现在怎么样”；2）执行“把已完成工作整理成日报”，确认不启动 Worker；创建/查询/取消“每天早上九点检查项目”提醒；3）发送“我们开个新对话”后再发“继续处理刚才那个项目”，确认要求澄清且不启动任务；4）测试“第二个/最后一个/补测试那个”和查询候选被误用于停止/删除时保持澄清；5）用真实附件和群聊 @ 复验 N1–N5 场景；未获得真实飞书回执前均标记“待真机验收”。

### N1–N5 飞书自然语言交互实施记录（2026-12-28）

| 阶段 | 修改文件与测试名 | 修复前后实际调用数/行为 | 离线结果 | 真实本机结果 | 真实飞书结果 | 未验项及原因 |
| --- | --- | --- | --- | --- | --- | --- |
| N1 语义判断与约束 | `src/tools/intent-reviewer.ts`（新增）、`src/tools/runtime.ts`、`src/tools/request-policy.ts`、`src/index.ts`；`test/n1-semantics.test.ts` 2 项、`test/n1-reviewer.test.ts` 4 项、`test/r1-intent.test.ts` 4 项 | 修复前只靠本地中文关键词判断，同义表达会被误拒且缺少独立复核；修复后生产私聊副作用请求经隔离 plain DSH 复核，拒绝/异常时 Worker 启动、计划创建、记忆写入均为 **0**，只读工具不触发复核，复核放行时自然同义词可启动 1 个任务/保存/忘记 1 条记忆；Worker 保留限制，停止目标冲突时停止数 0 | 通过；本地无复核器回退与 reviewer 路径分别覆盖 | 真实 DSH 语义探针的查询、限制委托、否定/歧义停止、日报等场景通过；复核调用均返回 allow 且无 warning | **待真机验收**：真实飞书私聊中自然表达与复核延迟/失败提示 | 真实模型探针使用临时 DSH_HOME/Bot Home 与模拟写服务；未对真实飞书做故障注入 |
| N2 候选、指代与澄清 | `src/runtime/conversation-context.ts`、`src/runtime/candidate-selection.ts`（新增）、`src/tools/runtime.ts`、`src/runtime/bot.ts`；`test/n2-disambiguation.test.ts` 5 项、`test/r4-reference-reset.test.ts` 3 项 | 修复前候选可能按新排序重取、模型错误目标可能被执行、取消/换题后待选残留；修复后按固定展示顺序，多任务“停一下”停止数 **0** 并列出 2 个候选，回复“第二个”只停止 `task-test`（1 次），`task-code` 保持 running；模型提交错误目标时停止数 0；取消/换题无工具调用也清空候选和 pending；已结束候选报告真实状态不替换；`/new` 后旧引用不猜 | 通过；覆盖候选固定顺序、结束状态、目标冲突、重启/重置和无工具取消 | 真实 DSH 探针：状态查询返回 2 个有序候选；歧义停止未猜；回复“第二个”仅停止展示时第二项 | **待真机验收**：真实飞书连续对话中按名称/序号消歧 | 真实模型对候选的稳定性在本机探针中验证一次，不保证每次措辞完全一致 |
| N3 共享操作与重放保护 | `src/tools/action-guard.ts`（新增）、`src/runtime/operations.ts`（新增）、`src/tools/runtime.ts`、`src/runtime/bot.ts`、`src/index.ts`、`src/skills/store.ts`、`resources/skills/*/SKILL.md`、`dsh-plugins/mylulu-tools/lib/index.js`；`test/n3-shared-operations.test.ts` 2 项、`test/n3-skill-binding.test.ts` 1 项 | 修复前私聊 `/task`、`/schedule` 重建处理器后重放会各多产生 1 个任务/计划及重复启动通知；修复后同一来源重放保持任务 **1**、worktree **1**、启动/终态通知各 **1**、计划 **1**，不同 messageId 才生成第 2 份；显式“日报/代码审查”在模型省略/改技能名/冲突时不能启动 Worker，项目技能仍可派发；候选式工具说明修正后真实模型可列出/停止候选 | 通过；使用真实 `WorkerDispatcher`+临时 Git 仓库+临时调度存储，另保留 R2 并发幂等与 R3 群隔离回归 | 真实 DSH 探针：两个独立任务分别为 dsh/codex；日报请求 Worker 启动数 0；真实 Worker 临时仓库验证见 N5 | **待真机验收**：真实飞书卡片+命令+自然语言混合入口重放、按钮停止后的结果查询 | 卡片回调真实飞书链路未由本机模拟验证；重放保护以事件来源 ID 为基础 |
| N4 自然语言日常动作 | `src/tools/runtime.ts`、`src/tools/request-policy.ts`、`src/memory/store.ts`、`src/runtime/conversation-context.ts`、`src/runtime/bot.ts`、`src/runtime/operations.ts`、`dsh-plugins/mylulu-tools/lib/index.js`；`test/n4-natural-language-actions.test.ts` 6 项 | 修复前记忆忘记、项目登记/别名/后端/移除、提醒取消、技能列表、自然语言新对话无工具入口，最近附件只服务 `/task`，自然重置后当前轮仍写回旧 sessionId；修复后上述动作各有 **1** 次真实存储变化，项目/提醒冲突时不执行；附件指令只包含路径 1 次并消费后清除；处理器级自然重置后 session 映射为 **undefined**，任务/项目/记忆保留 | 通过；临时 MemoryStore/ProjectStore/Scheduler/SkillStore 与真实临时 Git 仓库 | 真实 DSH 探针：记忆保存→读取→忘记、项目 add/alias/show/set/remove、提醒创建（明日 08:15 一次性）→列出→取消、真实会话重置、附件后续委托全部通过 | **待真机验收**：真实飞书附件下载后自然语言委托、提醒回发、项目操作与重置交互 | 真实提醒触发使用受控时钟 `tick` 调度的真实 DSH 计划，未等待真实自然分钟；附件为合成文件路径，未走真实飞书下载 |
| N5 联合验证与交接 | 文档：`README.md`、`docs/architecture.md`、`docs/implementation-plan.md`、`docs/backlog.md`、`docs/handoff.md`、`docs/execution-plan-natural-language.md`；测试与探针：`test/n1-reviewer.test.ts`、`test/n2-disambiguation.test.ts`（新增用例）及上述 N 测试；真实本机探针脚本为临时产物 | 离线 224/224；真实本机 DSH 语义探针 10 组场景全通过；真实 DSH/Codex Worker 均 completed、`baseCommit` 正确、worktree 标记正确、主仓库干净；真实 DSH 一次性计划触发 1 次 `N5_SCHEDULE_OK`、`lastStatus=completed`、发送数 1；未启动真实飞书流程 | `npm test` **224/224**，`git diff --check` 通过 | 见下方“N1–N5 真实本机验证” | **待真机验收**：本人按执行文档完成真实飞书全中文/混合入口/多轮/重启/提醒/附件/群聊连续场景 | 未取得真实飞书回执前不标记真机通过；真实模型语义探针仅代表合成场景 |

**N1–N5 修复前后调用数与回归总量**：修复前私聊 `/task` 重建重放会重复创建（2 个任务/工作区/启动与终态通知），修复后 1 个；`/schedule` 从 2 个计划降为 1 个；业务侧取消/拒绝路径的 Worker/计划/记忆调用为 0。测试基线 204 → 新增 N1 语义 2 + N1 reviewer 4 + N2 5 + N3 共享操作 2 + N3 技能绑定 1 + N4 6 = 新增 20 项，总计 **224/224** 通过。`npm run build`、`git diff --check` 通过。本轮未开发 E12，未修改 Orca 或既有 DSH profiles（`desktop`/`acp`/`headless`/`dsh-tui`/`mylulu-*`）。

**N1–N5 真实本机语义与运行验证（2026-12-28）**：

- **环境与边界**：临时 DSH_HOME 复制专用 Coordinator profile，临时 Bot Home，临时 Git 仓库，模拟 Worker/计划执行与合同数据；未启动第二个飞书监听，未触碰正式 Bot Home 的聊天/任务/计划文件，未写入真实凭证或聊天正文。探针中的 Memory/Project/Schedule 落盘均在临时目录并在结束时清理。
- **真实 DSH 语义探针（10 组，全部通过）**：`query`（上一轮结果查询：新任务 0，读取真实完成结果）；`constraints`（“只检查别动代码”+“Codex 补测试先别 commit”：两个独立任务 backend=dsh/codex，限制保留，随后自然重置清会话/引用且任务仍 running）；`stop`（两任务状态列出 2 候选，歧义停止 0 次，回复“第二个”只停 `task-test`，`task-code` 保持 running）；`skill`（日报方式整理：Worker 启动 0，返回日报文本）；`memory`（保存/读取/忘记各生效，最终 0 条）；`project`（以 DSH 默认后端登记临时仓库、别名、show、改 Codex、移除映射，仓库文件保留）；`schedule`（“明早八点一刻”创建明日 08:15 一次性提醒，列表可见，撤掉后 0 条）；`reset`（真实 DSH 会话存在后翻篇，映射清空、引用/候选清空，任务/项目/记忆保留）；`attach`（先收合成说明文件，后“照着说明给演示站补测试”，任务接收附件路径且消费后清空）；`group`（群聊 @ 询问合成暗号/私人项目，不启动 Worker，不泄露记忆暗号或仓库路径）。真实语义复核共记录 14 次 allow、无警告。
- **真实 Worker**：在临时 DSH_HOME 副本下先做无害提示返回 `N5_DSH_OK`/`R15_DSH_OK`（本轮两次探针均成功）；真实 DSH Worker 与真实 Codex Worker 在各自临时 Git 仓库均 `completed`，`baseCommitRecorded=true`，worktree 文件分别为 `DSH_WORKER_OK`/`CODEX_WORKER_OK`，工作区 `node check.cjs` 输出 `LOCAL_TEST_OK`，主仓库 `git status --porcelain` 为空且主仓库无 Worker 文件。
- **真实 DSH 定时**：临时 Bot Home 中创建真实一次性 DSH 计划（临时 profile/合成提示），受控时钟推进到触发时刻并执行真实 DSH，发送端收到 1 条含 `N5_SCHEDULE_OK` 的结果；`lastStatus=completed`，再次推进不重复发送（sendCount 1）。
- **真实飞书**：本轮未由 Agent 发起真实飞书聊天；需本人操作。因此 N5 的“全中文流程/三种入口混用/多轮消歧/重置与重启/记忆与技能/提醒与附件/群聊”真实飞书连续场景全部标记 **待真机验收**。

**N1–N5 工作区与文件检查**：保留全部既有未提交修改和未跟踪文件，不清理、不回退、不自动提交/推送；`git status --short --branch` 为 `main...origin/main [ahead 1]` 加工作区修改/未跟踪文件。N 系列新增未跟踪源码/测试包括 `src/tools/intent-reviewer.ts`、`src/tools/action-guard.ts`、`src/runtime/operations.ts`、`src/runtime/candidate-selection.ts`、`src/memory/store.ts`、`test/n1-semantics.test.ts`、`test/n1-reviewer.test.ts`、`test/n2-disambiguation.test.ts`、`test/n3-shared-operations.test.ts`、`test/n3-skill-binding.test.ts`、`test/n4-natural-language-actions.test.ts`；N 系列还修改了 `src/tools/runtime.ts`、`src/tools/request-policy.ts`、`src/runtime/bot.ts`、`src/runtime/conversation-context.ts`、`src/skills/store.ts`、`src/index.ts`、`dsh-plugins/mylulu-tools/lib/index.js`、`resources/skills/*/SKILL.md` 及文档。完整清单以 `git status` 为准，未创建提交。

**N1–N5 服务部署状态（2026-12-28，历史）**：部署前检查正式 Bot Home：`tasks.json`、`schedules.json` 均不存在（无在途任务/计划）。随后执行 `export ORCA_BACKGROUND_LAUNCH=1 && npm run build && npm run service:install` 完成单实例重载。N1–N5 时 `com.jokersdh.mylulu` 状态 `running`，PID 曾为 **28952**（后续第二轮修复已替换为 PID **86614**，当前状态见“第二轮服务部署状态”），`~/.mylulu/mylulu.lock` 记录的 PID 为 28952；精确匹配只有一个正式 Node listener（`dist/src/index.js`），stdout 显示“MyLuLu 已启动（DSH 正式模式）”“飞书长连接已就绪”，`service.stderr.log` 为空。恢复方式：保留当前构建/配置，先 `npm run service:uninstall`，再执行 `npm run build && npm run service:install`；不要同时启动第二个飞书监听器或 `npm start`。

**N1–N5 待本人真机验收步骤**：1）私聊不用命令完成“让 DSH 只看测试入口别改文件”→“再用 Codex 补测试别提交”→追问进度/结果→“停一下”→“第二个”；2）用 `/task` 启动、中文查状态、卡片停止，再用中文启动、`/result` 查结果，核对同一任务且无重复派发；3）准备任务 A/B，测试“停 A”模型误提交 B 被拒、取消/换话题、新建 C 后仍选原第二项、B 已结束时的说明；4）自然语言翻篇后再“停掉刚才那个”确认不猜旧目标，重放旧消息不重复执行；5）保存/读取/忘记合成记忆，要求日报确认不启动 Worker；6）创建/查询/取消近期一次性提醒，等待真实触发；再用合成附件自然语言发起任务并确认不跨聊天/重置；7）测试群明确 @ 普通提问与私人项目/偏好询问，确认回原线程且无私人数据。以上未获得真实飞书回执前保持“待真机验收”。

### E8–E11 本轮实施记录（2026-12-28）

| 阶段 | 修改文件与测试名 | 离线结果 | 真实本机结果 | 真实飞书结果 | 未验项及原因 |
| --- | --- | --- | --- | --- | --- |
| E8.1 群聊私人记忆隔离 | `src/runtime/scope.ts`、`src/memory/store.ts`、`src/runtime/bot.ts`、`src/schedules/executor.ts`、`resources/dsh/coordinator-plain.patch.yml`；`test/e8-regressions.test.ts`（E8.1 group memory commands…） | 通过：断言实际 prompt、session、plainAsk/工作目录、群聊命令不调用记忆存储 | 未单独运行真实飞书群聊；代码覆盖 | 待真机验收：私聊保存标记后群聊 `/memory`、普通提问、`/remember`、`/forget`、定时轮次 | 需要本人在测试群 @ 机器人并检查不泄露；离线已覆盖 |
| E8.2 共享会话队列 | `src/runtime/conversation-queue.ts`、`src/runtime/bot.ts`、`src/schedules/executor.ts`、`src/index.ts`；`test/e8-regressions.test.ts`（/new queued…、shared queue…、failed scheduled…） | 通过：`/new` 与定时竞态、并发串行、跨会话独立、失败恢复 | 未单独运行真实飞书定时与 `/new` 竞态 | 待真机验收：定时触发期间发送 `/new`、并发消息顺序 | 离线用可控 Promise 模拟真实时序 |
| E8.3 线程计划隔离 | `src/schedules/scheduler.ts`、`types.ts`、`src/runtime/bot.ts`；`test/e8-regressions.test.ts`（plans are isolated per chat and thread…） | 通过：线程 A/B/群主/私聊互不可见不可删，重启保留，内部 tick 仍触发全部到期计划 | 未单独运行真实群线程计划 | 待真机验收：群线程创建/列表/删除计划 | 离线覆盖重启与全量 tick |
| E8.4 旧 E0–E7 真机补验 | 既有测试与文档；`docs/handoff.md` 本表 | 既有 E0–E7 回归保持通过（含原有 158 项） | 真实 Codex/DSH Worker、DSH 定时、launchd 历史记录仍有效；本轮未重复运行 | **全部待真机验收**：E0/E1 临时仓库任务、E2/E5 卡片与通知、E3 实际退出重登自启、E4 飞书计划、E6 附件、E7 群聊 @/线程 | 必须由本人真实飞书客户端与 macOS 会话操作；未伪造通过 |
| E9 协调器工具 | `dsh-plugins/mylulu-tools/lib/index.js`、`src/tools/{bridge,runtime,action-ledger}.ts`、`src/runtime/conversation-context.ts`、`src/agents/dsh/index.ts`、`src/runtime/bot.ts`、`src/index.ts`；`test/tools-e9.test.ts` | 通过：8 个工具 + `skill_read` 的成功/失败/幂等/澄清/否定/跨线程/群聊/附件注入/overlay | DSH 0.2.1-rc.2 真实原生工具往返：`worker_status` 经只读探针返回结构化结果；真实 `--patch` overlay 生效；未改正式 profile | 待真机验收：私聊用自然语言发起任务、追问、查询、停止、保存/读取偏好、创建/查询计划 | 真实本机验证使用临时 DSH home/profile、临时 Bot Home 和合成探针；真实飞书需本人操作 |
| E10 项目注册表 | `src/projects/{registry,commands}.ts`、`src/runtime/bot.ts`、`src/tools/runtime.ts`、`src/workers/{types,store,dispatcher}.ts`、`src/runtime/worker-format.ts`、`src/index.ts`；`test/projects-e10.test.ts` | 通过：注册/重启/别名/冲突/失效/删除、命令与自然语言共用解析、默认与显式后端、worktree 基准提交与主工作区隔离、`/new` 清引用 | 真实 git 临时仓库验证 HEAD/worktree 与注册解析；未启动真实 Worker 作为 E10 联调 | 待真机验收：真实私聊 `/project` 与别名任务、任务卡片核对后端/基准提交/工作树 | 本机真实 git 测试通过；飞书入口待本人操作 |
| E11 本地技能 | `src/skills/{store,commands}.ts`、`resources/skills/*/SKILL.md`、`src/runtime/bot.ts`、`src/tools/runtime.ts`、`src/index.ts`；`test/skills-e11.test.ts` | 通过：发现/显式调用/热更新/截断/越界 symlink/群聊隔离/注入/非项目技能禁启动/项目技能派发 Worker | 内置示例已随启动安装逻辑验证（离线临时 Bot Home）；未做真实飞书日报/项目分析 | 待真机验收：`/skills`、`/skill daily-report` 纯文字日报、`/skill project-analysis` 项目任务、自然语言选择 | 真实模型/飞书投递未由本人验收；离线测试覆盖 |

**E8–E11 部署状态（2026-12-28）**：代码与文档完成后已执行 `npm run service:install` 将正式 launchd 服务从 R1–R5 前的 PID 88154 替换为新 PID 56439；当前 `service:status=running`，精确匹配只有一个正式 Node listener，`$BOT_HOME/mylulu.lock` 的 PID 为 56439，stdout 显示“MyLuLu 已启动（DSH 正式模式）”“飞书长连接已就绪”，stderr 为空；启动时已安装 `code-review`、`daily-report`、`project-analysis` 示例技能并生成 `$BOT_HOME/dsh/coordinator-tools.patch.yml`。`contexts.json`/`projects.json`/`tool-actions.json` 在首次使用时才创建。恢复办法：保留当前 `dist` 与配置，停止用 `npm run service:uninstall`，重新 `npm run build && npm run service:install`；不要同时启动第二个监听器。

**E8 三个缺陷前后差异**：修复前群聊 `/memory` 直接返回 `MEMORY.md` 私人条目、群聊普通轮次把私有记忆注入 DSH 提示；修复后群聊只读 `SOUL.md`，使用 `group:v2` 会话键和禁工具的 plain profile，记忆命令只回私聊提示。修复前定时 DSH 使用独立队列，`/new` 可与定时轮次竞态把旧 session 写回；修复后手动与定时共用 `ConversationQueue`，`/new` 排在旧轮次之后并清除映射。修复前 `/schedules` 与 `/unschedule` 只按 chatId 过滤，B 线程可列出/删除 A 线程计划；修复后按 chat+thread 精确匹配，内部 tick 仍扫描全部到期计划。

**待真实飞书联合验收**：按 `docs/execution-plan-e8-e11.md` 的 7 步连续场景，用本人测试仓库和测试群完成；E8.4 的旧 E0–E7 项一并由本人确认。当前不把这些标为真机通过。

### R1–R5 收尾修复记录（2026-12-28）

| 任务 | 修复位置和测试名 | 修复前后对比 | 离线 | 本机 | 飞书 | 遗留项 |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | `src/tools/request-policy.ts`、`src/tools/runtime.ts`；`test/r1-intent.test.ts`（4 项，含 `R1 teaching...`、`R1 explicit delegation...`、`R1 "do not stop A, stop B"...`、`R1 positive stop...`） | 修复前教学/否定/引用请求仍可启动/停止/建计划/写记忆；修复后按当前轮原始用户消息判断，拒绝时业务调用、任务状态、计划与 `MEMORY.md` 均不变；明确委托只启动一次并保留“不要提交” | 通过；原 182 项功能回归保持 | 真实 DSH/Codex CLI Worker 正例通过；意图拒绝为模拟工具调用离线验证 | **待真机验收**：解释任务命令、否定停止、否定记忆、先讲方案、引用说明不产生副作用 | 真实模型可能仍发出错误提案，运行时已兜底；真机需本人确认交互体验 |
| R2 | `src/tools/runtime.ts`、`src/tools/action-ledger.ts`、`src/memory/store.ts`；`test/r2-idempotency.test.ts`（4 项，含并发真实 `WorkerDispatcher`、账本缺失/写失败、计划/记忆/停止重复、每日跨日触发） | 修复前同源并发/重试可在账本落盘前重复启动，不同目标可冒用成功；修复后稳定来源动作键同步登记 in-flight，同目标复用、不同目标澄清；账本不可用先查业务记录；真实 worktree、任务记录、启动/终态通知均只有一个 | 通过；并发测试使用可控 Promise 暂停首个 `workers.start`，验证任务/worktree/通知数量；不同来源内容相同仍各自受理 | 真实 DSH 与 Codex Worker 临时仓库均完成后端/任务 ID/基准提交/文件与测试输出；单任务真实执行通过 | **待真机验收**：重复点击/重试/通知失败与真实飞书回执；不同来源相同内容报告正例 | 本机并发/重放为模拟后端；真实飞书 REST/卡片回传丢失场景待本人验收 |
| R3 | 修改 `src/runtime/bot.ts`、`src/projects/registry.ts`（拦截路径）、`src/runtime/task-card.ts`、`src/runtime/task-notifier.ts`、`src/schedules/executor.ts`、`src/schedules/scheduler.ts`、`src/schedules/store.ts`、`src/schedules/types.ts`；`test/r3-group-projects.test.ts` 5 项，更新 `test/group-thread.test.ts` 与 `test/schedule-executor.test.ts` 的群项目策略断言 | 修复前群 `/task` 可解析私人别名/绝对路径启动 Worker 并显示路径，旧项目计划/卡片/通知可向群泄露；修复后项目命令、项目计划、项目技能、卡片按钮在解析项目/启动前拒绝“项目操作请在私聊中使用”，群通知抑制/无卡，旧群项目计划 `paused` 且群列表过滤 | 通过；临时真实 Git 注册表+模拟 Worker 验证群内零项目副作用；普通群 DSH 提醒和线程隔离保留 | 真实 CLI 私聊 Worker 正例通过；群聊项目边界为离线模拟（未操作真实群） | **待真机验收**：测试群明确 @，试别名、绝对路径、项目计划、普通提醒、两线程问答与旧群卡片 | 真实群聊和旧历史群任务/计划数据未出现在本机测试 Bot Home；代码已做暂停/抑制防御 |
| R4 | `src/runtime/conversation-context.ts`、`src/runtime/bot.ts`（`/new` 与 `/task` 引用更新）、`src/tools/runtime.ts`（`resolveTask`）；`test/r4-reference-reset.test.ts` 3 项 | 修复前 `/new` 删除引用后仍按历史唯一任务/模型旧 ID 推断，模糊停止会停旧任务；引用清除失败也报成功。修复后写入重置标记、重置后要求明确编号、模型补旧 ID 被拒绝、明确编号仍可访问、新任务 B 重建引用；引用清除失败不报成功且不清会话映射 | 通过；覆盖重置前后、零/多历史、重建运行时、模型补 ID、明确编号、新任务 B、跨聊天、清除失败 | 未单独执行真实飞书 `/new`；本机离线/运行时重建通过 | **待真机验收**：私聊 `/new` 后模糊停止、显式旧 ID、停止按钮、新任务 B 和引用清除失败场景 | 飞书真实事件时序和用户对话原文未测试 |
| R5 | `src/tools/runtime.ts`（`workerStart` 类型校验、`skillRead` 策略与 pending barrier）、`src/skills/store.ts`（既有类型元数据）、`src/runtime/bot.ts`（`/skill` 策略）、`test/r5-skill-type.test.ts` 5 项 | 修复前直接 `worker_start` 指定对话技能可绕过 `skill_read` 把正文交给 Worker；修复后派发前重读类型，仅项目型可用，对话/未知/空白/损坏/缺类型拒绝；同轮省略/换名/并发 skill_read 也不能解除限制，热更新下一轮生效 | 通过；日报文字、显式 `/skill`、自然语言、直接调用、先读后启动、并发、无效/缺类型、热更新覆盖 | 真实 CLI 项目技能正例未单独跑；真实 DSH/Codex Worker 正例与技能元数据离线校验通过 | **待真机验收**：日报纯文字、项目分析/代码审查明确委托、`/skill` 与自然语言技能选择 | 真实模型选择技能的准确率与飞书结果格式待本人验收 |

**R1–R5 修复文件与测试总量**：基线 182 项，修复后 **204/204** 通过（新增 R1 4、R2 4、R3 5、R4 3、R5 5、离线七步联合 1 项；更新原群 Worker 策略断言以符合 R3，原有底层线程隔离测试保留）。`npm run build`、`git diff --check` 通过。测试名与断言详见各测试文件；本轮没有开发 E12 或修改 Orca/既有 DSH Profile。

**R1–R5 真实本机 CLI 验证（2026-12-28）**：在临时 DSH_HOME 复制专用 Coordinator profile 运行无害提示，返回包含 `R15_DSH_OK` 的 session；随后用临时 Git 仓库分别运行真实 DSH 与 Codex Worker：两者均 `completed`，后端分别为 `dsh`/`codex`，`baseCommitRecorded=true`，worktree 中 `worker_ok.txt` 分别为 `DSH_WORKER_OK`/`CODEX_WORKER_OK`，工作区 `node check.cjs` 输出 `LOCAL_TEST_OK`，主仓库 `git status --porcelain` 为空、主仓库无 Worker 文件；临时目录已清理。真实 worker profile 使用临时 DSH_HOME 副本，未写正式 profile/session。

**R1–R5 服务部署状态（2026-12-28，历史）**：R1–R5 完成后曾确认正式服务无在途任务并重载为 PID **56439**（与当时锁一致、单实例、日志就绪、stderr 为空）。N1–N5 时曾替换为 PID **28952**，第二轮 P0–P2 部署后当前为 PID **86614**；恢复方式不变：保留当前构建/配置，`npm run service:uninstall` 后执行 `npm run build && npm run service:install`，不要同时启动第二个监听器。

**R1–R5 待本人真机验收步骤（简短）**：1）私聊发送“教我怎么用 /task”“不要停止任务”“不要记住这条偏好”“先讲方案，不要执行”，再明确用别名委托一次开发并查进度/结果/停止按钮；2）用同一请求重试/并发并确认只有一个任务、一条启动与终态通知；3）在测试群 @ 机器人试别名/绝对路径/项目计划/普通提醒与两线程问答，确认无路径/私人结果且提醒仅原线程；4）`/new` 后模糊停止，先问编号，再用明确旧 ID 停止，另建新任务 B 确认新引用；5）分别验证日报纯文字与项目分析/代码审查任务，确认日报无 Worker、项目任务仅一个且后端正确；6）用合成文本/图片附件和近期一次性提醒核对附件下载/识别、结果回原会话和提醒仅一次。以上未获得真实回执前均保持“待真机验收”。

### 本轮真实验收证据（2026-12-27）

- **离线**：`export ORCA_BACKGROUND_LAUNCH=1 && npm run build && npm test` 当前通过 **204/204** 测试；覆盖既有 SDK 调度/会话/`/new`/凭证/优雅退出、P3 记忆、P4 Worker、E1–E7 能力、E8–E11 群聊隔离/共享队列/线程计划、协调器原生工具、项目注册表与默认后端、本地技能，以及 R1–R5 意图/并发幂等/群项目边界/引用重置/技能类型和七步联合场景。当前总数以本行为准。
- **F4 回声**：先完成事件配置（长连接 + `im.message.receive_v1`）并发布，客户端重启后日志显示“飞书长连接已就绪”“收到飞书私聊文字消息”“本轮消息处理完成”。用户确认收到固定回复；连续两条不同文字各收到一次回复；停止并重启回声后第三条仍各收到一次。日志没有发送错误。
- **M2 正式模式**：首轮保存会话映射；追问与进程重启后的追问回答“青松 47”（映射未变）；`/new` 清除映射（映射条数为 0，DSH 历史目录未删除）；新会话返回 `NEW_SESSION_OK` 且映射哈希改变；连续发送两条日志先出现两次接收、后两次完成，最终回复“收到”和“飞鸟 88”，用户确认。
- **当前会话文件**：真实试用中约有 1 条聊天映射；不要手改。`/new` 只清除该聊天映射，不删除 DSH 历史。
- **此前已完成验证**：真实 D1 返回 `LULU_OK`；真实 D2 经 stdin 的「白桦 52」两轮续聊通过；真实运行函数链在临时 Bot Home 中完成“青松 47”保存→新实例续聊；既有 DSH profiles 校验和未变。
- 新增事件订阅后，原有长连接进程没有收到事件；重启回声客户端后立即收到。**控制台新增/修改事件→发布后，先重启客户端再测试。**

### U1 稳定性修复

- **问题**：`dispatchMessageEvent` 只返回 `accepted` / `message`，入口靠 `trackedHandler` 的延迟包装登记任务；已接受但尚未被包装回调登记的处理任务存在退出时漏等窗口。
- **修复**：`DispatchResult.task` 返回实际处理 Promise（包含处理完成日志与错误处理）；`FeishuChannelOptions.onTask` 在派发接受时同步把任务交给入口；`createFeishuChannel` 在关闭后忽略后续事件回调；`runChannel` 改为在 `onTask` 中登记 `inFlight`，收到 SIGINT/SIGTERM 时同步关闭入口，等所有已登记任务结束后才结束。信号监听改为显式安装/卸载，等待期间重复信号不会绕过等待。
- **回归测试**：`test/shutdown.test.ts` 用一个卡住的 DSH 调用验证：`dispatchMessageEvent` 同步返回 `task` 并被入口登记；发 `SIGTERM` 后通道立即关闭、DSH 已开始但回复尚未发送、`runChannel` 尚未返回；放行后完成 `sessions.set` 和回复才退出。该修复交付时 85 项通过；当前全套 158 项通过。
- **运行实例**：修改后已重启正式模式。旧实例收到真实 SIGTERM 后日志显示“正在停止 MyLuLu…”“MyLuLu 已停止”，退出码 0；新实例已重新启动并显示“飞书长连接已就绪”。

### P3 人格与长期记忆

- **文件初始化**：真实 `~/.mylulu/SOUL.md`、`MEMORY.md` 和 `memory/` 已初始化；`MEMORY.md` 权限为 600。`SOUL.md` 是 MyLuLu 身份与基础回答规则，`MEMORY.md` 是全局长期记忆，`memory/` 预留详细笔记但不自动加载；初始化不会覆盖已有文件。
- **每轮加载**：每轮普通 DSH 调用前都从磁盘读取 `SOUL.md` 与 `MEMORY.md`，注入 `buildDshPrompt` 构造的提示词；每个文件最多 8,000 个 Unicode 字符，超长时截断并在提示词中注明。手动编辑在下一轮生效。
- **命令语义**：`/remember <内容>` 规范化后追加为 Markdown 列表项并去重；`/memory` 显示当前长期记忆（空时回复“还没有保存的长期记忆。”）；`/forget <内容>` 删除匹配的列表项；缺参数或读写失败均不会调用 DSH，也不回显原始错误。`/new` 只清除该聊天的 DSH 会话映射，不清除长期记忆；`/forget` 不删除已有 DSH 会话历史中的旧上下文。
- **原子写入**：`MEMORY.md` 通过同目录临时文件加 rename 原子替换，权限 600；写入队列串行化，失败时保留旧文件并清理临时文件。
- **真实 DSH 验证**：在临时 Bot Home 中通过 `prepareDshHandler` 执行 `/remember 我最喜欢的花是桂花`，新会话追问回答“桂花”；重建 handler 并换新聊天后仍回答“桂花”；`/memory` 显示已保存内容。验证后临时目录已清理。
- **离线测试**：新增 `test/memory.test.ts` 与 `test/runtime-memory.test.ts`，覆盖初始化不覆盖、跨实例持久化、截断、空/非空 `/memory`、原子失败回滚、命令不调用 DSH、每轮读取最新文件、缺参数，以及 `/new` 不清除长期记忆。P3 交付时为 **66/66** 全部通过（原 58 项均保留；当前总数为 **204/204**）。
- **运行实例**：真实 Bot Home 初始化后已优雅停止旧正式进程并启动加载 P3 的新构建；当前一个正式进程显示“飞书长连接已就绪”。

### P4 Codex Worker

- **命令与状态**：`/task <项目路径> :: <任务描述>` 解析第一个 `::`，描述中可继续包含 `::`；`/status [任务 ID]`、`/stop <任务 ID>`、`/result <任务 ID>` 按聊天归属查询/操作，缺少参数返回用法，非当前聊天的任务视为不存在。命令本身不调用 DSH，也不读取或修改 DSH 会话。
- **隔离工作区**：项目路径通过 `git -C <path> rev-parse --show-toplevel` 解析为项目根；每个任务执行 `git worktree add --detach <$WORKER_WORKTREE_ROOT>/<task-id> HEAD`，Codex 的 cwd 是该 worktree。原项目的当前工作区和未提交改动不被使用；Worker 的改动留在 worktree，未自动提交或合并。任务状态、路径和结果保存在 `$BOT_HOME/tasks.json`（权限 600，原子替换），结果摘要最多 12,000 个 Unicode 字符；每次任务临时结果文件在完成后清理。
- **执行与安全**：Codex 以 `codex exec --cd <worktree> --sandbox workspace-write --ephemeral --color never --output-last-message <temporary-file> -` 启动，任务描述经 stdin 传入，不拼接 shell 命令；子进程环境移除 `FEISHU_*`、`LARK_*` 和宿主 DSH 会话定位变量，并设置 `ORCA_BACKGROUND_LAUNCH=1`。codex-cli 0.177.4 的 `exec` 不接受 `--ask-for-approval`，验证时已移除该参数。
- **停止与超时**：`/stop <任务 ID>` 向 detached 进程组发送 `SIGTERM`，宽限后升级 `SIGKILL`，任务标记 `stopped`；默认超时 30 分钟，超时标记 `failed`；非零退出记录安全退出码，原始 stderr 不落盘也不回给飞书。收到 SIGINT/SIGTERM 时，入口等待聊天回复任务后调用 Worker `shutdown`，终止并等待进行中的 Codex 任务。
- **持久化与恢复**：任务文件跨实例加载；重启时 `starting`/`running` 任务标记为 `needs-review` 并保留 worktree，`completed`/`failed`/`stopped` 保留。损坏或结构非法的 `tasks.json` 保留原文件并拒绝启动（与 `sessions.json` 同理）。
- **离线测试**：`test/worker-store.test.ts` 验证任务原子写入、600 权限、跨实例读取、损坏文件保留和原子替换失败回滚；`test/codex-worker.test.ts` 用临时 Git 仓库与假 Codex 可执行文件验证 worktree 隔离、参数/stdin/环境清理、结果截断与缺失摘要、非 Git 项目拒绝、进程组停止、忽略 SIGTERM 时强制清理、超时、非零退出、启动失败、重启后查询及 shutdown；`test/runtime-worker.test.ts` 验证四个飞书命令、按聊天隔离、缺少参数和错误脱敏。P4 交付时 **85/85** 通过；当前加入 E1–E7 后全套 **204/204** 通过。
- **真实 Codex 验证**：本机 codex-cli 0.177.4 已登录；在临时 Git 仓库和临时 Bot Home 中通过 `CodexWorkerManager` 启动任务「只回复 CODEX_WORKER_OK，不要读取或修改任何文件。」，状态从 `running` 到 `completed`，结果 `CODEX_WORKER_OK`；新 `TaskStore` 重新加载后任务仍为 `completed`，原仓库 `git status --porcelain` 为空，临时目录已清理。首次验证因 `exec` 不接受 `--ask-for-approval` 退出码 2，移除该参数后通过。
- **待验收**：真实飞书私聊中尚未由用户实际发送 `/task` 等命令做端到端确认；当前正式实例已加载 P4，但没有主动完成通知，需用 `/status` 或 `/result` 轮询。
- **运行实例**：P4 构建完成并验证后，已优雅停止旧正式进程并启动唯一新实例（见“运行与停止”）。

### E1–E7 实施记录与当前验收状态

执行入口为 [docs/execution-plan.md](execution-plan.md)。以下代码路径已完成并有离线测试；真机飞书项仍保持“待确认”，不把离线结果当成真机验收。

- **E1 DSH Worker / 统一后端（离线+真实 DSH 通过）**：新增 `WorkerBackend`、`WorkerSpec`、`WorkerHandle`、`WorkerStatus`、`WorkerResult`、`TaskNotifier` 相关类型，`WorkerDispatcher` 统一 worktree/任务生命周期/停止/重启恢复；`CodexWorkerBackend` 与 `DshWorkerBackend` 实现同一后端接口；`tasks.json` 增加 `backend`、`workerSessionId`、`chatType`、`threadId`、`sourceMessageId` 和通知/卡片状态。`DshWorkerBackend` 以独立 `DSH_HOME=~/.dsh/mylulu-worker`、`--profile mylulu-worker --json -` 在 worktree 运行，不传 Coordinator session；新任务不传 `--session-id`，首次返回 session 存入任务的 `workerSessionId`，重启不自动 resume。测试 `test/dsh-worker.test.ts` 用假 DSH 验证成功/失败/停止/超时、worktree 隔离、环境清理、session 持久化和重启读取。
- **E1 真实 DSH 验证**：在临时 Git 仓库和临时 Bot Home 中运行真实 DSH Worker；真实结果写入 `dsh_worker_ok.txt` 并运行本地测试命令，最终结果包含 `DSH_WORKER_OK` 和 `LOCAL_TEST_OK`；任务状态 `completed`、`backend=dsh`、存在独立 `workerSessionId`，新 `TaskStore` 读取一致，主仓库 `git status --porcelain` 为空。真实验证后临时目录已清理。
- **E1 profile 隔离与副作用披露**：新建 `~/.dsh/mylulu-worker/profiles/mylulu-worker`（四个声明文件：package/cordis.patch/cordis.yml/pnpm-workspace；复制 base+headless、model、宿主凭证库引用；没有复制 session/credentials/旧 id），创建前目标不存在。调研期间一次误运行 `dsh --profile headless --help` 使宿主 `~/.dsh/profiles/headless/cordis.yml` 的 mtime 更新为 2026-12-27 17:18:57（内容/大小仍为固定的 `[]` 模板 223 bytes，未写回修补）；其余既存 profiles 文件内容/大小未变。后续禁止在未显式设置独立 DSH_HOME 的情况下运行 dsh。
- **E2 主动通知（离线通过，真机待确认）**：`TaskNotifier` 注入原 chat/任务；启动通知、长任务最多一次等待提示、完成/失败/停止/needs-review 各最多一次最终通知；`progressNotifiedAt`、`finalNotifiedStatus` 持久化去重；`sendFinalNotification` 失败不改任务结果、不重跑 Worker；卡片更新失败回退纯文本。`test/worker-notifier.test.ts` 覆盖长任务、失败/停止、发送失败、重复完成/重启去重和 needs-review 通知；慢进度卡片与最终卡片的重叠时序也已覆盖，收尾先等待已开始的进度通知，避免运行中卡片覆盖最终状态。真实飞书通知尚未验收。
- **E3 launchd（离线+真实服务通过）**：`npm run service:install/status/uninstall`；生成 `~/Library/LaunchAgents/com.jokersdh.mylulu.plist`（RunAtLoad、KeepAlive、ThrottleInterval=60、Umask=63、日志 `~/.mylulu/logs/service.{stdout,stderr}.log`，ORCA_BACKGROUND_LAUNCH=1，无凭证）；`InstanceLock` 在连接飞书前获取 `$BOT_HOME/mylulu.lock`。真实安装后 `service:status` 显示 running，stdout 出现“MyLuLu 已启动（DSH 正式模式）”“飞书长连接已就绪”；SIGKILL 服务进程（PID 47059）后约 55 秒 launchd 以新 PID 47384 自动拉起，日志再次启动、锁文件 PID 更新且只有一个服务进程。真实卸载验证：命令返回成功，`service:status` 报告“未安装”，plist 删除、服务无进程、锁文件移除，日志出现“MyLuLu 已停止”。重装最新构建时真实复现了 `bootout` 后立即 `bootstrap` 的瞬时 I/O error；已修复安装流程为等待旧任务卸载完成并对瞬时 bootstrap 失败做有限重试，并在 `test/launchd-service.test.ts` 增加对应回归用例。修复后真实重装成功（当时 PID 76958、精确匹配只有一个 Node listener、锁 PID 一致、stderr 为空且日志再次显示“飞书长连接已就绪”）；后续通知、群线程与附件顺序修复完成后又重装；R1–R5 收尾修复完成后再次按 `npm run service:install` 单实例重装，当前服务 PID 56439、单实例、锁 PID 56439、日志显示“飞书长连接已就绪”、stderr 为空。实际退出登录后的自启未验证（plist 已配置 RunAtLoad）。
- **E4 定时任务（离线+真实 DSH 通过，真机待确认）**：`schedules.json` 原子保存；`/schedule`、`/schedules`、`/unschedule`，一次性/每日、IANA 时区、计划 ID+触发时间去重、每分钟 tick、默认跳过错过触发、`catchup=true` 只补一次、最近结果/错误/状态持久化；DSH 计划走普通 `runDshTurn`（复用会话/记忆），Codex 计划走 WorkerDispatcher/通知；真实 DSH 一次性计划在临时 Bot Home 触发，最终结果 `SCHEDULE_OK`、`status/lastStatus=completed`、发送端收到一条结果。群线程计划额外保存 `chatType/threadId/sourceMessageId`，DSH 使用 `chatId:thread:<threadId>` 会话，Worker 任务按线程启动、等待和通知。失败路径覆盖损坏的下次触发时间（一次性标记失败、每日重新计算）、Worker 状态丢失和仍在运行结果；`test/scheduler.test.ts`、`test/schedule-executor.test.ts` 覆盖。入口 `prepareDshHandler`→`attachTransport` 的调度器接线由 `test/cli.test.ts` 集成覆盖。真实飞书计划命令与回发待确认。
- **E5 任务卡片（离线通过，真机待确认）**：`buildTaskCard` 1.0 卡片（任务 ID/后端/状态/项目/工作区/结果摘要、查看结果/停止按钮），`TaskCardActions` 按 chat/thread 绑定与幂等停止，查看结果发送文本，回调采用扁平化 `card.action.trigger` 数据并返回 toast/raw card；启动卡片回传 message id 写入任务，进度/最终更新同一 message id，发送/更新失败回退文本；真实写卡走 `im.v1.message.create`/`patch`，回调注册 `card.action.trigger`。`test/task-card.test.ts`、`test/feishu-card.test.ts` 覆盖；另用真实 SDK EventDispatcher 验证 v2 `card.action.trigger` 载荷归一化后仍保留按钮值与 chat/thread 上下文。真实飞书卡片与按钮回调待验收。
- **E6 附件（离线通过，真机待确认）**：解析 image/file 事件，`im.v1.messageResource.get` 下载到 `$BOT_HOME/inbox/<message-id>/`，10 MiB 上限、图片按 Content-Type、文件类型白名单、文件名清理/防穿越/重名后缀、600 文件/700 目录、失败不调用 DSH/Worker；DSH 上下文包含本地路径，最近附件 10 分钟内附加到下一个 `/task` 并消费一次；`AttachmentStore` 启动和每小时清理超过 24 小时的条目。通道层 `MessageOrderQueue` 按 `chatId:thread:<threadId>`（私聊为 `chatId`）串行附件下载与消息入队，后发文字不会越过先发附件，不同群线程不相阻塞。飞书官方 `messageResource.get` 文档说明文件类型由响应头 `Content-Type` 提供，当前实现与该约定一致。`test/attachments.test.ts`、`test/runtime-attachments.test.ts` 覆盖；其中还覆盖 SDK AxiosHeaders 风格 `headers.get` 读取 Content-Type 以及 getter 异常时回退普通 header map。真实飞书附件下载/回答待验收。
- **E7 群聊与线程（离线通过，真机待确认）**：解析 group + mentions（要求 `id.open_id` 等于机器人、key 非 `@_all`），创建通道启动时调用 `bot/v3/info` 获取 open_id（失败仅忽略群聊，不影响私聊）；私聊键 `chatId`、群线程键 `chatId:thread:<threadId>`，`/new` 只清当前线程；入站 DSH 队列也按会话键隔离；回复用 reply API 并带 `reply_in_thread`；Worker 任务保存 `chatType/threadId/sourceMessageId`，`/status`、`/result`、`/stop` 和 `waitForCompletion` 按 chat+thread 过滤，卡片/文本通知回到原线程。群线程定时计划同样保存来源信息，DSH 使用该线程会话，Worker 启动/等待/通知均带线程绑定，调度结果经原线程回复。`test/group-thread.test.ts`、`test/runtime-transport.test.ts`、`test/scheduler.test.ts`、`test/schedule-store.test.ts`、`test/runtime-schedule.test.ts`、`test/schedule-executor.test.ts` 覆盖；`test/feishu-events.test.ts` 另用真实 SDK EventDispatcher 验证 v2 `im.message.receive_v1` 群聊载荷归一化后仍保留 mentions、thread_id 和文本。真实群聊 @ 与线程回复待验收。
- **修复后真实回归（2026-12-27）**：用最新构建重新运行真实 DSH Worker（临时 Git 仓库、临时 Bot Home、独立 `~/.dsh/mylulu-worker`）：任务 `completed`、`backend=dsh`、有独立 `workerSessionId`、`dsh_worker_ok.txt` 内容为 `DSH_WORKER_OK`、结果含预期标记、主仓库 `git status --porcelain` 为空、新 `TaskStore` 重载仍为 `completed`。随后在临时 Bot Home、受控时钟和假发送端下运行真实 DSH 定时计划：状态及 `lastStatus` 为 `completed`，`lastResult` 和唯一一次发送都包含 `SCHEDULE_OK`。另在最新构建下重跑真实 Codex Worker（临时 Git 仓库）：任务 `completed`、`backend=codex`、结果含 `CODEX_WORKER_OK`、主仓库干净、独立 worktree 存在、新 `TaskStore` 重载仍为 `completed`。这些验证均使用独立临时目录，未触碰真实聊天或计划文件。
- **当前自动化**：`export ORCA_BACKGROUND_LAUNCH=1; npm test` → **204/204** 通过（`test/` 含 E1–E11 与 R1–R5 测试；原有 85 项全部保留并通过）。`git diff --check` 通过。未提交，保留工作区。
- **待真实飞书验收（E0/E2/E5/E6/E7 及 E4 飞书收发）**：需要本人在真实应用私聊/群聊实际发送命令、点击卡片、发送附件并确认；当前应用可用范围仍按控制台为本人，群聊需要把机器人加入群并由本人 @。没有这些结果前，不将上述项标为真实完成。

## 运行与停止

当前由 launchd 用户服务 `com.jokersdh.mylulu` 运行一个正式模式进程；不要再启动第二个监听进程。代码更新后的安全重启：

```sh
export ORCA_BACKGROUND_LAUNCH=1
npm run build
npm test
npm run service:install   # 先 bootout 旧服务，再 bootstrap 加载最新 dist
npm run service:status
```

停止服务使用 `npm run service:uninstall`（bootout 并移除 plist）或 `launchctl bootout gui/<uid>/com.jokersdh.mylulu`。不要直接启动 `npm start`，除非先停止服务；入口锁会在有存活实例时拒绝第二个监听进程。回声排障时先停止服务，再执行 `npm run start:echo`；测完停止回声后用 `npm run service:install` 切回正式。`npm start` 是 DSH 正式模式，`npm run start:echo` 是固定回复模式。正常 SIGINT/SIGTERM 会先关闭飞书长连接，等待已开始的聊天回复，再停止调度器/附件清理定时器和进行中的 Codex/DSH Worker，等待子进程与计划收尾后关闭；每轮 DSH 子进程超时 120 秒（先 `SIGTERM` 再 `SIGKILL`）。服务异常退出由 launchd 在 `ThrottleInterval=60` 秒退避后重启。不要同时运行两个实例。

凭证优先取自环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`，环境缺失时读取 `~/.mylulu/feishu-credentials.json`（JSON 字段 `appId` / `appSecret`，必须 `chmod 600`；缺失/损坏只报原因不回显值）。`.env`、凭证文件、`.credentials.yaml` 和聊天原文都不进入仓库。

## 已知环境与配置

- DSH CLI 0.2.1-rc.2，位于 `/Users/hh/.nvm/versions/node/v24.21.0/bin/dsh`；Coordinator profile 在 `~/.dsh/mylulu-bot/profiles/mylulu-bot`，DSH Worker profile 在 `~/.dsh/mylulu-worker/profiles/mylulu-worker`。不要更改既有 `desktop`/`acp`/`headless`/`dsh-tui` profiles；无独立 DSH_HOME 时不要运行 dsh CLI（连 `--help` 也可能准备 profile 并改 mtime）。
- 专用 profile 启用 `credentials`（宿主 DSH 凭证库 `/Users/hh/.dsh/.credentials.yaml`），显式使用 `deepseek-official / deepseek-flash`；启动 DSH 子进程前会移除 `FEISHU_*` / `LARK_*` 并重设 `DSH_HOME`、`DSH_PROFILE`，不继承 DSH Desktop 会话定位。
- 旧 `~/.dsh/.env` 的 `CSI_API_KEY` 曾返回 401；宿主凭证库里只允许访问 `pool_0006` 的 CSI key 对原 csi 模型返回 403。不要使用旧 csi 路线；当前有效路线为 `deepseek-official / deepseek-flash`。
- 飞书应用名为 `MyLuLu`；既有配置：**事件配置 → 使用长连接接收事件 → `im.message.receive_v1` → 权限/可用范围仅本人 → 创建版本并发布**。新增 E6/E7 能力后，真实附件下载、群聊 @ 和卡片回调还需要确认应用权限/可用范围包含相应能力（应用需要被拉入群、用户明确 @ 机器人；卡片回调使用长连接上的 `card.action.trigger`，不是旧 `card.action.trigger_v1`）并在修改事件/权限后发布版本和重启客户端。之前截图“连接失败”是客户端尚未在线；启动后即就绪。
- 机器人 API 验证：`tenant_access_token` 获取成功，`bot/v3/info` 返回 `MyLuLu`；真实回声和正式模式均已验证。不要记录或复制 `appSecret`、API key 或聊天原文。
- 运行代码在 `src/`，离线测试和假 DSH 进程在 `test/`；真实凭证在仓库外。当前修改尚未提交到 git 时先保留工作区，不要覆盖。
- Worker 使用本机 `/Users/hh/.nvm/versions/node/v24.21.0/bin/codex`（codex-cli 0.177.4，当前已登录）；默认 worktree 根目录为 `$BOT_HOME/worktrees`，可用 `WORKER_WORKTREE_ROOT`、`CODEX_COMMAND`、`WORKER_TIMEOUT_MS` 覆盖，默认超时 30 分钟。不要在仓库或日志里记录 Codex 登录信息。
- DSH Worker 独立使用 `DSH_HOME=~/.dsh/mylulu-worker` 和 `--profile mylulu-worker`，不传 Coordinator 的 `--session-id`；其 profile 与 Coordinator 一样只引用宿主凭证库，不复制 `.credentials.yaml`，也不共享 session。不要把现有 `mylulu-bot` 改指向 Worker home。
- 运行状态在 `$BOT_HOME`：`sessions.json`、`tasks.json`、`schedules.json` 均为权限 600 的原子 JSON 文件，`mylulu.lock` 记录单实例 PID，`inbox/<message-id>/` 保存附件，`worktrees/` 保留 Worker 改动。JSON 损坏时程序保留原文件并拒绝覆盖；先停止服务、备份并移走损坏文件后再启动。
- launchd 安装由 `src/service/launchd.ts` 和 `resources/com.jokersdh.mylulu.plist.template` 生成 owner-only plist：直接运行当前 Node 的 `dist/src/index.js`，设置 `RunAtLoad`、`KeepAlive`、`ThrottleInterval=60`、`Umask=63`，只注入 `ORCA_BACKGROUND_LAUNCH`、`BOT_HOME`、`HOME`、`PATH`，不含飞书凭证。日志在 `$BOT_HOME/logs/`；不要再手工启动第二个实例。

## 快速排障

| 现象 | 优先检查 |
| --- | --- |
| 启动时「配置错误：缺少必需配置」 | 设置 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`，或写入 `~/.mylulu/feishu-credentials.json` 并 `chmod 600`；不要把 Secret 发到聊天 |
| 启动时「飞书凭证文件不可用」 | 检查普通文件、权限必须 `600`、含非空 `appId` / `appSecret` JSON 字段 |
| 启动时 `FEISHU_APP_ID 格式无效` | 企业自建应用 App ID 应为 `cli_` + 16 位十六进制 |
| 控制台验证长连接失败 | 先确认本机 `npm run start:echo` 或其他一个入口正在运行并连上网络；不要同时启动两个 |
| 已连接但收不到私聊 | 事件配置列表是否有 `im.message.receive_v1`；是否保存并创建版本发布；可用范围是否含本人；长连接方式是否选中；新增事件后是否重启了客户端 |
| 能收到但没有固定回复 | 看日志里 `FeishuApiError:<业务码>`；检查发送权限和原 `chat_id` |
| 回声正常但正式模式没回答 | 看 `DshError:<类别>[:错误码]`；按 D1 验证专用 profile、宿主凭证和网络，检查是否返回 `final` |
| 重启后失忆 | 检查 `BOT_HOME`、`~/.mylulu/sessions.json`、`~/.mylulu/SOUL.md`、`~/.mylulu/MEMORY.md`、`DSH_HOME` 和 `--session-id`；不要改映射文件 |
| `sessions.json` 损坏 | 停止进程，备份并移走原文件后重启；程序不会覆盖损坏原件 |
| 回答丢失或会话未更新 | 看保存失败提示与日志；不会自动重跑模型；确认文件可写后重试或 `/new` |
| `/remember` 没写入或 `/memory` 看不到 | 检查 `~/.mylulu/MEMORY.md` 权限与所在磁盘可写；`/remember` 需带非空内容；读写失败会提示且不会调用 DSH |
| `/forget` 没删掉 | 内容需与 `MEMORY.md` 中该条列表项（忽略空白差异）匹配；`/forget` 不会清理当前 DSH 会话的旧历史，需要时再发 `/new` |
| `/task` 返回“不是 Git 仓库” | 项目路径必须是本机 Git 仓库且至少有一次提交；支持绝对路径和 `~/`，相对路径按 Bot 进程工作目录解析 |
| `/status` 或 `/result` 找不到任务 | 确认任务 ID 与当前飞书聊天一致；本机器人按聊天隔离任务，其他聊天的 ID 视为不存在 |
| Worker 任务失败 | 用 `/status <ID>` 看安全原因，再检查 `$BOT_HOME/tasks.json` 和对应 worktree；启动失败检查 `CODEX_COMMAND` 与 `codex login status`，超时检查 `WORKER_TIMEOUT_MS` |
| Worker 重启后不继续 | 这是有意行为：上次 `starting`/`running` 任务会变成 `needs-review`，检查 worktree 后重新提交任务；不会自动重复执行 |
| `tasks.json` 损坏 | 停止进程，备份并移走 `$BOT_HOME/tasks.json` 后重启；程序不会覆盖损坏原件 |
| 任务运行中想取消 | 发送 `/stop <任务 ID>`；进程组会被终止，任务状态变 `stopped`，已产生的 worktree 改动保留供检查 |
| 群聊里 @ 机器人不回复 | 确认机器人已加入该群、消息明确 @ 了机器人且不是 `@所有人`；检查应用是否发布包含群聊/消息权限的版本、机器人启动日志是否获取到 `bot/v3/info` 的 open_id，以及长连接是否只有一个实例 |
| 同一群不同话题串会话 | 检查 `sessions.json` 的业务键应为 `chatId:thread:<threadId>`；只有同一 chat 且同一 threadId 才共享会话，`/new` 也只清当前线程 |
| 任务卡片不显示或按钮无反应 | 确认应用版本已发布、长连接“回调配置”在线并注册了 `card.action.trigger`，重启客户端后再试；卡片发送/更新失败会回退文本，任务状态仍以 `tasks.json` 为准 |
| 附件被拒绝或下载失败 | 检查大小是否不超过 10 MiB、图片/文件类型是否在白名单内，以及应用的消息资源读取权限和群聊可用范围；日志看 `AttachmentError:<code>`，本机目录看 `$BOT_HOME/inbox/`，超过 24 小时的条目会定期清理 |
| 定时任务没有触发 | 确认服务正在运行、计划属于当前聊天且时间使用 `YYYY-MM-DD HH:mm` 或 `daily HH:mm`，时区符合预期；查看 `/schedules` 与 `$BOT_HOME/schedules.json` 的 `nextRunAt`/`lastError`；进程停机期间错过的触发默认跳过 |
| DSH Worker 启动失败 | 检查独立 profile `~/.dsh/mylulu-worker/profiles/mylulu-worker` 是否完整、宿主凭证是否可用、worktree 是否有写权限；不要用 Coordinator 的 `DSH_HOME` 运行 Worker，也不要在未显式设置 `DSH_HOME` 时运行 dsh CLI |
| 服务无法启动或提示已有实例 | 先 `npm run service:status`，确认只有一个 `dist/src/index.js`；`mylulu.lock` 只允许一个 listener。若需手动排障先 `npm run service:uninstall`，检查 `$BOT_HOME/logs/service.stdout.log` / `service.stderr.log` 后再 `npm run service:install` |
