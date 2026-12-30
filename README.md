# MyLuLu

**[LuLu 飞书试用指南](docs/lulu-user-guide.md)** 提供可直接发送的中文示例、任务选择方法和常见问题。
**[Computer Executor 与 Ticket 实施计划](docs/execution-plan-ticket-computer.md)** 定义全电脑操作、Ticket 生命周期和统一 Outbox 的下一阶段开发。

运行在个人电脑上的飞书助手。支持私聊和 @ 群聊、DSH 多轮对话、长期记忆、Codex/DSH Worker、直接操作指定目录的 Computer Executor、Ticket/Assignment 生命周期、统一 Outbox、任务卡片、附件、定时计划、项目注册表、本地 Markdown 技能、协调器自然语言工具和 macOS launchd 后台常驻。

## 当前状态

v0.1/v0.2 已通过真实飞书私聊和本机 DSH 验收（2026-12-27）；P3–P9、E1–E11、R1–R5、N1–N5、第二轮 P0–P2 修复以及 **C1–C5** 已实现；按验收意见补齐真正由 `mylulu-computer` DSH Session 自主执行的 **DshComputerBackend**，当前自动化测试 **308/308** 通过。真实 Codex、真实 DSH Worker、真实 DSH 定时计划、真实 DSH 原生工具往返、真实 DSH 连续自然语言对话和 launchd 服务已验证；Computer Executor 的 ops 快速路径和 DSH Computer 真实临时目录多步任务（列目录→创建→读取→运行测试→根据测试结果创建 summary→同 Session 继续检查日志/测试）均已在本机通过，主项目和 Bot Home 无异常改动。真实飞书端 `/task`、任务卡片、附件、群聊 @、E8 群聊隔离、N1–N5/第二轮连续自然语言流程以及 Computer ops/DSH/继续任务/停止任务/结果查询仍需本人真机验收。详细证据和未验证项见 [交接记录](docs/handoff.md) 与 [C1–C5 验收意见](docs/review-c1-c5.md)。

| 版本 | 交付目标 | 当前状态 |
| --- | --- | --- |
| v0.1 | 飞书私聊收发固定回复，无需 DSH | 已完成：真实飞书回声，含重启后收发 |
| v0.2 | 真实 DSH 对话、重启续聊、`/new` | 已完成：真实飞书到 DSH 多轮、重启续聊、`/new` 和连续发送 |
| v0.3 | 根据实际使用反馈逐项改进 | 待试用，按 [反馈清单](docs/backlog.md) 迭代 |
| P3 | 人格与长期记忆 | 已完成：`SOUL.md` / `MEMORY.md`、记忆命令和重启加载 |
| P4 | Codex Worker | 已实现：隔离 worktree、任务持久化、停止与结果查询；等待飞书端 E0 试用确认 |
| P5 | DSH Worker 与统一后端 | 离线通过；真实 DSH 临时仓库验证通过；飞书端 `--backend=dsh` 待真机确认 |
| P6 | Worker 主动通知 | 离线通过；启动卡片、一次等待提示、最终通知/纯文本回退；真机待确认 |
| P7 | macOS launchd 常驻 | 离线通过；真实安装、运行、SIGKILL 自动恢复、卸载与重装已验证；实际重新登录自启待验证 |
| P8 | 一次性/每日定时任务 | 离线通过；真实 DSH 计划触发通过；真机飞书收发待确认 |
| P9-A | 任务卡片 | 离线通过：同一消息更新、查看结果/停止按钮、chat 绑定和幂等；真机待确认 |
| P9-B | 飞书附件 | 离线通过：图片/文件下载、大小与类型限制、上下文、清理；真机待确认 |
| P9-C | 群聊与线程 | 离线通过：仅 @ 触发、线程会话隔离、任务线程绑定、线程回复；真机待确认 |
| E8 | 群聊隔离、共享队列、计划线程隔离 | 离线 6 项回归通过：群聊不读私人记忆、定时与 `/new` 共用队列、计划按 chat+thread 隔离；真机待确认 |
| E9 | 协调器原生工具 | 离线通过；真实 DSH 原生工具 `worker_status` 往返通过；飞书自然语言验收待确认 |
| E10 | 项目别名与默认后端 | 离线+真实 Git worktree 基准验证通过；飞书项目流程待确认 |
| E11 | 本地 Markdown 技能 | 离线通过；内置 `code-review`、`daily-report`、`project-analysis`；飞书日报/项目分析待确认 |
| R1–R5 | E8–E11 收尾修复 | 离线通过：意图拒绝/允许、同源并发幂等、群聊项目私有边界、`/new` 引用重置、技能类型统一限制；真机待确认 |
| N1–N5 | 中文自然语言交互 | 离线 224 项通过：语义复核、候选消歧、共享业务操作与重放、自然语言记忆/项目/提醒/技能/会话/附件；本机真实 DSH 语义探针、真实 DSH/Codex Worker 和真实定时触发通过；真实飞书连续流程待本人确认 |
| 第二轮验收修复（P0–P2） | 上下文完整性、澄清快照、项目登记字段 | 离线 **241/241** 通过（任务列表顺序修复后）；未授权/被拒操作不污染上下文；待选与复核快照保持到成功后；项目 add 原子写入别名/后端/描述。真实 DSH 连续对话 + 同义表达 + 负例通过；真实 DSH/Codex Worker 与真实定时触发通过；真实飞书待本人确认 |
| C1 | Computer Executor（ops + DSH） | 离线 **308/308** 全量通过：Computer ops 支持非 Git/Desktop 风格/带空格/绝对/`~/` 路径、结构化 list/read/write/command 与路径/shell 限制；新增 `DshComputerBackend` 使用独立 `~/.dsh/mylulu-computer` / `mylulu-computer` profile、每个 Ticket 独立 DSH Session、cwd=Ticket workDirectory、自主多步执行、同 Session follow-up、waiting/blocked/ready/failed/dropped Report、停止/超时/进程组/needs-review；真实临时目录连续多步任务和同 Session 续跑通过；真实飞书待本人确认 |
| C2 | Ticket / Assignment | 离线通过：Ticket/Assignment/Mandate/WorkerReport、旧 tasks.json 兼容、单运行 Assignment、重试新 Assignment、历史 Report 保留、显式后端切换、重启 needs-review、等待/阻塞恢复、原命令/卡片兼容；真实 DSH/Codex Worker 回归通过；真实飞书待本人确认 |
| C3 | 统一 Outbox | 离线 20+1 项通过：稳定消息 ID、普通回复/任务通知/计划回执/卡片更新、按错误类型重试、断线保留、channel-gone、同 Ticket 终态去重、卡片失败文本回退、重启恢复、投递失败不重跑 Worker；真实飞书断线/重试待本人确认 |
| C4 | Ticket 后续消息与订阅 | 离线 9 项通过：原 Thread 订阅、运行中补充需求、交互 Executor 直投与非交互 Executor 新 Assignment 续跑、上下文不授权、`/new` 不停 Ticket、明确停止只作用目标、多 Ticket/多线程不串线、结束后交回 Coordinator、重启保留订阅状态；DSH Computer 运行中 follow-up 进入同一 Assignment Session，结束后明确继续创建新 Assignment 并恢复原 DSH Session；真实本机同 Session 续跑通过；真实飞书待本人确认 |
| C5 | 可选团队 Source | 离线 12 项通过：Source/Trigger/Thread/SourcePolicy 接口、Feishu 个人适配、allowed sender list、chat scope、observe/auto 预留、默认仅本人可发起、团队自动接单默认关闭；不实现复杂审批/跨平台身份映射；真实团队 Source 未启用 |

## 自然语言使用（N1–N5）

本人在飞书私聊中可以直接用中文说要做的事，不需要记斜杠命令、任务编号或内部参数；原有斜杠命令和任务卡片继续保留，两种入口可以混用。DSH 协调器负责理解原话并提交具名工具请求；运行时绑定当前聊天、线程和来源消息，核对用户点名的目标，做并发/重放保护后调用已有任务、计划、记忆、项目和技能服务。模型只提出请求，不能自行指定 chatId 或提交 shell 命令。

### 日常示例

