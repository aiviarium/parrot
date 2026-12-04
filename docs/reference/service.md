# The service

`@aiviarium/parrot-service` is the service: the runtime, its store, its providers and the `parrot` command. It runs on Bun.

## Commands

| Command | Does |
| --- | --- |
| `parrot serve --hub URL --node ID` | Serves on a Sparrow hub as the node `ID`, dialling in over WebSocket |
| `parrot serve --stdio` | Serves the parent process on standard input and output |
| `parrot interface` | Writes the interface document |
| `parrot interface --hash` | Writes the interface's hash, as hex |
| `parrot interface --ref-interfaces` | Writes the reference hub's `ref.interfaces` extension holding the document, as hex |
| `parrot version` | Writes the service's version and the interface it implements |

In the repository, `bun packages/parrot-service/src/cli.ts` runs the command.

## Options of serve

| Option | Means |
| --- | --- |
| `--hub URL` | The hub's WebSocket URL, such as `wss://hub.example.net/sparrow/ws` |
| `--node ID` | The node's id on the hub |
| `--stdio` | Serve on standard input and output, the started process being the Sparrow client |
| `--facet NAME` | The facet's name. With `--hub` it is the node's id or a name under it, the node's id by default. With `--stdio` it is `parrot` by default |
| `--credential-file FILE` | The node's link credential. Without it, `PARROT_HUB_CREDENTIAL` |
| `--state-dir DIR` | Where sessions are kept. `$XDG_STATE_HOME/parrot` by default, or `~/.local/state/parrot` |
| `--memory` | Keep sessions in memory only |
| `--provider ID` | Run this provider, and repeat it for several: `claude`, `codex`, `pi`, `opencode`, an `--acp` agent or `fake`. Every built-in provider and `--acp` agent by default |
| `--acp ID=COMMAND` | Add an ACP agent as the provider `ID`, such as `gemini="gemini --experimental-acp"`. The command is split at spaces. Repeat it for several |
| `--terminal ID=COMMAND` | Add an agent with only a terminal screen as the provider `ID`, such as `claude-tui=claude`. It runs in a terminal of the Rookery host that started the service, so it needs `--stdio` and `ROOKERY_NODE`. Repeat it for several. See [Agents in terminals](../rookery.md#agents-in-terminals) |
| `--fake` | Add the fake provider to the others. `--provider fake` runs it alone |
| `--fake-transcripts DIR` | A folder of fake transcripts for the fake provider, which it adds too |

With `--hub`, the service dials again whenever the session ends, waiting from half a second up to 30 seconds between tries. With `--stdio`, it serves until the parent ends the session, then exits. SIGINT and SIGTERM end it, stopping every CLI it started.

The service writes its log to standard error. On `--stdio`, standard output belongs to the session.

## Environment

| Variable | Means |
| --- | --- |
| `PARROT_HUB_CREDENTIAL` | The node's link credential, when `--credential-file` is not given |
| `XDG_STATE_HOME` | Where the state directory goes |
| `ROOKERY_CONFIG` | The feature's config on a Rookery host, as a JSON object, which rookeryd sets. `terminals`, a list of `ID=COMMAND`, adds to `--terminal`, and `fake`, when true, adds the fake provider. Other fields are ignored |
| `ROOKERY_NODE` | The Rookery host's node, such as `host.web-1`, which rookeryd sets for a service it starts. `--terminal` calls the host's terminals through it |

## State

The state directory holds `parrot.db`, a SQLite database with sessions, turns and items. The directory is made with mode `0700` and the database with mode `0600`, because both hold prompts and code.
