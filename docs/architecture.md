# MyLuLu Architecture

Status: design approved for the first implementation phase.

## 1. Purpose

MyLuLu is a small, local-first personal Bot runtime. DSH provides the coordinator agent. MyLuLu owns
conversation routing, durable Bot state, memory and skills, worker dispatch, and channel adapters.

The design keeps the Bot runtime independent from Orca. Orca can be added as one worker backend later.

## 2. Runtime model

```text
Channel adapter
  -> Bot runtime
       -> conversation store
       -> DSH coordinator adapter
       -> memory and skill store
       -> worker dispatcher
            -> direct worker process
            -> Orca orchestration backend (later)
  <- delivery adapter
```

The DSH process is the reasoning engine. MyLuLu remains responsible for state, policy, and delivery.

## 3. First phase

The first phase exposes a local terminal channel. It proves the runtime without introducing Feishu or
Electron dependencies.

The first phase includes:

- DSH headless JSON invocation
- Persistent DSH `session-id` per conversation
- A dedicated DSH profile named `mylulu-bot`
- A dedicated DSH home at `~/.dsh/mylulu-bot`
- A Bot home at `~/.mylulu`
- `SOUL.md`, `MEMORY.md`, topic memory, and skills
- A local task and worker state store
- A worker adapter seam, with direct process execution as the first backend
- Explicit coordinator tools for dispatch, status, stop, memory, and skill writes

The first phase excludes Feishu, group conversations, Electron, Orca source imports, and vector search.

## 4. Modules

### Runtime

`BotRuntime` owns the turn lifecycle. It maps an inbound message to a conversation, assembles the DSH
prompt, consumes DSH events, invokes coordinator tools, and records the result.

### DSH adapter

The initial adapter uses:

```text
dsh --profile mylulu-bot --json
dsh --profile mylulu-bot --json --session-id <id>
```

Each invocation can exit after a turn while the DSH session remains resumable. The adapter parses the
session, status, final, and error events into a provider-neutral event model.

ACP remains a later option for a long-lived DSH process or richer streaming control.

### Conversation store

The store maps a logical conversation to a DSH session:

```text
conversation id
channel
external id
dsh session id
last turn
status
```

The first implementation can use SQLite. The store must support idempotent turn admission and recovery
after a process restart.

### Memory and skills

The Bot home uses this layout:

```text
~/.mylulu/
  SOUL.md
  MEMORY.md
  memory/
  skills/
  journal/
```

`SOUL.md` contains identity and durable operating rules. `MEMORY.md` contains explicit user-approved
facts and preferences. `memory/` contains detailed notes. `skills/` contains reusable procedures. Work
state belongs in the task store rather than long-term memory.

### Worker dispatcher

The dispatcher exposes a provider-neutral interface:

```ts
interface WorkerBackend {
  start(spec: WorkerSpec): Promise<WorkerHandle>
  status(id: string): Promise<WorkerStatus>
  stop(id: string): Promise<void>
  result(id: string): Promise<WorkerResult>
}
```

The initial backend can launch a direct Codex or OpenCode process in an isolated worktree. An Orca
backend can later call `orca orchestration worker-start` without changing the coordinator or channel code.

### Channel adapters

Channels use a small interface:

```ts
interface ChannelAdapter {
  receive(): AsyncIterable<InboundMessage>
  send(message: OutboundMessage): Promise<void>
  update(messageId: string, update: MessageUpdate): Promise<void>
}
```

The terminal adapter comes first. The Feishu adapter will own WebSocket events, owner pairing, cards,
thread mapping, and delivery retries when it is added.

## 5. Coordinator policy

The DSH coordinator handles simple questions, clarification, task decomposition, worker dispatch, and
result summaries. It should not edit project repositories directly.

Code work goes to a worker with an isolated worktree. The coordinator receives worker status and result
events, then reports the outcome through the active channel.

The runtime should expose narrow tools to the coordinator rather than asking the model to invent shell
commands for internal state transitions.

## 6. Isolation

MyLuLu must not mutate existing DSH profiles. The launcher selects the dedicated profile and home:

```text
DSH_PROFILE=mylulu-bot
DSH_HOME=~/.dsh/mylulu-bot
BOT_HOME=~/.mylulu
```

Provider credentials may be reused through environment variables or the host credential store. Secrets
must not be copied into this repository or into Bot memory.

The coordinator runs from the Bot home. Workers run from project workspaces outside the Bot home.

## 7. Later integrations

### Feishu

Feishu becomes a channel adapter. The existing Orca Lark implementation is a reference for WebSocket
handling, owner pairing, message deduplication, status cards, approval callbacks, and reply outbox
semantics. MyLuLu should not import Orca source to obtain these features.

### Orca

Orca becomes an optional `WorkerBackend`. The first integration can invoke the Orca CLI. A deeper runtime
integration can be evaluated after the local DSH and direct-worker paths are stable.

## 8. Delivery phases

1. Build the DSH adapter and local terminal channel.
2. Add conversation persistence and Bot home loading.
3. Add explicit coordinator tools and memory protection.
4. Add direct Codex worker dispatch and result collection.
5. Add the Orca worker backend.
6. Add Feishu as a channel adapter.
7. Add approval cards, attachments, group threads, and scheduled work as separate capabilities.

## 9. Architecture decisions

- Reuse the installed DSH executable instead of copying DSH source.
- Use a dedicated DSH profile and `DSH_HOME` for MyLuLu.
- Start with DSH headless JSON and persistent session IDs.
- Keep the coordinator independent from worker implementation.
- Keep the first channel local and add Feishu later.
- Store durable Bot knowledge as local Markdown and operational state in SQLite.
- Treat Orca as an optional backend rather than a dependency of the Bot core.
