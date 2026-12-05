# Pi

The `pi` provider runs Pi in its RPC mode, `pi --mode rpc`, which speaks JSON lines on standard input and output. It reads Pi's session files, so it can list and attach sessions started in Pi's own interface. It needs Pi 1.5 or later on the service's `PATH`, with at least one model provider signed in, and was checked against 1.8.0.

## How it runs the CLI

Each session gets a Pi of its own, started in the session's folder in a process group of its own:

```bash
pi --mode rpc --session-id <id> [--model provider/id] [--thinking level]
```

A new session gets a fresh id. Pi opens the folder's existing session with an id it already has, so a stopped session resumes with the same command. The provider then asks `get_state`, `get_available_models`, `get_available_thinking_levels` and `get_commands`.

| Prompt | Becomes |
| --- | --- |
| A prompt while no turn runs | `prompt` |
| A prompt during a turn | `steer`, which Pi delivers after the current step's tool calls |
| An image | An image of the prompt. Other files go into the text |
| `$skill` in the text | `/skill:<name>`, which runs the skill |

An interrupt is `abort`.

## What it reports

| Pi | Becomes |
| --- | --- |
| Text and thinking blocks | `assistant` and `reasoning` items, streaming |
| `bash` | A `command` item, with its output as it arrives |
| `edit`, `write` | A `fileChange` item, with a diff of each edit |
| Any other tool, MCP tools among them | A `tool` item |
| A compaction | A `compaction` item |
| An extension's `confirm` | An `approval` request: yes or no |
| An extension's `select` | A `question` request with its options |
| An extension's `input` or `editor` | An `input` request |
| `agent_settled` | The end of the turn: completed, interrupted, or failed with the last error, and the tokens and cost it used |

Pi itself never asks before running a tool, so requests come only from extensions.

## Settings

| Setting | Values | Changes |
| --- | --- | --- |
| Model | The models of the providers Pi is signed in to, as `provider/id` | Live, with `set_model` |
| Effort | Pi's thinking levels but `off`, such as `low`, `medium`, `high` | Live, with `set_thinking_level` |

Pi has no permission modes.

## Session files

The provider lists the files in `~/.pi/agent/sessions`, or `$PI_CODING_AGENT_DIR/sessions`, newest first. A file's first line has the session's id and folder. Its title is the name `session_info` gives it, or its first prompt.

An attached session follows its file while no Pi of the service runs it, and a prompt resumes it with `--session-id`.

## Status

| Status | When |
| --- | --- |
| `missing` | `pi --version` fails |
| `unsupported` | The version is older than 1.5 |
| `signedOut` | A Pi that keeps no session lists no model it may use |
| `ready` | Otherwise |

The provider asks again after five minutes, and after a sign-in or sign-out.

Pi's own `pi auth check --provider <provider> --json --no-refresh` says whether a model provider is ready and what it is signed in with. The provider reads that and never Pi's auth file, and a check that refreshes nothing can't spend a login. Signing in through the service offers `openrouter`, with `pi auth login openrouter --no-browser`, and the `anthropic/key`, `openai/key` and `openrouter/key` methods, which take an API key with `--api-key`. See [Signing in](providers.md#signing-in). Parrot runs Pi on API keys only, and on an OpenRouter account. A Pi that is signed in to a Claude, ChatGPT or GitHub Copilot plan is an `error`, whose detail says which, and a session on it fails with `failed_precondition`. See [Plans of a subscription](providers.md#plans-of-a-subscription) and the [provider policy](https://github.com/aiviarium/specs/blob/main/parrot/spec/providers/policy.heron.md). A `signedOut` Pi says how to sign in with the CLI itself.
