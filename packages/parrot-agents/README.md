# parrot-agents

`@aiviarium/parrot-agents` has translators between the wire protocols of agent CLIs and the `parrot.agents`
model. Each translator reads the CLI's messages and turns them into items, requests and the ends of turns.
The Claude Code, Codex, Pi and opencode translators report them to a `Sink` (`./sink`), the object the
Parrot service gives each run of a CLI; the ACP translator reports to the older `Reporter`. A translator does not start processes or own any
I/O, so you can feed it recorded lines in a test.

The package depends only on the types of `@aiviarium/parrot-api`. The modules are TypeScript sources, and
there is no build step.

## Modules

| Module | CLI | Protocol | Checked against |
| --- | --- | --- | --- |
| `./claude` | Claude Code | stream-json over stdio (`claude -p --input-format stream-json ...`) | CLI 2.1.336 |
| `./codex` | Codex | app-server, JSON-RPC 2.0 without the `jsonrpc` field | CLI 0.167.1 |
| `./acp` | Any ACP agent | Agent Client Protocol, version 1 | schema 2.6.0, `claude-agent-acp` 0.107.0 |
| `./pi` | Pi | RPC mode (`pi --mode rpc`) | Pi 1.8.0 |
| `./opencode` | opencode | v2 server API and event stream; history from its message list | opencode 2.4.4 |
| `./claude-transcript` | Claude Code | session transcript, JSONL | CLI 2.1.336 |
| `./codex-transcript` | Codex | rollout file, JSONL | CLI 0.167.1 |
| `./pi-transcript` | Pi | session file, JSONL | Pi 1.8.0 |
| `./sink` | | `Sink`, `TurnEnd`, `PromptPayload`: what translators report to and send | |
| `./types` | | Shared types of the older translators (`Capabilities`, `Usage`, `Answer`, ...) | |

Each module header describes the messages it sends and reads.

## Transcript readers

Claude Code, Codex and Pi write a transcript file for every session. `ClaudeTranscript`, `CodexTranscript`
and `PiTranscript` read it one line at a time (`line(text)`) and pass the content to the same translator that reads the live
protocol, so items look the same whichever source they come from. They report prompts and the ends of
turns to their sink, and keep the session's id, folder and title in `meta`.
`threadItem` converts a Codex rollout item to the app-server's shape.

## Fake CLIs

`fake/` holds scripted stand-ins for the CLIs, so tests are deterministic and don't need a model. They are plain
Node scripts for Node 18 or later, and they don't import any package.

| File | Replaces |
| --- | --- |
| `fake/claude/fake-claude.mjs` | Claude Code, with stream-json for `-p` and a terminal UI without it |
| `fake/codex/fake-codex.mjs` | Codex: `app-server`, or a terminal UI and rollout file |
| `fake/fake-acp.mjs` | An ACP agent |
| `fake/fake-pi.mjs` | Pi in RPC mode, with session files |
| `fake/fake-opencode.mjs` | `opencode serve`: the v2 routes, basic auth and the event stream |

A fake does what the message it receives says. The message holds directives in double brackets, and text
outside them is ignored:

```
[[text:Hello there]]  [[tool:notes_search {"query":"x"}]]  [[bash:touch a.txt]]  [[sleep:2000]]
```

Without a directive the answer is `You said: <message>`. The file headers list every directive.

## Fake terminal UIs

`fake/claude/tui.mjs` and `fake/codex/tui.mjs` draw the screens of the CLIs' terminal UIs, for tests of
terminal control. The TUI profiles that read them, and the casts they were drawn after, are at the tag
`rust-final`.

## Development

```
bun install
bunx tsc -p .     # typecheck, from this directory
bun test
```

From the repository root, `bun run typecheck`, `bun run test` and `bun run check` (Biome) run for every
package.

## License

MIT OR Apache-2.0
