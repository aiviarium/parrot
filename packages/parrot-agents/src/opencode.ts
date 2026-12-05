// opencode's v2 server API (`opencode serve`): HTTP calls under `/api` with basic auth, and a server-sent
// event stream at `/api/event`. Checked against opencode 2.4.4 for the routes, the session list and the
// message history, and against the event names the v2 stream uses:
//
// - Calls: `GET /api/model?all=true`, `/api/command`, `POST /api/session` (a new session, with its model),
//   `GET /api/session` and `/api/session/{id}`, `GET /api/session/{id}/message?order=asc` (the history, in
//   pages with a cursor), `POST /api/session/{id}/prompt` (`{text, files, delivery: "steer"}`),
//   `/interrupt`, `/model`, and `/permission/{request}/reply` (`{decision: once|always|reject, message}`).
// - Events, each `{id, type, data}` with the session in `data.sessionID`: `session.execution.started`,
//   `session.text.started|delta|ended` and `session.reasoning.*` (by assistant message and ordinal),
//   `session.tool.input.started|delta`, `session.tool.called`, `session.tool.success|failed`,
//   `session.step.ended` (tokens and cost of a step), `session.execution.succeeded|failed|interrupted`,
//   `session.idle`, `session.model.selected`, `permission.asked|replied`, `session.compaction.*`, and
//   `session.created` for a child session, a subagent.
//
// `OpencodeSession` turns those, and a session's message history, into parrot.agents items and requests
// on a Sink. Text and reasoning have the ids `<assistant message>:<ordinal>` and tools their call ids on
// both paths, so the history and the live stream report the same items.
import type { Answer, Choice, Command, ItemBody, StepStatus, Usage } from "@aiviarium/parrot-api"
import type { Sink, TurnEnd } from "./sink"

type Json = Record<string, any>

const OUTPUT_MAX = 64 * 1024

export interface OpencodeOptions {
  onTurnEnd?: (end: TurnEnd) => void
}

/** The models in a `GET /api/model` answer, as `provider/id`. */
export function models(answer: Json): Choice[] {
  return ((answer.data ?? []) as Json[])
    .filter((m) => m.enabled !== false)
    .map((m) => ({
      id: `${m.providerID}/${m.modelID ?? m.id}`,
      label: String(m.name ?? m.modelID ?? m.id),
      description: String(m.providerID ?? ""),
      efforts: [],
    }))
}

/** The agents a person can pick as a session's mode: the primary ones that are not hidden, in `GET /api/agent`. */
export function agents(answer: Json): Choice[] {
  return ((answer.data ?? []) as Json[])
    .filter((a) => a.mode === "primary" && !a.hidden)
    .map((a) => ({
      id: String(a.id),
      label: String(a.name ?? a.id),
      ...(a.description ? { description: String(a.description) } : {}),
      efforts: [],
    }))
}

/** The commands in a `GET /api/command` answer. */
export function commands(answer: Json): Command[] {
  return ((answer.data ?? []) as Json[]).map((c) => ({
    name: String(c.name),
    ...(c.description ? { description: String(c.description) } : {}),
    kind: "command",
  }))
}

/** The body of `POST /api/session` and `/model` for a `provider/id` model. */
export function modelRef(model: string): Json | undefined {
  const i = model.indexOf("/")
  return i > 0 ? { providerID: model.slice(0, i), id: model.slice(i + 1) } : undefined
}

/** The reply to a permission for an answer. */
export function permissionReply(answer: Answer): Json {
  const decision = answer.choice === "allow" ? "once" : answer.choice === "allowSession" ? "always" : "reject"
  return { decision, ...(answer.text ? { message: answer.text } : {}) }
}

export class OpencodeSession {
  /** Open permissions, by request id, with the session they go to. */
  readonly pending = new Map<string, string>()
  private readonly tools = new Map<string, { kind: ItemBody["variant"]; input: string }>()
  private readonly children = new Set<string>()
  private usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  private turnUsage: Usage | undefined
  private open = false
  private compactions = 0

