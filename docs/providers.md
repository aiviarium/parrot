# Providers

A provider runs one kind of agent CLI for the service. The service runs these:

| Provider | CLI | Page |
| --- | --- | --- |
| `claude` | Claude Code, in stream-json | [Claude Code](claude-code.md) |
| `codex` | Codex, through its app server | [Codex](codex.md) |
| `pi` | Pi, in RPC mode | [Pi](pi.md) |
| `opencode` | opencode, through its server | [opencode](opencode.md) |
| Any id | An ACP agent named with `--acp` | [ACP agents](acp.md) |
| Any id | A program with only a terminal screen, named with `--terminal` on a Rookery host | [Agents in terminals](rookery.md#agents-in-terminals) |
| `fake` | None: a scripted agent, with `--fake` or `--provider fake` | [The fake provider](#the-fake-provider) |

 The runtime keeps ids, turns, the queue, requests, sequence numbers, the store and the watchers. So a provider stays a translation between one CLI and a small contract, `Provider` in `packages/parrot-service/src/provider.ts`.

## The contract

| Member | Does |
| --- | --- |
| `info()` | Says what the CLI offers now: status, version, models, efforts, modes, features and commands. Cheap to call; a provider caches what is slow to find out |
| `start(options, sink)` | Starts the CLI for a session in a folder, resuming the provider's record when `options.resume` names one, and returns a `Binding` |
| `discover(query)` | Lists the sessions the CLI recorded, the most recently changed first. Only with the `attach` feature |
| `open(record, sink, { follow })` | Reads a recorded session into the sink, and with `follow` goes on reading what the record gains |

A `Binding` is one run of the CLI:

| Method | Does |
| --- | --- |
| `send(prompt)` | Starts a turn with the prompt |
| `steer(prompt)` | Adds the prompt to the running turn. Only with the `steer` feature |
| `interrupt()` | Interrupts the running turn |
| `answer(request, answer)` | Answers a request the CLI asked |
| `configure(settings)` | Applies a new model, effort or mode, live or at the next start |
| `close()` | Ends the CLI |

The binding reports what the CLI does through the `Sink` it was given:

| Sink method | Reports |
| --- | --- |
| `item(id, body)`, `patch(id, fields)`, `delta(id, field, text)`, `removed(id)` | Items, by the provider's own ids, which must stay the same across runs of one session |
| `request(id, body)`, `withdrawn(id)` | A request the CLI asks, and one it no longer waits for |
| `turnStarted()`, `turnEnded(end)` | Turns the CLI starts by itself, such as one a transcript shows, and the end of every turn |
| `usage(usage)`, `native(record)`, `settings(settings)` | The session's usage, the CLI's record of it and the settings it reports |
| `exited(error?)` | The CLI ended |

The runtime drops what a sink reports once its run is over. A provider doesn't check whether its run is still current.

`packages/parrot-agents` has translators for Claude Code's stream-json, Codex's app server, Pi's RPC mode and ACP, and readers for Claude Code's and Codex's transcripts. A provider puts one of them between its CLI and the sink. Its tests run against the fake CLIs in `packages/parrot-agents/fake`, never a real model. `cli-process.ts` starts a CLI in a process group of its own and reads its lines, and `tail.ts` follows a transcript.

## The fake provider

The fake provider is a scripted agent with no CLI and no model, for trying a client and for the tests. It doesn't need a sign-in and is always `ready`. Run it with one of these:

| Command | Runs |
| --- | --- |
| `parrot serve --stdio --fake` | The fake provider beside the built-in ones |
| `parrot serve --stdio --provider fake` | The fake provider alone, and any other provider named with `--provider` |

Add `--memory` to keep nothing on disk. A client that lists providers then sees `fake`, and starts a session with `provider: "fake"` in any folder that exists. It acts out directives in double brackets, as the fake CLIs do:

| Directive | Does |
| --- | --- |
| `[[text:Hello there]]` | Streams the text word by word |
| `[[think:Let me see]]` | Reasoning |
| `[[tool:search {"q":"x"}]]` | A tool call that completes with `ok` |
| `[[command:ls]]` | A shell command with output |
| `[[edit:src/a.ts]]` | A file change with a diff |
| `[[plan:one\|two\|three]]` | A to-do list |
| `[[approve:rm -rf build]]` | Asks to run the command and waits; says `Approved.` or `Denied.` |
| `[[ask:Which one?\|a\|b]]` | Asks a question and waits; says what was answered |
| `[[hold]]` | Waits until the turn is steered or interrupted |
| `[[usage:120,40]]` | Reports input and output tokens |
| `[[fail:why]]` | Ends the turn with an error |
| `[[exit:why]]` | Ends the CLI, as a crash would |

A prompt without a directive gets `You said: <prompt>`. A session started with the option `fail` set to a reason fails to start, as a CLI that is not there would. Between steps it yields to the event loop and never waits on a timer, so streaming, steering and interrupts interleave as they would with a real CLI.

With `--fake-transcripts DIR` it discovers, attaches and follows fake transcripts: one JSON Lines file per session, named after the session's id.

```json
{"type":"session","cwd":"/src/notes","title":"Notes"}
{"type":"user","id":"u1","text":"Fix the build"}
{"type":"tool","id":"t1","name":"Bash","input":{"command":"make"},"output":"ok"}
{"type":"assistant","id":"a1","text":"Fixed."}
{"type":"end"}
```

The first line describes the session. A `user` line starts a turn and an `end` line ends it.
