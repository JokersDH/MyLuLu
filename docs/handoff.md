# MyLuLu Handoff

This document is for the next implementation session opened from `/Users/hh/Desktop/joker/MyLuLu`.

## Current state

- The repository was empty when the design was prepared.
- `AGENTS.md`, `README.md`, and `docs/architecture.md` now define the project boundary.
- No runtime code has been implemented.
- The Orca worktree at `/Users/hh/Desktop/joker/orca` was not modified.

## Local DSH observations

The machine currently has:

- DSH `0.2.1-rc.2`
- Codex CLI `0.177.4`
- OpenCode `1.19.6`
- Pi `1.10.0`

`dsh --profile headless --json` starts and emits a `session` event with a resumable session ID. The
current default headless route then fails because it expects a DeepSeek official provider credential.
Applying the existing ACP provider patch reached the CSI route but returned a proxy authentication
failure. The headless profile also reports a missing optional Claude hook package.

These are profile and credential setup issues. They do not require copying DSH source code.

## Next implementation task

Create the dedicated MyLuLu DSH profile and launcher without touching existing profiles.

Recommended defaults:

```text
profile: mylulu-bot
DSH_HOME: ~/.dsh/mylulu-bot
BOT_HOME: ~/.mylulu
channel: terminal
protocol: dsh headless JSON
```

The profile should include the headless bundle, use an explicitly selected provider and model, and avoid
loading unrelated desktop or Claude hook packages. Credentials must be read from the environment or the
host credential store.

## Implementation order

1. Add a minimal Node and TypeScript project configuration.
2. Implement `DshAgentAdapter` around `dsh --profile mylulu-bot --json`.
3. Persist the first `sessionId` and resume it on the next prompt.
4. Add a terminal channel with one-shot and interactive modes.
5. Add Bot home initialization with `SOUL.md`, `MEMORY.md`, `memory/`, and `skills/`.
6. Add a small SQLite conversation and task store.
7. Add explicit coordinator tools for worker dispatch and memory writes.
8. Add a direct Codex worker backend after the DSH conversation loop is stable.

## First acceptance checks

- Existing DSH profiles remain byte-for-byte unchanged.
- MyLuLu starts with the dedicated profile and home.
- A harmless prompt returns a final answer through JSON events.
- The second prompt resumes the same DSH session.
- Restarting MyLuLu resumes the same conversation.
- Bot home files are created under `~/.mylulu`, never in a project repository.
- No secret or copied `.env` file is written to MyLuLu.
- A worker task runs outside the Bot home when the worker backend is added.

## Deferred work

- Feishu WebSocket and card delivery
- Orca orchestration backend
- Group threads and multi-user permissions
- Attachments and images
- Vector search
- Scheduled automations

## Important boundary

Do not solve profile authentication by editing `~/.dsh/profiles/desktop`, `acp`, or `headless`. Create a
MyLuLu-specific profile and make the credential source explicit. Do not import Orca modules into the first
runtime implementation.
