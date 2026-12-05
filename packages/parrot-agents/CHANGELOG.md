# Changelog

## Unreleased

- The fake Claude Code and Codex have no terminal UI any more: without `-p` or `app-server` they say so and exit with status 2.
- The ACP translator reports to a `Sink`; permission choices are the agent's own options. The older `Reporter` and `./types` are gone.
- The fake ACP agent has `[[edit]]`, `[[hold]]` and `[[settings]]`.

- The Pi translator reports to a `Sink`, with stable item ids, and `./pi-transcript` reads Pi's session files.
- `./opencode` translates opencode's v2 server events and message history onto a `Sink`, and `fake/fake-opencode.mjs` stands in for `opencode serve`.
- The fake Pi keeps session files where Pi does, answers a steer in the same run, and has `[[hold]]`, `[[edit]]`, `[[input]]` and `[[settings]]`.

- The Codex translator and rollout reader report to a `Sink` as well. Commands, file changes (with renames), MCP and dynamic tool calls, web searches, plans and compactions get their own item kinds, and requests keep Codex's question ids.
- The fake Codex writes rollouts in the real one's shape, resumes threads from them, and has `[[hold]]` and `[[settings]]`.

- The Claude Code translator and transcript reader report `parrot.agents` items, requests and turns to a `Sink`, checked against CLI 2.1.336.
- The fake Claude Code takes `--replay-user-messages`, lets a message join a running turn, and writes fuller transcripts. New directives: `[[hold]]` and `[[args]]`.

## 0.1.0

- Protocol translators for Claude Code, Codex, ACP and Pi, transcript readers, TUI profiles and fake CLIs.
