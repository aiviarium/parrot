// The Agent Client Protocol (https://agentclientprotocol.com, protocol version 1), as a client of any ACP
// agent (Claude Agent ACP, Gemini CLI, opencode and others): JSON-RPC 2.0, one message per line over the
// agent's stdio. Checked against the published schema (`@agentclientprotocol/sdk` 2.6.0,
// schema/v1/schema.json) and by running `@agentclientprotocol/claude-agent-acp` 0.107.0.
//
// - We ask: `initialize` (we offer no file system and no terminal: the agent runs on the same machine and
//   uses its own), `session/new`, `session/resume` (no replay) or `session/load` (replays the history as
//   updates, which are dropped until it answers: the service keeps the history), `session/prompt`
//   (answers when the turn ends, with a stop reason and usage), `session/set_mode`,
//   `session/set_config_option` (model, reasoning level), and the `session/cancel` notification.
// - It tells: `session/update` with agent message and thought chunks, tool calls and their updates, plans,
//   available commands, mode and config option changes, usage.
// - It asks: `session/request_permission`, with options of kinds allow_once, allow_always, reject_once and
//   reject_always. File system and terminal requests are refused: we did not offer them.
//
// `AcpProtocol` turns that into parrot.agents items and requests on a Sink.
import type {
  Answer,
  AnswerChoice,
  Choice,
  Command,
  FileEdit,
  ItemBody,
  StepStatus,
  Usage,
} from "@aiviarium/parrot-api"
import type { PromptPayload, Sink, TurnEnd } from "./sink"

type Json = Record<string, any>

const OUTPUT_MAX = 64 * 1024

/** What the agent says it offers. */
export interface AcpOffer {
  models?: Choice[]
  efforts?: Choice[]
  modes?: Choice[]
  commands?: Command[]
}

export interface AcpOptions {
  onTurnEnd?: (end: TurnEnd) => void
  onOffer?: (offer: AcpOffer) => void
}

/** What the agent can do, from its `initialize` answer. */
export interface AcpAbilities {
  images: boolean
  files: boolean
  resume: boolean
  load: boolean
}

export function abilities(init: Json): AcpAbilities {
  const caps = init.agentCapabilities ?? {}
  return {
    images: !!caps.promptCapabilities?.image,
    files: !!caps.promptCapabilities?.embeddedContext,
    resume: !!caps.sessionCapabilities?.resume,
    load: !!caps.loadSession,
  }
}

/** The `initialize` request, the same for a session and a probe. */
export const INITIALIZE = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "parrot", title: "Parrot", version: "0.1.0" },
}

export class AcpProtocol {
  /** Open permission requests, by request id, with the agent's request id. */
  readonly pending = new Map<string, string | number>()
  private readonly waiting = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
  private counter = 0
  sessionId: string | undefined
  agent: Json = {}
  can: AcpAbilities = { images: false, files: false, resume: false, load: false }
  /** While `session/load` replays the history, which the service has already. */
  private replaying = false
  /** The item streaming now, by kind, so chunks without a message id go on in it. */
  private current: { assistant?: string; reasoning?: string } = {}
  private readonly tools = new Map<string, ItemBody["variant"]>()
  private turn = 0
  private chunk = 0
  /**
   * A key of this run of the agent, in the ids made here: the agent's own request ids and the counters start
   * again in every process, and a session's ids must stay unique across its runs.
   */
  readonly run = crypto.randomUUID().slice(0, 8)
  private configIds: { model?: string; effort?: string } = {}
  private usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  private running = false
  mode: string | undefined
  model: string | undefined

  constructor(
    private readonly sink: Sink,
    private readonly write: (line: string) => void,
    private readonly opts: AcpOptions = {},
  ) {}

