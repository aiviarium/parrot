// Claude Code's stream-json protocol (`claude -p --input-format stream-json --output-format stream-json
// --verbose --include-partial-messages --replay-user-messages --permission-prompt-tool stdio`), checked
// against CLI 2.1.336:
//
// - In: one JSON object per line. `{"type":"user","message":{"role":"user","content":[...]}}` sends a
//   message, also while a turn runs: the CLI takes it at its next step, which is how steering works.
//   `{"type":"control_request","request_id","request":{"subtype":...}}` asks the CLI something:
//   `initialize` (answers with its commands, models and permission mode), `interrupt`,
//   `set_permission_mode {mode}`, `set_model {model}`.
// - Out: `system` (`init` at the start of each query, with the session id, model, mode, skills and slash
//   commands; `compact_boundary`), `stream_event` (the API's streaming events: text and thinking deltas),
//   `assistant` (whole content blocks; several messages share one message id, one block each), `user`
//   (tool results, and with --replay-user-messages each message the CLI took), `result` (the end of a
//   turn, with usage and cost), `control_response` (answers to ours), `control_request` (`can_use_tool`:
//   a permission prompt; AskUserQuestion's questions and ExitPlanMode's plan come this way too; the answer
//   is a `control_response` whose `response` is `{behavior:"allow",updatedInput}` or
//   `{behavior:"deny",message}`), and `control_cancel_request`.
//
// `ClaudeProtocol` turns those into parrot.agents items and requests on a Sink. It knows nothing of
// processes, so the tests feed it recorded lines, and the transcript reader feeds it a transcript's.
import type {
  Answer,
  AnswerChoice,
  Choice,
  Command,
  FileEdit,
  ItemBody,
  RequestBody,
  Subject,
  Usage,
} from "@aiviarium/parrot-api"
import type { PromptPayload, Sink, TurnEnd } from "./sink"

type Json = Record<string, any>

/**
 * What a CLI started by a host must not inherit: the markers of a Claude Code the host itself may run in.
 * With them the CLI thinks it is a child session and keeps no transcript, so nothing can be read or resumed.
 */
export const INHERITED = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
]

/** The longest tool output kept in an item. */
const OUTPUT_MAX = 64 * 1024

/** What the CLI says it offers: from `initialize` and `system init`. */
export interface ClaudeOffer {
  models?: Choice[]
  commands?: Command[]
}

export interface ClaudeOptions {
  /** Called with the end of every turn. The sink's turnEnded by default. */
  onTurnEnd?: (end: TurnEnd) => void
  /** Called for each user message the CLI took and replayed. */
  onReplay?: () => void
  /** Called with what the CLI offers whenever it says. */
  onOffer?: (offer: ClaudeOffer) => void
}

interface Pending {
  kind: "approval" | "question" | "plan"
  tool: string
  input: Json
  toolUse?: string
  suggestions?: unknown[]
  questions?: string[]
}

/** What an item made from a tool call is, so its result lands in the right fields. */
type ToolKind = "command" | "fileChange" | "web" | "subagent" | "plan" | "tool" | "none"

