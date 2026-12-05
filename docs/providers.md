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
| `signIn(flow, signal)`, `signOut()`, `refresh()` | Optional. Signs in to the CLI as the account the service runs as, showing each step through the `flow`, signs out, and forgets what `info()` cached about the status. See [Signing in](#signing-in) |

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

## Signing in

A machine that has the CLI but isn't signed in has a provider with the status `signedOut`. A client signs in through the service, outside any session, so a person need not open a terminal:

| Method | Does |
| --- | --- |
| `Providers.signIn` | Needs manage. Runs the CLI's own sign-in as the account the service runs as, and streams each step: the text to show, a URL to open, a code to enter there, whether the person has to paste a code back (`expectsCode`), and whether what they give is a secret (`secret`). It ends with `finished`, the provider with its new status. A failed sign-in ends with `failed_precondition` and the last lines the CLI said. Ending the call cancels it and kills the CLI's sign-in; calling it again for the same provider replaces a running one |
| `Providers.answerSignIn` | Needs manage. Gives a step that expects a code what the person pasted, or the secret it asked for |
| `Providers.signOut` | Needs manage. Runs the CLI's sign-out and returns the provider with its new status |

All three change which account the machine's CLI uses, for everyone on the host, so they need `manage` on it; `Providers.list` needs only `use`. A sign-in that waits for nobody ends after fifteen minutes. The service writes a pasted code to the CLI's standard input, or to its terminal, and nowhere else: never to a command line or a log. A failed sign-in's message has any code answered during it replaced with `[code]`, since a CLI may echo a refused code. The values of parameters and fields that look like secrets become `[redacted]`: `code`, `state`, `access_token` and `refresh_token` are examples. The status is read again after every sign-in and sign-out. [Whose account](#whose-account) says who may use a signed-in CLI.

### Whose account

A subscription is for the person it belongs to, so the service records who signed in to it. The principal that finished a sign-in with an `account` becomes the account's `owner`, which `Providers.list` shows for a provider whose `credential` is `account`. The record is kept across restarts and goes when the provider is signed out or signed in with an API key.

| Call | The CLI is signed in with | Result |
| --- | --- | --- |
| `Sessions.start`, `prompt`, `resume`, `promote` | An API key | Allowed for everyone with `use` |
| The same | An account, and the caller is its owner | Allowed |
| The same | An account of another person | `permission_denied`, with the owner's name and the advice to use an API key |
| The same | An account that nobody signed in to through the service | `permission_denied`, until a manager signs out and signs in again, or sets up an API key |
| The same | A credential of an unknown kind, on a provider that signs in | Handled as an account, like the rows above |
| `Providers.signIn` | An account of another person | `failed_precondition` until they sign out, or the input has `replace` |

When the CLI's own status names the account, as Claude Code's does, the owner is bound to a digest of that identity. A person who signs the CLI in again as another account outside the service leaves it ownerless, and a manager then signs in through the service. A status without an account leaves the owner as it was. A provider with no sign-in through the service has an owner of no kind. A call with no principal, such as over a pipe with `parrot serve --stdio`, is the host's own and is never held to an owner. A sign-out needs `manage` and clears the owner, whoever it was. Several people on one host who each want a subscription need a service of their own for each, which runs as their own user: the service doesn't do that yet. Until then, they share an API key.

### API keys

A provider that takes an API key lists it as a sign-in method, whose first step has `secret` set. A client takes the answer in a password input, shows nothing of it, and sends it with `Providers.answerSignIn`. The service never writes it to a command line, a log, an error or an event, and refuses a key with spaces, line breaks or control characters. Where the key goes depends on the CLI:

| Provider | Method | Where the key goes |
| --- | --- | --- |
| `claude` | `key` | `ANTHROPIC_API_KEY` in `~/.config/parrot/agents.env` of the agent account, mode 0600 in a folder of mode 0700, which the service gives to each Claude Code it starts |
| `codex` | `key` | `codex login --with-api-key`, on its standard input, into Codex's own store |
| `pi` | `anthropic/key`, `openai/key`, `openrouter/key` | `pi auth login <provider> --api-key`, typed at its prompt in a terminal, into Pi's own store |
| `opencode` | `anthropic/key`, `openai/key` | `opencode auth login <integration> --method key`, typed at its prompt in a terminal, into opencode's own store |

Each provider's key has a variable of its own in the key file, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`, and a CLI is handed only the variables of its own provider, and only when the service starts it. Signing out removes the key. A sign-in with an account removes it only when the sign-in succeeds. A cancelled or failed one leaves the key alone. A ready provider says what it is signed in with in `credential`, `apiKey` or `account`, never the credential itself. A key that is wrong is found when a session sends a request, not when it is entered. Claude Code and Codex list their methods, so a client names one in `SignInInput.method`: `account` or `key`.

A CLI that signs in to several things lists its ways in `signInMethods` of the provider, which a client shows before it starts a sign-in, and `SignInInput.method` names one. It is required when the provider lists some, and `failed_precondition` when it names none of them or the provider lists none. `Providers.answerSignIn` refuses an empty code with `invalid_argument`.

| Provider | Signs in with | Steps |
| --- | --- | --- |
| `claude` | `claude auth login` for the `account` method | The page to open, and a code to paste back |
| `codex` | For the `account` method, `codex login --device-auth`, because the browser flow of `codex login` redirects to the machine the CLI runs on | The page to open and the code to enter there; it ends once the person has entered it |
| `pi` | `pi auth login openrouter --no-browser`, in a terminal of its own, because it refuses to run without one. The `/key` methods take an API key. Pi's sign-ins to a plan are not offered | The page to open and the address the browser is sent to, to paste back. Signing out runs `pi auth logout` for each model provider that `pi auth check` finds ready |
| `opencode` | Only the `/key` methods, which take an API key. opencode's sign-ins to a plan are not offered | A secret to give. Signing out removes every credential `opencode auth list` shows |
| `fake` | A script, started with `--fake-sign-in`. The method `account`, or `key` for an API key | The page and a code to enter, then a code to paste back; or a secret to give |

A provider that has no sign-in through the service answers `failed_precondition`; its CLI is signed in to by itself, as the account the service runs as.

## Unattended sessions

A schedule, a webhook or orchestration starts sessions that nobody watches, and sets `StartInput.unattended` for them. It runs on an API key. When the CLI is signed in to a subscription, the start fails with `failed_precondition` unless the caller also sets `accountChosen`. Only the account's owner can choose that, and only where `Provider.automation` allows it:

| `Provider.automation` | Providers | An unattended session on a subscription |
| --- | --- | --- |
| `apiKey`, or absent | Claude Code, Pi, opencode and the rest | Never, because the terms keep automation to API keys |
| `accountWithConsent` | Codex | When its owner chooses it, for work of their own |

The session records the choice in `Session.accountChosenBy`, which is empty for the host's own call. An unattended session that began on an API key doesn't move to a subscription that someone signs in to later: its queue pauses and a prompt fails with `failed_precondition`.

## Turns at once

Each provider's account has rate limits that every session shares. The service runs at most four turns at once on one provider, and the rest wait in line, first come first served. A session whose prompt waits shows `waiting`. The prompt starts when a turn ends, and a session that stops or pauses leaves the line. `Sessions.promote` at the limit fails with `resource_exhausted` and leaves the prompt queued.

Set another number with `parrot serve --max-turns N` or `PARROT_MAX_TURNS`. The service never retries a failed turn by itself. A limit that a CLI reports changes nothing but that turn's error, and never makes the service switch accounts, sign in or sign out.

## Plans of a subscription

A plan of a subscription, such as Claude's or ChatGPT's, is for the provider's own clients. Parrot runs Claude Code and Codex, which are those clients, on their own sign-ins. It runs Pi and opencode, which are not, on API keys and OpenRouter accounts only.

| Provider | A plan found | Then |
| --- | --- | --- |
| `pi` | `pi auth check` says `anthropic`, `openai-codex`, `openai` or `github-copilot` holds a credential that is not an API key | `error` with the plan in `detail`, and `failed_precondition` for a session |
| `opencode` | `opencode auth list` shows a credential that was not made with an API key | The same |

A session start looks again, so a plan signed in to after the last check is found before it is used. `Providers.signOut` removes the plan, and the provider is checked again. The [provider policy](https://github.com/aiviarium/specs/blob/main/parrot/spec/providers/policy.heron.md) gives the reasons.

## The fake provider

The fake provider is a scripted agent with no CLI and no model, for trying a client and for the tests. It is `ready` unless started signed out with `--fake-sign-in`. Run it with one of these:

| Command | Runs |
| --- | --- |
| `parrot serve --stdio --fake` | The fake provider beside the built-in ones |
| `parrot serve --stdio --provider fake` | The fake provider alone, and any other provider named with `--provider` |

With `--fake-sign-in` it starts `signedOut` and lists the methods `account` and `key`. Signing in with `account` goes through every step: it shows the page `https://example.com/fake-agent/sign-in` with the code `FAKE-1234`, asks for the code the page shows, which is `fake-code`, and any other code fails the sign-in. Signing in with `key` asks for a secret, takes any key and says `credential` is `apiKey`. Signing out makes it `signedOut` again.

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
