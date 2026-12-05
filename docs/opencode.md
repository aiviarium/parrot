# opencode

The `opencode` provider runs opencode's server, `opencode serve`, and calls its v2 API. It lists and reads the sessions opencode keeps, those of opencode's own interface among them. It needs opencode 1.19 or later on the service's `PATH`, and was checked against 2.4.4.

## How it runs the CLI

Each session gets a server of its own, started in the session's folder:

```bash
OPENCODE_PASSWORD=<random> opencode serve --hostname 127.0.0.1 --port 0
```

The server listens on a loopback port it picks, and only this service knows its password, which reaches it through its environment. The provider follows the server's event stream before it sends anything. It then creates the session with `POST /api/session`, or checks that a stopped one still exists.

| Prompt | Becomes |
| --- | --- |
| A prompt while no turn runs | `POST /api/session/{id}/prompt` |
| A prompt during a turn | The same, with `delivery: "steer"` |
| Images and files | Data URIs in the prompt's `files` |

An interrupt is `POST /api/session/{id}/interrupt`, and a new model `POST /api/session/{id}/model`.

## What it reports

| opencode | Becomes |
| --- | --- |
| `session.text.*`, `session.reasoning.*` | `assistant` and `reasoning` items, streaming |
| `shell` and `bash` tools | A `command` item, with its output |
| `edit`, `write`, `patch` | A `fileChange` item |
| `webfetch`, `websearch` | A `web` item |
| `task` | A `subagent` item |
| `todowrite` | A `plan` item, a draft with its steps |
| Any other tool | A `tool` item, its input shown while the model writes it |
| A child session | A `subagent` item that completes when the child is idle |
| `permission.asked` | An `approval` request: allow once, always allow, or deny |
| `session.step.ended` | The tokens and cost of the step |
| `session.execution.*`, `session.idle` | The end of the turn: completed, interrupted, or failed with its error |

## Settings

| Setting | Values | Changes |
| --- | --- | --- |
| Model | Every model of opencode's providers, as `provider/id` | Live |
| Mode | The primary agents opencode lists, such as `build` and `plan` | Live |
| Effort | The name of a variant of the session's model | Live, and it needs a model |

A session started without a model gets opencode's own, and then takes no effort, since a variant belongs to a model. A mode is the session's agent. A stopped session that starts again gets the mode, model and effort it was left with. The provider doesn't list efforts, as opencode's catalog names each model's variants in its own way.

## Sessions kept elsewhere

The provider starts a short-lived server to list the sessions opencode keeps (`GET /api/session`), newest first, leaving out child sessions and those with no title. Attaching one reads its messages in pages, oldest first. opencode's store has no file the provider could follow, so an attached session shows what it held when it was attached, and a prompt resumes it in a server of the service.

## Status

| Status | When |
| --- | --- |
| `missing` | `opencode --version` fails |
| `unsupported` | The version is older than 1.19 |
| `signedOut` | `opencode auth list` shows no credential or key in the environment |
| `error` | `opencode auth list` fails |
| `ready` | Otherwise |

A probe runs only `opencode --version` and `opencode auth list`, and starts no server. One short-lived server finds the models, modes and commands when the provider first checks a signed-in CLI, and a session's own server updates them after that. The provider asks again after five minutes, and after a sign-in or sign-out.

Signing in through the service takes an API key, with the `anthropic/key` and `openai/key` methods, which the CLI keeps in its own store. See [Signing in](providers.md#signing-in). Parrot runs opencode on API keys only. An opencode that stores a credential made another way, such as a ChatGPT or GitHub Copilot plan, is an `error`, whose detail says which, and a session on it fails with `failed_precondition`. See [Plans of a subscription](providers.md#plans-of-a-subscription) and the [provider policy](https://github.com/aiviarium/specs/blob/main/parrot/spec/providers/policy.heron.md).
