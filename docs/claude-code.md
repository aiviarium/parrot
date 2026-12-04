# Claude Code

The `claude` provider runs Claude Code in its programmatic mode. It reads the transcripts Claude Code writes, so it can list and attach sessions started in a terminal. It needs Claude Code 2.1 or later on the service's `PATH`, signed in, and was checked against 2.1.336.

## How it runs the CLI

For each run of a session the provider starts:

```bash
claude -p --input-format stream-json --output-format stream-json --verbose \
  --include-partial-messages --replay-user-messages --permission-prompt-tool stdio \
  --session-id <id> [--model M] [--effort E] [--permission-mode P]
```

| Part | Why |
| --- | --- |
| `stream-json` both ways | Prompts go in and items, requests and results come out as JSON lines |
| `--include-partial-messages` | Text and thinking stream in as they are written |
| `--replay-user-messages` | The CLI echoes each prompt it takes, so the provider knows whether a prompt sent during a turn joined it |
| `--permission-prompt-tool stdio` | Permission prompts arrive as control requests, which become `parrot.agents` requests |
| `--session-id`, `--resume` | A new session gets an id up front, and a stopped one resumes by it |

The CLI runs in the session's folder, in a process group of its own. It doesn't inherit the variables a parent Claude Code sets, such as `CLAUDECODE`, so a service started from a Claude Code terminal still gets transcripts.

## What it reports

| Claude Code | Becomes |
| --- | --- |
| Text and thinking blocks | `assistant` and `reasoning` items, streaming |
| `Bash` | A `command` item, with the output |
| `Write`, `Edit`, `MultiEdit`, `NotebookEdit` | A `fileChange` item, with a diff of the edit |
| `WebFetch`, `WebSearch` | A `web` item |
| `Task`, `Agent` | A `subagent` item. The subagent's tool calls are items under it |
| `TodoWrite` | A `plan` item, a draft with its steps |
| `ExitPlanMode` | A proposed `plan` item and an approval to start on it |
| `AskUserQuestion` | A `question` request |
| A permission prompt | An `approval` request with allow, allow for the session when the CLI suggests a rule, and deny |
| Any other tool, MCP tools among them | A `tool` item, with the MCP server named |
| A compaction | A `compaction` item |
| The result of a turn | The end of the turn, with its usage and cost |

## Settings

| Setting | Values | Changes |
| --- | --- | --- |
| Model | Those the CLI lists when it starts, `opus`, `sonnet` and `haiku` before that | Live |
| Effort | `low`, `medium`, `high`, `xhigh`, `max` | Before the next turn: the CLI starts again on the same session |
| Mode | `manual`, `auto`, `acceptEdits`, `plan`, `dontAsk`, `bypassPermissions` | Live |

Before 2.1.300 the first mode is `default` and there is no `auto`. A session started without a model, effort or mode gets the CLI's own, from its settings. The session shows the ones the CLI reports.

## Steering and interrupts

A prompt sent during a turn goes to the CLI at once, and the CLI takes it at its next step. When the turn ends before the CLI has taken it, the CLI runs it next and the provider reports that as a turn of its own. An interrupt is the CLI's `interrupt` control request.

## Transcripts

The provider lists the transcripts in `~/.claude/projects`, or `$CLAUDE_CONFIG_DIR/projects`, newest first. A transcript's folder and title come from its first lines: the summary when there is one, else the first prompt. It skips sidechains and the CLI's own lines, such as slash command echoes.

An attached session follows its transcript while no CLI of the service runs it, and a prompt resumes it with `--resume`.

## Status

| Status | When |
| --- | --- |
| `missing` | `claude --version` fails |
| `unsupported` | The version is older than 2.1 |
| `signedOut` | `claude auth status --json` says `loggedIn: false`, and neither `ANTHROPIC_API_KEY` nor `CLAUDE_CODE_OAUTH_TOKEN` is set |
| `ready` | Otherwise |

The provider asks again after five minutes, and after a sign-in or sign-out. It reads only `loggedIn` from the status, never the account's details.

Signing in through the service runs `claude auth login` as the account the service runs as: the step is the page to open, and the code it shows is pasted back and written to the CLI's standard input. The `key` method takes an API key instead, which the service keeps for the account in a file only it can read, and gives to Claude Code in `ANTHROPIC_API_KEY`. See [Signing in](providers.md#signing-in).