  constructor(
    private readonly sink: Sink,
    public sessionId: string,
    private readonly opts: OpencodeOptions = {},
  ) {}

  get busy() {
    return this.open
  }

  /** A prompt of the service started a turn. */
  began() {
    this.open = true
    this.turnUsage = undefined
  }

  /** One event of the stream. Events of other sessions are dropped, a child's shown as its subagent. */
  event(e: Json) {
    const d: Json = e.data ?? {}
    const sid = d.sessionID ? String(d.sessionID) : undefined
    if (e.type === "session.created" && d.parentID === this.sessionId && sid) {
      this.children.add(sid)
      this.sink.item(`subagent-${sid}`, {
        variant: "subagent",
        value: { title: String(d.title ?? "Subagent"), status: "running" },
      })
      return
    }
    if (sid && this.children.has(sid)) {
      if (e.type === "session.idle") this.sink.patch(`subagent-${sid}`, { status: "completed" })
      return
    }
    if (sid !== this.sessionId) return
    switch (e.type) {
      case "session.execution.started":
      case "session.step.started":
        return this.begin()
      case "session.text.started":
      case "session.reasoning.started":
        this.begin()
        return this.sink.item(blockId(d), blockBody(e.type, ""), { streaming: true })
      case "session.text.delta":
      case "session.reasoning.delta":
        this.begin()
        return this.sink.delta(blockId(d), "text", String(d.delta ?? ""))
      case "session.text.ended":
      case "session.reasoning.ended":
        return this.sink.item(blockId(d), blockBody(e.type, String(d.text ?? "")))
      case "session.tool.input.started": {
        this.begin()
        const id = String(d.id)
        this.tools.set(id, { kind: "tool", input: "" })
        return this.sink.item(
          id,
          {
            variant: "tool",
            value: {
              name: String(d.tool ?? "tool"),
              title: String(d.tool ?? "tool"),
              input: "",
              status: "pending",
            },
          },
          { streaming: true },
        )
      }
      case "session.tool.input.delta": {
        const t = this.tools.get(String(d.id))
        if (t?.kind !== "tool") return
        t.input += String(d.delta ?? "")
        return this.sink.patch(String(d.id), { input: t.input })
      }
      case "session.tool.called": {
        this.begin()
        const name = String(d.native?.tool ?? d.input?.tool ?? d.tool ?? "tool")
        return this.toolCall(String(d.id), name, d.input ?? {}, "running")
      }
      case "session.tool.success":
      case "session.tool.failed":
        return this.toolEnd(String(d.id), e.type === "session.tool.failed", d.content ?? d.error?.message)
      case "session.step.ended":
        if (d.tokens) this.addUsage(d.tokens, d.cost)
        return
      case "session.execution.succeeded":
        return this.end({ status: "completed", stop: String(d.finish ?? "end") })
      case "session.execution.failed":
        return this.end({
          status: "failed",
          stop: "error",
          error: String(d.error?.message ?? "opencode failed the turn"),
        })
      case "session.execution.interrupted":
        return this.end({ status: "interrupted", stop: "cancelled" })
      case "session.idle":
        return this.end({ status: "completed", stop: "end" })
      case "session.model.selected":
        if (d.model?.providerID && d.model?.id)
          this.sink.settings({ model: `${d.model.providerID}/${d.model.id}` })
        return
      case "permission.asked":
        return this.permission(d)
      case "permission.replied": {
        const id = String(d.requestID ?? "")
        if (this.pending.delete(id)) this.sink.withdrawn(id)
        return
      }
      case "session.compaction.started":
        this.compactions++
        return this.sink.item(
          `compaction-${e.id ?? this.compactions}`,
          { variant: "compaction", value: { auto: true } },
          { streaming: true },
        )
      case "session.compaction.ended":
        return this.sink.item(`compaction-${e.id ?? this.compactions}`, {
          variant: "compaction",
          value: { auto: true, ...(d.summary ? { summary: String(d.summary) } : {}) },
        })
    }
  }

