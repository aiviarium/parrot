# Codex

The `codex` provider runs Codex through its app server, `codex app-server`, which speaks JSON-RPC on standard input and output. It reads Codex's rollout files, so it can list and attach threads started in a terminal or another app. It needs Codex 0.160 or later on the service's `PATH`, signed in, and was checked against 0.167.1.

## How it runs the CLI

Each session gets an app server of its own, started in the session's folder in a process group of its own. The provider calls `initialize`, `model/list` and `skills/list`, then `thread/start` for a new session or `thread/resume` for a stopped one. Each prompt is a `turn/start` that carries the model, effort, approval policy, sandbox and collaboration mode, so a changed setting applies from the next turn.

| Prompt | Becomes |
| --- | --- |
| A prompt while no turn runs | `turn/start` |
| A prompt during a turn | `turn/steer` with the running turn's id. A turn that just ended gets the prompt as a turn of its own |
| `/compact` | `thread/compact/start` |
| `/review` and `/review <instructions>` | `review/start` |
| `$skill` in the text | A skill input, so Codex loads the skill |
| An image | A data URL input. Other files go into the text |

An interrupt is `turn/interrupt`.

## What it reports

| Codex | Becomes |
| --- | --- |
| `agentMessage`, `reasoning` | `assistant` and `reasoning` items, streaming. A reasoning summary is marked `summary` |
| `commandExecution` | A `command` item with its folder, streamed output and exit code. A `/bin/bash -lc` wrapper is taken off the command |
| `fileChange` | A `fileChange` item: added, deleted, changed or renamed files with their diffs |
| `mcpToolCall`, `dynamicToolCall`, `imageView` | A `tool` item, with the MCP server named |
| `webSearch` | A `web` item |
| `collabAgentToolCall` | A `subagent` item |
| `plan`, `turn/plan/updated` | A proposed `plan` item, and a draft with its steps |
| `contextCompaction` | A `compaction` item |
| Command and file approvals | An `approval` request: allow, allow for the session when Codex offers it, deny, and deny and stop when Codex offers cancel |
| Permission and MCP elicitation requests | An `approval` request |
| `item/tool/requestUserInput` | A `question` request, answered by Codex's own question ids |
| `turn/completed` | The end of the turn with its status, error and the tokens it used |

## Settings

| Setting | Values |
| --- | --- |
| Model | Those `model/list` returns. The provider asks an app server when it first checks the CLI, so they are listed before any session starts |
| Effort | The efforts the models accept, such as `low`, `medium`, `high`, `xhigh` |
| Mode | `default`, `read-only`, `untrusted`, `plan`, `full` |

| Mode | Approval policy | Sandbox | Collaboration mode |
| --- | --- | --- | --- |
| `default` | `on-request` | `workspace-write` | default |
| `read-only` | `on-request` | `read-only` | default |
| `untrusted` | `untrusted` | `workspace-write` | default |
| `plan` | `on-request` | `read-only` | plan |
| `full` | `never` | `danger-full-access` | default |

## Rollouts

The provider lists the rollouts in `~/.codex/sessions`, or `$CODEX_HOME/sessions`, newest first. It reads up to 512 KiB of each, enough for the thread's id, its folder and its first prompt, which becomes the title. It leaves out the threads of subagents.

An attached thread follows its rollout while no app server of the service runs it, and a prompt resumes it with `thread/resume`.

## Status

| Status | When |
| --- | --- |
| `missing` | `codex --version` fails |
| `unsupported` | The version is older than 0.160 |
| `signedOut` | `codex login status` fails |
| `error` | `codex login status` gives no answer |
| `ready` | Otherwise |

The CLI's own status decides: a key variable in the environment is not a sign-in, as `codex login status` doesn't count it. The `key` sign-in method stores a key with `codex login --with-api-key`. The provider asks again after five minutes, and after a sign-in or sign-out.

Signing in through the service runs `codex login --device-auth` as the account the service runs as: the step is a page to open and a code to enter there. The `key` method runs `codex login --with-api-key` with the key on its standard input. See [Signing in](providers.md#signing-in).
