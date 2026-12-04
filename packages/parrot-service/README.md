# parrot-service

`@aiviarium/parrot-service` is the Parrot service: it runs coding agents on one machine and serves them as
a Sparrow facet implementing `parrot.agents`. It runs on Bun. `src/cli.ts` is the `parrot` command:

```
parrot serve --hub wss://hub.example.net/sparrow/ws --node parrot.studio --credential-file FILE
parrot serve --stdio
parrot interface [--hash | --ref-interfaces]
```

## Modules

| Module | Does |
| --- | --- |
| `runtime.ts` | Every session, the providers, discovery and attaching, and the list watchers |
| `session.ts` | One session: turns, items, the queue, requests, sequence numbers and watchers |
| `provider.ts` | The contract a provider implements: `Provider`, `Binding` and `Sink` |
| `providers/` | The providers: `claude.ts` runs Claude Code, `codex.ts` Codex's app server, `pi.ts` Pi's RPC mode, `opencode.ts` opencode's server, and `fake.ts` is a scripted agent for tests and for trying a client. `records.ts` has what reading their session records shares |
| `cli-process.ts` | An agent CLI as a child process in a group of its own, speaking lines of JSON |
| `facet.ts` | The runtime as a Sparrow facet, with errors as Sparrow statuses |
| `serve.ts` | Dialling a hub as a node, or serving a parent on standard input and output |
| `store.ts`, `sqlite.ts` | Where sessions, turns and items are kept: in memory, or in SQLite |
| `tail.ts` | Following a growing file of lines, such as a transcript |
| `workspace.ts` | What git says about a session's folder |

The runtime has no Sparrow in it: `Runtime` can be driven directly, and `parrotHandlers` serves it on any
session.

## Development

```
bunx tsc -p .     # from this directory
bun test
../../scripts/test-hub.sh   # the service on the reference hub
```

## License

MIT OR Apache-2.0