  /** Answers a permission. The session it goes to, or undefined when no such permission is open. */
  answered(requestId: string): string | undefined {
    const session = this.pending.get(requestId)
    if (session !== undefined) this.pending.delete(requestId)
    return session
  }

  /**
   * A session's messages, oldest first, as `GET /api/session/{id}/message?order=asc` lists them: a prompt
   * starts a turn, keyed by its message id, and an `idle` record ends it.
   */
  history(messages: Json[]) {
    for (const m of messages) {
      switch (m.type) {
        case "user": {
          const text = String(m.text ?? "")
          if (!this.open) {
            this.sink.turnStarted(String(m.id))
            this.open = true
          }
          this.sink.item(String(m.id), {
            variant: "user",
            value: { text, attachments: [], context: [], state: "sent" },
          })
          break
        }
        case "assistant":
          for (const [i, c] of ((m.content ?? []) as Json[]).entries()) {
            if (c.type === "text" || c.type === "reasoning") {
              if (String(c.text ?? "").trim())
                this.sink.item(
                  `${m.id}:${i}`,
                  blockBody(c.type === "text" ? "session.text" : "session.reasoning", String(c.text)),
                )
            } else if (c.type === "tool") {
              const st = c.state ?? {}
              this.toolCall(String(c.id), String(c.name ?? "tool"), st.input ?? {}, "running")
              if (st.status === "completed" || st.status === "error")
                this.toolEnd(String(c.id), st.status === "error", st.content ?? st.error)
            }
          }
          break
        case "idle":
          if (this.open) {
            this.open = false
            this.sink.turnEnded(
              m.outcome === "failed"
                ? { status: "failed", stop: "error", error: "opencode failed the turn" }
                : m.outcome === "interrupted"
                  ? { status: "interrupted", stop: "cancelled" }
                  : { status: "completed", stop: "end" },
            )
          }
          break
      }
    }
  }

  private begin() {
    if (this.open) return
    this.open = true
    this.turnUsage = undefined
    this.sink.turnStarted()
  }

  private end(end: TurnEnd) {
    if (!this.open) return
    this.open = false
    for (const id of this.pending.keys()) this.sink.withdrawn(id)
    this.pending.clear()
    const e = this.turnUsage ? { ...end, usage: this.turnUsage } : end
    if (this.opts.onTurnEnd) this.opts.onTurnEnd(e)
    else this.sink.turnEnded(e)
  }

  private toolCall(id: string, name: string, input: Json, status: StepStatus) {
    const body = toolBody(name, input, status)
    this.tools.set(id, { kind: body.variant, input: "" })
    this.sink.item(id, body)
  }

  private toolEnd(id: string, failed: boolean, content: unknown) {
    const t = this.tools.get(id)
    if (!t) return
    const status: StepStatus = failed ? "failed" : "completed"
    const text = contentText(content)
    if (t.kind === "command" || t.kind === "tool")
      this.sink.patch(id, { status, ...(text ? { output: clip(text) } : {}) }, { streaming: false })
    else if (t.kind !== "plan") this.sink.patch(id, { status }, { streaming: false })
  }

  private permission(d: Json) {
    const id = String(d.id ?? "")
    if (!id) return
    this.pending.set(id, String(d.sessionID ?? this.sessionId))
    const action = String(d.action ?? "tool")
    const resources = ((d.resources ?? []) as unknown[]).map(String)
    const command = action === "bash" || action === "shell"
    this.sink.request(
      id,
      {
        variant: "approval",
        value: {
          title: String(d.message ?? (resources[0] ? `${action}: ${resources[0]}` : `Run ${action}`)),
          subject: command
            ? { kind: "command", tool: action, ...(resources[0] ? { command: resources[0] } : {}), paths: [] }
            : action === "edit" || action === "write"
              ? { kind: "files", tool: action, paths: resources }
              : action === "webfetch"
                ? {
                    kind: "network",
                    tool: action,
                    paths: [],
                    ...(resources[0] ? { host: hostOf(resources[0]) } : {}),
                  }
                : { kind: "tool", tool: action, paths: resources },
          choices: [
            { id: "allow", label: "Allow once", intent: "allow", scope: "once" },
            { id: "allowSession", label: "Always allow", intent: "allow", scope: "always" },
            { id: "deny", label: "Deny", intent: "deny", scope: "once" },
          ],
        },
      },
      d.callID ? { item: String(d.callID) } : {},
    )
  }

