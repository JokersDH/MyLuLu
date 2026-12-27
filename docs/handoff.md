# MyLuLu 执行交接

**MVP（v0.1/v0.2）已于 2026-12-27 通过真实飞书与真实 DSH 验收，当前阶段为 U1 用户试用。** U1 的首个稳定性修复已完成，不要求重做已完成项。任务变动后同步更新本段与下表。

**当前运行状态：** 本会话后台有一个 `npm start` 正式模式进程（单进程监听，没有回声进程）。可以直接继续试用；如要重启或切换模式，先正常停止当前进程并确认没有第二个 `dist/src/index.js`，再启动目标模式。

## 可直接交给执行 Agent 的指令

> 在 /Users/hh/Desktop/joker/MyLuLu 工作。先读 AGENTS.md、docs/architecture.md、docs/handoff.md 和 docs/implementation-plan.md，检查工作区并保留已有修改。F1–M2 的代码、离线测试和真实验收均已完成，不要重做；当前是 U1 试用。试用中的具体问题记入 docs/backlog.md，先复现再修复并回归。继续使用专用 `~/.dsh/mylulu-bot` profile 和 `~/.mylulu`，不要修改 Orca 或既有 DSH profiles。不要把真实凭证、聊天正文或原始事件写进仓库或回复。若进程已停，先完成 `npm run build`，再按需执行 `npm start`（正式）或 `npm run start:echo`（回声），两者不能同时运行。`/Users/hh/Desktop/joker/MyLuLu/.gitignore` 已忽略依赖、构建产物、日志、`.env*` 和常见凭证文件。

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
| U1 | 用户试用 | M2 | 进行中 | 首个稳定性修复已完成：事件派发任务可被入口同步追踪；SIGINT/SIGTERM 先关闭入口，等待已开始的 DSH/回复任务完成后再退出。新增回归测试；当前可按需保留正式模式进程供试用。 |

### 本轮真实验收证据（2026-12-27）

- **离线**：`export ORCA_BACKGROUND_LAUNCH=1 && npm ci && npm run build && npm test` 通过，**58/58** 测试；包含 SDK 事件调度到正式 runtime 的去重、顺序、会话保存、`/new` 集成用例、受保护凭证文件读取，以及退出时在途任务不丢失的回归用例。
- **F4 回声**：先完成事件配置（长连接 + `im.message.receive_v1`）并发布，客户端重启后日志显示“飞书长连接已就绪”“收到飞书私聊文字消息”“本轮消息处理完成”。用户确认收到固定回复；连续两条不同文字各收到一次回复；停止并重启回声后第三条仍各收到一次。日志没有发送错误。
- **M2 正式模式**：首轮保存会话映射；追问与进程重启后的追问回答“青松 47”（映射未变）；`/new` 清除映射（映射条数为 0，DSH 历史目录未删除）；新会话返回 `NEW_SESSION_OK` 且映射哈希改变；连续发送两条日志先出现两次接收、后两次完成，最终回复“收到”和“飞鸟 88”，用户确认。
- **当前会话文件**：真实试用中约有 1 条聊天映射；不要手改。`/new` 只清除该聊天映射，不删除 DSH 历史。
- **此前已完成验证**：真实 D1 返回 `LULU_OK`；真实 D2 经 stdin 的「白桦 52」两轮续聊通过；真实运行函数链在临时 Bot Home 中完成“青松 47”保存→新实例续聊；既有 DSH profiles 校验和未变。
- 新增事件订阅后，原有长连接进程没有收到事件；重启回声客户端后立即收到。**控制台新增/修改事件→发布后，先重启客户端再测试。**

### U1 稳定性修复

