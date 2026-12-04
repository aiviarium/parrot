# ACP agents

Any agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com) can be a provider, such as Gemini CLI with `--experimental-acp`, `claude-agent-acp` or `opencode acp`. Name each one with `--acp`, as an id and the command that starts it:

```bash
parrot serve --hub … --node … --acp gemini="gemini --experimental-acp" --acp claude-acp=claude-agent-acp
```

The command is split at spaces, with no shell. The provider was checked against the protocol's version 1 schema, `@agentclientprotocol/sdk` 2.6.0, and against `claude-agent-acp` 0.107.0.

## How it runs the agent

Each session gets an agent process of its own, started in the session's folder in a process group of its own. The provider sends `initialize` and doesn't offer a file system or a terminal, since the agent runs on the same machine and uses its own. It then calls `session/new`, or `session/resume` or `session/load` for a stopped session, whichever the agent can. A load replays the history, which the service has already, so the replay is dropped.

A prompt is `session/prompt`, which answers when the turn ends. ACP has no way to add to a running turn, so a prompt sent during a turn waits in the queue. An interrupt is `session/cancel`, and every open permission request gets `cancelled` as its answer.

## What it reports

| ACP | Becomes |
| --- | --- |
| Agent message and thought chunks | `assistant` and `reasoning` items, streaming, by message id |
| A tool call of kind `execute` | A `command` item, with its output |
| Kinds `edit`, `delete`, `move` | A `fileChange` item, with a diff from the call's diff content |
| Kind `fetch` | A `web` item |
| Any other kind | A `tool` item |
| A plan | A `plan` item, a draft with its steps |
| `session/request_permission` | An `approval` request whose choices are the agent's own options |
| Usage updates | The context use and cost; the prompt's answer gives the turn's tokens |
| The stop reason | `end_turn` completes the turn, `cancelled` interrupts it, and `refusal`, `max_tokens` and `max_turn_requests` fail it |

## Settings

The models, reasoning levels and modes are those the agent reports in a session: its config options and its modes. The provider lists them once a session has run, and changes them live with `session/set_config_option` and `session/set_mode`.

## Status

The provider starts the agent and sends `initialize` to check it. The agent's name and version come from the answer, as do the features it offers: resuming, images and embedded files.

| Status | When |
| --- | --- |
| `missing` | The command does not start |
| `error` | The agent does not answer `initialize` |
| `ready` | Otherwise |

The provider asks again after five minutes, or after 30 seconds when the agent was missing or did not answer. ACP agents don't keep records Parrot can read, so their sessions can't be discovered or attached.