  request(method: string, params: Json = {}, timeoutMs = 120_000): Promise<Json> {
    const id = ++this.counter
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.waiting.delete(String(id))
              reject(new Error(`the agent did not answer ${method} in ${timeoutMs} ms`))
            }, timeoutMs)
          : undefined
      this.waiting.set(String(id), {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
    })
  }

  notify(method: string, params: Json) {
    this.write(JSON.stringify({ jsonrpc: "2.0", method, params }))
  }

  closed(why: string) {
    for (const w of this.waiting.values()) w.reject(new Error(why))
    this.waiting.clear()
  }

  get busy() {
    return this.running
  }

  /** initialize, then a new session or the old one, then the mode and model asked for. */
  async open(o: {
    cwd: string
    resume?: string
    model?: string
    effort?: string
    mode?: string
  }): Promise<string> {
    this.agent = await this.request("initialize", INITIALIZE)
    this.can = abilities(this.agent)
    let r: Json
    if (o.resume && this.can.resume) {
      r = await this.request("session/resume", { sessionId: o.resume, cwd: o.cwd, mcpServers: [] })
      this.sessionId = o.resume
    } else if (o.resume && this.can.load) {
      this.replaying = true
      try {
        r = await this.request("session/load", { sessionId: o.resume, cwd: o.cwd, mcpServers: [] }, 300_000)
      } finally {
        this.replaying = false
      }
      this.sessionId = o.resume
    } else {
      if (o.resume) throw new Error("the agent can neither resume nor load a session")
      r = await this.request("session/new", { cwd: o.cwd, mcpServers: [] })
      this.sessionId = String(r.sessionId)
    }
    this.applySession(r ?? {})
    if (o.mode && o.mode !== this.mode) await this.setMode(o.mode).catch(() => {})
    if (o.model && o.model !== this.model) await this.setModel(o.model).catch(() => {})
    if (o.effort) await this.setEffort(o.effort).catch(() => {})
    this.sink.native({ id: this.sessionId! })
    this.sink.settings({
      ...(this.model ? { model: this.model } : {}),
      ...(this.mode ? { mode: this.mode } : {}),
    })
    return this.sessionId!
  }

  private applySession(r: Json) {
    if (r.modes?.availableModes)
      this.opts.onOffer?.({
        modes: (r.modes.availableModes as Json[]).map((m) => ({
          id: String(m.id),
          label: String(m.name ?? m.id),
          ...(m.description ? { description: String(m.description) } : {}),
          efforts: [],
        })),
      })
    if (r.modes?.currentModeId) this.mode = String(r.modes.currentModeId)
    if (r.models?.availableModels) {
      // The older, unstable shape.
      this.opts.onOffer?.({
        models: (r.models.availableModels as Json[]).map((m) => ({
          id: String(m.modelId),
          label: String(m.name ?? m.modelId),
          ...(m.description ? { description: String(m.description) } : {}),
          efforts: [],
        })),
      })
      if (r.models.currentModelId) this.model = String(r.models.currentModelId)
    }
    this.applyConfig(r.configOptions)
  }

  private applyConfig(list: Json[] | undefined | null) {
    for (const o of list ?? []) {
      if (o.type && o.type !== "select") continue
      const options: Choice[] = flattenOptions(o.options).map((x) => ({
        id: String(x.value),
        label: String(x.name ?? x.value),
        ...(x.description ? { description: String(x.description) } : {}),
        efforts: [],
      }))
      if (o.category === "model" || o.id === "model") {
        this.configIds.model = String(o.id)
        this.opts.onOffer?.({ models: options })
        if (o.currentValue) this.model = String(o.currentValue)
      } else if (o.category === "thought_level" || o.id === "effort" || o.id === "thought_level") {
        this.configIds.effort = String(o.id)
        this.opts.onOffer?.({ efforts: options })
      }
    }
  }

  async setMode(mode: string) {
    await this.request("session/set_mode", { sessionId: this.sessionId, modeId: mode }, 30_000)
    this.mode = mode
  }

  async setModel(model: string) {
    if (this.configIds.model)
      await this.request(
        "session/set_config_option",
        { sessionId: this.sessionId, configId: this.configIds.model, value: model },
        30_000,
      )
    else await this.request("session/set_model", { sessionId: this.sessionId, modelId: model }, 30_000)
    this.model = model
  }

  async setEffort(effort: string) {
    if (!this.configIds.effort) throw new Error("the agent has no reasoning level")
    await this.request(
      "session/set_config_option",
      { sessionId: this.sessionId, configId: this.configIds.effort, value: effort },
      30_000,
    )
  }

  /** The prompt's content blocks: the context as embedded resources where the agent takes them. */
  content(prompt: PromptPayload): Json[] {
    const out: Json[] = []
    for (const c of prompt.context)
      out.push(
        this.can.files
          ? { type: "resource", resource: { uri: c.uri, text: c.text, mimeType: "text/markdown" } }
          : { type: "text", text: `<context uri="${c.uri}">\n${c.text}\n</context>` },
      )
    for (const f of prompt.attachments) {
      if (f.contentType.startsWith("image/") && this.can.images)
        out.push({ type: "image", data: base64(f.data), mimeType: f.contentType })
      else
        out.push({
          type: "resource",
          resource: {
            uri: `file:///${encodeURIComponent(f.name)}`,
            text: new TextDecoder().decode(f.data),
            mimeType: f.contentType,
          },
        })
    }
    out.push({ type: "text", text: prompt.text })
    return out
  }

  /** Starts a turn. `session/prompt` answers when the turn ends, which ends the turn here. */
  async send(prompt: PromptPayload) {
    this.turn++
    this.current = {}
    this.running = true
    this.request("session/prompt", { sessionId: this.sessionId, prompt: this.content(prompt) }, 0).then(
      (r) => this.ended(r),
      (e) => {
        this.withdrawAll()
        this.end({ status: "failed", stop: "error", error: String((e as Error).message ?? e) })
      },
    )
  }

  cancel() {
    this.notify("session/cancel", { sessionId: this.sessionId })
    // The protocol: the client answers every open permission request with `cancelled`.
    for (const [id, raw] of this.pending) {
      this.write(JSON.stringify({ jsonrpc: "2.0", id: raw, result: { outcome: { outcome: "cancelled" } } }))
      this.sink.withdrawn(id)
    }
    this.pending.clear()
  }

  private withdrawAll() {
    for (const id of this.pending.keys()) this.sink.withdrawn(id)
    this.pending.clear()
  }

  private end(end: TurnEnd) {
    this.running = false
    if (this.opts.onTurnEnd) this.opts.onTurnEnd(end)
    else this.sink.turnEnded(end)
  }

  private ended(r: Json) {
    let turn: Usage | undefined
    if (r.usage) {
      turn = {
        inputTokens: Number(r.usage.inputTokens ?? 0),
        outputTokens: Number(r.usage.outputTokens ?? 0),
        cacheReadTokens: Number(r.usage.cachedReadTokens ?? 0),
        cacheWriteTokens: Number(r.usage.cachedWriteTokens ?? 0),
      }
      this.usage = {
        ...this.usage,
        inputTokens: this.usage.inputTokens + turn.inputTokens,
        outputTokens: this.usage.outputTokens + turn.outputTokens,
        cacheReadTokens: this.usage.cacheReadTokens + turn.cacheReadTokens,
        cacheWriteTokens: this.usage.cacheWriteTokens + turn.cacheWriteTokens,
      }
      this.sink.usage(this.usage)
    }
    this.withdrawAll()
    this.finishText()
    const stop = String(r.stopReason ?? "end_turn")
    const usage = turn ? { usage: turn } : {}
    const failed: Record<string, string> = {
      refusal: "The agent refused to go on.",
      max_tokens: "The agent reached its token limit.",
      max_turn_requests: "The agent reached its limit of requests for one turn.",
    }
    this.end(
      stop === "cancelled"
        ? { status: "interrupted", stop: "cancelled", ...usage }
        : failed[stop]
          ? { status: "failed", stop, error: failed[stop]!, ...usage }
          : { status: "completed", stop: "end", ...usage },
    )
  }

  /** Answers a permission with the option the choice names. False when no such request is open. */
  answer(requestId: string, answer: Answer): boolean {
    const raw = this.pending.get(requestId)
    if (raw === undefined) return false
    this.pending.delete(requestId)
    this.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: raw,
        result: {
          outcome: answer.choice
            ? { outcome: "selected", optionId: answer.choice }
            : { outcome: "cancelled" },
        },
      }),
    )
    return true
  }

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
    if (m.id != null && m.method == null) {
      const w = this.waiting.get(String(m.id))
      if (!w) return
      this.waiting.delete(String(m.id))
      if (m.error) w.reject(new Error(String(m.error.message ?? "the agent refused the request")))
      else w.resolve(m.result ?? {})
      return
    }
    if (m.id != null && m.method) return this.agentRequest(m.id, String(m.method), m.params ?? {})
    if (m.method === "session/update") return this.update(m.params?.update ?? {})
  }

  private agentRequest(raw: string | number, method: string, p: Json) {
    if (method !== "session/request_permission") {
      this.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: raw,
          error: { code: -32601, message: `Parrot does not offer ${method}` },
        }),
      )
      return
    }
    const call = p.toolCall ?? {}
    const id = `acp-${this.run}-perm-${raw}`
    this.pending.set(id, raw)
    const input: Json = call.rawInput ?? {}
    const choices: AnswerChoice[] = ((p.options ?? []) as Json[]).map((o) => ({
      id: String(o.optionId),
      label: String(o.name ?? o.optionId),
      intent: String(o.kind).startsWith("allow")
        ? "allow"
        : String(o.kind).startsWith("reject")
          ? "deny"
          : "other",
      scope: String(o.kind).endsWith("always") ? "always" : "once",
    }))
    const paths = ((call.locations ?? []) as Json[]).map((l) => String(l.path)).filter(Boolean)
    const kind = String(call.kind ?? "")
    if (call.toolCallId && this.tools.has(String(call.toolCallId)))
      this.sink.patch(String(call.toolCallId), { status: "pending" })
    this.sink.request(
      id,
      {
        variant: "approval",
        value: {
          title: String(call.title ?? "The agent asks to go ahead"),
          subject:
            kind === "execute"
              ? { kind: "command", command: String(input.command ?? call.title ?? ""), paths }
              : kind === "edit" || kind === "delete" || kind === "move"
                ? { kind: "files", paths }
                : kind === "fetch"
                  ? { kind: "network", paths, ...(input.url ? { host: hostOf(String(input.url)) } : {}) }
                  : { kind: "tool", tool: kind || "tool", paths },
          choices,
        },
      },
      call.toolCallId ? { item: String(call.toolCallId) } : {},
    )
  }

  private update(u: Json) {
    if (this.replaying) return
    switch (u.sessionUpdate) {
      case "agent_message_chunk":
        return this.text("assistant", u)
      case "agent_thought_chunk":
        return this.text("reasoning", u)
      case "tool_call": {
        // Text before a tool call is complete.
        this.finishText()
        const id = String(u.toolCallId)
        const body = toolBody(u)
        this.tools.set(id, body.variant)
        this.sink.item(id, body)
        return
      }
      case "tool_call_update": {
        const id = String(u.toolCallId)
        const kind = this.tools.get(id)
        if (!kind) return
        const fields: Json = {}
        if (u.status) fields.status = statusOf(u.status)
        const output = outputOf(u)
        if (output !== undefined && (kind === "command" || kind === "tool")) fields.output = output
        if (kind === "fileChange") {
          const changes = diffsOf(u)
          if (changes.length) fields.changes = changes
        }
        if (Object.keys(fields).length) this.sink.patch(id, fields)
        return
      }
      case "plan":
        return this.sink.item(`acp-${this.run}-plan-${this.turn}`, {
          variant: "plan",
          value: {
            steps: ((u.entries ?? []) as Json[]).map((e) => ({
              text: String(e.content ?? ""),
              status:
                e.status === "completed"
                  ? "completed"
                  : e.status === "in_progress"
                    ? "inProgress"
                    : "pending",
            })),
            status: "draft",
          },
        })
      case "available_commands_update":
        this.opts.onOffer?.({
          commands: ((u.availableCommands ?? []) as Json[]).map((c) => ({
            name: String(c.name),
            ...(c.description ? { description: String(c.description) } : {}),
            ...(c.input?.hint ? { argumentHint: String(c.input.hint) } : {}),
            kind: "command",
          })),
        })
        return
      case "current_mode_update":
        if (u.currentModeId) {
          this.mode = String(u.currentModeId)
          this.sink.settings({ mode: this.mode })
        }
        return
      case "config_option_update":
        this.applyConfig(u.configOptions)
        if (this.model) this.sink.settings({ model: this.model })
        return
      case "usage_update":
        this.usage = {
          ...this.usage,
          contextTokens: Number(u.used ?? 0),
          contextWindow: Number(u.size ?? 0),
          ...(u.cost?.amount != null && u.cost.currency === "USD" ? { costUsd: Number(u.cost.amount) } : {}),
        }
        this.sink.usage(this.usage)
        return
      case "notice":
        if (u.message || u.text)
          this.sink.item(`acp-${this.run}-notice-${++this.chunk}`, {
            variant: "notice",
            value: { level: "info", text: String(u.message ?? u.text) },
          })
        return
    }
  }

  private finishText() {
    for (const kind of ["assistant", "reasoning"] as const) {
      const cur = this.current[kind]
      if (cur) this.sink.patch(cur, {}, { streaming: false })
    }
    this.current = {}
  }

  private text(kind: "assistant" | "reasoning", u: Json) {
    const c = u.content ?? {}
    if (c.type !== "text" || !c.text) return
    const id = u.messageId
      ? `${u.messageId}:${kind === "assistant" ? "t" : "r"}`
      : (this.current[kind] ?? `acp-${this.run}-${kind}-${this.turn}-${++this.chunk}`)
    if (this.current[kind] === id) {
      this.sink.delta(id, "text", String(c.text))
      return
    }
    // Another message: the one before is done.
    const prev = this.current[kind]
    if (prev) this.sink.patch(prev, {}, { streaming: false })
    this.current[kind] = id
    this.sink.item(
      id,
      kind === "assistant"
        ? { variant: "assistant", value: { text: String(c.text) } }
        : { variant: "reasoning", value: { text: String(c.text), summary: false } },
      { streaming: true },
    )
  }
}

