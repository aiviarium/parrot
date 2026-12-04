# Protocol translators

`@aiviarium/parrot-agents` translates the wire protocols of agent CLIs into the `parrot.agents` model of items, requests and turns. A translator reads the CLI's messages and reports what it did to an object you supply. It starts no processes and owns no I/O, so a test can feed it recorded lines. The providers of the service ([Providers](../providers.md)) put a translator between a CLI and the runtime.

The package's only dependency is the types of `@aiviarium/parrot-api`. The modules are TypeScript sources with no build step.

## Modules

| Module | CLI | Protocol | Checked against |
| --- | --- | --- | --- |
| `@aiviarium/parrot-agents/claude` | Claude Code | `stream-json` over stdio | CLI 2.1.336 |
| `@aiviarium/parrot-agents/codex` | Codex | app server, JSON-RPC 2.0 without the `jsonrpc` field | CLI 0.167.1 |
| `@aiviarium/parrot-agents/acp` | Any ACP agent | Agent Client Protocol, version 1 | schema 2.6.0, `claude-agent-acp` 0.107.0 |
| `@aiviarium/parrot-agents/pi` | Pi | RPC mode, `pi --mode rpc` | Pi 1.8.0 |
| `@aiviarium/parrot-agents/opencode` | opencode | The v2 server API and its event stream | opencode 2.4.4 |
| `@aiviarium/parrot-agents/claude-transcript` | Claude Code | Session transcript, JSONL | CLI 2.1.336 |
| `@aiviarium/parrot-agents/codex-transcript` | Codex | Rollout file under `sessions/` | CLI 0.167.1 |
| `@aiviarium/parrot-agents/pi-transcript` | Pi | Session file under `sessions/` | Pi 1.8.0 |
| `@aiviarium/parrot-agents/sink` | | `Sink`, what translators report to, and `PromptPayload` | |

Each module's header describes the messages it sends and reads.

## The sink

Every translator and transcript reader reports to a `Sink`, the same object the service gives each run of a CLI. Its methods take `parrot.agents` values: `item(id, body)` with an `ItemBody`, `request(id, body)` with a `RequestBody`, and `turnEnded(end)` with the turn's status, stop reason and usage. [Providers](../providers.md#the-contract) lists them all. Item and request ids are the CLI's own, such as a tool call's id, so the live protocol and the transcript give an item the same id.

## What the translators share

Every translator takes a `Sink` and a function that writes a line to the CLI. Each has an `onTurnEnd` option, for a provider that needs to see the end of a turn before the sink does, and an `onOffer` option, called with the models, efforts, modes and commands the CLI reports. Prompts are `PromptPayload`s: the text, the context and the files with their bytes.

## Transcript readers

Claude Code, Codex and Pi write a transcript for each session. `ClaudeTranscript`, `CodexTranscript` and `PiTranscript` read one line at a time and pass the content to the same translator that reads the live protocol, so items look the same from either source. They report prompts and the ends of turns to their sink too, and keep the session's id, folder and title in `meta`.

## Fake CLIs

`fake/` holds scripted stand-ins, so tests need no model:

| File | Replaces |
| --- | --- |
| `fake/claude/fake-claude.mjs` | Claude Code, with `stream-json` for `-p` and a terminal UI without it |
| `fake/codex/fake-codex.mjs` | Codex, with `app-server` or a terminal UI and rollout file |
| `fake/fake-acp.mjs` | An ACP agent |
| `fake/fake-pi.mjs` | Pi in RPC mode, with session files |
| `fake/fake-opencode.mjs` | `opencode serve`: the v2 routes, basic auth and the event stream |

A fake does what the message says. Directives are in double brackets, and text outside them is ignored:

```text
[[text:Hello there]]  [[tool:notes_search {"query":"x"}]]  [[bash:touch a.txt]]  [[sleep:2000]]
```

Without a directive the answer is `You said: <message>`. Each file's header lists every directive. They are plain Node scripts for Node 18 or later and import nothing from the package.

## Development

```bash
cd packages/parrot-agents
bunx tsc -p .
bun test
```

From the repository root, `bun run typecheck`, `bun run test` and `bun run check` cover every package.

The package is in [`packages/parrot-agents`](https://github.com/aiviarium/parrot/tree/main/packages/parrot-agents).