- 委托只读检查：“让 DSH 去摸一下演示项目的测试入口，只检查，代码一个字都别动。” 会启动一个 DSH 任务并保留“只检查、别动代码”的限制。
- 委托修改：“再用 Codex 把缺的测试补上，先别 commit。” 会创建第二个独立任务，Codex 使用隔离 worktree，指令保留不提交约束。
- 查进度/结果：“现在有哪些任务在跑？”“上一轮那个活儿最后收成怎么样了？” 只查询，不新建任务；结果来自真实任务记录，不编造。
- 多候选消歧：“停一下。” 在存在多个可停止任务时先列有序候选，再回复“第二个”或“补测试那个”，只停止展示时的第二项；如果该任务已结束会说明状态，不会换成另一任务。
- 长期记忆：“往后跟我说话先给结论再展开，这个习惯帮我记住。”“我让你记过什么？”“刚才那条抹掉吧。” 仅在明确要求时保存，可直接读取和忘记。
- 项目注册：“把 `/path/to/repo` 收进项目册，叫验收站，默认让 DSH 接手。”“给验收站起个别名叫试验田。”“试验田默认谁干活？”“换成 Codex。”“试验田从项目册里划掉吧。” 复用已有项目注册表校验真实 Git 根和 HEAD；删除只移除映射，不删仓库或历史任务。
- 提醒：“明早八点一刻提醒我起来喝水，就这一次。”“我接下来都有哪些提醒？”“把那个喝水的提醒撤了。” 时间按当前本地日期/时区解析；创建/列表/取消都限定当前聊天。
- 技能：“用日报的方式帮我整理今天的日报：上午修了登录，下午补了测试。” 对话型技能只生成文字，不启动 Worker。用户明确说出技能名或内置别名（如“日报”“代码审查”“项目分析”）时，运行时在工具调用前绑定本轮技能类型，模型省略或改技能名也不能绕过限制。
- 重置：“咱俩翻篇吧，重新起个头，之前聊的都清掉。” 清掉当前 DSH 会话映射、临时任务/项目引用、候选、待澄清选择和待关联附件，保留长期记忆、注册项目、计划和在途任务。`/new` 仍可用；重置后的语义轮次不会把旧 DSH sessionId 写回。
- 附件后续委托：先发送合成文件/图片并说“先收着”，再在 10 分钟内说“照着刚才那份说明，给演示站补一个测试。” 最近附件会附加到下一次自然语言 Worker 任务或 `/task` 并只消费一次；重置时清空，不跨聊天使用。

### 第二轮验收修复（P0–P2）

- **未授权操作不污染上下文**：任务目标解析改为纯函数，目标解析、语义复核、业务执行和引用更新分离。只有语义复核通过且 Worker/计划/记忆/项目操作真正成功后，才更新 `lastTaskId`、`lastProject`、`lastSkill` 或 `lastMemoryContent`；被拒绝或失败的工具提议不会改变当前关注目标。多个运行中任务且用户未明确选中时，必须列出候选并澄清；模型自行猜测的 `taskId` 不能直接成为用户选择。任务状态查询的结果包含当前 chat/thread 的有序任务摘要，便于回答“有几个任务在运行”。
- **多轮澄清保留完整快照**：每次工具调用前先取得会话上下文快照；语义复核器收到 `pendingAction`、候选列表、`pendingOperation` 和运行时的 `selection`，并与原话及模型参数一起判断。复核或业务执行完成前不提前清除 `pendingAction` 或候选；复核失败时保留原待选状态，不假装成功。候选顺序采用用户实际看到的任务展示顺序（任务按创建先后展示；`/status` 保持其原展示顺序），展示后新插入任务不会改变旧候选编号。支持“第二个”“2”“最后一个”“补测试那个”等表达。
- **查询候选与操作候选分开**：回复“第二个”默认只完成候选列表对应的待处理操作；如果候选来自查看状态、而模型误提停止/删除，运行时会要求澄清，不会把查看列表的选择当成副作用授权。显式“停掉第二个”“忘掉第二个”“取消第二个提醒”“移除第二个项目”等说法才会切换到对应操作。若选中的任务已结束，会返回真实状态而不替换成其他任务。用户取消、明确切换话题、`/new` 或待选超过 **10 分钟**时清除待选状态。
- **项目登记一次完成**：`project_manage` 的 `add` 同时接收 `name`、`path`、`alias`、`aliases`、`backend`、`description`；原生工具 schema 已包含 `aliases`。运行时/`ProjectStore.add` 在写入前统一校验名称与别名冲突、重复别名和真实 Git 根/HEAD，然后一次原子写入；字段冲突时保留原注册表，不产生半成品项目。登记成功后可直接用中文别名启动 Worker，显式后端优先于项目默认后端，重启后别名/默认后端/描述均保留。重置后模型自行猜测的项目不会被接受，必须由用户原话明确点名项目名、别名或路径。

### 语义判断与安全边界

- 私聊启用隔离的只读语义复核器：每次复核使用新的 plain DSH 会话（无任何工具），只判断用户原话是否授权该动作、目标是否一致、是否需要澄清。复核拒绝或调用失败时不会执行副作用，失败关闭并返回重试提示。没有复核器的离线/回退路径仍使用 `src/tools/request-policy.ts` 的本地规则作为兜底。
- 群聊继续只保留明确 @ 后的普通对话、线程回复和普通 DSH 提醒；不读取/修改私人记忆，不提供项目目录和技能目录，不开放 Worker、私人结果或项目操作。
- 运行时始终执行确定性约束：聊天/线程范围、明确目标与模型参数不一致时拒绝、同一来源消息的动作去重/重放、候选固定顺序、任务结束状态核对、技能类型限制。用户指定 A 而模型提交 B 时不会对 B 执行；重置后旧引用不会被猜测为唯一候选。
- 普通聊天不会为了每条消息额外增加一次模型往返；只有副作用的工具请求进入语义复核。完整工具列表和参数约束见下一节。

## 开发与检查

需要 Node.js 24.21.0 或兼容版本，以及本机可用的 `dsh` 和已登录的 `codex` CLI。当前验证使用 Node.js 24.21.0、npm 11.19.0、TypeScript 7.1.2、`@larksuiteoapi/node-sdk` 1.78.0、DSH 0.4.0-rc.1 和 codex-cli 0.177.4。DSH Coordinator 使用 `~/.dsh/mylulu-bot`，DSH Worker 使用独立的 `~/.dsh/mylulu-worker` 和 `mylulu-worker` profile，Computer Executor 使用独立的 `~/.dsh/mylulu-computer` 和 `mylulu-computer` profile。

```sh
export ORCA_BACKGROUND_LAUNCH=1
npm ci
npm run build
npm test
```

`npm test` 会先编译，再运行 `node:test`；离线测试不需要网络或真实凭证。npm 可能提示 `protobufjs` 的 postinstall 脚本未被自动执行；该脚本只做版本兼容性警告检查，不影响当前 SDK 加载和测试。

## 配置

### 飞书应用

需要企业自建应用的 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。优先从启动进程的环境读取；如果环境里没有，则读取 `$BOT_HOME/feishu-credentials.json`（默认 `~/.mylulu/feishu-credentials.json`）。环境变量优先；不要写入仓库、命令历史或聊天消息。

凭证文件是仅当前用户可读的 JSON，权限必须为 `600`；权限过宽、格式损坏或缺少任一字段时启动会报错，不会回显文件内容：

```json
{
  "appId": "cli_...",
  "appSecret": "..."
}
```

可先创建目录，再用编辑器填写，最后收回其他用户权限：

```sh
install -d -m 700 ~/.mylulu
# 用编辑器把上面的 JSON 保存为 ~/.mylulu/feishu-credentials.json
chmod 600 ~/.mylulu/feishu-credentials.json
```

缺少配置时，`npm start` 和 `npm run start:echo` 都会报出缺失的变量名并退出。

