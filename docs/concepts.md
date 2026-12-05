# Concepts

A Parrot service runs on one machine and serves the coding agents there as one Sparrow facet. Clients find the facet on the hub and call it like any other.

| Word | Is |
| --- | --- |
| Service | `parrot serve`: the runtime, its store and its providers, serving one facet |
| Facet | The service's facet on the hub, implementing `parrot.agents@1` |
| Provider | One kind of agent CLI the service can run, such as Claude Code or Codex |
| Session | A conversation with an agent, in a folder, with a stable id |
| Turn | One run of the agent, from a prompt until it stops |
| Item | One thing in a conversation, such as a prompt, a tool call or a file change |
| Request | Something the agent asks a person: an approval, a question, free input or a sign-in |
| Workspace | The folder a session works in, and the git checkout it belongs to |
| Record | A provider's own record of a session, such as a Claude Code transcript |

## The service and its facet

A service publishes its facet in the Sparrow handshake, as every node does, and answers the calls the hub forwards. The facet's `implements` names the hash of the interface document, and a client finds every Parrot service by that hash, one for each machine. That includes a service a minor version older or newer. `@aiviarium/parrot-api` has `findAgents` for that. It also reports what to tell the person when a service is too old or of another major version.

The hub checks the facet against the interface document before it lists it, and forwards each call with the caller's principal. The service records who started a session and who answered a request. Who may call the facet at all is the hub's grants on it.

A service connects in one of two ways:

| Way | When |
| --- | --- |
| `--hub URL --node ID` | It dials the hub as the node `ID`, with a link credential, and dials again whenever the session ends |
| `--stdio` | A parent process started it and relays its facet, such as a host daemon that publishes it under its own node |

[On Rookery hosts](rookery.md) says which one a Rookery host uses.

## Providers

A provider runs one kind of agent CLI. It says what the CLI offers and starts it for a session. It also reads the sessions the CLI recorded. `Providers.list` returns each one with:

| Field | Says |
| --- | --- |
| `status` | Whether it can start sessions: `ready`, `missing`, `signedOut`, `unsupported` or `error`, with `detail` saying why |
| `models`, `efforts`, `modes` | The settings a session can have, with their defaults |
| `features` | What it can do, such as `steer`, `interrupt`, `resume`, `attach` or `liveModel` |
| `commands` | Its slash commands and skills |

A provider that is `signedOut` can be signed in to through the service: [Signing in](providers.md#signing-in).

A client offers only what `features` lists. [Providers](providers.md) has the contract a provider implements.

## Sessions

`Sessions.start` starts a session: a provider, a folder, and optionally a model, effort, mode, labels and a first prompt. The service starts the CLI right away, so a CLI that cannot start fails the call and leaves nothing behind.

| Field | Is |
| --- | --- |
| `state` | `starting`, `idle`, `running`, `waiting`, `stopped`, `lost` or `unknown` |
| `workspace` | The folder, its git checkout, branch and commit, and whether it is a linked worktree |
| `labels` | Labels clients set, such as the project a session belongs to |
| `native` | The provider's record of it: its own session id and transcript |
| `live`, `following` | Whether a CLI of this service runs it, or the service follows a CLI it did not start |
| `queued`, `requests` | Prompts waiting, and open requests |
| `seq` | The sequence number of its last change |

`Sessions.list` and `Sessions.watchList` filter sessions. `under` keeps those in a folder and `root` those in a git checkout, and labels, provider and state narrow them further. A client scopes sessions to a project with them.

A stopped session keeps its history. A prompt starts its CLI again and resumes the provider's record where the provider can. `Sessions.remove` forgets a session but leaves the provider's record alone.

## Prompts and the queue

A prompt sent while no turn runs starts one. While a turn runs, `delivery` decides:

| `delivery` | While a turn runs |
| --- | --- |
| `auto` | Steers when the provider can, and queues otherwise |
| `queue` | Waits in the queue until the turn ends |
| `steer` | Joins the running turn, or fails with `unimplemented` |
| `interrupt` | Interrupts the turn and runs next |

The service keeps the queue. Providers never queue. `Sessions.interrupt` interrupts the turn and pauses the queue, and the next prompt joins its end and resumes it. `Sessions.unqueue` takes a prompt out before it is sent. `Sessions.edit` replaces a queued prompt's text, attachments and context, and `Sessions.move` puts it before another queued prompt or at the end. `Sessions.promote` sends it now: as a steer when a turn runs, and as the next turn, ahead of the rest, when none does. `Session.queue` lists the queued prompts in the order they run. A stop, a restart of the service, and a prompt the CLI did not take also pause the queue, and `Sessions.resume` sends it on. A prompt the CLI did not take fails its turn and shows the reason as the session's `error`. A prompt, a steer or a setting changes the session only after the CLI has taken it. A refused one doesn't show.

## Requests

When the agent asks a person something, the turn waits and the session's state is `waiting`. A request is an approval with choices, questions with options, a prompt for free input, or a sign-in. `Requests.answer` answers it. The service takes answers one at a time. The first one the CLI accepts closes the request, and a later one fails with `aborted`. An answer the CLI refuses fails with `failed_precondition`, and the request can be answered again. A session keeps its most recent closed requests. A watcher behind a dropped one starts over with `reset`. An interrupt, or the end of the turn, cancels the requests left open.

## Records and attaching

Agent CLIs keep their own records of sessions, such as Claude Code's transcripts under `~/.claude/projects`. `Sessions.discover` lists the records of every provider that has the `attach` feature, those started outside Parrot among them. `Sessions.attach` makes one a session: its history comes from the record, with `transcript` as the items' source.

While no CLI of the service runs an attached session, the service follows its record, so a CLI running in a terminal shows up as it works. A prompt stops following and resumes the session in a CLI of the service.

## The store

The service keeps sessions, turns, items, the queue and requests in a SQLite database in its state directory, in the interface's own encoding. A restarted service lists every session as stopped, with its history. Its queue is still there, paused, because a person decides whether prompts written before the restart still make sense. A request that was open is kept as `cancelled`: the CLI that asked it ended with the service, and nobody can answer for it.

The store also lists the CLIs the service started, with their process groups. A CLI asks the system to end it when the service does, where the system has such a signal, and the next start ends the CLIs of a service that crashed, after it checks that each process is still the one that was recorded.