/** The item an ACP tool call shows as, by its kind. */
function toolBody(u: Json): ItemBody {
  const status = statusOf(u.status)
  const input: Json = u.rawInput ?? {}
  const output = outputOf(u)
  switch (u.kind) {
    case "execute":
      return {
        variant: "command",
        value: {
          command: String(input.command ?? stripTicks(String(u.title ?? ""))),
          ...(output !== undefined ? { output } : {}),
          status,
        },
      }
    case "edit":
    case "delete":
    case "move": {
      const changes = diffsOf(u)
      const paths = ((u.locations ?? []) as Json[]).map((l) => String(l.path))
      return {
        variant: "fileChange",
        value: {
          changes: changes.length
            ? changes
            : paths.map((path) => ({
                path,
                op: u.kind === "delete" ? "delete" : u.kind === "move" ? "rename" : "modify",
              })),
          status,
        },
      }
    }
    case "fetch":
      return {
        variant: "web",
        value: input.url
          ? { url: String(input.url), status }
          : { query: String(input.query ?? u.title ?? ""), status },
      }
  }
  return {
    variant: "tool",
    value: {
      name: String(u.kind ?? "tool"),
      title: String(u.title ?? ""),
      input: JSON.stringify(input),
      ...(output !== undefined ? { output } : {}),
      status,
    },
  }
}