  private addUsage(tokens: Json, cost: unknown) {
    const step: Usage = {
      inputTokens: Number(tokens.input ?? 0),
      outputTokens: Number(tokens.output ?? 0) + Number(tokens.reasoning ?? 0),
      cacheReadTokens: Number(tokens.cache?.read ?? 0),
      cacheWriteTokens: Number(tokens.cache?.write ?? 0),
      ...(typeof cost === "number" ? { costUsd: cost } : {}),
    }
    const add = (t: Usage | undefined): Usage => ({
      inputTokens: (t?.inputTokens ?? 0) + step.inputTokens,
      outputTokens: (t?.outputTokens ?? 0) + step.outputTokens,
      cacheReadTokens: (t?.cacheReadTokens ?? 0) + step.cacheReadTokens,
      cacheWriteTokens: (t?.cacheWriteTokens ?? 0) + step.cacheWriteTokens,
      ...(t?.costUsd !== undefined || step.costUsd !== undefined
        ? { costUsd: (t?.costUsd ?? 0) + (step.costUsd ?? 0) }
        : {}),
      contextTokens: step.inputTokens + step.cacheReadTokens + step.cacheWriteTokens + step.outputTokens,
    })
    this.usage = add(this.usage)
    this.turnUsage = add(this.turnUsage)
    this.sink.usage(this.usage)
  }
}

const blockId = (d: Json) => `${d.assistantMessageID ?? "message"}:${d.ordinal ?? 0}`

function blockBody(type: string, text: string): ItemBody {
  return type.startsWith("session.reasoning")
    ? { variant: "reasoning", value: { text, summary: false } }
    : { variant: "assistant", value: { text } }
}

/** The item an opencode tool call shows as. */
export function toolBody(name: string, input: Json, status: StepStatus): ItemBody {
  const path = String(input.filePath ?? input.path ?? input.file_path ?? "")
  switch (name) {
    case "bash":
    case "shell":
      return { variant: "command", value: { command: String(input.command ?? ""), status } }
    case "edit":
    case "write":
    case "multiedit":
    case "patch":
      return { variant: "fileChange", value: { changes: [{ path, op: "modify" }], status } }
    case "webfetch":
      return { variant: "web", value: { url: String(input.url ?? ""), status } }
    case "websearch":
      return { variant: "web", value: { query: String(input.query ?? ""), status } }
    case "task":
      return {
        variant: "subagent",
        value: { title: String(input.description ?? input.prompt ?? ""), status },
      }
    case "todowrite":
      return {
        variant: "plan",
        value: {
          steps: ((input.todos ?? []) as Json[]).map((t) => ({
            text: String(t.content ?? ""),
            status:
              t.status === "completed" ? "completed" : t.status === "in_progress" ? "inProgress" : "pending",
          })),
          status: "draft",
        },
      }
  }
  return {
    variant: "tool",
    value: {
      name,
      title: String(input.pattern ?? path ?? name) || name,
      input: JSON.stringify(input),
      status,
    },
  }
}

function contentText(content: unknown): string {
  if (content == null) return ""
  if (typeof content === "string") return content
  if (Array.isArray(content))
    return content
      .map((p: Json) => String(p?.text ?? p?.content ?? ""))
      .filter(Boolean)
      .join("\n")
  return JSON.stringify(content)
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

const clip = (s: string) => (s.length > OUTPUT_MAX ? s.slice(0, OUTPUT_MAX) : s)
