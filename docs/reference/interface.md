# The parrot.agents interface

This page is generated from `packages/parrot-api/definition/index.heron` by `bun run generate`. It lists every method and type of `parrot.agents@1.7.1`, the Sparrow interface a Parrot service implements. [Concepts](../concepts.md) and [Items and events](../items.md) explain how they fit together.

| | |
| --- | --- |
| Name | `parrot.agents` |
| Version | `1.7.1` |
| Hash | `019dc53daa268ff73c88b8c83d09fb2730c475b490afad199dd14e77a4fbeeda1a` |

## Methods

### Providers

The agent CLIs this service can run.

| Method | ID | Input | Output | Does |
| --- | --- | --- | --- | --- |
| `Providers.list` | 0 | unit | list of [Provider](#provider) | Every provider, with its status, models, efforts, modes and features. |
| `Providers.signIn` | 1 | [SignInInput](#signininput) | stream of [SignInEvent](#signinevent) | Signs in to a provider's CLI as the account the service runs as, outside any session. It sends each step a person has to do, a URL to open, a code to enter there or to paste back, and ends with finished, the provider with its new status. A failed sign-in ends with failed_precondition and what the CLI said. Ending the call cancels it. A provider that is already signing in starts again. failed_precondition when the provider has no sign-in through the service, or the method is missing or unknown, and when the CLI is signed in to the account of another person, until they sign out or the input has replace. A finished sign-in with an account makes the caller the account's owner. Needs manage: it changes which account the machine's CLI uses, for everyone on the host. |
| `Providers.answerSignIn` | 2 | [SignInAnswer](#signinanswer) | unit | Gives a sign-in step the code a person pasted. failed_precondition when the provider has no such step open, invalid_argument when the code is empty. Needs manage. |
| `Providers.signOut` | 3 | string | [Provider](#provider) | Signs the CLI out, of everything it was signed in to through its signInMethods, and answers the provider with its new status. failed_precondition when the provider has no sign-out through the service. Needs manage: it changes which account the machine's CLI uses, for everyone on the host. |

### Sessions

Sessions, their prompts and their history.

| Method | ID | Input | Output | Does |
| --- | --- | --- | --- | --- |
| `Sessions.list` | 10 | [SessionQuery](#sessionquery) | list of [Session](#session) | The sessions that match. |
| `Sessions.get` | 11 | string | [Session](#session) | One session, by id. not_found when there is none. |
| `Sessions.start` | 12 | [StartInput](#startinput) | [Session](#session) | Starts a session: its CLI, and its first turn when a prompt is given. failed_precondition when the provider is not ready, invalid_argument when the folder does not exist, permission_denied when the CLI is signed in to the account of another person, failed_precondition when the session is unattended and runs on a subscription that its owner didn't choose for it. |
| `Sessions.prompt` | 13 | [PromptInput](#promptinput) | [PromptResult](#promptresult) | Sends a prompt. A stopped session starts again first, resuming where the provider can. A prompt that would start a turn while the provider's account already runs as many as it may is queued and starts when one ends, and the session says waiting. permission_denied when the CLI is signed in to the account of another person. |
| `Sessions.interrupt` | 14 | string | unit | Interrupts the running turn and pauses the queue. |
| `Sessions.configure` | 15 | [ConfigureInput](#configureinput) | [Session](#session) | Changes a session's title, model, effort, mode or labels. |
| `Sessions.stop` | 16 | string | [Session](#session) | Stops the session's CLI. The session stays and can be prompted again. |
| `Sessions.remove` | 17 | string | unit | Stops the session and forgets it. The provider's own record, such as a transcript, stays. |
| `Sessions.history` | 18 | [HistoryQuery](#historyquery) | [ItemPage](#itempage) | A page of a session's items. |
| `Sessions.watch` | 19 | [WatchInput](#watchinput) | stream of [Event](#event) | A session's changes: first what changed after WatchInput.after, then synced, then changes as they happen. A watcher that falls too far behind is ended with resource_exhausted, and watches again from the last seq it saw. |
| `Sessions.watchList` | 20 | [SessionQuery](#sessionquery) | stream of [ListEvent](#listevent) | The sessions that match, then synced, then changes as they happen. |
| `Sessions.unqueue` | 21 | [ItemRef](#itemref) | unit | Takes a queued prompt out of the queue. failed_precondition when it was already sent. |
| `Sessions.discover` | 22 | [DiscoverQuery](#discoverquery) | list of [Discovered](#discovered) | Sessions the providers recorded, those started outside Parrot among them. |
| `Sessions.attach` | 23 | [AttachInput](#attachinput) | [Session](#session) | Attaches a recorded session: its history comes from its transcript, and a prompt resumes it. Attaching it again returns the same session. |
| `Sessions.resume` | 24 | string | [Session](#session) | Runs a paused queue: starts the CLI again when it does not run, and sends the first queued prompt. A restart, a stop, an interrupt and a prompt that failed to start pause the queue. failed_precondition when no prompt waits, permission_denied when the CLI is signed in to the account of another person. |
| `Sessions.edit` | 25 | [EditInput](#editinput) | unit | Replaces the text, attachments and context of a queued prompt, which keeps its place. failed_precondition when it was already sent, not_found when no such item exists. |
| `Sessions.move` | 26 | [MoveInput](#moveinput) | unit | Moves a queued prompt before another queued one, or to the end. failed_precondition when it was already sent, invalid_argument when before is not a queued prompt of the session. |
| `Sessions.promote` | 27 | [ItemRef](#itemref) | [PromptResult](#promptresult) | Sends a queued prompt now: it joins the running turn as a steer, and starts the next turn when none runs, ahead of the queue. A prompt that is refused stays queued. unimplemented when the turn runs and the provider can't steer, failed_precondition when it was already sent, resource_exhausted when the provider's account already runs as many turns as it may, permission_denied when the CLI is signed in to the account of another person. |

### Requests

What agents ask people.

| Method | ID | Input | Output | Does |
| --- | --- | --- | --- | --- |
| `Requests.list` | 40 | [RequestQuery](#requestquery) | list of [Request](#request) | The open requests. |
| `Requests.answer` | 41 | [AnswerInput](#answerinput) | [Request](#request) | Answers a request. aborted when it was already answered or cancelled, invalid_argument when the answer does not fit it. |

## Types

### ProviderStatus

Whether a provider can start sessions. Readers treat values they don't know as error. Type 64.

| Value | Means |
| --- | --- |
| `ready` | Its CLI is installed and signed in. |
| `missing` | Its CLI is not installed, or not on the service's PATH. |
| `signedOut` | Its CLI is installed but not signed in. |
| `unsupported` | Its CLI's version is outside the range the provider covers. |
| `error` | Checking it failed. Provider.detail says why. |

### Feature

Something a provider can do. A client offers only what the provider lists. Type 65.

| Value | Means |
| --- | --- |
| `steer` | A prompt sent while a turn runs joins that turn. |
| `interrupt` | A running turn can be interrupted. |
| `resume` | A stopped session continues where it left off. |
| `attach` | Sessions started outside Parrot can be listed and attached from their transcripts. |
| `follow` | An attached session that another process runs is followed as it changes. |
| `images` | Prompts take images. |
| `files` | Prompts take other files. |
| `liveModel` | The model can change during a session. |
| `liveEffort` | The reasoning effort can change during a session. |
| `liveMode` | The mode can change during a session. |
| `usage` | Turns report token counts. |

### Choice

A value a setting can take: a model, an effort or a mode. Type 66.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | What to pass in StartInput or ConfigureInput. |
| `label` | string | What to show. |
| `description` | optional string | A line about it. |
| `efforts` | list of string | For a model: the efforts it accepts. Empty: the provider's list. |

### CommandKind

What a command is. Type 67.

| Value | Means |
| --- | --- |
| `command` | A slash command of the CLI. |
| `skill` | A skill the agent can use. |

### Command

A slash command or a skill. A prompt that starts with /name runs it. Type 68.

| Field | Type | Is |
| --- | --- | --- |
| `name` | string | Its name, without the slash. |
| `description` | optional string | What it does. |
| `argumentHint` | optional string | What it takes, such as [instructions]. |
| `kind` | [CommandKind](#commandkind) | Whether it is a command or a skill. |

### Provider

An agent CLI this service can run, such as Claude Code or Codex, and what it offers. Type 69.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | The provider's id, such as claude or codex. |
| `label` | string | Its name for people. |
| `status` | [ProviderStatus](#providerstatus) | Whether it can start sessions now. |
| `version` | optional string | The CLI's version, where the service found it. |
| `detail` | optional string | Why it is not ready, in a sentence a person can act on. |
| `features` | list of [Feature](#feature) | What it can do. |
| `models` | list of [Choice](#choice) | The models it offers. |
| `efforts` | list of [Choice](#choice) | The reasoning efforts it offers. |
| `modes` | list of [Choice](#choice) | Its permission and collaboration modes, plan mode among them. |
| `defaultModel` | optional string | The model a session gets when StartInput names none. |
| `defaultEffort` | optional string | The effort a session gets when StartInput names none. |
| `defaultMode` | optional string | The mode a session gets when StartInput names none. |
| `commands` | list of [Command](#command) | Its slash commands and skills, as far as it reports them before a session. |
| `signInMethods` | optional list of [SignInMethod](#signinmethod) | The ways to sign in to its CLI through Providers.signIn, for a CLI that signs in to several things, such as Pi to each of its model providers, or in several ways, such as with an account or with an API key. A client shows them before it starts a sign-in, and SignInInput.method names one. Absent when there is only one way. |
| `credential` | optional [Credential](#credential) | What the CLI is signed in with, when it is ready and the service can tell. Never the credential itself. |
| `owner` | optional string | The principal who signed in to the account the CLI is signed in with, when credential is account and the service recorded the sign-in. Only that principal can run sessions on the account; anyone else gets permission_denied. Absent for an API key, which everyone with use shares, and for an account that was signed in to outside the service. |
| `automation` | optional [Automation](#automation) | What the provider's terms allow for unattended sessions on an account. Absent means apiKey. A client shows it before it asks an owner to run unattended on a subscription. |

### SignInInput

Which provider to sign in to, and how. Type 70.

| Field | Type | Is |
| --- | --- | --- |
| `provider` | string | The provider's id, as Providers.list names it. |
| `method` | optional string | The way to sign in, one of the provider's signInMethods. Required when the provider lists some, and failed_precondition when it names none the provider has. |
| `replace` | optional bool | Signs in over the account of another person, whom Provider.owner names, instead of failing with failed_precondition until they sign out. Only a caller with manage can sign in at all, so this is a deliberate act of a manager. |

### SignInStep

What a person has to do for the provider's sign-in to go on. Type 71.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | The step's id, which Providers.answerSignIn names. |
| `auth` | [AuthRequest](#authrequest) | What to do: the text, the URL to open and the code to enter there, as for a request. |
| `expectsCode` | bool | The sign-in page shows a code that the person pastes back with Providers.answerSignIn. |
| `secret` | optional bool | What the person gives is a secret, such as an API key, not something a page showed. A client takes it in a password input that shows and keeps nothing of it, and the service keeps it out of every log and error. Only with expectsCode. |

### SignInEvent

What a sign-in tells. Readers ignore a variant they don't know. Type 72.

| Variant | Holds | Is |
| --- | --- | --- |
| `step` | [SignInStep](#signinstep) | A person has to do something. |
| `finished` | [Provider](#provider) | The sign-in is over, and this is the provider now, with its new status. |

### SignInAnswer

The code a person pasted for a sign-in step. Type 73.

| Field | Type | Is |
| --- | --- | --- |
| `provider` | string | The provider being signed in to. |
| `step` | string | The step's id. |
| `code` | string | What the sign-in page showed, or the secret the step asked for. |

### SignInMethod

One way to sign in to a provider's CLI, such as one of Pi's model providers. Type 74.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | What to pass as SignInInput.method. |
| `label` | string | Its name for people. |
| `help` | optional string | A sentence on what signing in this way needs. |

### Credential

What a provider's CLI is signed in with. Readers treat values they don't know as an account. Type 75.

| Value | Means |
| --- | --- |
| `account` | A person's account, which they signed in to on a page. |
| `apiKey` | An API key that was entered through a sign-in with the apiKey method. |

### Workspace

The folder a session works in, and the git checkout it belongs to. Type 80.

| Field | Type | Is |
| --- | --- | --- |
| `path` | string | The absolute path of the folder. |
| `root` | optional string | The top folder of the git checkout the folder is in. |
| `branch` | optional string | The checkout's branch. Absent on a detached HEAD or outside git. |
| `commit` | optional string | The commit the checkout is on. |
| `worktree` | bool | The checkout is a linked worktree, not the repository's main one. |

### NativeRef

The provider's own record of a session. Type 81.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | The provider's session id, such as Claude Code's session id or a Codex thread id. |
| `path` | optional string | Its transcript file, where it has one. |

### Usage

Tokens, and cost and context use where the provider reports them. Type 82.

| Field | Type | Is |
| --- | --- | --- |
| `inputTokens` | uint | Input tokens, without those read from or written to the cache. |
| `outputTokens` | uint | Output tokens, reasoning included. |
| `cacheReadTokens` | uint | Input tokens read from the cache. |
| `cacheWriteTokens` | uint | Input tokens written to the cache. |
| `costUsd` | optional float64 | The cost in US dollars. |
| `contextTokens` | optional uint | Tokens in the context window now. |
| `contextWindow` | optional uint | The size of the context window. |

### SessionState

What a session is doing. An observation, not a promise: clients accept any change, and treat values they don't know as unknown. Type 83.

| Value | Means |
| --- | --- |
| `starting` | Its CLI is starting. |
| `idle` | Its CLI waits for a prompt. |
| `running` | A turn runs. |
| `waiting` | A turn waits for an answer to a request. |
| `stopped` | No CLI runs. A prompt starts it again. |
| `lost` | The CLI ended without saying why. |
| `unknown` | Nothing better is known yet. |

### Origin

Who started a session. Type 84.

| Value | Means |
| --- | --- |
| `parrot` | This service started it. |
| `external` | It was started outside Parrot and attached from its transcript. |

### Session

A conversation with an agent: its settings, its state and where it works. Type 85.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | The session's id on this service. |
| `provider` | string | The provider that runs it. |
| `title` | string | Its title: given, or taken from the first prompt. |
| `workspace` | [Workspace](#workspace) | Where it works. |
| `state` | [SessionState](#sessionstate) | What it is doing. |
| `origin` | [Origin](#origin) | Who started it. |
| `native` | optional [NativeRef](#nativeref) | The provider's record of it, once the CLI has made one. |
| `model` | optional string | Its model. |
| `effort` | optional string | Its reasoning effort. |
| `mode` | optional string | Its mode. |
| `labels` | map of string | Labels clients set, such as the project a session belongs to. |
| `options` | map of string | Settings of the provider's own, which every start of its CLI gets. |
| `createdAt` | timestamp | When it was started or attached. |
| `updatedAt` | timestamp | When it last changed. |
| `createdBy` | optional string | The principal that started or attached it. |
| `usage` | optional [Usage](#usage) | What it used so far. |
| `turn` | optional string | The turn that runs now. |
| `parent` | optional string | The session that started this one. |
| `queued` | uint | Prompts waiting in its queue. |
| `queuePaused` | bool | The queue waits: an interrupt paused it, and the next prompt resumes it. |
| `requests` | uint | Open requests. |
| `live` | bool | A CLI this service started runs it now. |
| `following` | bool | The service follows the transcript of a CLI it did not start. |
| `error` | optional string | Why its CLI last failed. |
| `seq` | uint | The sequence number of its last change. Watch from it to get only what follows. |
| `queue` | optional list of string | The user items of the queued prompts, in the order they run: the first runs next. |
| `unattended` | optional bool | No person watches it: it was started with StartInput.unattended. |
| `accountChosenBy` | optional string | On an unattended session that runs on a subscription: the principal who chose that, which is empty for the host's own call. Absent when it runs on an API key. |
| `waiting` | optional bool | A prompt waits for a free turn on the provider's account: the service runs only so many turns at once on one account, and starts the rest as turns end. |

### SessionQuery

Which sessions to list. Every condition given must hold. Type 86.

| Field | Type | Is |
| --- | --- | --- |
| `provider` | optional string | Only this provider's. |
| `under` | optional string | Only those working in this folder or below it. |
| `root` | optional string | Only those in this git checkout. |
| `labels` | optional map of string | Only those with every one of these labels. |
| `states` | optional list of [SessionState](#sessionstate) | Only those in one of these states. Empty or absent: any. |
| `limit` | optional uint | At most this many, the most recently changed first. |

### ContextRef

Text a prompt carries along, such as a file a person mentioned with @. Type 87.

| Field | Type | Is |
| --- | --- | --- |
| `uri` | string | Where it is from. |
| `title` | optional string | What to call it. |
| `text` | string | Its text. |

### AttachmentInput

A file sent with a prompt. Type 88.

| Field | Type | Is |
| --- | --- | --- |
| `name` | string | Its file name. |
| `contentType` | string | Its media type, such as image/png. |
| `data` | bytes | Its content. |

### Prompt

What a person sends an agent. Type 89.

| Field | Type | Is |
| --- | --- | --- |
| `text` | string | What they wrote. |
| `attachments` | optional list of [AttachmentInput](#attachmentinput) | Images and files. |
| `context` | optional list of [ContextRef](#contextref) | Text to send with it. |

### Delivery

What a prompt does when a turn runs. When the session is idle every prompt starts a turn. Type 90.

| Value | Means |
| --- | --- |
| `auto` | Steers when the provider can, and queues otherwise. |
| `queue` | Waits in the queue until the turn ends. |
| `steer` | Joins the running turn. Fails with unimplemented when the provider can't. |
| `interrupt` | Interrupts the turn and starts a new one with the prompt. |

### StartInput

A new session. Type 91.

| Field | Type | Is |
| --- | --- | --- |
| `provider` | string | The provider to run it. |
| `cwd` | string | The absolute path of the folder to work in. It must exist. |
| `title` | optional string | Its title. Without one, the first prompt names it. |
| `model` | optional string | Its model. The provider's default without one. |
| `effort` | optional string | Its reasoning effort. |
| `mode` | optional string | Its mode. |
| `labels` | optional map of string | Labels for clients, such as the project it belongs to. |
| `prompt` | optional [Prompt](#prompt) | A first prompt, which starts the first turn. |
| `parent` | optional string | The session that starts this one. |
| `options` | optional map of string | Settings of the provider's own, by name. A provider ignores names it doesn't know. |
| `unattended` | optional bool | No person watches the session, as with a schedule, a webhook or orchestration. It runs on an API key. When the CLI is signed in to an account, the start fails with failed_precondition unless accountChosen is set. |
| `accountChosen` | optional bool | With unattended: the caller chooses to run on the subscription the CLI is signed in to. Allowed only for the account's owner, and only where Provider.automation is accountWithConsent. The choice is recorded in Session.accountChosenBy. |

### PromptInput

A prompt for a session. Type 92.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `prompt` | [Prompt](#prompt) | The prompt. |
| `delivery` | optional [Delivery](#delivery) | What it does when a turn runs. auto without one. |

### Delivered

What a prompt did. Type 93.

| Value | Means |
| --- | --- |
| `started` | It started a turn. |
| `steered` | It joined the running turn. |
| `queued` | It waits in the queue. |

### PromptResult

Where a prompt went. Type 94.

| Field | Type | Is |
| --- | --- | --- |
| `item` | string | The user item that holds it. |
| `delivered` | [Delivered](#delivered) | What it did. |
| `turn` | optional string | The turn it started or joined. |

### ConfigureInput

Changes to a session. Fields left out stay as they are. Type 95.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `title` | optional string | A new title. |
| `model` | optional string | A new model. Without liveModel it applies when the CLI next starts. |
| `effort` | optional string | A new effort. Without liveEffort it applies when the CLI next starts. |
| `mode` | optional string | A new mode. Without liveMode it applies when the CLI next starts. |
| `labels` | optional map of string | Labels that replace all of the session's labels. |

### ItemRef

An item of a session. Type 96.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `item` | string | The item's id. |

### DiscoverQuery

Which sessions of the providers' own records to list. Type 97.

| Field | Type | Is |
| --- | --- | --- |
| `provider` | optional string | Only this provider's. |
| `under` | optional string | Only those that worked in this folder or below it. |
| `limit` | optional uint | At most this many, the most recently changed first. |

### Discovered

A session a provider recorded, which may have been started outside Parrot. Type 98.

| Field | Type | Is |
| --- | --- | --- |
| `provider` | string | The provider. |
| `native` | [NativeRef](#nativeref) | The provider's record. |
| `cwd` | string | The folder it worked in. |
| `title` | string | Its title, or its first prompt. |
| `updatedAt` | timestamp | When its record last changed. |
| `session` | optional string | The session on this service it is attached as, if it is. |

### AttachInput

A recorded session to attach. Type 99.

| Field | Type | Is |
| --- | --- | --- |
| `provider` | string | The provider. |
| `native` | string | The provider's session id, from Discovered.native.id. |
| `title` | optional string | Its title. The record's without one. |
| `labels` | optional map of string | Labels for clients. |

### TurnStatus

How a turn is going. Readers treat values they don't know as failed. Type 100.

| Value | Means |
| --- | --- |
| `running` | The agent works. |
| `completed` | It stopped by itself. |
| `interrupted` | Someone interrupted it. |
| `failed` | It stopped with an error. |

### Turn

One run of the agent, from a prompt until it stops. Type 101.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | The turn's id. |
| `session` | string | Its session. |
| `status` | [TurnStatus](#turnstatus) | How it is going. |
| `startedAt` | timestamp | When it started. |
| `endedAt` | optional timestamp | When it ended. |
| `prompt` | optional string | The user item that started it. |
| `stop` | optional string | Why it stopped, as the provider says, such as end, maxTokens or refusal. |
| `error` | optional string | What went wrong, for a failed turn. |
| `usage` | optional [Usage](#usage) | What it used. |

### Source

Where an item's content came from. Type 110.

| Value | Means |
| --- | --- |
| `native` | The CLI's own protocol. |
| `transcript` | The CLI's transcript file. |
| `terminal` | The CLI's terminal screen. No provider sets it. |
| `runtime` | This service. |

### StepStatus

How a step is going. Readers treat values they don't know as running. Type 111.

| Value | Means |
| --- | --- |
| `pending` | It waits, for an approval among other things. |
| `running` | It runs. |
| `completed` | It finished. |
| `failed` | It failed. |
| `declined` | A person or a rule declined it. |
| `cancelled` | It was cancelled before it finished. |

### UserState

Where a prompt is. Type 112.

| Value | Means |
| --- | --- |
| `queued` | It waits in the queue. |
| `sent` | The agent has it. |
| `steered` | It joined a running turn. |
| `cancelled` | It was taken out of the queue. |

### Attachment

A file a prompt carried. Type 113.

| Field | Type | Is |
| --- | --- | --- |
| `name` | string | Its file name. |
| `contentType` | string | Its media type. |
| `size` | uint | Its size in bytes. |

### UserMessage

A prompt. Type 114.

| Field | Type | Is |
| --- | --- | --- |
| `text` | string | What was written. |
| `attachments` | list of [Attachment](#attachment) | The files it carried. |
| `context` | list of [ContextRef](#contextref) | The text it carried along. |
| `state` | [UserState](#userstate) | Where it is. |

### AgentMessage

What the agent wrote. Type 115.

| Field | Type | Is |
| --- | --- | --- |
| `text` | string | Markdown. |

### Reasoning

The agent's thinking. Type 116.

| Field | Type | Is |
| --- | --- | --- |
| `text` | string | Its text. |
| `summary` | bool | The text is a summary, not the thinking itself. |

### ToolCall

A tool the agent called that has no item kind of its own. Type 117.

| Field | Type | Is |
| --- | --- | --- |
| `name` | string | The tool's name. |
| `title` | optional string | What it does to what, in a line. |
| `input` | optional string | Its input as JSON. |
| `output` | optional string | Its output, cut at 64 KiB. |
| `status` | [StepStatus](#stepstatus) | How it is going. |
| `server` | optional string | The MCP server it belongs to. |
| `error` | optional string | What went wrong. |

### CommandRun

A shell command the agent ran. Type 118.

| Field | Type | Is |
| --- | --- | --- |
| `command` | string | The command line. |
| `cwd` | optional string | The folder it ran in. |
| `output` | optional string | What it printed, cut at 64 KiB. |
| `exitCode` | optional int | Its exit code. |
| `status` | [StepStatus](#stepstatus) | How it is going. |

### FileOp

What happened to a file. Type 119.

| Value | Means |
| --- | --- |
| `add` | It was created. |
| `modify` | It was changed. |
| `delete` | It was deleted. |
| `rename` | It was moved, and maybe changed. |

### FileEdit

One file of a change. Type 120.

| Field | Type | Is |
| --- | --- | --- |
| `path` | string | The file's path. |
| `op` | [FileOp](#fileop) | What happened to it. |
| `from` | optional string | Its old path, for a rename. |
| `diff` | optional string | A unified diff of the change. |

### FileChange

Files the agent changed. Type 121.

| Field | Type | Is |
| --- | --- | --- |
| `changes` | list of [FileEdit](#fileedit) | The files. |
| `status` | [StepStatus](#stepstatus) | How it is going. |

### PlanStepStatus

How far a plan step is. Type 122.

| Value | Means |
| --- | --- |
| `pending` | Not started. |
| `inProgress` | Under way. |
| `completed` | Done. |

### PlanStep

One step of a plan. Type 123.

| Field | Type | Is |
| --- | --- | --- |
| `text` | string | The step. |
| `status` | [PlanStepStatus](#planstepstatus) | How far it is. |

### PlanStatus

What a plan is for. Type 124.

| Value | Means |
| --- | --- |
| `draft` | The agent keeps it as it works, as a to-do list. |
| `proposed` | The agent proposes it and waits for an answer. |
| `accepted` | It was accepted. |
| `rejected` | It was rejected. |

### Plan

A plan or a to-do list. Type 125.

| Field | Type | Is |
| --- | --- | --- |
| `steps` | list of [PlanStep](#planstep) | Its steps. |
| `text` | optional string | The plan as Markdown, when it is prose. |
| `status` | [PlanStatus](#planstatus) | What it is for. |

### Subagent

An agent the agent started. Type 126.

| Field | Type | Is |
| --- | --- | --- |
| `title` | string | Its task. |
| `session` | optional string | Its session on this service, when it has one. |
| `status` | [StepStatus](#stepstatus) | How it is going. |

### WebAccess

A web search or a page fetch. Type 127.

| Field | Type | Is |
| --- | --- | --- |
| `query` | optional string | The search. |
| `url` | optional string | The page. |
| `status` | [StepStatus](#stepstatus) | How it is going. |

### Compaction

The conversation was summarised to free context. Type 128.

| Field | Type | Is |
| --- | --- | --- |
| `auto` | bool | The CLI did it by itself. |
| `summary` | optional string | The summary. |

### NoticeLevel

How much a notice matters. Type 129.

| Value | Means |
| --- | --- |
| `info` | For information. |
| `warning` | Something a person should know. |

### Notice

A line from the CLI or the service that is not the agent's. Type 130.

| Field | Type | Is |
| --- | --- | --- |
| `level` | [NoticeLevel](#noticelevel) | How much it matters. |
| `text` | string | The line. |

### ErrorItem

An error in the conversation. Type 131.

| Field | Type | Is |
| --- | --- | --- |
| `message` | string | What went wrong. |
| `code` | optional string | The provider's code for it. |

### ItemBody

What an item is. Readers show a variant they don't know as a generic step, or skip it. Type 132.

| Variant | Holds | Is |
| --- | --- | --- |
| `user` | [UserMessage](#usermessage) | A prompt. |
| `assistant` | [AgentMessage](#agentmessage) | The agent's text. |
| `reasoning` | [Reasoning](#reasoning) | The agent's thinking. |
| `tool` | [ToolCall](#toolcall) | A tool call. |
| `command` | [CommandRun](#commandrun) | A shell command. |
| `fileChange` | [FileChange](#filechange) | Changed files. |
| `plan` | [Plan](#plan) | A plan. |
| `subagent` | [Subagent](#subagent) | A subagent. |
| `web` | [WebAccess](#webaccess) | A web search or fetch. |
| `compaction` | [Compaction](#compaction) | A compaction. |
| `notice` | [Notice](#notice) | A notice. |
| `error` | [ErrorItem](#erroritem) | An error. |

### Item

One thing in a conversation. Type 133.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | The item's id, unique in its session. |
| `session` | string | Its session. |
| `turn` | optional string | The turn it belongs to. |
| `parent` | optional string | The item it belongs under, such as the subagent whose step it is. |
| `source` | [Source](#source) | Where its content came from. |
| `at` | timestamp | When it started. |
| `streaming` | bool | Its text is still arriving. |
| `seq` | uint | The sequence number of its last change in the session. |
| `body` | [ItemBody](#itembody) | What it is. |

### HistoryQuery

A page of a session's items, counted back from the newest. Type 134.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `before` | optional string | Only items that started before this item. The newest items without it. |
| `limit` | optional uint | At most this many. 200 without one. |

### ItemPage

Items of a session in the order they started. Type 135.

| Field | Type | Is |
| --- | --- | --- |
| `items` | list of [Item](#item) | The items. |
| `more` | bool | Older items are left. |

### RequestStatus

Where a request is. Type 140.

| Value | Means |
| --- | --- |
| `open` | It waits for an answer. |
| `answered` | It was answered. |
| `cancelled` | Its turn ended, or the agent withdrew it. |

### SubjectKind

What an approval is about. Type 141.

| Value | Means |
| --- | --- |
| `tool` | A tool call. |
| `command` | A shell command. |
| `files` | Changes to files. |
| `network` | Reaching a host. |
| `plan` | Starting on a plan. |
| `other` | Something else. Approval.title says what. |

### Subject

What an approval is about. Type 142.

| Field | Type | Is |
| --- | --- | --- |
| `kind` | [SubjectKind](#subjectkind) | What it is. |
| `tool` | optional string | The tool. |
| `command` | optional string | The command line. |
| `paths` | list of string | The files. |
| `host` | optional string | The host. |

### Intent

What choosing an answer does. Type 143.

| Value | Means |
| --- | --- |
| `allow` | Lets the agent go ahead. |
| `deny` | Stops it. |
| `other` | Something else, such as staying in plan mode. |

### Scope

How long an answer holds. Type 144.

| Value | Means |
| --- | --- |
| `once` | For this request. |
| `session` | For the rest of the session. |
| `always` | From now on, in the CLI's own settings. |

### AnswerChoice

An answer to an approval. Type 145.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | What to pass as AnswerInput.choice. |
| `label` | string | What to show. |
| `intent` | [Intent](#intent) | What choosing it does. |
| `scope` | [Scope](#scope) | How long it holds. |

### Approval

The agent asks to go ahead with something. Type 146.

| Field | Type | Is |
| --- | --- | --- |
| `title` | string | What it wants to do, in a line. |
| `detail` | optional string | More about it, such as the reason the agent gave. |
| `subject` | [Subject](#subject) | What it is about. |
| `choices` | list of [AnswerChoice](#answerchoice) | The answers. |

### QuestionOption

An answer a question offers. Type 147.

| Field | Type | Is |
| --- | --- | --- |
| `label` | string | The answer. |
| `description` | optional string | What it means. |

### Question

One question. Type 148.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | What to pass as QuestionAnswer.question. |
| `text` | string | The question. |
| `header` | optional string | A short heading for it. |
| `options` | list of [QuestionOption](#questionoption) | The answers it offers. |
| `multiple` | bool | More than one option may be chosen. |
| `free` | bool | An answer of one's own is taken too. |

### Questions

The agent asks questions. Type 149.

| Field | Type | Is |
| --- | --- | --- |
| `questions` | list of [Question](#question) | The questions. |

### InputRequest

The agent asks for free text. Type 150.

| Field | Type | Is |
| --- | --- | --- |
| `prompt` | string | What it asks. |

### AuthRequest

The CLI asks a person to sign in. Type 151.

| Field | Type | Is |
| --- | --- | --- |
| `text` | string | What to do. |
| `url` | optional string | Where to sign in. |
| `code` | optional string | A code to enter there. |

### RequestBody

What a request asks. Readers show a variant they don't know with its free-text answer only. Type 152.

| Variant | Holds | Is |
| --- | --- | --- |
| `approval` | [Approval](#approval) | To go ahead. |
| `question` | [Questions](#questions) | Questions. |
| `input` | [InputRequest](#inputrequest) | Free text. |
| `auth` | [AuthRequest](#authrequest) | To sign in. |

### QuestionAnswer

The answer to one question. Type 153.

| Field | Type | Is |
| --- | --- | --- |
| `question` | string | The question's id. |
| `values` | list of string | The labels of the options chosen, or the answer of one's own. |

### Answer

An answer to a request. Type 154.

| Field | Type | Is |
| --- | --- | --- |
| `choice` | optional string | The choice's id, for an approval. |
| `answers` | list of [QuestionAnswer](#questionanswer) | The answers, for questions. |
| `text` | optional string | Free text, or a message to the agent with a denial. |

### Request

Something the agent asks a person. The turn waits while one is open. Type 155.

| Field | Type | Is |
| --- | --- | --- |
| `id` | string | The request's id, unique in its session. |
| `session` | string | Its session. |
| `turn` | optional string | The turn that waits for it. |
| `item` | optional string | The item it is about, such as the tool call that needs approval. |
| `status` | [RequestStatus](#requeststatus) | Where it is. |
| `createdAt` | timestamp | When it was asked. |
| `body` | [RequestBody](#requestbody) | What it asks. |
| `answer` | optional [Answer](#answer) | How it was answered. |
| `answeredBy` | optional string | The principal that answered it. |

### RequestQuery

Which open requests to list. Type 156.

| Field | Type | Is |
| --- | --- | --- |
| `session` | optional string | Only this session's. |

### AnswerInput

An answer to an open request. The first answer wins. Type 157.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `request` | string | The request. |
| `choice` | optional string | For an approval: one of its choices' ids. |
| `answers` | optional list of [QuestionAnswer](#questionanswer) | For questions: an answer to each. |
| `text` | optional string | For input: the text. With a denial: a message to the agent. |

### ItemDelta

More text for a streaming item. Type 160.

| Field | Type | Is |
| --- | --- | --- |
| `item` | string | The item. |
| `field` | string | The field it adds to: text, or output for a tool or command. |
| `text` | string | The text to add. |

### EventBody

What changed. Readers skip a variant they don't know. Type 161.

| Variant | Holds | Is |
| --- | --- | --- |
| `session` | [Session](#session) | The session, as it is now. |
| `item` | [Item](#item) | An item, as it is now: new or changed. |
| `delta` | [ItemDelta](#itemdelta) | Text added to an item. |
| `removed` | string | The id of an item that was taken away. |
| `turn` | [Turn](#turn) | A turn, as it is now. |
| `request` | [Request](#request) | A request, as it is now. |
| `synced` | nothing | Everything before has been sent; what follows happens live. |
| `reset` | nothing | Start over: forget the session's items and take what follows. |

### Event

A change to a session. Type 162.

| Field | Type | Is |
| --- | --- | --- |
| `seq` | uint | Its sequence number in the session. Zero for synced and reset. |
| `at` | timestamp | When it happened. |
| `body` | [EventBody](#eventbody) | What changed. |

### WatchInput

Which session to watch, and from where. Type 163.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `after` | optional uint | Send only what changed after this sequence number. Without it, everything: the session, its turns, items and open requests. |

### ListEvent

A change to the list of sessions. Readers skip a variant they don't know. Type 164.

| Variant | Holds | Is |
| --- | --- | --- |
| `session` | [Session](#session) | A session, as it is now: new or changed. |
| `removed` | string | The id of a session that was removed or no longer matches. |
| `synced` | nothing | Every matching session has been sent; what follows happens live. |

### EditInput

A new text for a queued prompt. Type 165.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `item` | string | The user item of the queued prompt. |
| `prompt` | [Prompt](#prompt) | What the prompt becomes: its text, attachments and context all replace the old ones. |

### MoveInput

A queued prompt to put somewhere else in the queue. Type 166.

| Field | Type | Is |
| --- | --- | --- |
| `session` | string | The session. |
| `item` | string | The user item of the queued prompt. |
| `before` | optional string | The user item of the queued prompt it goes before. Without one it goes to the end. |

### Automation

What a provider's terms allow for work that no person watches. Readers treat values they don't know as apiKey. Type 167.

| Value | Means |
| --- | --- |
| `apiKey` | Only API keys: its terms don't give a subscription to automation. |
| `accountWithConsent` | A subscription, when its owner chose that for work of their own. |