export class ClaudeProtocol {
  /** Requests the CLI asked us, by request id. */
  readonly pending = new Map<string, Pending>()
  private readonly waiting = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
  private counter = 0
  /** Per API message: how many text and thinking blocks streamed, and how many arrived whole. */
  private readonly blocks = new Map<
    string,
    { streamed: Record<string, number>; whole: Record<string, number> }
  >()
  /** Stream index → item id, per message, for deltas. */
  private readonly streaming = new Map<string, string>()
  private currentMessage = ""
  private readonly tools = new Map<string, ToolKind>()
  /** Tool calls a person declined, whose error result means just that. */
  private readonly declined = new Set<string>()
  sessionId: string | undefined
  /** The CLI reports a resolved model id (`claude-haiku-5-5`); its own list has aliases (`haiku`). */
  private readonly resolved = new Map<string, string>()
  private skills = new Set<string>()
  private commands: Command[] = []
  private usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }

  constructor(
    private readonly sink: Sink,
    private readonly write: (line: string) => void,
    private readonly opts: ClaudeOptions = {},
  ) {}

  // ── requests to the CLI ──

  request(subtype: string, fields: Json = {}, timeoutMs = 60_000): Promise<Json> {
    const id = `parrot-${++this.counter}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error(`the CLI did not answer ${subtype} in ${timeoutMs} ms`))
      }, timeoutMs)
      this.waiting.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.write(JSON.stringify({ type: "control_request", request_id: id, request: { subtype, ...fields } }))
    })
  }

  /** The CLI went away: requests in flight fail. */
  closed(why: string) {
    for (const w of this.waiting.values()) w.reject(new Error(why))
    this.waiting.clear()
  }

  async initialize(timeoutMs = 60_000): Promise<Json> {
    const r = await this.request("initialize", {}, timeoutMs)
    this.applyInit(r)
    return r
  }

  /**
   * The user message for a prompt: the context first, then images and files, then what was written. The text
   * is the last block on purpose: Claude Code reads a slash command from the last block, and treats a prompt
   * whose command comes first as plain text for the model. Throws what `checkPrompt` finds wrong with it.
   */
  userMessage(prompt: PromptPayload): string {
    checkPrompt(prompt)
    const content: Json[] = []
    for (const c of prompt.context) {
      content.push({
        type: "text",
        text: `<context uri="${escapeAttr(c.uri)}"${c.title ? ` title="${escapeAttr(c.title)}"` : ""}>\n${c.text}\n</context>`,
      })
    }
    for (const f of prompt.attachments) {
      const type = f.contentType.toLowerCase()
      if (IMAGE_TYPES.has(type))
        content.push({ type: "image", source: { type: "base64", media_type: type, data: base64(f.data) } })
      else if (type === "application/pdf")
        content.push({
          type: "document",
          title: f.name,
          source: { type: "base64", media_type: type, data: base64(f.data) },
        })
      else
        content.push({
          type: "document",
          title: f.name,
          source: { type: "text", media_type: "text/plain", data: textOf(f.data)! },
        })
    }
    content.push({ type: "text", text: prompt.text })
    return JSON.stringify({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      session_id: this.sessionId ?? "",
    })
  }

  /** Answers a permission prompt, a question or a plan. False when no such request is open. */
  answer(requestId: string, answer: Answer): boolean {
    const p = this.pending.get(requestId)
    if (!p) return false
    this.pending.delete(requestId)
    let response: Json
    if (p.kind === "question") {
      const answers: Record<string, string> = {}
      const texts = p.questions ?? []
      for (const a of answer.answers ?? []) {
        const text = texts[Number(a.question.slice(1))]
        if (text !== undefined) answers[text] = a.values.join(", ")
      }
      if (!Object.keys(answers).length && answer.text && texts[0] !== undefined)
        answers[texts[0]] = answer.text
      response = { behavior: "allow", updatedInput: { ...p.input, answers } }
    } else if (answer.choice === "allow" || answer.choice === "allowSession") {
      response = { behavior: "allow", updatedInput: p.input }
      if (answer.choice === "allowSession" && p.suggestions?.length)
        response.updatedPermissions = p.suggestions
      if (p.kind === "plan" && p.toolUse) this.sink.patch(p.toolUse, { status: "accepted" })
      else if (p.toolUse && isStep(this.tools.get(p.toolUse)))
        this.sink.patch(p.toolUse, { status: "running" })
    } else {
      response = {
        behavior: "deny",
        message: answer.text?.trim() || "The user denied this. Do not try it again; ask what to do instead.",
      }
      if (p.toolUse) {
        if (p.kind === "plan") this.sink.patch(p.toolUse, { status: "rejected" })
        else this.declined.add(p.toolUse)
      }
    }
    this.write(
      JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: requestId, response },
      }),
    )
    return true
  }

  // ── what the CLI says ──

  line(text: string) {
    const t = text.trim()
    if (!t) return
    let m: Json
    try {
      m = JSON.parse(t)
    } catch {
      return
    }
    this.message(m)
  }

  message(m: Json) {
    switch (m.type) {
      case "control_response": {
        const r = m.response ?? {}
        const w = this.waiting.get(r.request_id)
        if (!w) return
        this.waiting.delete(r.request_id)
        if (r.subtype === "error") w.reject(new Error(r.error ?? "the CLI refused the request"))
        else w.resolve(r.response ?? {})
        return
      }
      case "control_request":
        return this.controlRequest(String(m.request_id), m.request ?? {})
      case "control_cancel_request": {
        const id = String(m.request_id)
        if (this.pending.delete(id)) this.sink.withdrawn(id)
        return
      }
      case "system":
        return this.system(m)
      case "stream_event":
        if (m.parent_tool_use_id) return // a subagent's: shown as the steps of its Task call
        return this.streamEvent(m.event ?? {})
      case "assistant":
        return this.assistant(m)
      case "user":
        return this.user(m)
      case "result":
        return this.result(m)
    }
  }

  private applyInit(r: Json) {
    if (Array.isArray(r.models)) {
      for (const x of r.models as Json[])
        if (x.resolvedModel && x.value !== "default")
          this.resolved.set(String(x.resolvedModel), String(x.value))
      this.opts.onOffer?.({
        models: r.models.map((x: Json) => ({
          id: String(x.value),
          label: String(x.displayName ?? x.value),
          ...(x.description ? { description: String(x.description) } : {}),
          efforts: Array.isArray(x.supportedEffortLevels) ? x.supportedEffortLevels.map(String) : [],
        })),
      })
    }
    if (Array.isArray(r.commands)) {
      this.commands = r.commands.map((c: Json) => ({
        name: String(c.name),
        ...(c.description ? { description: String(c.description) } : {}),
        ...(c.argumentHint ? { argumentHint: String(c.argumentHint) } : {}),
        kind: "command" as const,
      }))
      this.offerCommands()
    }
    if (r.current_permission_mode) this.sink.settings({ mode: String(r.current_permission_mode) })
  }

  private offerCommands() {
    this.opts.onOffer?.({
      commands: this.commands.map((c) => ({ ...c, kind: this.skills.has(c.name) ? "skill" : "command" })),
    })
  }

  private system(m: Json) {
    if (m.subtype === "init") {
      if (m.session_id && m.session_id !== this.sessionId) {
        this.sessionId = String(m.session_id)
        this.sink.native({ id: this.sessionId })
      }
      if (Array.isArray(m.skills)) {
        this.skills = new Set(
          m.skills.map((s: unknown) => (typeof s === "string" ? s : String((s as Json)?.name))),
        )
        if (!this.commands.length)
          this.commands = (m.slash_commands ?? []).map((name: string) => ({
            name: String(name),
            kind: "command",
          }))
        this.offerCommands()
      }
      this.sink.settings({
        ...(m.model ? { model: this.resolved.get(String(m.model)) ?? String(m.model) } : {}),
        ...(m.permissionMode ? { mode: String(m.permissionMode) } : {}),
      })
    } else if (m.subtype === "compact_boundary") {
      this.sink.item(String(m.uuid ?? `compact-${++this.counter}`), {
        variant: "compaction",
        value: { auto: m.compact_metadata?.trigger !== "manual" },
      })
    }
  }

  private counts(msg: string) {
    let c = this.blocks.get(msg)
    if (!c) {
      c = { streamed: {}, whole: {} }
      this.blocks.set(msg, c)
      // Only the last few messages matter.
      if (this.blocks.size > 50) this.blocks.delete(this.blocks.keys().next().value!)
    }
    return c
  }

  /** The item id of a text or thinking block: its message and its place among the message's blocks. */
  private blockId(msg: string, kind: "text" | "thinking", which: "streamed" | "whole") {
    const c = this.counts(msg)[which]
    c[kind] = (c[kind] ?? 0) + 1
    return `${msg}:${kind === "text" ? "t" : "r"}${c[kind]}`
  }

  private streamEvent(e: Json) {
    switch (e.type) {
      case "message_start":
        this.currentMessage = String(e.message?.id ?? `m${++this.counter}`)
        return
      case "content_block_start": {
        const b = e.content_block ?? {}
        const msg = this.currentMessage
        if (b.type === "text") {
          const id = this.blockId(msg, "text", "streamed")
          this.streaming.set(`${msg}#${e.index}`, id)
          this.sink.item(
            id,
            { variant: "assistant", value: { text: String(b.text ?? "") } },
            { streaming: true },
          )
        } else if (b.type === "thinking") {
          const id = this.blockId(msg, "thinking", "streamed")
          this.streaming.set(`${msg}#${e.index}`, id)
          this.sink.item(
            id,
            { variant: "reasoning", value: { text: String(b.thinking ?? ""), summary: false } },
            { streaming: true },
          )
        } else if (b.type === "tool_use" && b.id) {
          // The step shows as soon as it starts; its input comes with the whole block.
          this.toolUse(String(b.id), String(b.name), {}, undefined)
        }
        return
      }
      case "content_block_delta": {
        const id = this.streaming.get(`${this.currentMessage}#${e.index}`)
        if (!id) return
        const d = e.delta ?? {}
        if (d.type === "text_delta" && d.text) this.sink.delta(id, "text", String(d.text))
        else if (d.type === "thinking_delta" && d.thinking) this.sink.delta(id, "text", String(d.thinking))
        return
      }
    }
  }

  private assistant(m: Json) {
    const msg = String(m.message?.id ?? m.uuid ?? `m${++this.counter}`)
    const parent = m.parent_tool_use_id ? String(m.parent_tool_use_id) : undefined
    for (const b of m.message?.content ?? []) {
      if (parent) {
        // A subagent's steps: only its tool calls, under its Task call.
        if (b.type === "tool_use") this.toolUse(String(b.id), String(b.name), b.input ?? {}, parent)
        continue
      }
      if (b.type === "text") {
        this.sink.item(this.blockId(msg, "text", "whole"), {
          variant: "assistant",
          value: { text: String(b.text ?? "") },
        })
      } else if (b.type === "thinking") {
        // Counted either way; a block without text (a transcript keeps only its signature) shows nothing.
        const id = this.blockId(msg, "thinking", "whole")
        if (String(b.thinking ?? "").trim())
          this.sink.item(id, { variant: "reasoning", value: { text: String(b.thinking), summary: false } })
      } else if (b.type === "tool_use") {
        this.toolUse(String(b.id), String(b.name), b.input ?? {}, undefined)
      }
    }
  }

  private toolUse(id: string, name: string, input: Json, parent: string | undefined) {
    const t = toolItem(name, input)
    this.tools.set(id, t.kind)
    if (t.body) this.sink.item(id, t.body, parent ? { parent } : {})
  }

  private user(m: Json) {
    const content = m.message?.content
    const results = Array.isArray(content) ? content.filter((b: Json) => b?.type === "tool_result") : []
    if (!results.length) {
      // A message the CLI took, replayed: the turn's own prompt or one that steered it.
      if (!m.parent_tool_use_id) this.opts.onReplay?.()
      return
    }
    for (const b of results) {
      const id = String(b.tool_use_id ?? "")
      const kind = this.tools.get(id)
      if (!kind || kind === "plan" || kind === "none") continue
      const text = resultText(b.content)
      const output = text.length > OUTPUT_MAX ? text.slice(0, OUTPUT_MAX) : text
      const status = b.is_error ? (this.declined.delete(id) ? "declined" : "failed") : "completed"
      switch (kind) {
        case "command":
        case "tool":
          this.sink.patch(id, { status, output })
          break
        default:
          this.sink.patch(id, { status })
      }
    }
  }

  private result(m: Json) {
    const turn = usageOf(m.usage ?? {})
    if (typeof m.total_cost_usd === "number") turn.costUsd = m.total_cost_usd
    const window = (Object.values(m.modelUsage ?? {}) as Json[]).find(
      (x) => typeof x.contextWindow === "number",
    )
    if (window) turn.contextWindow = window.contextWindow
    this.usage = {
      inputTokens: this.usage.inputTokens + turn.inputTokens,
      outputTokens: this.usage.outputTokens + turn.outputTokens,
      cacheReadTokens: this.usage.cacheReadTokens + turn.cacheReadTokens,
      cacheWriteTokens: this.usage.cacheWriteTokens + turn.cacheWriteTokens,
      ...(turn.costUsd !== undefined || this.usage.costUsd !== undefined
        ? { costUsd: (this.usage.costUsd ?? 0) + (turn.costUsd ?? 0) }
        : {}),
      ...(turn.contextTokens !== undefined ? { contextTokens: turn.contextTokens } : {}),
      ...(turn.contextWindow !== undefined ? { contextWindow: turn.contextWindow } : {}),
    }
    this.sink.usage(this.usage)
    // Requests left open belong to the turn that ended.
    for (const id of this.pending.keys()) this.sink.withdrawn(id)
    this.pending.clear()
    const interrupted = m.terminal_reason === "interrupted"
    const failed = !interrupted && (m.is_error || (m.subtype && m.subtype !== "success"))
    const end: TurnEnd = interrupted
      ? { status: "interrupted", stop: "cancelled", usage: turn }
      : failed
        ? {
            status: "failed",
            stop: String(m.subtype ?? "error"),
            error: typeof m.result === "string" && m.result ? m.result : `The turn ended with ${m.subtype}`,
            usage: turn,
          }
        : { status: "completed", stop: String(m.stop_reason ?? "end"), usage: turn }
    if (this.opts.onTurnEnd) this.opts.onTurnEnd(end)
    else this.sink.turnEnded(end)
  }

  private controlRequest(id: string, r: Json) {
    if (r.subtype !== "can_use_tool") {
      this.write(
        JSON.stringify({
          type: "control_response",
          response: { subtype: "error", request_id: id, error: `Parrot does not answer ${r.subtype}` },
        }),
      )
      return
    }
    const tool = String(r.tool_name ?? "")
    const input: Json = r.input ?? {}
    const toolUse = r.tool_use_id ? String(r.tool_use_id) : undefined
    if (tool === "AskUserQuestion") {
      const qs = (input.questions ?? []) as Json[]
      this.pending.set(id, {
        kind: "question",
        tool,
        input,
        toolUse,
        questions: qs.map((q) => String(q.question ?? "")),
      })
      this.sink.request(id, {
        variant: "question",
        value: {
          questions: qs.map((q, i) => ({
            id: `q${i}`,
            text: String(q.question ?? ""),
            ...(q.header ? { header: String(q.header) } : {}),
            options: (q.options ?? []).map((o: Json) => ({
              label: String(o.label ?? ""),
              ...(o.description ? { description: String(o.description) } : {}),
            })),
            multiple: !!q.multiSelect,
            free: true,
          })),
        },
      })
      return
    }
    if (tool === "ExitPlanMode") {
      this.pending.set(id, { kind: "plan", tool, input, toolUse })
      if (toolUse) this.sink.item(toolUse, planOf(String(input.plan ?? ""), "proposed"))
      this.sink.request(
        id,
        {
          variant: "approval",
          value: {
            title: "Leave plan mode and start on the plan",
            subject: { kind: "plan", paths: [] },
            choices: [
              { id: "allow", label: "Start", intent: "allow", scope: "once" },
              { id: "deny", label: "Keep planning", intent: "other", scope: "once" },
            ],
          },
        },
        toolUse ? { item: toolUse } : {},
      )
      return
    }
    const suggestions = Array.isArray(r.permission_suggestions) ? r.permission_suggestions : []
    this.pending.set(id, { kind: "approval", tool, input, toolUse, suggestions })
    if (toolUse && isStep(this.tools.get(toolUse))) this.sink.patch(toolUse, { status: "pending" })
    const choices: AnswerChoice[] = [{ id: "allow", label: "Allow", intent: "allow", scope: "once" }]
    if (suggestions.length)
      choices.push({ id: "allowSession", label: "Allow for this session", intent: "allow", scope: "session" })
    choices.push({ id: "deny", label: "Deny", intent: "deny", scope: "once" })
    const body: RequestBody = {
      variant: "approval",
      value: {
        title: summarize(tool),
        ...(r.description || r.decision_reason
          ? { detail: String(r.description ?? r.decision_reason) }
          : input.description
            ? { detail: String(input.description) }
            : {}),
        subject: subjectOf(tool, input, r.blocked_path),
        choices,
      },
    }
    this.sink.request(id, body, toolUse ? { item: toolUse } : {})
  }
}

