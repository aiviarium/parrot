// parrot.agents@1: coding agents on one machine. A Parrot service publishes one facet implementing it for
// the machine it runs on, where the code and the agent CLIs are. Clients find every such facet by its
// `implements` hash and read sessions, turns, items and requests through it.
//
// IDs are part of the wire format. Types use 64 and up, enum values 64 and up in blocks of 16 per enum,
// and methods blocks of 10 or 20 per service, so each can grow without renumbering. Inside version 1 the
// interface only grows (core 6.7): new optional fields at the end of a struct, new enum values, new
// variants, new types and methods.
import { Builder, E, F, list, map, O, stream, T, V } from "./idl"

export const NAME = "parrot.agents"
export const VERSION = "1.7.1"

export function agents(): Builder {
  const b = new Builder(NAME, VERSION)

  // ── providers ──

  const providerStatus = b.enum(
    64,
    "ProviderStatus",
    "Whether a provider can start sessions. Readers treat values they don't know as error.",
    E(64, "ready", "Its CLI is installed and signed in."),
    E(65, "missing", "Its CLI is not installed, or not on the service's PATH."),
    E(66, "signedOut", "Its CLI is installed but not signed in."),
    E(67, "unsupported", "Its CLI's version is outside the range the provider covers."),
    E(68, "error", "Checking it failed. Provider.detail says why."),
  )
  const feature = b.enum(
    65,
    "Feature",
    "Something a provider can do. A client offers only what the provider lists.",
    E(80, "steer", "A prompt sent while a turn runs joins that turn."),
    E(81, "interrupt", "A running turn can be interrupted."),
    E(82, "resume", "A stopped session continues where it left off."),
    E(83, "attach", "Sessions started outside Parrot can be listed and attached from their transcripts."),
    E(84, "follow", "An attached session that another process runs is followed as it changes."),
    E(85, "images", "Prompts take images."),
    E(86, "files", "Prompts take other files."),
    E(87, "liveModel", "The model can change during a session."),
    E(88, "liveEffort", "The reasoning effort can change during a session."),
    E(89, "liveMode", "The mode can change during a session."),
    E(90, "usage", "Turns report token counts."),
  )
  const choice = b.struct(
    66,
    "Choice",
    "A value a setting can take: a model, an effort or a mode.",
    F("id", T.string, "What to pass in StartInput or ConfigureInput."),
    F("label", T.string, "What to show."),
    O("description", T.string, "A line about it."),
    F("efforts", list(T.string), "For a model: the efforts it accepts. Empty: the provider's list."),
  )
  const commandKind = b.enum(
    67,
    "CommandKind",
    "What a command is.",
    E(96, "command", "A slash command of the CLI."),
    E(97, "skill", "A skill the agent can use."),
  )
  const command = b.struct(
    68,
    "Command",
    "A slash command or a skill. A prompt that starts with /name runs it.",
    F("name", T.string, "Its name, without the slash."),
    O("description", T.string, "What it does."),
    O("argumentHint", T.string, "What it takes, such as [instructions]."),
    F("kind", commandKind, "Whether it is a command or a skill."),
  )
  const signInMethod = b.struct(
    74,
    "SignInMethod",
    "One way to sign in to a provider's CLI, such as one of Pi's model providers.",
    F("id", T.string, "What to pass as SignInInput.method."),
    F("label", T.string, "Its name for people."),
    O("help", T.string, "A sentence on what signing in this way needs."),
  )
  const credential = b.enum(
    75,
    "Credential",
    "What a provider's CLI is signed in with. Readers treat values they don't know as an account.",
    E(368, "account", "A person's account, which they signed in to on a page."),
    E(369, "apiKey", "An API key that was entered through a sign-in with the apiKey method."),
  )
  const automation = b.enum(
    167,
    "Automation",
    "What a provider's terms allow for work that no person watches. Readers treat values they don't know as apiKey.",
    E(370, "apiKey", "Only API keys: its terms don't give a subscription to automation."),
    E(371, "accountWithConsent", "A subscription, when its owner chose that for work of their own."),
  )
  const provider = b.struct(
    69,
    "Provider",
    "An agent CLI this service can run, such as Claude Code or Codex, and what it offers.",
    F("id", T.string, "The provider's id, such as claude or codex."),
    F("label", T.string, "Its name for people."),
    F("status", providerStatus, "Whether it can start sessions now."),
    O("version", T.string, "The CLI's version, where the service found it."),
    O("detail", T.string, "Why it is not ready, in a sentence a person can act on."),
    F("features", list(feature), "What it can do."),
    F("models", list(choice), "The models it offers."),
    F("efforts", list(choice), "The reasoning efforts it offers."),
    F("modes", list(choice), "Its permission and collaboration modes, plan mode among them."),
    O("defaultModel", T.string, "The model a session gets when StartInput names none."),
    O("defaultEffort", T.string, "The effort a session gets when StartInput names none."),
    O("defaultMode", T.string, "The mode a session gets when StartInput names none."),
    F(
      "commands",
      list(command),
      "Its slash commands and skills, as far as it reports them before a session.",
    ),
    O(
      "signInMethods",
      list(signInMethod),
      "The ways to sign in to its CLI through Providers.signIn, for a CLI that signs in to several things, such as Pi to each of its model providers, or in several ways, such as with an account or with an API key. A client shows them before it starts a sign-in, and SignInInput.method names one. Absent when there is only one way.",
    ),
    O(
      "credential",
      credential,
      "What the CLI is signed in with, when it is ready and the service can tell. Never the credential itself.",
    ),
    O(
      "owner",
      T.string,
      "The principal who signed in to the account the CLI is signed in with, when credential is account and the service recorded the sign-in. Only that principal can run sessions on the account; anyone else gets permission_denied. Absent for an API key, which everyone with use shares, and for an account that was signed in to outside the service.",
    ),
    O(
      "automation",
      automation,
      "What the provider's terms allow for unattended sessions on an account. Absent means apiKey. A client shows it before it asks an owner to run unattended on a subscription.",
    ),
  )

  // ── sessions ──

  const workspace = b.struct(
    80,
    "Workspace",
    "The folder a session works in, and the git checkout it belongs to.",
    F("path", T.string, "The absolute path of the folder."),
    O("root", T.string, "The top folder of the git checkout the folder is in."),
    O("branch", T.string, "The checkout's branch. Absent on a detached HEAD or outside git."),
    O("commit", T.string, "The commit the checkout is on."),
    F("worktree", T.bool, "The checkout is a linked worktree, not the repository's main one."),
  )
  const nativeRef = b.struct(
    81,
    "NativeRef",
    "The provider's own record of a session.",
    F("id", T.string, "The provider's session id, such as Claude Code's session id or a Codex thread id."),
    O("path", T.string, "Its transcript file, where it has one."),
  )
  const usage = b.struct(
    82,
    "Usage",
    "Tokens, and cost and context use where the provider reports them.",
    F("inputTokens", T.uint, "Input tokens, without those read from or written to the cache."),
    F("outputTokens", T.uint, "Output tokens, reasoning included."),
    F("cacheReadTokens", T.uint, "Input tokens read from the cache."),
    F("cacheWriteTokens", T.uint, "Input tokens written to the cache."),
    O("costUsd", T.float, "The cost in US dollars."),
    O("contextTokens", T.uint, "Tokens in the context window now."),
    O("contextWindow", T.uint, "The size of the context window."),
  )
  const sessionState = b.enum(
    83,
    "SessionState",
    "What a session is doing. An observation, not a promise: clients accept any change, and treat values they don't know as unknown.",
    E(112, "starting", "Its CLI is starting."),
    E(113, "idle", "Its CLI waits for a prompt."),
    E(114, "running", "A turn runs."),
    E(115, "waiting", "A turn waits for an answer to a request."),
    E(116, "stopped", "No CLI runs. A prompt starts it again."),
    E(117, "lost", "The CLI ended without saying why."),
    E(118, "unknown", "Nothing better is known yet."),
  )
  const origin = b.enum(
    84,
    "Origin",
    "Who started a session.",
    E(128, "parrot", "This service started it."),
    E(129, "external", "It was started outside Parrot and attached from its transcript."),
  )
  const session = b.struct(
    85,
    "Session",
    "A conversation with an agent: its settings, its state and where it works.",
    F("id", T.string, "The session's id on this service."),
    F("provider", T.string, "The provider that runs it."),
    F("title", T.string, "Its title: given, or taken from the first prompt."),
    F("workspace", workspace, "Where it works."),
    F("state", sessionState, "What it is doing."),
    F("origin", origin, "Who started it."),
    O("native", nativeRef, "The provider's record of it, once the CLI has made one."),
    O("model", T.string, "Its model."),
    O("effort", T.string, "Its reasoning effort."),
    O("mode", T.string, "Its mode."),
    F("labels", map(T.string), "Labels clients set, such as the project a session belongs to."),
    F("options", map(T.string), "Settings of the provider's own, which every start of its CLI gets."),
    F("createdAt", T.time, "When it was started or attached."),
    F("updatedAt", T.time, "When it last changed."),
    O("createdBy", T.string, "The principal that started or attached it."),
    O("usage", usage, "What it used so far."),
    O("turn", T.string, "The turn that runs now."),
    O("parent", T.string, "The session that started this one."),
    F("queued", T.uint, "Prompts waiting in its queue."),
    F("queuePaused", T.bool, "The queue waits: an interrupt paused it, and the next prompt resumes it."),
    F("requests", T.uint, "Open requests."),
    F("live", T.bool, "A CLI this service started runs it now."),
    F("following", T.bool, "The service follows the transcript of a CLI it did not start."),
    O("error", T.string, "Why its CLI last failed."),
    F("seq", T.uint, "The sequence number of its last change. Watch from it to get only what follows."),
    O(
      "queue",
      list(T.string),
      "The user items of the queued prompts, in the order they run: the first runs next.",
    ),
    O("unattended", T.bool, "No person watches it: it was started with StartInput.unattended."),
    O(
      "accountChosenBy",
      T.string,
      "On an unattended session that runs on a subscription: the principal who chose that, which is empty for the host's own call. Absent when it runs on an API key.",
    ),
    O(
      "waiting",
      T.bool,
      "A prompt waits for a free turn on the provider's account: the service runs only so many turns at once on one account, and starts the rest as turns end.",
    ),
  )
  const sessionQuery = b.struct(
    86,
    "SessionQuery",
    "Which sessions to list. Every condition given must hold.",
    O("provider", T.string, "Only this provider's."),
    O("under", T.string, "Only those working in this folder or below it."),
    O("root", T.string, "Only those in this git checkout."),
    O("labels", map(T.string), "Only those with every one of these labels."),
    O("states", list(sessionState), "Only those in one of these states. Empty or absent: any."),
    O("limit", T.uint, "At most this many, the most recently changed first."),
  )
  const contextRef = b.struct(
    87,
    "ContextRef",
    "Text a prompt carries along, such as a file a person mentioned with @.",
    F("uri", T.string, "Where it is from."),
    O("title", T.string, "What to call it."),
    F("text", T.string, "Its text."),
  )
  const attachmentInput = b.struct(
    88,
    "AttachmentInput",
    "A file sent with a prompt.",
    F("name", T.string, "Its file name."),
    F("contentType", T.string, "Its media type, such as image/png."),
    F("data", T.bytes, "Its content."),
  )
  const prompt = b.struct(
    89,
    "Prompt",
    "What a person sends an agent.",
    F("text", T.string, "What they wrote."),
    O("attachments", list(attachmentInput), "Images and files."),
    O("context", list(contextRef), "Text to send with it."),
  )
  const delivery = b.enum(
    90,
    "Delivery",
    "What a prompt does when a turn runs. When the session is idle every prompt starts a turn.",
    E(144, "auto", "Steers when the provider can, and queues otherwise."),
    E(145, "queue", "Waits in the queue until the turn ends."),
    E(146, "steer", "Joins the running turn. Fails with unimplemented when the provider can't."),
    E(147, "interrupt", "Interrupts the turn and starts a new one with the prompt."),
  )
  const startInput = b.struct(
    91,
    "StartInput",
    "A new session.",
    F("provider", T.string, "The provider to run it."),
    F("cwd", T.string, "The absolute path of the folder to work in. It must exist."),
    O("title", T.string, "Its title. Without one, the first prompt names it."),
    O("model", T.string, "Its model. The provider's default without one."),
    O("effort", T.string, "Its reasoning effort."),
    O("mode", T.string, "Its mode."),
    O("labels", map(T.string), "Labels for clients, such as the project it belongs to."),
    O("prompt", prompt, "A first prompt, which starts the first turn."),
    O("parent", T.string, "The session that starts this one."),
    O(
      "options",
      map(T.string),
      "Settings of the provider's own, by name. A provider ignores names it doesn't know.",
    ),
    O(
      "unattended",
      T.bool,
      "No person watches the session, as with a schedule, a webhook or orchestration. It runs on an API key. When the CLI is signed in to an account, the start fails with failed_precondition unless accountChosen is set.",
    ),
    O(
      "accountChosen",
      T.bool,
      "With unattended: the caller chooses to run on the subscription the CLI is signed in to. Allowed only for the account's owner, and only where Provider.automation is accountWithConsent. The choice is recorded in Session.accountChosenBy.",
    ),
  )
  const promptInput = b.struct(
    92,
    "PromptInput",
    "A prompt for a session.",
    F("session", T.string, "The session."),
    F("prompt", prompt, "The prompt."),
    O("delivery", delivery, "What it does when a turn runs. auto without one."),
  )
  const delivered = b.enum(
    93,
    "Delivered",
    "What a prompt did.",
    E(160, "started", "It started a turn."),
    E(161, "steered", "It joined the running turn."),
    E(162, "queued", "It waits in the queue."),
  )
  const promptResult = b.struct(
    94,
    "PromptResult",
    "Where a prompt went.",
    F("item", T.string, "The user item that holds it."),
    F("delivered", delivered, "What it did."),
    O("turn", T.string, "The turn it started or joined."),
  )
  const configureInput = b.struct(
    95,
    "ConfigureInput",
    "Changes to a session. Fields left out stay as they are.",
    F("session", T.string, "The session."),
    O("title", T.string, "A new title."),
    O("model", T.string, "A new model. Without liveModel it applies when the CLI next starts."),
    O("effort", T.string, "A new effort. Without liveEffort it applies when the CLI next starts."),
    O("mode", T.string, "A new mode. Without liveMode it applies when the CLI next starts."),
    O("labels", map(T.string), "Labels that replace all of the session's labels."),
  )
  const itemRef = b.struct(
    96,
    "ItemRef",
    "An item of a session.",
    F("session", T.string, "The session."),
    F("item", T.string, "The item's id."),
  )
  const editInput = b.struct(
    165,
    "EditInput",
    "A new text for a queued prompt.",
    F("session", T.string, "The session."),
    F("item", T.string, "The user item of the queued prompt."),
    F(
      "prompt",
      prompt,
      "What the prompt becomes: its text, attachments and context all replace the old ones.",
    ),
  )
  const moveInput = b.struct(
    166,
    "MoveInput",
    "A queued prompt to put somewhere else in the queue.",
    F("session", T.string, "The session."),
    F("item", T.string, "The user item of the queued prompt."),
    O(
      "before",
      T.string,
      "The user item of the queued prompt it goes before. Without one it goes to the end.",
    ),
  )
  const discoverQuery = b.struct(
    97,
    "DiscoverQuery",
    "Which sessions of the providers' own records to list.",
    O("provider", T.string, "Only this provider's."),
    O("under", T.string, "Only those that worked in this folder or below it."),
    O("limit", T.uint, "At most this many, the most recently changed first."),
  )
  const discovered = b.struct(
    98,
    "Discovered",
    "A session a provider recorded, which may have been started outside Parrot.",
    F("provider", T.string, "The provider."),
    F("native", nativeRef, "The provider's record."),
    F("cwd", T.string, "The folder it worked in."),
    F("title", T.string, "Its title, or its first prompt."),
    F("updatedAt", T.time, "When its record last changed."),
    O("session", T.string, "The session on this service it is attached as, if it is."),
  )
  const attachInput = b.struct(
    99,
    "AttachInput",
    "A recorded session to attach.",
    F("provider", T.string, "The provider."),
    F("native", T.string, "The provider's session id, from Discovered.native.id."),
    O("title", T.string, "Its title. The record's without one."),
    O("labels", map(T.string), "Labels for clients."),
  )

  // ── turns ──

  const turnStatus = b.enum(
    100,
    "TurnStatus",
    "How a turn is going. Readers treat values they don't know as failed.",
    E(176, "running", "The agent works."),
    E(177, "completed", "It stopped by itself."),
    E(178, "interrupted", "Someone interrupted it."),
    E(179, "failed", "It stopped with an error."),
  )
  const turn = b.struct(
    101,
    "Turn",
    "One run of the agent, from a prompt until it stops.",
    F("id", T.string, "The turn's id."),
    F("session", T.string, "Its session."),
    F("status", turnStatus, "How it is going."),
    F("startedAt", T.time, "When it started."),
    O("endedAt", T.time, "When it ended."),
    O("prompt", T.string, "The user item that started it."),
    O("stop", T.string, "Why it stopped, as the provider says, such as end, maxTokens or refusal."),
    O("error", T.string, "What went wrong, for a failed turn."),
    O("usage", usage, "What it used."),
  )

  // ── items ──

  const source = b.enum(
    110,
    "Source",
    "Where an item's content came from.",
    E(192, "native", "The CLI's own protocol."),
    E(193, "transcript", "The CLI's transcript file."),
    E(194, "terminal", "The CLI's terminal screen. No provider sets it."),
    E(195, "runtime", "This service."),
  )
  const stepStatus = b.enum(
    111,
    "StepStatus",
    "How a step is going. Readers treat values they don't know as running.",
    E(208, "pending", "It waits, for an approval among other things."),
    E(209, "running", "It runs."),
    E(210, "completed", "It finished."),
    E(211, "failed", "It failed."),
    E(212, "declined", "A person or a rule declined it."),
    E(213, "cancelled", "It was cancelled before it finished."),
  )
  const userState = b.enum(
    112,
    "UserState",
    "Where a prompt is.",
    E(224, "queued", "It waits in the queue."),
    E(225, "sent", "The agent has it."),
    E(226, "steered", "It joined a running turn."),
    E(227, "cancelled", "It was taken out of the queue."),
  )
  const attachment = b.struct(
    113,
    "Attachment",
    "A file a prompt carried.",
    F("name", T.string, "Its file name."),
    F("contentType", T.string, "Its media type."),
    F("size", T.uint, "Its size in bytes."),
  )
  const userMessage = b.struct(
    114,
    "UserMessage",
    "A prompt.",
    F("text", T.string, "What was written."),
    F("attachments", list(attachment), "The files it carried."),
    F("context", list(contextRef), "The text it carried along."),
    F("state", userState, "Where it is."),
  )
  const agentMessage = b.struct(
    115,
    "AgentMessage",
    "What the agent wrote.",
    F("text", T.string, "Markdown."),
  )
  const reasoning = b.struct(
    116,
    "Reasoning",
    "The agent's thinking.",
    F("text", T.string, "Its text."),
    F("summary", T.bool, "The text is a summary, not the thinking itself."),
  )
  const toolCall = b.struct(
    117,
    "ToolCall",
    "A tool the agent called that has no item kind of its own.",
    F("name", T.string, "The tool's name."),
    O("title", T.string, "What it does to what, in a line."),
    O("input", T.string, "Its input as JSON."),
    O("output", T.string, "Its output, cut at 64 KiB."),
    F("status", stepStatus, "How it is going."),
    O("server", T.string, "The MCP server it belongs to."),
    O("error", T.string, "What went wrong."),
  )
  const commandRun = b.struct(
    118,
    "CommandRun",
    "A shell command the agent ran.",
    F("command", T.string, "The command line."),
    O("cwd", T.string, "The folder it ran in."),
    O("output", T.string, "What it printed, cut at 64 KiB."),
    O("exitCode", T.int, "Its exit code."),
    F("status", stepStatus, "How it is going."),
  )
  const fileOp = b.enum(
    119,
    "FileOp",
    "What happened to a file.",
    E(240, "add", "It was created."),
    E(241, "modify", "It was changed."),
    E(242, "delete", "It was deleted."),
    E(243, "rename", "It was moved, and maybe changed."),
  )
  const fileEdit = b.struct(
    120,
    "FileEdit",
    "One file of a change.",
    F("path", T.string, "The file's path."),
    F("op", fileOp, "What happened to it."),
    O("from", T.string, "Its old path, for a rename."),
    O("diff", T.string, "A unified diff of the change."),
  )
  const fileChange = b.struct(
    121,
    "FileChange",
    "Files the agent changed.",
    F("changes", list(fileEdit), "The files."),
    F("status", stepStatus, "How it is going."),
  )
  const planStepStatus = b.enum(
    122,
    "PlanStepStatus",
    "How far a plan step is.",
    E(256, "pending", "Not started."),
    E(257, "inProgress", "Under way."),
    E(258, "completed", "Done."),
  )
  const planStep = b.struct(
    123,
    "PlanStep",
    "One step of a plan.",
    F("text", T.string, "The step."),
    F("status", planStepStatus, "How far it is."),
  )
  const planStatus = b.enum(
    124,
    "PlanStatus",
    "What a plan is for.",
    E(272, "draft", "The agent keeps it as it works, as a to-do list."),
    E(273, "proposed", "The agent proposes it and waits for an answer."),
    E(274, "accepted", "It was accepted."),
    E(275, "rejected", "It was rejected."),
  )
  const plan = b.struct(
    125,
    "Plan",
    "A plan or a to-do list.",
    F("steps", list(planStep), "Its steps."),
    O("text", T.string, "The plan as Markdown, when it is prose."),
    F("status", planStatus, "What it is for."),
  )
  const subagent = b.struct(
    126,
    "Subagent",
    "An agent the agent started.",
    F("title", T.string, "Its task."),
    O("session", T.string, "Its session on this service, when it has one."),
    F("status", stepStatus, "How it is going."),
  )
  const webAccess = b.struct(
    127,
    "WebAccess",
    "A web search or a page fetch.",
    O("query", T.string, "The search."),
    O("url", T.string, "The page."),
    F("status", stepStatus, "How it is going."),
  )
  const compaction = b.struct(
    128,
    "Compaction",
    "The conversation was summarised to free context.",
    F("auto", T.bool, "The CLI did it by itself."),
    O("summary", T.string, "The summary."),
  )
  const noticeLevel = b.enum(
    129,
    "NoticeLevel",
    "How much a notice matters.",
    E(288, "info", "For information."),
    E(289, "warning", "Something a person should know."),
  )
  const notice = b.struct(
    130,
    "Notice",
    "A line from the CLI or the service that is not the agent's.",
    F("level", noticeLevel, "How much it matters."),
    F("text", T.string, "The line."),
  )
  const errorItem = b.struct(
    131,
    "ErrorItem",
    "An error in the conversation.",
    F("message", T.string, "What went wrong."),
    O("code", T.string, "The provider's code for it."),
  )
  const itemBody = b.union(
    132,
    "ItemBody",
    "What an item is. Readers show a variant they don't know as a generic step, or skip it.",
    V("user", userMessage, "A prompt."),
    V("assistant", agentMessage, "The agent's text."),
    V("reasoning", reasoning, "The agent's thinking."),
    V("tool", toolCall, "A tool call."),
    V("command", commandRun, "A shell command."),
    V("fileChange", fileChange, "Changed files."),
    V("plan", plan, "A plan."),
    V("subagent", subagent, "A subagent."),
    V("web", webAccess, "A web search or fetch."),
    V("compaction", compaction, "A compaction."),
    V("notice", notice, "A notice."),
    V("error", errorItem, "An error."),
  )
  const item = b.struct(
    133,
    "Item",
    "One thing in a conversation.",
    F("id", T.string, "The item's id, unique in its session."),
    F("session", T.string, "Its session."),
    O("turn", T.string, "The turn it belongs to."),
    O("parent", T.string, "The item it belongs under, such as the subagent whose step it is."),
    F("source", source, "Where its content came from."),
    F("at", T.time, "When it started."),
    F("streaming", T.bool, "Its text is still arriving."),
    F("seq", T.uint, "The sequence number of its last change in the session."),
    F("body", itemBody, "What it is."),
  )
  const historyQuery = b.struct(
    134,
    "HistoryQuery",
    "A page of a session's items, counted back from the newest.",
    F("session", T.string, "The session."),
    O("before", T.string, "Only items that started before this item. The newest items without it."),
    O("limit", T.uint, "At most this many. 200 without one."),
  )
  const itemPage = b.struct(
    135,
    "ItemPage",
    "Items of a session in the order they started.",
    F("items", list(item), "The items."),
    F("more", T.bool, "Older items are left."),
  )

  // ── requests ──

  const requestStatus = b.enum(
    140,
    "RequestStatus",
    "Where a request is.",
    E(304, "open", "It waits for an answer."),
    E(305, "answered", "It was answered."),
    E(306, "cancelled", "Its turn ended, or the agent withdrew it."),
  )
  const subjectKind = b.enum(
    141,
    "SubjectKind",
    "What an approval is about.",
    E(320, "tool", "A tool call."),
    E(321, "command", "A shell command."),
    E(322, "files", "Changes to files."),
    E(323, "network", "Reaching a host."),
    E(324, "plan", "Starting on a plan."),
    E(325, "other", "Something else. Approval.title says what."),
  )
  const subject = b.struct(
    142,
    "Subject",
    "What an approval is about.",
    F("kind", subjectKind, "What it is."),
    O("tool", T.string, "The tool."),
    O("command", T.string, "The command line."),
    F("paths", list(T.string), "The files."),
    O("host", T.string, "The host."),
  )
  const intent = b.enum(
    143,
    "Intent",
    "What choosing an answer does.",
    E(336, "allow", "Lets the agent go ahead."),
    E(337, "deny", "Stops it."),
    E(338, "other", "Something else, such as staying in plan mode."),
  )
  const scope = b.enum(
    144,
    "Scope",
    "How long an answer holds.",
    E(352, "once", "For this request."),
    E(353, "session", "For the rest of the session."),
    E(354, "always", "From now on, in the CLI's own settings."),
  )
  const answerChoice = b.struct(
    145,
    "AnswerChoice",
    "An answer to an approval.",
    F("id", T.string, "What to pass as AnswerInput.choice."),
    F("label", T.string, "What to show."),
    F("intent", intent, "What choosing it does."),
    F("scope", scope, "How long it holds."),
  )
  const approval = b.struct(
    146,
    "Approval",
    "The agent asks to go ahead with something.",
    F("title", T.string, "What it wants to do, in a line."),
    O("detail", T.string, "More about it, such as the reason the agent gave."),
    F("subject", subject, "What it is about."),
    F("choices", list(answerChoice), "The answers."),
  )
  const questionOption = b.struct(
    147,
    "QuestionOption",
    "An answer a question offers.",
    F("label", T.string, "The answer."),
    O("description", T.string, "What it means."),
  )
  const question = b.struct(
    148,
    "Question",
    "One question.",
    F("id", T.string, "What to pass as QuestionAnswer.question."),
    F("text", T.string, "The question."),
    O("header", T.string, "A short heading for it."),
    F("options", list(questionOption), "The answers it offers."),
    F("multiple", T.bool, "More than one option may be chosen."),
    F("free", T.bool, "An answer of one's own is taken too."),
  )
  const questions = b.struct(
    149,
    "Questions",
    "The agent asks questions.",
    F("questions", list(question), "The questions."),
  )
  const inputRequest = b.struct(
    150,
    "InputRequest",
    "The agent asks for free text.",
    F("prompt", T.string, "What it asks."),
  )
  const authRequest = b.struct(
    151,
    "AuthRequest",
    "The CLI asks a person to sign in.",
    F("text", T.string, "What to do."),
    O("url", T.string, "Where to sign in."),
    O("code", T.string, "A code to enter there."),
  )
  // ── signing in ──

  const signInInput = b.struct(
    70,
    "SignInInput",
    "Which provider to sign in to, and how.",
    F("provider", T.string, "The provider's id, as Providers.list names it."),
    O(
      "method",
      T.string,
      "The way to sign in, one of the provider's signInMethods. Required when the provider lists some, and failed_precondition when it names none the provider has.",
    ),
    O(
      "replace",
      T.bool,
      "Signs in over the account of another person, whom Provider.owner names, instead of failing with failed_precondition until they sign out. Only a caller with manage can sign in at all, so this is a deliberate act of a manager.",
    ),
  )
  const signInStep = b.struct(
    71,
    "SignInStep",
    "What a person has to do for the provider's sign-in to go on.",
    F("id", T.string, "The step's id, which Providers.answerSignIn names."),
    F(
      "auth",
      authRequest,
      "What to do: the text, the URL to open and the code to enter there, as for a request.",
    ),
    F(
      "expectsCode",
      T.bool,
      "The sign-in page shows a code that the person pastes back with Providers.answerSignIn.",
    ),
    O(
      "secret",
      T.bool,
      "What the person gives is a secret, such as an API key, not something a page showed. A client takes it in a password input that shows and keeps nothing of it, and the service keeps it out of every log and error. Only with expectsCode.",
    ),
  )
  const signInEvent = b.union(
    72,
    "SignInEvent",
    "What a sign-in tells. Readers ignore a variant they don't know.",
    V("step", signInStep, "A person has to do something."),
    V("finished", provider, "The sign-in is over, and this is the provider now, with its new status."),
  )
  const signInAnswer = b.struct(
    73,
    "SignInAnswer",
    "The code a person pasted for a sign-in step.",
    F("provider", T.string, "The provider being signed in to."),
    F("step", T.string, "The step's id."),
    F("code", T.string, "What the sign-in page showed, or the secret the step asked for."),
  )

  const requestBody = b.union(
    152,
    "RequestBody",
    "What a request asks. Readers show a variant they don't know with its free-text answer only.",
    V("approval", approval, "To go ahead."),
    V("question", questions, "Questions."),
    V("input", inputRequest, "Free text."),
    V("auth", authRequest, "To sign in."),
  )
  const questionAnswer = b.struct(
    153,
    "QuestionAnswer",
    "The answer to one question.",
    F("question", T.string, "The question's id."),
    F("values", list(T.string), "The labels of the options chosen, or the answer of one's own."),
  )
  const answer = b.struct(
    154,
    "Answer",
    "An answer to a request.",
    O("choice", T.string, "The choice's id, for an approval."),
    F("answers", list(questionAnswer), "The answers, for questions."),
    O("text", T.string, "Free text, or a message to the agent with a denial."),
  )
  const request = b.struct(
    155,
    "Request",
    "Something the agent asks a person. The turn waits while one is open.",
    F("id", T.string, "The request's id, unique in its session."),
    F("session", T.string, "Its session."),
    O("turn", T.string, "The turn that waits for it."),
    O("item", T.string, "The item it is about, such as the tool call that needs approval."),
    F("status", requestStatus, "Where it is."),
    F("createdAt", T.time, "When it was asked."),
    F("body", requestBody, "What it asks."),
    O("answer", answer, "How it was answered."),
    O("answeredBy", T.string, "The principal that answered it."),
  )
  const requestQuery = b.struct(
    156,
    "RequestQuery",
    "Which open requests to list.",
    O("session", T.string, "Only this session's."),
  )
  const answerInput = b.struct(
    157,
    "AnswerInput",
    "An answer to an open request. The first answer wins.",
    F("session", T.string, "The session."),
    F("request", T.string, "The request."),
    O("choice", T.string, "For an approval: one of its choices' ids."),
    O("answers", list(questionAnswer), "For questions: an answer to each."),
    O("text", T.string, "For input: the text. With a denial: a message to the agent."),
  )

  // ── events ──

  const itemDelta = b.struct(
    160,
    "ItemDelta",
    "More text for a streaming item.",
    F("item", T.string, "The item."),
    F("field", T.string, "The field it adds to: text, or output for a tool or command."),
    F("text", T.string, "The text to add."),
  )
  const eventBody = b.union(
    161,
    "EventBody",
    "What changed. Readers skip a variant they don't know.",
    V("session", session, "The session, as it is now."),
    V("item", item, "An item, as it is now: new or changed."),
    V("delta", itemDelta, "Text added to an item."),
    V("removed", T.string, "The id of an item that was taken away."),
    V("turn", turn, "A turn, as it is now."),
    V("request", request, "A request, as it is now."),
    V("synced", T.unit, "Everything before has been sent; what follows happens live."),
    V("reset", T.unit, "Start over: forget the session's items and take what follows."),
  )
  const event = b.struct(
    162,
    "Event",
    "A change to a session.",
    F("seq", T.uint, "Its sequence number in the session. Zero for synced and reset."),
    F("at", T.time, "When it happened."),
    F("body", eventBody, "What changed."),
  )
  const watchInput = b.struct(
    163,
    "WatchInput",
    "Which session to watch, and from where.",
    F("session", T.string, "The session."),
    O(
      "after",
      T.uint,
      "Send only what changed after this sequence number. Without it, everything: the session, its turns, items and open requests.",
    ),
  )
  const listEvent = b.union(
    164,
    "ListEvent",
    "A change to the list of sessions. Readers skip a variant they don't know.",
    V("session", session, "A session, as it is now: new or changed."),
    V("removed", T.string, "The id of a session that was removed or no longer matches."),
    V("synced", T.unit, "Every matching session has been sent; what follows happens live."),
  )

  // ── services ──

  b.service(0, "Providers", "The agent CLIs this service can run.")
    .method(
      0,
      "list",
      T.unit,
      list(provider),
      "Every provider, with its status, models, efforts, modes and features.",
      { idempotent: true },
    )
    .method(
      1,
      "signIn",
      signInInput,
      stream(signInEvent),
      "Signs in to a provider's CLI as the account the service runs as, outside any session. It sends each step a person has to do, a URL to open, a code to enter there or to paste back, and ends with finished, the provider with its new status. A failed sign-in ends with failed_precondition and what the CLI said. Ending the call cancels it. A provider that is already signing in starts again. failed_precondition when the provider has no sign-in through the service, or the method is missing or unknown, and when the CLI is signed in to the account of another person, until they sign out or the input has replace. A finished sign-in with an account makes the caller the account's owner. Needs manage: it changes which account the machine's CLI uses, for everyone on the host.",
      { level: "manage" },
    )
    .method(
      2,
      "answerSignIn",
      signInAnswer,
      T.unit,
      "Gives a sign-in step the code a person pasted. failed_precondition when the provider has no such step open, invalid_argument when the code is empty. Needs manage.",
      { level: "manage" },
    )
    .method(
      3,
      "signOut",
      T.string,
      provider,
      "Signs the CLI out, of everything it was signed in to through its signInMethods, and answers the provider with its new status. failed_precondition when the provider has no sign-out through the service. Needs manage: it changes which account the machine's CLI uses, for everyone on the host.",
      { level: "manage" },
    )

  b.service(1, "Sessions", "Sessions, their prompts and their history.")
    .method(10, "list", sessionQuery, list(session), "The sessions that match.", { idempotent: true })
    .method(11, "get", T.string, session, "One session, by id. not_found when there is none.", {
      idempotent: true,
    })
    .method(
      12,
      "start",
      startInput,
      session,
      "Starts a session: its CLI, and its first turn when a prompt is given. failed_precondition when the provider is not ready, invalid_argument when the folder does not exist, permission_denied when the CLI is signed in to the account of another person, failed_precondition when the session is unattended and runs on a subscription that its owner didn't choose for it.",
    )
    .method(
      13,
      "prompt",
      promptInput,
      promptResult,
      "Sends a prompt. A stopped session starts again first, resuming where the provider can. A prompt that would start a turn while the provider's account already runs as many as it may is queued and starts when one ends, and the session says waiting. permission_denied when the CLI is signed in to the account of another person.",
    )
    .method(14, "interrupt", T.string, T.unit, "Interrupts the running turn and pauses the queue.")
    .method(
      15,
      "configure",
      configureInput,
      session,
      "Changes a session's title, model, effort, mode or labels.",
    )
    .method(
      16,
      "stop",
      T.string,
      session,
      "Stops the session's CLI. The session stays and can be prompted again.",
    )
    .method(
      17,
      "remove",
      T.string,
      T.unit,
      "Stops the session and forgets it. The provider's own record, such as a transcript, stays.",
    )
    .method(18, "history", historyQuery, itemPage, "A page of a session's items.", { idempotent: true })
    .method(
      19,
      "watch",
      watchInput,
      stream(event),
      "A session's changes: first what changed after WatchInput.after, then synced, then changes as they happen. A watcher that falls too far behind is ended with resource_exhausted, and watches again from the last seq it saw.",
    )
    .method(
      20,
      "watchList",
      sessionQuery,
      stream(listEvent),
      "The sessions that match, then synced, then changes as they happen.",
    )
    .method(
      21,
      "unqueue",
      itemRef,
      T.unit,
      "Takes a queued prompt out of the queue. failed_precondition when it was already sent.",
    )
    .method(
      22,
      "discover",
      discoverQuery,
      list(discovered),
      "Sessions the providers recorded, those started outside Parrot among them.",
      { idempotent: true },
    )
    .method(
      23,
      "attach",
      attachInput,
      session,
      "Attaches a recorded session: its history comes from its transcript, and a prompt resumes it. Attaching it again returns the same session.",
    )
    .method(
      24,
      "resume",
      T.string,
      session,
      "Runs a paused queue: starts the CLI again when it does not run, and sends the first queued prompt. A restart, a stop, an interrupt and a prompt that failed to start pause the queue. failed_precondition when no prompt waits, permission_denied when the CLI is signed in to the account of another person.",
    )
    .method(
      25,
      "edit",
      editInput,
      T.unit,
      "Replaces the text, attachments and context of a queued prompt, which keeps its place. failed_precondition when it was already sent, not_found when no such item exists.",
    )
    .method(
      26,
      "move",
      moveInput,
      T.unit,
      "Moves a queued prompt before another queued one, or to the end. failed_precondition when it was already sent, invalid_argument when before is not a queued prompt of the session.",
    )
    .method(
      27,
      "promote",
      itemRef,
      promptResult,
      "Sends a queued prompt now: it joins the running turn as a steer, and starts the next turn when none runs, ahead of the queue. A prompt that is refused stays queued. unimplemented when the turn runs and the provider can't steer, failed_precondition when it was already sent, resource_exhausted when the provider's account already runs as many turns as it may, permission_denied when the CLI is signed in to the account of another person.",
    )

  b.service(2, "Requests", "What agents ask people.")
    .method(40, "list", requestQuery, list(request), "The open requests.", { idempotent: true })
    .method(
      41,
      "answer",
      answerInput,
      request,
      "Answers a request. aborted when it was already answered or cancelled, invalid_argument when the answer does not fit it.",
    )

  return b
}
