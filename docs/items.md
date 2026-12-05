# Items and events

A session holds turns, items and requests. Every change to one of them gets the session's next sequence number, and a watcher receives it as an event.

## Items

An item is one thing in a conversation. Its `body` is a union, and its variant says what the item is:

| Variant | Holds |
| --- | --- |
| `user` | A prompt: its `text`, attachments, context, and `state`: `queued`, `sent`, `steered` or `cancelled` |
| `assistant` | The agent's `text`, as Markdown |
| `reasoning` | Thinking `text`, and `summary` when it is a summary rather than the thinking itself |
| `tool` | A tool call: `name`, `title`, `input` as JSON, `output`, `status`, and the MCP `server` it belongs to |
| `command` | A shell command: `command`, `cwd`, `output`, `exitCode` and `status` |
| `fileChange` | `changes`, each a path, an operation and an optional unified diff |
| `plan` | `steps` with their status, or prose `text`, and whether it is a `draft` or `proposed` for approval |
| `subagent` | An agent the agent started: `title`, `status`, and its `session` when it has one |
| `web` | A search `query` or a page `url`, and `status` |
| `compaction` | The conversation was summarised, by the CLI itself or on request |
| `notice` | A line from the CLI or the service |
| `error` | A `message` and an optional `code` |

Every item also has its `turn`, its `parent` (such as the subagent whose step it is) and its `source`. The source is `native`, `transcript` or `runtime`; `terminal` is a value no provider sets. It says where the content came from, not which CLI made it. `streaming` is true while text still arrives. Outputs are cut at 64 KiB.

## Turns

A turn runs from a prompt until the agent stops. Its `status` is `running`, `completed`, `interrupted` or `failed`. `stop` says why it stopped as the provider puts it, and `error` says what went wrong. `usage` has the turn's tokens, and the cost and context use where the provider reports them.

## Requests

A request has a `body`:

| Variant | Asks | Answered with |
| --- | --- | --- |
| `approval` | To go ahead with a tool call, a command, file changes, a host or a plan | `choice`: one of its choices' ids, each with an `intent` and a `scope` |
| `question` | One or more questions with options | `answers`: the chosen labels, or an answer of one's own, for each question |
| `input` | For free text | `text` |
| `auth` | To sign in at a URL, with a code | `text`, or a choice |

A denial can carry `text`, a message for the agent. The request's `item` is the item it is about, such as the command waiting for approval.

## Watching a session

`Sessions.watch` streams a session's events:

1. Without `after`, everything: the session, its turns, its items and its requests.
2. With `after`, only what changed after that sequence number.
3. `synced`: what follows happens live.

| Event | Means |
| --- | --- |
| `session` | The session as it is now |
| `item` | An item as it is now, new or changed |
| `delta` | Text added to an item's `text`, or to `output` for a tool or command |
| `removed` | An item was taken away |
| `turn` | A turn as it is now |
| `request` | A request as it is now |
| `synced` | Everything before it has been sent |
| `reset` | Start over: forget the session's items and take what follows |

A client keeps the highest `seq` it has seen. After a dropped connection it watches again with `after` set to it and gets only what it missed, an item whose text grew arriving whole. A `seq` the service has never reached gets `reset`, then everything.

Every event carries `seq` and `at`, except `synced` and `reset`, whose `seq` is zero. A watcher that falls more than 10,000 events behind is ended with `resource_exhausted`, and watches again from its last `seq`.

## History

`Sessions.history` pages through a session's items, newest last. Without `before` it returns the newest page. With `before` set to the first item of a page, it returns the page before it. A client can watch from the session's current `seq` and load older items as a person scrolls.

## Watching the list

`Sessions.watchList` streams the sessions that match a query, then `synced`, then each matching session when it changes. A session that stops matching, or is removed, arrives as `removed`. List events come with changes worth showing, such as the state, the title or the queue, not with every item.

## Growing without breaking

The interface grows within version 1, so a service can be newer than its clients. A client written against an older `@aiviarium/parrot-api` receives fields it doesn't know, enum values it doesn't know as numbers, and variants it doesn't know as `{ variant: <tag number>, value }`. It shows an unknown item as a generic step or skips it, and treats an unknown state as `unknown`.