/** The item a tool call shows as, by the tool. */
export function toolItem(name: string, input: Json): { kind: ToolKind; body?: ItemBody } {
  const path = String(input.file_path ?? input.path ?? input.notebook_path ?? "")
  switch (name) {
    case "Bash":
      return {
        kind: "command",
        body: { variant: "command", value: { command: String(input.command ?? ""), status: "running" } },
      }
    case "Write":
      return {
        kind: "fileChange",
        body: {
          variant: "fileChange",
          value: {
            changes: [{ path, op: "modify", diff: unifiedDiff(path, "", String(input.content ?? "")) }],
            status: "running",
          },
        },
      }
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const edits: Json[] = Array.isArray(input.edits) ? input.edits : [input]
      const diff = edits
        .map((e) => unifiedDiff(path, String(e.old_string ?? ""), String(e.new_string ?? e.new_source ?? "")))
        .join("")
      const change: FileEdit = { path, op: "modify", ...(diff ? { diff } : {}) }
      return {
        kind: "fileChange",
        body: { variant: "fileChange", value: { changes: [change], status: "running" } },
      }
    }
    case "WebFetch":
      return {
        kind: "web",
        body: { variant: "web", value: { url: String(input.url ?? ""), status: "running" } },
      }
    case "WebSearch":
      return {
        kind: "web",
        body: { variant: "web", value: { query: String(input.query ?? ""), status: "running" } },
      }
    case "Task":
    case "Agent":
      return {
        kind: "subagent",
        body: {
          variant: "subagent",
          value: { title: String(input.description ?? input.prompt ?? ""), status: "running" },
        },
      }
    case "TodoWrite":
      return {
        kind: "plan",
        body: {
          variant: "plan",
          value: {
            steps: (Array.isArray(input.todos) ? input.todos : []).map((t: Json) => ({
              text: String(t.content ?? t.activeForm ?? ""),
              status:
                t.status === "completed"
                  ? "completed"
                  : t.status === "in_progress"
                    ? "inProgress"
                    : "pending",
            })),
            status: "draft",
          },
        },
      }
    case "ExitPlanMode":
      return { kind: "plan", body: planOf(String(input.plan ?? ""), "proposed") }
    case "AskUserQuestion":
      // The question is a request; the call itself shows nothing.
      return { kind: "none" }
  }
  const mcp = name.startsWith("mcp__") ? name.split("__") : undefined
  return {
    kind: "tool",
    body: {
      variant: "tool",
      value: {
        name: mcp ? mcp.slice(2).join("__") || name : name,
        title: describe(name, input),
        input: JSON.stringify(input),
        status: "running",
        ...(mcp?.[1] ? { server: mcp[1] } : {}),
      },
    },
  }
}

