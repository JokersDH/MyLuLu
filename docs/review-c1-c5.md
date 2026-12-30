# C1-C5 验收意见与修改方向

## 结论

当前 C1-C5 的结构化实现已通过 298/298 测试和临时目录验证。

- Computer 文件列出、读取、写入、本地命令、停止和超时通过。
- Ticket/Assignment 生命周期、重试、Report、needs-review 通过。
- Outbox 持久化、重试、断线恢复、终态幂等通过。
- Ticket 后续消息和线程隔离通过。
- Source 和可选团队入口接口通过。

但是，当前 Computer Executor 还不是完整的 DSH Computer Executor。

## P0 核心差距

当前实际路径是：

Coordinator → operations list/read/write/command → Node 直接执行 → Report

src/workers/computer.ts 中的 dshHome 和 profile 只注入到本地命令环境，没有真正启动 dsh --profile mylulu-computer --json。mylulu-computer Profile 当前没有作为 Computer Agent Session 使用。

因此当前可以完成固定的结构化操作，但不能自主完成多步任务。它不能自行查看多个文件、根据测试结果决定下一步、持续使用一个 DSH Session，或在同一个 Session 中接收后续消息。

## 修改目标

新增 DshComputerBackend，保留现有 ComputerBackend 作为低风险快速路径。

### DshComputerBackend

- 使用独立的 DSH_HOME ~/.dsh/mylulu-computer。
- 使用 profile mylulu-computer。
- 每个 Computer Ticket 使用独立 DSH Session。
- cwd 固定为 Ticket 的 workDirectory。
- 复用现有进程组、超时、停止和安全错误处理。
- 返回 session ID 和结构化 WorkerReport。
- 支持 follow-up 消息进入同一个 Executor Session。
- 支持 waiting、blocked、ready、failed、dropped Report。
- 不复用 Coordinator 或 DSH Worker Profile。

### 两种 Computer 模式

| 模式 | 使用场景 | 执行方式 |
| --- | --- | --- |
| computer-ops | 列目录、读文件、写单文件、运行一个明确命令 | 现有 ComputerBackend |
| computer-dsh | 检查项目、读取日志、运行测试、根据结果继续修改 | 新 DshComputerBackend |

Coordinator 可以根据任务复杂度自动选择。用户不需要知道后端名称。显式 backend=computer 继续兼容。

## Ticket 和 Assignment 接线

- Computer DSH Session ID 写入当前 Assignment。
- follow-up 使用同一个运行中的 Assignment Session。
- Assignment 结束后普通消息不会自动唤醒它。
- 用户明确说继续刚才的任务时，恢复原 Session 或创建新 Assignment，行为要固定并持久化。
- DSH Session 失败时 Ticket 进入 blocked 或 failed，并保留 workDirectory。
- Outbox 只通知结果，不重新执行 Computer Session。

## 测试要求

先写失败测试，再实现。

- 用假的 dsh 可执行文件验证 profile、DSH_HOME、cwd、stdin 和 session-id。
- 验证第二轮 follow-up 使用同一个 session。
- 验证 Report、停止、超时和进程组回收。
- 验证 Computer ops 快速路径继续通过。
- 验证 Codex/DSH Workspace Worker 不受影响。
- 验证重启后 Computer Ticket 变为 needs-review，不自动重跑。
- 保持现有 298 项测试全部通过。

## 本机真实验证

只能使用临时目录执行以下连续任务：

列出临时目录，只读。
创建 computer-dsh-ok.txt，写入 COMPUTER_DSH_OK。
读取刚才的文件。
运行测试命令。
如果测试通过，再创建 summary.txt。

必须确认任务由 mylulu-computer DSH Session 执行，每一轮使用正确 session ID，文件确实落在临时目录，主项目和 Bot Home 没有异常改动。

## 真实飞书验证

用户在飞书依次测试：

列出 Desktop 下的目录，只读。
在 Desktop 临时目录创建文件并读取。
继续刚才的任务，检查日志并运行测试。
停止刚才的任务。
把最终结果发给我。

分别记录 Computer ops、Computer DSH、Ticket follow-up、Outbox 通知和 macOS TCC 的结果。

## 当前判定

- 结构化 Computer 操作：已通过。
- Ticket/Assignment：已通过离线验收。
- Outbox：已通过离线验收。
- Computer DSH Executor：尚未实现。
- Computer DSH Session follow-up：尚未实现。
- 真实飞书 Computer 流程：待用户验收。

本轮重点是补齐真正的 DSH Computer Executor，不要继续堆叠固定 operations。
