# Changelog

## Unreleased

- The Claude Code translator and transcript reader report `parrot.agents` items, requests and turns to a `Sink`, checked against CLI 2.1.336.
- The fake Claude Code takes `--replay-user-messages`, lets a message join a running turn, and writes fuller transcripts. New directives: `[[hold]]` and `[[args]]`.

## 0.1.0

- Protocol translators for Claude Code, Codex, ACP and Pi, transcript readers, TUI profiles and fake CLIs.