/** A tool call shown as a step, whose status is a StepStatus. */
const isStep = (k: ToolKind | undefined) => !!k && k !== "plan" && k !== "none"

function planOf(text: string, status: "proposed" | "draft"): ItemBody {
  return { variant: "plan", value: { steps: [], text, status } }
}

/** A unified diff of one replacement, with the lines both sides share left out. */
export function unifiedDiff(path: string, before: string, after: string): string {
  if (before === after) return ""
  const a = before ? before.split("\n") : []
  const b = after ? after.split("\n") : []
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let end = 0
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end])
    end++
  const removed = a.slice(start, a.length - end)
  const added = b.slice(start, b.length - end)
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${start + 1},${removed.length} +${start + 1},${added.length} @@`,
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
    "",
  ].join("\n")
}

function escapeAttr(s: string) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
}

/** The image types the API takes. */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

/** Types other than text/* whose bytes are text. */
const TEXT_TYPES = new Set([
  "application/json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/typescript",
  "application/sql",
  "application/x-sh",
])

/** The bytes as text, or undefined when they are not valid UTF-8 or hold a NUL, as a binary file does. */
function textOf(data: Uint8Array): string | undefined {
  if (data.includes(0)) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data)
  } catch {
    return undefined
  }
}

/**
 * Throws, with what to do about it, when an attachment is not something Claude Code takes: PNG, JPEG, GIF and
 * WebP images, PDFs, and text. Binaries are refused rather than decoded as text, which would send the model noise.
 */
export function checkPrompt(prompt: PromptPayload): void {
  for (const f of prompt.attachments) {
    const type = f.contentType.toLowerCase()
    if (IMAGE_TYPES.has(type) || type === "application/pdf") continue
    const texty = type.startsWith("text/") || TEXT_TYPES.has(type) || /\+(json|xml)$/.test(type)
    if (texty && textOf(f.data) !== undefined) continue
    throw new Error(
      `Claude Code takes PNG, JPEG, GIF and WebP images, PDFs and text files, and "${f.name}" is ${f.contentType || "of no known type"}${texty ? " but not valid text" : ""}`,
    )
  }
}

function base64(data: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(bin)
}

function usageOf(u: Json): Usage {
  return {
    inputTokens: Number(u.input_tokens ?? 0),
    outputTokens: Number(u.output_tokens ?? 0),
    cacheReadTokens: Number(u.cache_read_input_tokens ?? 0),
    cacheWriteTokens: Number(u.cache_creation_input_tokens ?? 0),
    contextTokens:
      Number(u.input_tokens ?? 0) +
      Number(u.cache_read_input_tokens ?? 0) +
      Number(u.cache_creation_input_tokens ?? 0),
  }
}

function resultText(c: unknown): string {
  if (typeof c === "string") return c
  if (Array.isArray(c))
    return c
      .map((x: Json) => (x?.type === "text" ? String(x.text ?? "") : x?.type === "image" ? "[image]" : ""))
      .filter(Boolean)
      .join("\n")
  return c == null ? "" : JSON.stringify(c)
}

/** A short line for a tool step: what it does to what. */
export function describe(tool: string, input: Json = {}): string {
  const path = input.file_path ?? input.path ?? input.notebook_path
  switch (tool) {
    case "Bash":
      return String(input.command ?? "")
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return String(path ?? "")
    case "Glob":
    case "Grep":
      return String(input.pattern ?? "")
    case "WebFetch":
      return String(input.url ?? "")
    case "WebSearch":
      return String(input.query ?? "")
    case "Task":
    case "Agent":
      return String(input.description ?? input.prompt ?? "")
    default:
      if (tool.startsWith("mcp__")) {
        const [, server, name] = tool.split("__")
        return `${server}: ${name ?? ""}`
      }
      return path ? String(path) : ""
  }
}

function summarize(tool: string): string {
  switch (tool) {
    case "Bash":
      return "Run a command"
    case "Write":
      return "Create or overwrite a file"
    case "Edit":
    case "MultiEdit":
      return "Edit a file"
    case "NotebookEdit":
      return "Edit a notebook"
    case "WebFetch":
      return "Fetch a web page"
    case "WebSearch":
      return "Search the web"
    default:
      if (tool.startsWith("mcp__")) {
        const [, server, name] = tool.split("__")
        return `Use ${name ?? tool} from ${server}`
      }
      return `Use ${tool}`
  }
}

function subjectOf(tool: string, input: Json, blocked?: string): Subject {
  const path = input.file_path ?? input.path ?? input.notebook_path
  const paths = path ? [String(path)] : blocked ? [String(blocked)] : []
  switch (tool) {
    case "Bash":
      return { kind: "command", tool, command: String(input.command ?? ""), paths }
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return { kind: "files", tool, paths }
    case "WebFetch": {
      let host: string | undefined
      try {
        host = new URL(String(input.url)).host
      } catch {}
      return { kind: "network", tool, paths, ...(host ? { host } : {}) }
    }
    default:
      return { kind: "tool", tool, paths }
  }
}
