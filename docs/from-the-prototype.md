# From the prototype

Parrot began as the agent part of `helightdev/crow`. The prototype's kernel started agent CLIs on the environments it managed and read their screens, and its plugins had drivers in TypeScript. Parrot then became a runtime of its own in Rust, with a JSON-RPC protocol, drivers in eggs and a terminal emulator. That runtime ended at the tag `rust-final`.

Parrot now runs as a Sparrow service. Sparrow gives it addressing, types, authorization and transport, and Rookery gives it machines. So Parrot keeps only what is about agents.

| In the prototype | In the Rust runtime | Now |
| --- | --- | --- |
| The kernel's agent sessions | `parrot serve` with its JSON-RPC protocol | `parrot serve`, a Sparrow node serving `parrot.agents@1` |
| The kernel's wire types | `parrot-proto` and `spec/protocol.md` | `@aiviarium/parrot-api`, generated from the interface definition |
| Drivers in the host half of a plugin | Driver programs in eggs | Providers in `@aiviarium/parrot-service`, on the translators of `@aiviarium/parrot-agents` |
| `packages/crow-term`, `crow-tui` | `parrot-term`, `parrot-tui` | Removed: Parrot reads no screens, and Rookery's terminals are where they live |
| `plugins/agents`, the chat UI | A client of the runtime | Crow's Parrot integration, a client of the interface |
| Links between environments | Paired, encrypted links between runtimes | The hub: every machine's service is a node of it |

## What stayed

- One model of items, turns and requests, whichever CLI produced them.
- Translators for Claude Code, Codex, Pi and ACP, and readers for Claude Code's and Codex's transcripts, in `@aiviarium/parrot-agents`.
- Fake CLIs, so tests need no model.
- Sessions that keep their history when the CLI restarts, and resume where the provider can.

## What changed

| Before | Now |
| --- | --- |
| A protocol of Parrot's own, on a socket or WebSocket | A Sparrow interface: clients find every machine's service on the hub |
| A tool call and its result as two items | One item with input, status and output, and kinds of their own for commands, file changes and subagents |
| A driver wrote items into the session | A provider reports to a sink; the runtime keeps ids, turns, the queue and the log |
| A terminal emulator in Parrot | No emulator in Parrot, and no reading of screens: Rookery's terminals are where that lives |
| Pairing runtimes with keys | The hub's links, credentials and grants |