function diffsOf(u: Json): FileEdit[] {
  return ((u.content ?? []) as Json[])
    .filter((c) => c.type === "diff" && c.path)
    .map((c) => ({
      path: String(c.path),
      op: c.oldText == null ? "add" : "modify",
      diff: diff(String(c.path), c.oldText == null ? "" : String(c.oldText), String(c.newText ?? "")),
    }))
}

function diff(path: string, before: string, after: string): string {
  const a = before ? before.split("\n") : []
  const b = after ? after.split("\n") : []
  return [
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,${a.length} +1,${b.length} @@`,
    ...a.map((l) => `-${l}`),
    ...b.map((l) => `+${l}`),
    "",
  ].join("\n")
}

function flattenOptions(options: unknown): Json[] {
  const out: Json[] = []
  for (const o of (options as Json[]) ?? []) {
    if (Array.isArray(o.options)) out.push(...o.options)
    else out.push(o)
  }
  return out
}

function statusOf(s: unknown): StepStatus {
  switch (s) {
    case "pending":
      return "pending"
    case "completed":
      return "completed"
    case "failed":
      return "failed"
    default:
      return "running"
  }
}

function outputOf(u: Json): string | undefined {
  const parts: string[] = []
  for (const c of (u.content ?? []) as Json[])
    if (c.type === "content" && c.content?.type === "text") parts.push(String(c.content.text ?? ""))
  if (!parts.length && typeof u.rawOutput === "string") parts.push(u.rawOutput)
  if (
    !parts.length &&
    u.rawOutput &&
    typeof u.rawOutput === "object" &&
    typeof u.rawOutput.output === "string"
  )
    parts.push(u.rawOutput.output)
  if (!parts.length) return undefined
  const text = parts.join("\n")
  return text.length > OUTPUT_MAX ? text.slice(0, OUTPUT_MAX) : text
}

const stripTicks = (s: string) => s.replace(/^`(.*)`$/s, "$1")

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function base64(data: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(bin)
}