- **问题**：`dispatchMessageEvent` 只返回 `accepted` / `message`，入口靠 `trackedHandler` 的延迟包装登记任务；已接受但尚未被包装回调登记的处理任务存在退出时漏等窗口。
- **修复**：`DispatchResult.task` 返回实际处理 Promise（包含处理完成日志与错误处理）；`FeishuChannelOptions.onTask` 在派发接受时同步把任务交给入口；`createFeishuChannel` 在关闭后忽略后续事件回调；`runChannel` 改为在 `onTask` 中登记 `inFlight`，收到 SIGINT/SIGTERM 时同步关闭入口，等所有已登记任务结束后才结束。信号监听改为显式安装/卸载，等待期间重复信号不会绕过等待。
- **回归测试**：`test/shutdown.test.ts` 用一个卡住的 DSH 调用验证：`dispatchMessageEvent` 同步返回 `task` 并被入口登记；发 `SIGTERM` 后通道立即关闭、DSH 已开始但回复尚未发送、`runChannel` 尚未返回；放行后完成 `sessions.set` 和回复才退出。构建和 58 项测试全部通过。
- **运行实例**：修改后已重启正式模式。旧实例收到真实 SIGTERM 后日志显示“正在停止 MyLuLu…”“MyLuLu 已停止”，退出码 0；新实例已重新启动并显示“飞书长连接已就绪”。

## 运行与停止

当前已有一个正式模式后台进程（`node dist/src/index.js`，由本会话启动）；不要再启动第二个监听进程。若需自行重启：

```sh
export ORCA_BACKGROUND_LAUNCH=1
npm run build
npm test
npm start            # 正式 DSH 模式，默认
```

回声排障时先停止正式进程，再执行 `npm run start:echo`；测完停止回声后再切回正式。`npm start` 是 DSH 正式模式，`npm run start:echo` 是固定回复模式。正常停止用 `Ctrl+C` 或 `SIGTERM`：先关闭飞书长连接，等待已开始的处理，再退出；每轮 DSH 子进程超时为 120 秒（先 `SIGTERM`，再 `SIGKILL`）。不要同时运行两个。

凭证优先取自环境变量 `FEISHU_APP_ID` / `FEISHU_APP_SECRET`，环境缺失时读取 `~/.mylulu/feishu-credentials.json`（JSON 字段 `appId` / `appSecret`，必须 `chmod 600`；缺失/损坏只报原因不回显值）。`.env`、凭证文件、`.credentials.yaml` 和聊天原文都不进入仓库。

## 已知环境与配置

- DSH CLI 0.2.1-rc.2，位于 `/Users/hh/.nvm/versions/node/v24.21.0/bin/dsh`；专用 profile 在 `~/.dsh/mylulu-bot/profiles/mylulu-bot`，不要更改既有 profiles。
- 专用 profile 启用 `credentials`（宿主 DSH 凭证库 `/Users/hh/.dsh/.credentials.yaml`），显式使用 `deepseek-official / deepseek-flash`；启动 DSH 子进程前会移除 `FEISHU_*` / `LARK_*` 并重设 `DSH_HOME`、`DSH_PROFILE`，不继承 DSH Desktop 会话定位。
- 旧 `~/.dsh/.env` 的 `CSI_API_KEY` 曾返回 401；宿主凭证库里只允许访问 `pool_0006` 的 CSI key 对原 csi 模型返回 403。不要使用旧 csi 路线；当前有效路线为 `deepseek-official / deepseek-flash`。
- 飞书应用名为 `MyLuLu`；控制台配置：**事件配置 → 使用长连接接收事件 → `im.message.receive_v1` → 权限/可用范围仅本人 → 创建版本并发布**。“回调配置”保持长连接但不添加回调；之前截图“连接失败”是因客户端尚未在线，客户端启动后即就绪。若新添事件后无事件，重启客户端。
- 机器人 API 验证：`tenant_access_token` 获取成功，`bot/v3/info` 返回 `MyLuLu`；真实回声和正式模式均已验证。不要记录或复制 `appSecret`、API key 或聊天原文。
- 运行代码在 `src/`，离线测试和假 DSH 进程在 `test/`；真实凭证在仓库外。当前修改尚未提交到 git 时先保留工作区，不要覆盖。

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
| 重启后失忆 | 检查 `BOT_HOME`、`~/.mylulu/sessions.json`、`DSH_HOME` 和 `--session-id`；不要改映射文件 |
| `sessions.json` 损坏 | 停止进程，备份并移走原文件后重启；程序不会覆盖损坏原件 |
| 回答丢失或会话未更新 | 看保存失败提示与日志；不会自动重跑模型；确认文件可写后重试或 `/new` |
