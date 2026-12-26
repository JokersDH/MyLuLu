# MyLuLu Agent Instructions

## Project scope

MyLuLu is a lightweight personal Bot runtime built around the locally installed DSH agent.

- Keep all MyLuLu code under `/Users/hh/Desktop/joker/MyLuLu`.
- Keep `/Users/hh/Desktop/joker/orca` unchanged unless the user explicitly asks for an Orca change.
- Reuse the installed `dsh` executable. Do not copy or fork the DSH source code.
- Do not modify the user's existing DSH profiles such as `desktop`, `acp`, or `headless`.
- Use a dedicated Bot profile and session home for MyLuLu.

## Runtime isolation

The planned defaults are:

- DSH profile `mylulu-bot`
- `DSH_HOME=~/.dsh/mylulu-bot`
- Bot home `~/.mylulu`
- Project working directory `/Users/hh/Desktop/joker/MyLuLu`

Credentials must come from the environment or the host credential store. Never commit keys, tokens,
or copied `.env` files.

## Delivery scope

The first implementation phase is a local terminal Bot. Feishu and Orca integrations come later through
adapters. DSH should be driven through its headless JSON mode with persistent `session-id` values.

The coordinator Bot should keep its work in the Bot home. Project edits belong to workers in isolated
workspaces.

## Verification

Run long-lived or agent-launched commands with `ORCA_BACKGROUND_LAUNCH=1`. Do not open or focus desktop
windows. Validate the DSH adapter with a harmless prompt before testing worker execution.

Read `docs/architecture.md` and `docs/handoff.md` before making implementation changes.
