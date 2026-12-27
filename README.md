# MyLuLu

运行在个人电脑上的飞书助手。通过飞书私聊发送文字，本机 DSH 负责对话，MyLuLu 负责收发、会话恢复和错误提示。

## 当前状态

v0.1/v0.2 **已通过真实飞书私聊和本机 DSH 验收**（2026-12-27）：回声固定回复、同一会话多轮、重启续聊、`/new` 和连续发送均已验证。现在进入 U1 试用与反馈阶段；详细验收证据见 [交接记录](docs/handoff.md)。

| 版本 | 交付目标 | 当前状态 |
| --- | --- | --- |
| v0.1 | 飞书私聊收发固定回复，无需 DSH | 已完成：真实飞书回声，含重启后收发 |
| v0.2 | 真实 DSH 对话、重启续聊、`/new` | 已完成：真实飞书到 DSH 多轮、重启续聊、`/new` 和连续发送 |
| v0.3 | 根据实际使用反馈逐项改进 | 待试用，按 [反馈清单](docs/backlog.md) 迭代 |

## 开发与检查

需要 Node.js 24.21.0 或兼容版本，以及本机可用的 `dsh`。本次验证使用 Node.js 24.21.0、npm 11.19.0、TypeScript 7.1.2、`@larksuiteoapi/node-sdk` 1.78.0 和 DSH 0.2.1-rc.2。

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

专用配置已经在本机初始化：`~/.dsh/mylulu-bot/profiles/mylulu-bot`，profile 名为 `mylulu-bot`，`DSH_HOME` 为 `~/.dsh/mylulu-bot`。它加载 `dsh-base` 和 `dsh-headless`，显式使用 `deepseek-official / deepseek-flash`，模型凭证从宿主 DSH 凭证库读取，不在本项目里保存。机器人会显式指定这份专用配置，不复用也不修改 `desktop`、`acp`、`headless`、`dsh-tui`。

正式对话的工作目录是 `~/.mylulu`；可用 `BOT_HOME` 改测试用 Bot Home。会话映射文件是 `$BOT_HOME/sessions.json`，首次成功对话后才创建。飞书应用凭证和 DSH 模型凭证分离；启动 DSH 子进程时会移除 `FEISHU_*`、`LARK_*` 以及宿主 DSH 的会话定位变量。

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

同一聊天的消息按收到顺序处理：读取 `sessions.json` 的会话映射，调用本机 DSH，成功拿到结果后先原子保存映射，再向原聊天发送最终文字。输入仅去除首尾空白后整条等于 `/new` 的消息，会清除该聊天的会话映射并回复「已开启新对话」；下一条消息会新建 DSH 会话。DSH 的历史文件不会删除。

正常停止用 `Ctrl+C` 或 `SIGTERM`：先关闭飞书长连接，等待已开始的处理完成，再退出；每轮 DSH 子进程有 120 秒超时，超时会先 `SIGTERM`、再 `SIGKILL`。重启会读取同一个 `sessions.json`，继续已完成的对话。

## 文件与恢复

- `src/index.ts`：选择模式、校验启动条件、管理飞书连接和处理中轮次。
- `src/channels/feishu.ts`：长连接事件、文字解析、去重、发送及业务码检查。
- `src/runtime/bot.ts`：回声/正式处理函数、每聊天队列、`/new` 和错误提示。
- `src/runtime/session.ts`：`sessions.json` 的读取、原子写入、清除和损坏保护。
- `src/agents/dsh/index.ts`：单轮 DSH 子进程、NDJSON 解析、超时与清理。

`~/.mylulu/sessions.json` 只保存聊天 ID 到 DSH 会话 ID 的映射，不保存消息正文或凭证。文件损坏时机器人拒绝覆盖：先停止进程，备份后移走该文件，再重启重新建立会话。若一次回答已生成但保存会话失败，机器人会说明本轮回答未发送且续聊可能沿用旧对话，不会自动重跑模型。

日志只包含消息是否被接受、处理结果和安全的错误类别或业务码（例如 `DshError:exit:AUTH`、`FeishuApiError:99991663`），不打印消息正文、堆栈或凭证。

## 已知限制

- 只处理本人私聊中的用户文本；群聊、机器人消息、图片、文件、卡片和附件会被忽略。
- 进程退出或电脑休眠期间无法收发；不保证恢复中断中的生成、离线消息或跨进程去重；同进程去重只保留最近 1000 个消息 ID。
- 只支持同一时间一个进程；没有本地登录、配对、角色、审批或 SQLite/worker/Orca 集成。
- 真实飞书验收的范围是本人一对一文本私聊；群聊、附件、卡片交互、后台常驻和多人权限尚未实现或验收。

## 开发资料

- [工程约束](AGENTS.md)
- [详细实施计划与验收用例](docs/implementation-plan.md)
- [架构与接口](docs/architecture.md)
- [架构思维导图](docs/architecture-mindmap.svg)
- [试用反馈](docs/backlog.md)
