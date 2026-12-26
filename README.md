# MyLuLu

MyLuLu is a lightweight personal Bot runtime.

The first version uses the locally installed DSH headless agent as its coordinator. It will later gain
worker adapters for Codex and other agents, an Orca orchestration backend, and a Feishu channel adapter.

This repository is intentionally separate from Orca. Orca remains an optional execution backend and its
source tree is not part of the MyLuLu implementation.

## Status

Design and handoff prepared. Runtime implementation has not started.

## Documents

- [`docs/architecture.md`](docs/architecture.md) contains the architecture and phase boundaries.
- [`docs/handoff.md`](docs/handoff.md) contains the next-session implementation brief and acceptance checks.
