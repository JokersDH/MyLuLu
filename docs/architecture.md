# MyLuLu 架构 · 单人飞书 MVP

[实施计划](implementation-plan.md)定义任务和验收顺序。[思维导图](architecture-mindmap.svg)展示各模块如何配合。此处接口用于交接；当前实现和验收状态以[交接记录](handoff.md)为准。

## 一条消息的路径

```text
本人飞书私聊
  → 官方 SDK 长连接 → 提取文字、过滤重复消息
  → v0.1 固定回复 ───────────────────────────┐
  → v0.2 当前聊天队列                       │
       ├─ /new → 清除当前会话映射 → 回复提示  │
       └─ 普通消息 → 读取 sessionId          │
                  → 本机 DSH → 保存 sessionId │
                  → 最终文字 ────────────────┤
  ← 飞书原私聊 ← SDK 发送文本 ←──────────────┘
```

每次仅启动一种模式。回声模式独立于 DSH，正式模式直接使用本机模型配置。进程退出或电脑休眠时无法保证收发。首版支持重启后继续已完成的对话，不承诺恢复中断的生成、离线消息或跨进程去重。

## 最小代码边界

| 文件 | 负责 | 外部依赖 |
| --- | --- | --- |
| `src/index.ts` | 选择模式，组合处理函数，启动和停止进程 | Node.js |
| `src/config.ts` | 读取当前模式所需配置，展开用户目录 | 环境或宿主凭证库 |
| `src/channels/feishu.ts` | 连接、解析事件、去重、向原聊天发送文字 | 官方 Node SDK |
| `src/runtime/bot.ts` | 固定回复或按聊天顺序调用模型，处理 /new 和错误 | 注入下列函数 |
| `src/runtime/session.ts` | 加载和保存聊天映射 | 本地 JSON 文件 |
| `src/agents/dsh/index.ts` | 启动单轮子进程，转换 JSON 事件，超时清理 | 已安装的 dsh |

共享约定可以直接放入相应模块，使用函数即可。

```ts
type Incoming = { chatId: string; messageId: string; text: string }
type SendText = (chatId: string, text: string) => Promise<void>
type Ask = (text: string, sessionId?: string) =>
  Promise<{ text: string; sessionId: string }>
type Sessions = {
  get(chatId: string): Promise<string | undefined>
  set(chatId: string, sessionId: string): Promise<void>
  clear(chatId: string): Promise<void>
}
```

飞书消息 ID 仅用于去重，聊天 ID 用于路由和查找会话，DSH 会话 ID 用于恢复模型上下文。`~/.mylulu/sessions.json` 示例仅含占位值。

```json
{
  "chat-example": "session-example"
}
```

## 本地运行边界

- 飞书应用在平台设置为仅本人可用。MyLuLu 只处理一对一文本，无登录、配对、角色或审批模块。应用若对外开放，其他可发私信者也能调用本机 DSH。当前设计只适用于个人范围。
- 应用凭证仅由飞书客户端使用。DSH 从环境或宿主凭证库获得模型凭证，避免把飞书密钥传给子进程。不在仓库、会话文件和日志里复制凭证或聊天原文。
- 使用独立的 `DSH_HOME=~/.dsh/mylulu-bot`，通过 `--profile mylulu-bot` 启动。Node 以实际绝对路径传入目录。协调器工作目录是 `~/.mylulu`，仅用于对话，不在项目目录执行编辑。
- 首轮调用 `dsh --profile mylulu-bot --json`，续聊追加 `--session-id <id>`。提示输入位置与字段名按本机版本核实。每轮进程可退出，完整上下文由专用 DSH 目录管理。
- 同一聊天内的 `/new` 排在前一轮之后。会话更新失败时保留旧文件并向用户说明续聊可能受影响，避免重复调用 DSH。

## 试用后再扩展

先按[反馈清单](backlog.md)决定是否需要思考提示、分段回复、后台常驻或人格文件。若加入代码执行，协调器只分发，Worker 在独立工作区编辑，测试 Worker 之前先验证无害 DSH 对话。Orca 可作为后续可选执行后端，通过 CLI 调用，不导入或修改其源码。