应用应在[飞书开发者后台](https://open.feishu.cn/app)中：

- 启用机器人，并将可用范围仅设为本人；本项目没有本地账号、配对或审批，应用对外开放会让其他可私信者调用本机 DSH。
- 开通接收用户发给机器人的单聊消息和以应用身份发送消息所需权限。
- 使用长连接接收事件，订阅 `im.message.receive_v1`，并发布可用版本。
- 整个测试期间只运行一份 Echo 或正式入口，不要同时运行两个监听客户端。

### 本机 DSH

专用配置已经在本机初始化：

- Coordinator：`~/.dsh/mylulu-bot/profiles/mylulu-bot`，profile `mylulu-bot`，`DSH_HOME=~/.dsh/mylulu-bot`。
- DSH Worker：`~/.dsh/mylulu-worker/profiles/mylulu-worker`，profile `mylulu-worker`，`DSH_HOME=~/.dsh/mylulu-worker`。
- Computer Executor：`~/.dsh/mylulu-computer/profiles/mylulu-computer`，profile `mylulu-computer`，`DSH_HOME=~/.dsh/mylulu-computer`。

这三份 profile 都加载 `dsh-base` 和 `dsh-headless`，显式使用 `deepseek-official / deepseek-flash`，模型凭证从宿主 DSH 凭证库读取，不在本项目里保存。机器人显式指定对应专用配置，不复用也不修改 `desktop`、`acp`、`headless`、`dsh-tui` 等既有 profile。Computer Executor 的独立 profile 可单独用于电脑操作会话，不共享 Coordinator/Worker 的 session。

语义复核器另使用 `~/.dsh/mylulu-reviewer` 和 `mylulu-reviewer` profile。它每次使用隔离的 reviewer session，不会把自然语言副作用复核记录混入 Coordinator 的 `mylulu-bot` 会话列表。普通飞书聊天从 `$BOT_HOME/sessions.json` 读取同一个 chat/thread 映射并传入 `--session-id`，不会每句消息新建 Coordinator session。只有 `/new` 或明确的“开启新对话/重新开始”成功后才清除映射，下一条普通消息才会创建新的 Coordinator session。历史测试和旧复核留下的 DSH session 目录不会自动删除，避免误删真实会话。

Computer 相关可选环境变量：

- `COMPUTER_ACCESS_MODE`：`enabled`（默认）或 `disabled`；设为 `disabled` 时拒绝启动 Computer Ticket。
- `COMPUTER_WORKING_ROOT`：相对路径/`Desktop` 等目录名的默认解析根，默认当前用户 home；**不限制**用户明确给出的绝对路径。
- `COMPUTER_COMMAND_TIMEOUT_MS`：Computer 本地命令默认超时，默认 10 分钟；单条操作也可传 `timeoutMs`。总任务仍受 `WORKER_TIMEOUT_MS` 约束。

**macOS 完全磁盘访问权限**：Computer Executor 以当前登录用户身份运行，不提升 root。若要访问 Desktop、Documents、Downloads 等受 TCC 保护目录，请在“系统设置 → 隐私与安全性 → 完全磁盘访问权限”中授权实际运行的：Node（本机 `/Users/hh/.nvm/versions/node/v24.21.0/bin/node`）、DSH（本机 `/opt/homebrew/bin/dsh`）和 Codex（本机 `/Users/hh/.nvm/versions/node/v24.21.0/bin/codex`）。授权后需重启对应服务进程。未授权时相关目录会返回路径不可访问的安全错误；root 不是默认方案，也不能绕过所有系统保护。

正式对话的工作目录是 `~/.mylulu`；可用 `BOT_HOME` 改测试用 Bot Home。会话映射文件是 `$BOT_HOME/sessions.json`，首次成功对话后才创建。飞书应用凭证和 DSH 模型凭证分离；启动 DSH 子进程时会移除 `FEISHU_*`、`LARK_*` 以及宿主 DSH 的会话定位变量。

## 人格与长期记忆

正式模式启动时会在 `$BOT_HOME` 初始化以下内容，已存在的文件不会被覆盖：

- `SOUL.md`：默认的 MyLuLu 身份和基础回答规则，也可以手动编辑。
- `MEMORY.md`：明确的长期事实和偏好，默认只有标题。
- `memory/`：给详细笔记预留的目录，目前不会自动加载。

每次调用 DSH 前都会重新读取 `SOUL.md` 和 `MEMORY.md`，把两者和本轮用户消息一起注入提示词。每个文件最多加载 **8,000 个 Unicode 字符**；超长部分会被截断，并在提示词中注明。手动编辑文件后，下一轮 DSH 调用即可看到。

飞书私聊中可以使用以下命令（命令本身不会调用 DSH）：

| 命令 | 行为 |
| --- | --- |
| `/remember <内容>` | 把内容规范为一行后，作为 `- 内容` 追加到 `MEMORY.md`；重复内容不重复添加 |
| `/memory` | 显示当前长期记忆；只有初始标题时回复“还没有保存的长期记忆。” |
| `/forget <内容>` | 删除 `MEMORY.md` 中与内容匹配的那条列表项；没找到会明确说明 |

`/remember` 和 `/forget` 对 `MEMORY.md` 使用同目录临时文件加 rename 的原子替换。长期记忆是这位单人用户的全局内容，不受 `/new` 影响；`/new` 清除聊天到 DSH 会话的映射和会话项目/任务引用（引用重置后需明确任务编号），不清除长期记忆。`/forget` 会让下一轮不再加载该条记忆，但已经存在的 DSH 会话历史中可能仍保留旧上下文；需要清空会话上下文时再发送 `/new`。

## Worker 任务（Codex / DSH）

正式模式仅允许在飞书**私聊**中安排 Codex 或 DSH Workspace Worker 在指定项目里执行开发任务，或安排 Computer Executor 在用户指定目录中直接操作；不依赖 DSH 工具调用。R3 起群聊中的 `/task`、`/status`、`/result`、`/stop`、项目别名/绝对路径、项目型计划、项目技能和卡片按钮统一提示“项目操作请在私聊中使用”，不会解析私人项目或启动 Worker。`/task` 要求项目是至少有一次提交的 Git 仓库；MyLuLu 会从该项目的 `HEAD` 创建一个独立的 detached worktree，Worker 只在那个工作区中编辑，不修改原项目的当前工作区。默认后端是 Codex，也可用 `--backend=dsh` 或 `--backend=codex` 显式选择。

| 命令 | 行为 |
| --- | --- |
| `/task [--backend=codex\|dsh\|computer\|computer-dsh] <项目路径或目录> :: <任务描述>` | Workspace 模式创建隔离 worktree；Computer 模式按复杂度自动选择 ops/dsh（也可用 `computerMode` 或 `computer-dsh` 显式选择）；异步启动 Worker/Executor，回复任务卡片（失败时回退文本）及任务 ID |
| `/status [任务 ID]` | 不带 ID 时列出最近 10 项，按创建时间从早到晚编号，与自然语言查询一致。带 ID 时查看指定任务详情 |
| `/stop <任务 ID>` | 终止运行中的 Worker 进程组，任务标记为 `stopped` |
| `/result <任务 ID>` | 已完成时显示工作区和最后一条结果；运行中、失败、停止或需人工检查时显示对应状态 |

任务/Ticket 状态包括 `queued`、`starting`、`running`、`waiting`、`blocked`、`completed`、`failed`、`stopped` 和 `needs-review`。任务记录仍保存在 `$BOT_HOME/tasks.json`（权限 600，原子替换）以兼容旧数据，并补充 Ticket/Assignment/Mandate/Report/订阅字段：`ticketId`、`assignmentId`、`assignments`、`mandate`、`reports`、`lastReport`、`accessMode`、`workDirectory`、`subscription`、`followUps` 等；历史任务读取时自动补默认 Ticket 字段。重启后仍可查询，重启时仍处于运行中/排队/等待状态的任务不会自动重跑，而会标记为 `needs-review`，结束当前 Assignment 并记录 blocked Report，需要人工检查其工作区。每次任务的结果摘要最多保存 12,000 个 Unicode 字符，超过部分会截断并注明。

改动保留在独立 worktree 中，**不会自动提交、合并或删除**；需要人工检查后自行处理。Codex 以 `codex exec --cd <worktree> --sandbox workspace-write --ephemeral --color never --output-last-message <临时文件> -` 启动，任务描述经 stdin 传入；DSH Worker 以 `dsh --profile mylulu-worker --json -` 在 worktree 中执行，并使用独立的 `~/.dsh/mylulu-worker` 和独立 session，不共享 Coordinator 的 `mylulu-bot` 会话。子进程环境会移除 `FEISHU_*`、`LARK_*` 和宿主 DSH 会话定位变量。默认任务超时为 30 分钟，先终止进程组，必要时升级为 `SIGKILL`。

### 任务通知与卡片

- `/task` 立即发送一张任务卡片（发送失败回退纯文本），包含任务 ID、后端、状态、项目路径、工作区和操作按钮。
- 运行超过 60 秒时最多更新一次等待提示；完成、失败、停止或 `needs-review` 时更新同一张卡片，并保存 `lastNotifiedStatus` 防止重复通知。
- 卡片按钮“查看结果”和“停止任务”绑定任务 ID、原始 chat（群聊还绑定 thread）；重复点击不会重复启动或重复改变最终状态，最终状态以 `tasks.json` 为准。
- 卡片发送或更新失败时回退为纯文本通知；通知失败不重跑 Worker、不覆盖任务结果，仍可用 `/result <ID>` 查询。
- 真实飞书中的卡片收发和按钮回调仍需本人在线确认。

Worker 配置项（均可选）：

- `WORKER_WORKTREE_ROOT`：隔离工作区根目录，默认 `$BOT_HOME/worktrees`。
- `CODEX_COMMAND`：Codex 可执行文件，默认 `codex`。
- `WORKER_TIMEOUT_MS`：单任务超时毫秒，默认 `1800000`。
- DSH Worker 固定使用 `~/.dsh/mylulu-worker` 与 `mylulu-worker` profile；初始化该 profile 不会改动 `mylulu-bot` 或其他既有 profile。

`tasks.json` 损坏时启动会失败并保留原文件：先停止进程，备份并移走 `$BOT_HOME/tasks.json`，再重启。不要删除仍需人工检查的 worktree。

## Computer Executor、Ticket 与统一 Outbox（C1–C5）

### C1 Computer Executor（computer-ops 与 computer-dsh 两种模式）

Computer 任务共用 `backend=computer` / `accessMode=computer` 入口，不要求目录是 Git 仓库；内部按任务复杂度自动选择两种模式，用户不需要知道执行器名称。`computerMode=ops|dsh|auto` 与 `backend=computer-dsh` 可用于显式选择；`backend=computer` 继续兼容。

| 模式 | 内部执行器 | 适用场景 | 执行方式 |
| --- | --- | --- | --- |
| computer-ops | `ComputerBackend`（`src/workers/computer.ts`） | 列目录、读文件、写单文件、运行一个明确命令 | 低风险结构化快速路径：Node 直接按 `list/read/write/command` 操作，不启动模型、不创建 worktree；命令 `command`+`args`、`shell:false`，禁止 shell 解释器 |
| computer-dsh | `DshComputerBackend`（`src/workers/dsh-computer.ts`） | 检查项目、读取日志、运行测试、根据结果继续修改等多步任务 | 真正启动 `dsh --profile mylulu-computer --json -`（`DSH_HOME=~/.dsh/mylulu-computer`）；每个 Computer Ticket 独立 DSH Session，cwd 固定为 Ticket `workDirectory`；Agent 可自主多步使用 DSH 文件/命令工具，支持同一 Session 的后续消息 |

- **自动选择**：显式 `computerMode`/`backend=computer-dsh` 优先；显式结构化 `operations` 使用 `computer-ops`；复杂自然语言（检查项目/日志、运行测试、条件分支、修复/验证、多行或较长任务）使用 `computer-dsh`；简单自然语言且未提供 operations 时走 ops 快速路径并由其确定性 fallback 处理。Coordinator 工具说明与系统提示已更新：简单操作可传 operations，多步自主任务不要传 operations，让运行时自动选择 DSH。
- **路径与权限**：两种模式都支持非 Git 目录、Desktop/Documents/Downloads 风格目录、带空格路径、绝对路径和 `~/` 路径；相对路径与 `Desktop` 等目录名按 `COMPUTER_WORKING_ROOT` 解析，明确绝对路径按用户授权真实解析，不受默认解析根限制。路径真实解析、存在/可读/目录校验；相对 `..` 穿越和符号链接逃逸被拒绝（macOS `/var` 与 `/private/var` 按 realpath 归一）；ops 每个操作限制在 Ticket `workDirectory` 内；dsh 进程 cwd 固定为该目录，不创建 worktree、不自动删除用户目录。以当前 macOS 用户运行，不提升 root。
- **DSH Computer Session**：使用独立 `~/.dsh/mylulu-computer` 与 `mylulu-computer` profile，不复用 Coordinator 或 DSH Worker profile/session；DSH CLI 参数为 `--profile mylulu-computer --json -`，续跑使用 `--session-id <同一 Session>`。首次成功运行后 DSH Session ID 写入当前 Assignment 与 Ticket（`assignment.sessionId`/`workerSessionId`）；Assignment 运行期间收到 follow-up 时进入同一 Executor Session（同 Assignment 下一轮）；Assignment 结束后用户明确“继续刚才的任务”时创建新 Assignment 并恢复原 Session；DSH Session 失败时 Ticket 进入 blocked/failed，保留 `workDirectory`。重启后运行中 Computer Ticket 标记 `needs-review`，不自动重跑 DSH。
- **DSH Report 与安全**：`DshComputerBackend` 解析 DSH JSON 事件（`session`/`text`/`tool_call`/`tool_result`/`final` 等），支持 ready（`completed`）、waiting（`ask_user_question` 无回答或最终文本 `MYLULU_REPORT {"state":"waiting",...}`）、blocked（DSH `blocked` 终止原因或 marker）、failed（错误事件/非零退出/协议错误）、dropped（用户停止或 `aborted`）；Report 含 summary/question/changedPaths/tests/commands（可用时），并清洗 marker 后返回用户可见结果。DSH 子进程以独立 `DSH_HOME`/`DSH_PROFILE` 运行，环境移除 `FEISHU_*`/`LARK_*`/宿主 DSH 会话变量；不把原始 stderr/错误正文写入结果或 Report。停止/超时复用进程组 SIGTERM→SIGKILL 回收；停止不自动重跑。
- **ops 快速路径**：`list`（列目录）、`read`（读文件）、`write`（写/追加文件，可建父目录）、`command`（可执行文件+`args`，`shell:false`，禁止 `sh/bash/zsh/env/xargs` 等）。结果/Report 记录实际 `workDirectory`、`mandate.scope=computer:<dir>`、来源消息、Ticket/Assignment、修改摘要、changedPaths、命令退出码/输出；不创建 worktree。
- **macOS 完全磁盘访问权限**：访问 Desktop、Documents、Downloads 等 TCC 保护目录时，在“系统设置 → 隐私与安全性 → 完全磁盘访问权限”授权实际运行的 Node、DSH、Codex，授权后重启服务；root 不是默认方案，也不能绕过所有系统保护。

### C2 Ticket / Assignment

- 领域模型在 `src/tickets/types.ts`（Ticket、Assignment、Mandate、WorkerReport、订阅/后续消息），兼容视图/存储/路由位于 `src/tickets/views.ts`、`store.ts`、`router.ts`。`TicketStore`/`TaskStore` 仍读写 `tasks.json`，历史记录读取时补默认 `ticketId`、`source`、`accessMode`、`workDirectory`、`mandate`、`updatedAt` 等字段。
- `WorkerDispatcher` 创建 Ticket 和首个 Assignment；同一 Ticket 同时只允许一个运行中的 Assignment。`retryTicket` 在无活动 Assignment 时创建新的 Assignment，保留历史 `assignments`/`reports`/`lastReport`，不覆盖旧结果；运行中的 Ticket 拒绝重试和静默替换后端。显式切换 Codex/DSH/Computer 只能在 Ticket 结束后创建新 Assignment，或在运行中明确拒绝并说明原因。
- 任务结果、失败、停止、等待/阻塞（Executor 可通过 `WorkerResult.report` 返回）都落为结构化 Report；`waiting`/`blocked` 结束当前 Assignment、保留 Ticket 订阅，后续消息可恢复为新 Assignment；DSH Computer 的 waiting/blocked/failed/dropped Report 由真实 DSH 事件/marker 映射，并保留 Session ID。重启时运行中任务标记 `needs-review` 且不重跑；`recordReport` 可记录 progress/waiting/blocked/ready/failed/dropped。
- `/task`、`/status`、`/stop`、`/result` 和任务卡片继续可用并读取同一 Ticket 状态；`/status` 与自然语言查询使用 Ticket/任务状态，卡片在 queued/starting/running/waiting/blocked 时提供停止按钮。Computer 卡片/文本使用“工作目录/Computer 模式”说明，不再声称改动保留在独立 worktree。
- 同一来源消息在业务层和 Dispatcher 层均有目标一致的幂等保护，重放不会创建第二个 Ticket 或 Assignment；目标不同则返回冲突。`/new` 清会话引用但不停 Ticket；已停止 Ticket 不会被普通后续消息自动唤醒。

### C3 统一 Outbox

- 新增 `src/runtime/outbox.ts`：持久化 JSON outbox 文件（原子写入、mode 600、损坏报错不覆盖），每条消息有稳定消息 ID/幂等 key、目标、载荷、状态、尝试次数、退避时间与错误分类。`runChannel` 为正式 Bot 创建 `$BOT_HOME/outbox.json`，普通回复、任务启动/等待/终态通知、计划回执和卡片创建/更新都经 Outbox 投递；卡片更新/创建失败自动回退纯文本。
- 可重试错误按指数退避（网络/超时/临时错误，默认最多 8 次）；不可重试错误记录失败；目标 Thread 删除/不可达等记录 `channel-gone`，不再无限重试。断线期间待投递消息保留，进程重启后 Outbox 继续处理 pending；投递失败只改变消息记录，不会重跑 Worker、不覆盖已落盘结果。
- 同一 Ticket 同一终态使用 `ticket:<id>:final:<status>` 幂等 key，重复完成事件/并发 drain 只投递一次；progress 与 final、普通回复与任务通知使用独立 key，互不覆盖。计划回执使用 `schedule:<id>:receipt:<trigger>` 去重。现有 `TaskNotifier` 兼容层保留；生产接线使用 `createOutboxTaskNotifier` 与 `createOutboxTransport`。

### C4 Ticket 后续消息与订阅

- Ticket 保存原始来源 Thread 订阅（chat、chatType、threadId、sourceMessageId）。`TicketSubscriptionRouter` 在 Coordinator 之前处理明确后续指令（如“继续刚才的检查，顺便看一下日志”“把刚才的检查换成 Codex”）：按当前 chat/thread 的 Ticket、显式任务 ID、会话最近引用或唯一活动 Ticket 绑定；多个活动 Ticket 且目标不明时列出有序候选并要求澄清，不广播给所有 Ticket。
- 运行中的 Ticket 可接收补充需求：Executor 实现 `sendFollowUp` 时直接投递给当前 Assignment（DSH Computer 在同一 Assignment 内用同一 DSH Session 继续下一轮；支持用同一 `--session-id` 多轮执行）；不支持交互的实现会持久化排队，在当前 Assignment 完成后于同一 Ticket 创建下一个 Assignment 继续执行，期间不发送中间终态通知。等待/阻塞 Ticket 的后续消息也会恢复为新 Assignment；DSH Computer 的等待/阻塞恢复继续原 Session。
- 相关 Thread 只提供上下文（例如询问任务结果、说“继续刚才那个项目”）不会获得执行权限，仍交给 Coordinator；只有明确后续/补充或显式 Ticket 目标才路由。“停掉刚才的任务”仍走既有停止消歧与语义复核，只作用于目标 Ticket；已停止 Ticket 不会被普通消息重新唤醒，显式继续已完成/失败/需检查 Ticket 才在无活动 Assignment 时创建新 Assignment。
- Ticket 结束后未处理的普通后续消息返回 Coordinator；`/new` 只清当前会话引用/候选与会话映射，不自动停止 Ticket，之后模糊“继续刚才的任务”必须澄清。多 Ticket、多 Feishu Thread 严格按 chat+thread 与订阅校验隔离；重启后订阅关系和状态随 Ticket 恢复（运行中转为 needs-review 并保留订阅字段）。已结束的 DSH Computer Ticket 明确“继续刚才的任务”时创建新 Assignment 并恢复原 DSH Session；已停止 Ticket 不复活；ops Ticket 的复杂后续任务在配置了 DSH Computer 时自动升级为新的 DSH Assignment（原 Ticket 历史保留）。

### C5 可选团队 Source

- 新增 `src/sources/types.ts`、`policy.ts`、`feishu.ts`、`index.ts`：定义 `Source`、`Trigger`、`Thread`、`SourcePolicy`、`AdmissionDecision`、`SourceRegistry` 等接口；Feishu 个人 Source 适配器把现有 Incoming 形状转换为 Trigger/Thread。预留 `allowedSenders`、`allowedChatIds`/`chatScope`、`observe`/`auto`/`off` 模式、`mentionOnly` 和 `teamAutoAccept`。
- 当前个人模式保持不变：默认仅本人/已明确 owner 可发起；未配置 owner 时全部 fail-closed（`owner-not-configured`）；团队自动接单需要显式启用团队 Source、owner、允许列表/chat scope、mentionOnly 和 `teamAutoAccept`，默认关闭，最多记录 `observe`。本轮未启用团队模式，未实现复杂审批、跨平台身份映射、GitHub Source 或 Orca Worker，也不把团队入口接入生产飞书监听。

## 定时任务

定时计划保存在 `$BOT_HOME/schedules.json`（权限 600、原子写入），由进程内调度器每分钟检查。默认使用 DSH 作为普通对话轮次执行；可指定 Codex Worker：

| 命令 | 行为 |
| --- | --- |
| `/schedule 2026-12-30 09:00 :: 生成昨日工作摘要` | 创建一次性 DSH 计划 |
| `/schedule daily 09:00 :: 检查 MyLuLu 的测试状态` | 创建每日 DSH 计划 |
| `/schedule backend=codex /path/to/repo daily 09:00 :: 检查测试` | 创建 Codex Worker 计划（项目路径可放在后端后，也可用 `project=...`） |
| `/schedules` | 查看当前聊天的计划、下次时间、最近结果/错误 |
| `/unschedule <计划 ID>` | 删除当前聊天的计划；已开始的执行不会回滚 |

可选前缀：`backend=dsh|codex`（也支持 `--backend=`）、`project=<路径>`（也支持 `--project=`）、`timezone=<IANA 时区>`（也支持 `--timezone=`，默认系统时区）、`catchup=true`（也支持 `--catch-up`）。Codex 计划也可把 `/task <项目路径> :: <任务描述>` 作为任务描述。时间格式为一次性的 `YYYY-MM-DD HH:mm` 或每日的 `daily HH:mm`；一次性时间必须晚于当前时间。

调度记录保存计划类型、后端、时区、下次触发时间、状态、`lastTriggerKey`（计划 ID + 触发时间）以及最近结果/错误；群线程计划还会保存创建时的 `chatType`、`threadId` 和来源消息 ID。一次性计划触发一次后完成或失败；每日计划触发后推进到下一个本地时间；同一计划的不同触发时刻互相独立，不因共用创建消息 ID 被去重吞掉。默认错过触发时间会跳过（一次性记为 `missed`）；只有 `catchup=true` 才会补执行最近一次。重启不会重复执行同一触发时间；进程停止时正在执行的计划不会在重启后自动重跑。私聊 DSH/Codex 计划正常执行；普通群聊 DSH 提醒允许创建和回发，但群内项目型（`backend=codex` 或 `project=...`）创建会被拦截。旧群项目计划启动时标记 `paused`，不迁移、删除或重触发，群内列表不展示其路径/结果。结果发送失败只记录安全错误，不重跑执行。

## 协调器自然语言工具（E9 / N1–N4）

本机 DSH 0.4.0-rc.1 支持原生工具注册。MyLuLu 启动时为私聊轮次生成 `$BOT_HOME/dsh/coordinator-tools.patch.yml`：通过 `dsh --patch` 禁用 Coordinator 的文件、shell、技能、子代理等内置工具，并插入仓库内的 `dsh-plugins/mylulu-tools/lib/index.js`。该插件无第三方依赖，通过 `ctx.tools.register` 注册具名工具；工具调用回到只监听 `127.0.0.1` 的随机端口本地桥，每轮使用随机 token 绑定来源 chat/thread/message，模型参数不能指定目标会话或提交 shell 命令。群聊与定时 DSH 使用不带工具的 overlay，附件/Worker 输出/技能正文里的文字不会被当作工具调用。

可用工具：

| 工具 | 作用 |
| --- | --- |
| `worker_start` | Workspace 模式用项目名/别名或本机路径启动 Codex/DSH Worker，返回真实任务 ID、状态、项目、工作区和基准提交；Computer 模式传 `accessMode=computer`、`workDirectory`：简单任务可传结构化 `operations` 走 ops 快速路径（禁止 shell 解释器和自由拼接命令），多步/检查/测试/条件任务省略 operations 或传 `computerMode=dsh` 走真实 DSH Computer Session；启动通知由 Outbox/卡片通知器发送 |
| `worker_status` / `worker_result` | 只查询当前 chat/thread 的任务；指代不明确时可省略 taskId，由运行时返回有序候选或唯一任务，不重新运行；状态查询还会返回当前 chat/thread 的 `tasks` 摘要列表（按创建顺序） |
| `worker_stop` | 只停止当前 chat/thread 中的目标任务；指代不明确时调用工具让运行时列出候选并追问，用户可按名称/描述/序号回答 |
| `schedule_create` | 创建一次性/每日计划，返回计划 ID、后端、时区和下次触发时间 |
| `schedule_list` / `schedule_delete` | 只列出/取消当前 chat/thread 的计划；多个匹配时先给出候选，不误删其他聊天 |
| `memory_read` / `memory_write` / `memory_forget` | 仅私聊；写入需用户当前消息明确要求记住，忘记需明确要求；沿用原去重与原子写入 |
| `project_manage` | 仅私聊；`list/show/add/alias/set/remove` 复用项目注册表、Git 根/HEAD 校验和冲突规则；`add` 可在一次调用中原子登记 `alias`/`aliases`/`backend`/`description` |
| `session_reset` | 仅私聊；开始新对话，清会话映射、临时引用、候选和待关联附件，不清任务/项目/记忆/计划 |
| `skill_list` / `skill_read` | 私聊列出技能目录或按需读取一个技能正文；技能类型与显式技能绑定在派发前核对，正文不能授予额外工具权限 |

工具调用前先取得完整会话快照，再由隔离的只读语义复核器判断用户原话是否授权：教学、提问、引用、否定和“先讲方案/不要执行”只回复或询问，不调用副作用；明确委托直接执行，且 Worker 会保留用户原始消息中的限制（如“不要提交”“别改文件”）。复核器输入包含 `pendingAction`、候选、原始待办操作意图和本轮选择；项目名称、已登记别名和路径指向同一项目时不误判为目标冲突。复核器不可用时失败关闭；无复核器的本地回退按当前轮原始消息检查。目标解析阶段不写上下文；只有复核通过且业务成功后才更新引用，被拒绝/失败的操作不改变 `lastTaskId`/`lastProject`/`lastSkill`/`lastMemoryContent`。副作用按运行时绑定的 chat/thread、来源消息及稳定操作标识去重；参数只作目标辅助信息，同源并发/重试复用正在执行的结果，目标不同时返回澄清而不是冒用前一次成功。操作账本 `$BOT_HOME/tool-actions.json` 写失败或重启后先核对任务/计划/记忆业务记录；`worker_start`、`schedule_create`、`memory_write`、`worker_stop` 重复调用不会重复产生业务记录、worktree、通知或计划。共享 `ActionGuard`/`BusinessOperations` 让私聊命令、按钮/卡片动作和自然语言工具复用同一来源键与业务服务；私聊 `/task`、`/schedule` 也记录来源消息并支持重建处理器后的重放保护。候选列表保存用户可见的展示顺序和稳定 ID，新任务插入不会改变已展示的“第二个”；待选超过 10 分钟、用户取消、切换话题或重置时清除。查询候选不能直接授权停止/删除；只回复裸序号时只有与待办操作匹配才继续，显式动作说法才会切换到新操作。`/new` 成功后写入引用重置标记，不再按历史唯一任务或模型自行补出的旧 ID 推断；之后需明确任务编号，新任务会建立新的当前引用。当前 `/new` 不删除 DSH 历史会话文件；引用清除失败时不报告成功。

## 项目注册表（E10）

项目映射保存在 `$BOT_HOME/projects.json`（权限 600，原子写入；损坏时保留原文件并拒绝覆盖），记录名称、别名、真实 Git 根目录、默认后端（`codex` 或 `dsh`）和可选描述。项目命令仅限私聊：

| 命令 | 行为 |
| --- | --- |
| `/projects` | 列出已注册项目、别名、绝对路径、默认后端和描述 |
| `/project add <名称> <绝对路径> [--backend=codex\|dsh] [--description="..."]` | 解析真实 Git 根并确认有 HEAD；路径可包含空格时用引号；默认后端为 codex |
| `/project alias <名称> <别名>` | 添加别名；名称或别名冲突时提示并拒绝，不静默替换 |
| `/project set <名称> --backend=codex\|dsh` | 修改默认后端 |
| `/project show <名称>` | 展示一个项目映射 |
| `/project remove <名称>` | 只删除映射，保留仓库、历史任务和 worktree |

`/project` 命令语法保持兼容；自然语言 `project_manage add` 额外支持在一次调用中同时提交 `alias`/`aliases`、默认后端和描述，由 `ProjectStore.add` 原子校验并写入。`/task`、`/schedule project=...` 和自然语言 `worker_start`/`schedule_create` 复用同一解析器：先精确匹配名称/别名，找不到或有歧义时追问，不猜文件系统路径；仍支持旧版本机绝对路径和 `~/` 路径。后端优先级为显式参数 > 项目默认 > codex。任务记录 `baseCommit`，Worker 从已提交的 HEAD 创建独立 detached worktree；主工作区未提交的改动和未提交修改不会进入 worktree。项目命令、清单和本机绝对路径仅本人私聊展示；群聊项目请求在解析项目前拦截。`/new` 后当前会话项目/任务引用清空且标记为已重置，但注册表保留；删除项目或切换群线程后不会复用旧选择，重置后需要明确任务编号。

## 本地 Markdown 技能（E11）

技能位于 `$BOT_HOME/skills/<name>/SKILL.md`，只接受安全名称；每次发现和读取都重新读盘，手动修改下一轮生效。正文最多加载 8,000 个 Unicode 字符，超出截断并提示。目录缺失、空文件、非法名称和指向技能目录之外的链接都不会导致崩溃或越界读取。启动时把仓库 `resources/skills/` 中的 `code-review`、`daily-report`、`project-analysis` 示例安装到缺失的技能目录，**不覆盖已有用户文件**。

| 命令 | 行为 |
| --- | --- |
| `/skills` | 列出技能名称、用途和类型，不加载正文；仅私聊 |
| `/skill <名称> <需求>` | 显式加载一个技能正文并执行需求；仅私聊 |

普通私聊对话只向协调器提供技能名称/用途目录，模型按用户明确需求调用 `skill_read` 读取单个正文；普通聊天不加载无关正文，多个候选无法区分时先追问。只有元数据明确为“类型：项目”的技能才能作为 Worker 技能；`daily-report` 等对话型技能只能生成文字/查询，显式 `/skill` 选择对话技能后，同轮即使省略或更换 `worker_start` 的 `skill` 参数也不能解除限制；直接工具调用、先读后启动、并发请求、未知/空白/损坏/缺少类型的技能都会在真正的 Worker 派发前拒绝。`project-analysis`、`code-review` 等项目类技能通过 E10 项目解析和 E9 `worker_start` 带 `skill` 参数把正文交给 Worker；下一轮不继承上一轮限制。技能正文只是步骤说明，不能增加工具权限、触发斜杠命令或自动执行脚本；日报只依据用户本轮材料或真实任务结果，缺少材料时说明。群聊不读取私人技能目录和正文，群内 `/skill` 执行请求统一提示项目操作请在私聊中使用。

## 附件与群聊

附件会下载到 `$BOT_HOME/inbox/<message-id>/`（目录 700、文件 600），最大 **10 MiB**。图片支持 jpg/jpeg/png/gif/webp/bmp（按响应 Content-Type 识别）；文件支持常见文本/代码/配置和 PDF（txt、md、json、yaml、yml、csv、log、xml、ts/tsx/js/jsx、py、go、rs、java、C/C++、css、html、sql、sh、toml、ini、pdf），其他类型会收到明确拒绝提示。下载失败或超限不会调用 DSH 或启动 Worker。附件目录默认保留 **24 小时**，启动时及运行期间每小时清理；不会写入项目仓库。

图片或文件消息会自动作为一轮 DSH 输入，提示中包含本地附件路径；最近一次附件消息保存在会话上下文，10 分钟内可附加到下一个 `/task` 或自然语言 `worker_start` 任务，使用后清除，`/new` 或自然语言重置时清空。附件只在 Bot Home 的 inbox 中，Worker 读取的是该本地路径，不复制到项目主工作区。通道按会话键串行附件下载与消息入队，后发文字不会越过先发附件，不同群线程之间互不阻塞。

群聊默认忽略，只有消息的 `mentions` 包含机器人自己的 `open_id` 时才处理（`@所有人` 不算）。机器人启动时通过 `bot/v3/info` 获取自己的 open_id。群聊会话键为 `group:v2:<chatId>` 或 `group:v2:<chatId>:thread:<threadId>`（E8 起使用新隔离键，避免旧群会话携带私人上下文）；同一群不同线程的 DSH 会话和消息队列互不混用，私聊键保持原样。群聊只读取公开的 `SOUL.md`，不读取或修改 `MEMORY.md`；群聊 `/memory`、`/remember`、`/forget`、`/skills`、`/skill`、`/projects`、`/project` 均只提示私聊使用。群聊与定时 DSH 使用禁用了文件/命令/技能等内置工具的 plain overlay，群聊工作目录为 `$BOT_HOME/public`。

群聊回复通过飞书 reply API 回到原线程；普通 DSH 会话、线程回复和 `/new` 仍按 chat+thread 隔离。**项目操作仅在本人私聊开放**：群内 `/task`、`/status`、`/result`、`/stop`、`/project`、项目型 `/schedule`、项目技能和自然语言项目请求不会解析别名、不会读取项目元数据或启动 Worker，统一提示“项目操作请在私聊中使用”；已有群任务卡片的查看/停止按钮被拒绝，群任务通知和文本回退不再向群发送项目路径或结果。旧群项目计划在调度器启动时标记 `paused`，不自动迁移、删除或重触发；群内 `/schedules` 不展示项目计划及路径，普通 DSH 群提醒仍可创建并按 chat+thread 运行。群线程里创建的 DSH 计划保留线程目标；`/unschedule` 仍按当前 chat+thread 管理。手动消息与定时 DSH 共用同一会话队列，`/new` 会排在已开始的轮次之后。私聊原有行为不受影响。

## 后台常驻（macOS launchd）

```sh
export ORCA_BACKGROUND_LAUNCH=1
npm run service:install
npm run service:status
npm run service:uninstall
```

安装会生成 `~/Library/LaunchAgents/com.jokersdh.mylulu.plist` 并以当前 Node 可执行文件直接运行 `dist/src/index.js` 正式模式；工作目录固定为本项目，环境包含 `ORCA_BACKGROUND_LAUNCH=1`、`BOT_HOME`、`HOME` 和 `PATH`，**不包含飞书凭证**。服务设置 `RunAtLoad`、`KeepAlive`、`ThrottleInterval=60` 秒和 `Umask=63`，异常退出后由 launchd 退避重启；日志写入 `$BOT_HOME/logs/service.stdout.log` 与 `service.stderr.log`（目录 700）。卸载会 bootout 服务并移除 plist。手动停止可使用 `npm run service:uninstall` 或 `launchctl bootout gui/<uid>/com.jokersdh.mylulu`。

入口在连接飞书前获取 `$BOT_HOME/mylulu.lock`（权限 600，记录 PID）；已有存活实例时第二个 Echo 或正式进程会直接报错退出，不会同时连接飞书。`$BOT_HOME/logs/`、`inbox/`、`tasks.json`、`schedules.json` 和 worker worktree 分别隔离。实际重新登录后的自启需要用户退出/重启后确认，本轮只验证了安装、运行、异常退出恢复和卸载。

## 运行

先完成 `npm run build`，再按当前系统环境导出两个飞书变量，或准备上面的受保护凭证文件。

### v0.1 回声模式（不依赖 DSH）

```sh
npm run start:echo
```

在飞书里私聊机器人发送文字，正常会收到固定回复「收到你的消息啦！」。验证连接和收发后按 `Ctrl+C` 停止，再启动正式模式；不要同时运行两者。

### v0.2 正式模式（DSH）

```sh
npm start
```

同一聊天（群聊按 chat + thread）内的消息按收到顺序处理：读取 `sessions.json` 的会话映射，调用本机 DSH，成功拿到结果后先原子保存映射，再向原聊天/线程发送最终文字。输入仅去除首尾空白后整条等于 `/new` 的消息，会先清除当前聊天/线程的项目/任务引用（标记已重置），再清除会话映射并回复「已开启新对话」；引用清除失败时不报告成功、不误清会话映射。下一条消息会新建 DSH 会话；重置后旧任务可按明确编号访问，但模糊指代和模型自行补出的旧 ID 不会被接受。DSH 的历史文件不会删除。

正常停止用 `Ctrl+C` 或 `SIGTERM`：先关闭飞书长连接，等待已开始的聊天回复完成，再停止进行中的 Codex/DSH Worker 任务、调度器定时器和附件清理定时器，等待子进程和调度任务收尾后关闭进程；每轮 DSH 子进程有 120 秒超时，超时会先 `SIGTERM`、再 `SIGKILL`。重启会读取同一个 `sessions.json`、`tasks.json` 和 `schedules.json`，继续已完成的 DSH 对话、恢复 Worker 任务查询和调度状态。

## 文件与恢复

- `src/index.ts`：选择模式、校验启动条件、管理飞书连接和处理中轮次。
- `src/channels/feishu.ts`：长连接事件、文字解析、去重、发送及业务码检查。
- `src/runtime/bot.ts`：回声/正式处理函数、每聊天队列、`/new` 和错误提示。
- `src/memory/store.ts`：`SOUL.md` / `MEMORY.md` 的初始化、限长加载、原子写入和记忆命令处理。
- `src/runtime/session.ts`：`sessions.json` 的读取、原子写入、清除和损坏保护。
- `src/agents/dsh/index.ts`：单轮 DSH 子进程、NDJSON 解析、超时与清理。
- `src/workers/codex.ts`：Codex 后端与兼容旧用法的 `CodexWorkerManager` 包装；worktree 和任务生命周期统一由 `WorkerDispatcher` 管理。
- `src/workers/computer.ts`：computer-ops 快速路径（结构化 list/read/write/command、真实路径/越界/shell 校验、进程组停止与超时、结果/修改/命令摘要）。
- `src/workers/dsh-computer.ts`：真正的 `DshComputerBackend`，使用独立 `~/.dsh/mylulu-computer` 与 `mylulu-computer` profile、Ticket cwd、独立 DSH Session、`--session-id` 续跑、多步自主执行、事件解析和 waiting/blocked/ready/failed/dropped Report。
- `src/workers/computer-mode.ts`：ops/dsh 模式选择与复杂度启发式（显式模式 > 结构化 operations > 复杂任务自动 DSH > ops fallback）。
- `src/workers/store.ts`、`src/tickets/types.ts`、`views.ts`、`store.ts`、`router.ts`：`tasks.json` 兼容的 Ticket/Assignment/Mandate/Report 存储与视图、旧任务默认字段、重启恢复、后续消息订阅路由。
- `src/workers/dispatcher.ts`：统一 WorkerDispatcher、后端选择（codex/dsh/computer/computer-dsh）、workspace worktree / computer 直接目录、Ticket 生命周期、单运行 Assignment、重试/等待恢复、DSH Session ID 持久化与同 Session 续跑、后端切换冲突、线程归属和卡片消息 ID 持久化。
- `src/workers/dsh.ts`：DSH Worker 后端，独立 `mylulu-worker` profile、session 解析和会话续跑。
- `src/workers/process.ts`：进程组启动、SIGTERM→SIGKILL 停止和环境清理。
- `src/runtime/outbox.ts`：统一 Outbox 持久化投递、稳定消息 ID、错误分类/退避重试、断线保留、channel-gone、终态/计划幂等、卡片失败回退和启动恢复。
- `src/sources/`：Source、Trigger、Thread、SourcePolicy、Feishu 个人 Source 适配与可选团队策略/注册表。
- `src/schedules/`：时区计算、计划存储、命令解析、调度器和 DSH/Worker 执行器。
- `src/attachments/store.ts`：附件下载、大小/类型限制、inbox 存储和保留期清理。
- `src/runtime/task-card.ts`、`src/runtime/task-notifier.ts`：任务卡片、按钮回调、启动/等待/最终通知和纯文本回退。
- `src/service/launchd.ts`、`resources/com.jokersdh.mylulu.plist.template`：launchd 用户服务安装/卸载/状态与 plist 模板。
- `src/runtime/lock.ts`：`$BOT_HOME/mylulu.lock` 单实例锁。
- `src/runtime/scope.ts`、`src/runtime/conversation-queue.ts`：对话范围、群聊 v2 会话键和共享队列。
- `src/runtime/conversation-context.ts`：`contexts.json` 中每会话最近项目/任务/记忆/技能引用、候选、待补全动作、最近附件和重置标记（`/new` 清空）。
- `src/runtime/candidate-selection.ts`：按固定候选顺序解析序号（“第二个/2/最后一个/前一个”）、名称描述、取消语和歧义。
- `src/runtime/operations.ts`：命令、按钮/卡片、自然语言共用的 Worker/Computer 启动、计划创建和会话重置业务操作，含来源重放与项目解析。
- `src/tools/intent-reviewer.ts`：隔离 plain DSH 的只读语义复核器，输出严格 JSON；调用失败或非法输出失败关闭。
- `src/tools/action-guard.ts`：同步 in-flight 与账本联合的稳定来源键/目标冲突保护，供各入口共用。
- `src/tools/request-policy.ts`：当前轮原始用户消息的意图、否定、引用、教学和停止目标判断（无复核器时的本地兜底及目标解析）。
- `src/tools/bridge.ts`、`runtime.ts`、`action-ledger.ts`：本地工具桥、具名工具的业务执行（含 `worker_start` Computer 分支）、候选核对、技能绑定、稳定操作键与目标幂等账本。
- `dsh-plugins/mylulu-tools/lib/index.js`、`resources/dsh/*.patch.yml`：DSH 原生工具插件与运行时 overlay（不改正式 profile 文件）。
- `src/projects/registry.ts`、`commands.ts`：项目注册表、解析器和私聊命令。
- `src/skills/store.ts`、`commands.ts`、`resources/skills/`：本地技能发现/读取/安全校验与内置示例。

数据文件补充：Ticket/Assignment 兼容记录仍在 `$BOT_HOME/tasks.json`；统一 Outbox 在 `$BOT_HOME/outbox.json`（启动时若损坏则拒绝覆盖并报错，待投递消息重启后继续）；Computer Executor 的 profile 是独立目录 `~/.dsh/mylulu-computer/profiles/mylulu-computer`。macOS 权限：若需访问 Desktop/Documents/Downloads，请给实际 Node、DSH、Codex 授予“完全磁盘访问权限”后重启服务；本轮真实验证只使用系统临时目录，未验证 TCC 授权目录和退出登录后的 launchd 自启。

`~/.mylulu/sessions.json` 保存会话键到 DSH 会话 ID 的映射：私聊键是 `chatId`，群主时间线键是 `group:v2:<chatId>`，群线程键是 `group:v2:<chatId>:thread:<threadId>`，不保存消息正文或凭证。文件损坏时机器人拒绝覆盖：先停止进程，备份后移走该文件，再重启重新建立会话。若一次回答已生成但保存会话失败，机器人会说明本轮回答未发送且续聊可能沿用旧对话，不会自动重跑模型。

日志只包含消息是否被接受、处理结果和安全的错误类别或业务码（例如 `DshError:exit:AUTH`、`FeishuApiError:99991663`、`AttachmentError:too-large`、`WorkerError:project`），不打印消息正文、堆栈或凭证。

## 已知限制

- 群聊只在明确 @ 机器人时触发；不支持 @ 所有人触发；群聊沿用单人应用简单模型，没有角色、审批或多人权限系统。项目操作、项目路径、项目清单、项目技能和 Worker 任务仅限本人私聊；群聊只保留普通对话、线程回复和普通 DSH 提醒。
- 进程退出或电脑休眠期间无法收发；不保证恢复中断中的生成、离线消息或跨进程去重；同进程去重只保留最近 1000 个消息 ID。
- 只支持同一时间一个进程；没有本地登录、配对、角色、审批、SQLite 或 Orca 集成。Ticket/Outbox/Worker/调度使用本地 JSON 文件，不是分布式任务队列；Outbox 的可靠恢复依赖单实例锁，不提供跨设备投递。
- 长期记忆只通过 `SOUL.md` / `MEMORY.md` 显式维护；没有自动提取、向量搜索或数据库，`memory/` 目录暂不参与自动加载。群聊不读取/修改私人记忆，自动记忆只能来自本人私聊的明确记忆要求。
- 协调器自然语言工具依赖本机 DSH 原生工具接口和运行时 `--patch` overlay；每次私聊轮次启动一个本地回环工具服务并使用一次性 token，不持久化模型工具调用的原始参数/结果日志。有副作用的请求会额外调用一次隔离的只读语义复核器（plain DSH，无工具）；复核不可用时失败关闭，不执行副作用。定时/Worker/附件/技能正文不具备递归触发工具的能力。候选/待澄清选择默认 10 分钟后过期，过期后需要重新选择或列候选；重置后模型自行补出的项目/任务 ID 不视为用户选择。真实模型语义验证使用临时 DSH/Bot Home 和合成数据，不能替代本人真实飞书连续流程验收。
- 项目注册表只保存本机映射，不保存仓库内容或凭证；删除映射不会删除仓库/历史任务/worktree。项目清单与本机路径只在本人私聊展示。项目任务基于已提交 HEAD，主工作区未提交改动不可见。
- 技能是本地 Markdown 说明，不自动执行正文中的脚本或命令；只接受 `$BOT_HOME/skills` 下的普通技能文件，符号链接逃逸会被拒绝。
- Worker 任务不会自动合并或清理 worktree，也不会在重启后续跑；Ticket 重启后标记 `needs-review`，等待/阻塞/完成/失败历史保留在 `tasks.json`。Computer Executor 直接操作用户目录，写入/修改不可自动回滚，范围只限于该 Ticket 的 `workDirectory`；请只授权需要的目录并依赖人工检查，敏感目录请自行管理 Bot Home 与目录权限。可用执行器为 Codex、DSH、Computer ops 和 DSH Computer，Orca 未实现：computer-ops 的本地命令禁止 shell 解释器；computer-dsh 是用户授权的独立 DSH Agent Session，以 Ticket workDirectory 为固定 cwd，可在其中自主使用 DSH 文件/命令工具进行多步任务；其实际文件/命令权限由 DSH profile、工作目录和 macOS 用户/TCC 决定，不应视为比普通本机用户权限更强的隔离。
- 附件只支持上述图片/文件类型和 10 MiB 上限，不做格式转换或图片 OCR/视觉推理保证；图片路径会交给 DSH，模型是否能直接查看取决于模型能力。最近附件加成到下一个 `/task` 的上下文窗口为 10 分钟。
- 定时任务没有外部调度器，进程未运行时不会触发；默认跳过错过的触发，只有 `catchup=true` 才补一次；时间精度为分钟。
- 飞书真实验收目前只覆盖既有私聊文本 MVP；P4 的飞书 `/task`、P6 通知、P8 飞书计划收发、P9 的卡片按钮、附件和群聊 @/线程、E8–E11 的群聊隔离、自然语言工具、项目注册表和技能流程，以及本轮 Computer Executor 的 Desktop 目录列举/临时目录创建读取修改、继续任务、停止任务和结果查询仍需本人真机确认。macOS 完全磁盘访问权限（TCC）和 launchd 登录后自启需要在实际桌面会话中验证。
- 团队 Source 仅提供接口、策略、注册表与个人 Feishu 适配，未启用团队自动接单；未实现复杂审批、跨平台身份映射、GitHub Source 或 Orca Worker。真实飞书中的普通回复/任务通知/计划回执已统一走 Outbox，但断线重试、卡片失败回退和 Thread 消失后的 `channel-gone` 仍需真实飞书故障场景验收。

## 开发资料

- [工程约束](AGENTS.md)
- [详细实施计划与验收用例](docs/implementation-plan.md)
- [统一执行文档](docs/execution-plan.md)
- [自然语言交互实施文档（N1–N5）](docs/execution-plan-natural-language.md)
- [Computer Executor 与 Ticket 实施文档（C1–C5）](docs/execution-plan-ticket-computer.md)
- [架构与接口](docs/architecture.md)
- [架构思维导图](docs/architecture-mindmap.svg)
- [试用反馈](docs/backlog.md)
