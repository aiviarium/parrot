// Pi's RPC mode (`pi --mode rpc`), checked against Pi 1.8.0's docs (docs/rpc.md, rpc-commands.md,
// json.md, rpc-extension-ui.md, session-format.md) and by running it. Without a signed-in provider Pi
// refuses a prompt with "No API key found", so turns are tested against the fake, which follows the docs.
//
// - Commands, one JSON object per line on stdin with an `id`, each answered by a `response` record:
//   `prompt` (accepted, queued or handled: the run goes on as events), `steer`, `abort`, `get_state`,
//   `get_available_models`, `set_model`, `get_available_thinking_levels`, `set_thinking_level`,
//   `get_commands`.
// - Events, as they happen: `agent_start`, `message_update` (text, thinking and tool-call deltas by
//   content index), `message_end` (the authoritative message, with usage, a stop reason and an error),
//   `tool_execution_start` / `_update` / `_end`, `agent_settled` (Pi will not go on by itself: the turn is
//   over), and `extension_ui_request` for an extension's dialogs (`confirm`, `select`, `input`, `editor`),
//   answered with `extension_ui_response`. Pi itself never asks before running a tool; extensions can.
//
// `PiProtocol` turns those into parrot.agents items and requests on a Sink. Its item ids are those of the
// session file too: an assistant block is `pi-<message timestamp>-<content index>` and a tool call has
// its own id, so `PiTranscript` reports the same items from the file.
import type { Answer, Choice, Command, ItemBody, Usage } from "@aiviarium/parrot-api"
import type { PromptFile, PromptPayload, Sink, TurnEnd } from "./sink"

type Json = Record<string, any>

const OUTPUT_MAX = 64 * 1024

/** What Pi says it offers. */
export interface PiOffer {
  models?: Choice[]
  efforts?: Choice[]
  commands?: Command[]
}

export interface PiOptions {
  onTurnEnd?: (end: TurnEnd) => void
  onOffer?: (offer: PiOffer) => void
}

export class PiProtocol {
  private readonly waiting = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
  private counter = 0
  /** Open extension dialogs, by request id. */
  readonly pending = new Map<string, { raw: string; method: string }>()
  /** The assistant message streaming now: its key and content index → item id. */
  private message = ""
  private blocks = new Map<number, string>()
  private readonly tools = new Map<string, ItemBody["variant"]>()
  private usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  private turnUsage: Usage | undefined
  private running = false
  private lastError: string | undefined
  private skills = new Set<string>()
  model: string | undefined
  sessionId: string | undefined
  sessionFile: string | undefined

  constructor(
    private readonly sink: Sink,
    private readonly write: (line: string) => void,
    private readonly opts: PiOptions = {},
  ) {}

  request(type: string, fields: Json = {}, timeoutMs = 60_000): Promise<Json> {
    const id = `parrot-${++this.counter}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error(`Pi did not answer ${type} in ${timeoutMs} ms`))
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
      this.write(JSON.stringify({ id, type, ...fields }))
    })
  }

  closed(why: string) {
    for (const w of this.waiting.values()) w.reject(new Error(why))
    this.waiting.clear()
  }

  get busy() {
    return this.running
  }

  /** The models and thinking levels Pi can use, without the session's own state. */
  async offer(): Promise<PiOffer> {
    const models = await this.request("get_available_models").catch(() => ({ models: [] }))
    const levels = await this.request("get_available_thinking_levels").catch(() => ({ levels: [] }))
    const offer: PiOffer = {
      models: ((models.models ?? []) as Json[]).map((m) => ({
        id: `${m.provider}/${m.id}`,
        label: String(m.name ?? m.id),
        description: String(m.provider ?? ""),
        efforts: [],
      })),
      efforts: ((levels.levels ?? []) as string[])
        .filter((l) => l !== "off")
        .map((l) => ({
          id: l,
          label: l === "xhigh" ? "Extra high" : l[0]!.toUpperCase() + l.slice(1),
          efforts: [],
        })),
    }
    this.opts.onOffer?.(offer)
    return offer
  }

  /** What the session is: its id and file, model and thinking level, and the commands and skills. */
  async open(): Promise<void> {
    const st = await this.request("get_state")
    await this.offer()
    const cmds = await this.request("get_commands").catch(() => ({ commands: [] }))
    const commands: Command[] = ((cmds.commands ?? []) as Json[]).map((c) => ({
      name: String(c.name),
      ...(c.description ? { description: String(c.description) } : {}),
      kind: c.source === "skill" ? "skill" : "command",
    }))
    this.skills = new Set(commands.filter((c) => c.kind === "skill").map((c) => c.name))
    this.opts.onOffer?.({ commands })
    const m = st.model
    this.model = m && m.provider !== "unknown" ? `${m.provider}/${m.id}` : undefined
    this.sessionId = st.sessionId ? String(st.sessionId) : undefined
    this.sessionFile = st.sessionFile ? String(st.sessionFile) : undefined
    if (this.sessionId)
      this.sink.native({ id: this.sessionId, ...(this.sessionFile ? { path: this.sessionFile } : {}) })
    this.sink.settings({
      ...(this.model ? { model: this.model } : {}),
      ...(st.thinkingLevel && st.thinkingLevel !== "off" ? { effort: String(st.thinkingLevel) } : {}),
    })
  }

  private text(prompt: PromptPayload) {
    const parts = prompt.context.map((c) => `<context uri="${c.uri}">\n${c.text}\n</context>`)
    for (const f of prompt.attachments)
      if (!f.contentType.startsWith("image/"))
        parts.push(`<file name="${f.name}">\n${new TextDecoder().decode(f.data)}\n</file>`)
    parts.push(prompt.text)
    // `$skill` mentions: Pi runs a skill as the command `/skill:<name>`.
    return parts
      .join("\n\n")
      .replace(/(^|\s)\$([\w.-]+)/g, (all, pre, name) =>
        this.skills.has(`skill:${name}`) ? `${pre}/skill:${name}` : all,
      )
  }

  private images(files: PromptFile[]) {
    return files
      .filter((f) => f.contentType.startsWith("image/"))
      .map((f) => ({ type: "image", data: base64(f.data), mimeType: f.contentType }))
  }

  async prompt(prompt: PromptPayload) {
    this.running = true
    this.lastError = undefined
    this.turnUsage = undefined
    const images = this.images(prompt.attachments)
    try {
      const r = await this.request("prompt", {
        message: this.text(prompt),
        ...(images.length ? { images } : {}),
      })
      if (r.disposition === "handled") {
        // An extension command took it; no run follows.
        this.running = false
        this.end({ status: "completed", stop: "handled" })
      }
    } catch (e) {
      this.running = false
      throw e
    }
  }

  /** Adds to the running turn. False when no turn runs any more. */
  async steer(prompt: PromptPayload): Promise<boolean> {
    if (!this.running) return false
    const images = this.images(prompt.attachments)
    await this.request("steer", { message: this.text(prompt), ...(images.length ? { images } : {}) })
    return true
  }

  async abort() {
    await this.request("abort", {}, 30_000)
  }

  async setModel(model: string) {
    const i = model.indexOf("/")
    const data = await this.request("set_model", { provider: model.slice(0, i), modelId: model.slice(i + 1) })
    this.model = data?.provider ? `${data.provider}/${data.id}` : model
  }

  async setThinking(level: string) {
    await this.request("set_thinking_level", { level })
  }

  answer(requestId: string, answer: Answer): boolean {
    const p = this.pending.get(requestId)
    if (!p) return false
    this.pending.delete(requestId)
    const value = answer.answers?.[0]?.values.join(", ") || answer.text
    let r: Json
    if (p.method === "confirm") r = { confirmed: answer.choice === "allow" }
    else if (value == null || answer.choice === "deny") r = { cancelled: true }
    else r = { value: String(value) }
    this.write(JSON.stringify({ type: "extension_ui_response", id: p.raw, ...r }))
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
    this.event(m)
  }

  event(m: Json) {
    switch (m.type) {
      case "response": {
        const w = m.id != null ? this.waiting.get(String(m.id)) : undefined
        if (!w) return
        this.waiting.delete(String(m.id))
        if (m.success === false) w.reject(new Error(String(m.error ?? `Pi refused ${m.command}`)))
        else w.resolve(m.data ?? {})
        return
      }
      case "agent_start":
        this.running = true
        return
      case "message_start":
        if (m.message?.role === "assistant") {
          this.message = m.message.timestamp ? String(m.message.timestamp) : `m${++this.counter}`
          this.blocks.clear()
        }
        return
      case "message_update":
        return this.update(m.assistantMessageEvent ?? {})
      case "message_end":
        return this.messageEnd(m.message ?? {})
      case "tool_execution_start":
        return this.toolCall(String(m.toolCallId), String(m.toolName ?? "tool"), m.args ?? {}, "running")
      case "tool_execution_update": {
        const text = resultText(m.partialResult)
        if (text && this.tools.get(String(m.toolCallId)) === "command")
          this.sink.patch(String(m.toolCallId), { output: clip(text) })
        return
      }
      case "tool_execution_end":
        return this.toolResult(String(m.toolCallId), m.result, !!m.isError)
      case "auto_retry_end":
        if (m.success === false && m.finalError) this.lastError = String(m.finalError)
        return
      case "compaction_end":
        if (m.result)
          this.sink.item(`pi-compact-${++this.counter}`, {
            variant: "compaction",
            value: { auto: !m.manual },
          })
        return
      case "agent_settled": {
        this.running = false
        for (const id of this.pending.keys()) this.sink.withdrawn(id)
        this.pending.clear()
        const err = m.aborted ? undefined : this.lastError
        this.lastError = undefined
        const usage = this.turnUsage
        return this.end(
          m.aborted
            ? { status: "interrupted", stop: "cancelled", ...(usage ? { usage } : {}) }
            : err
              ? { status: "failed", stop: "error", error: err, ...(usage ? { usage } : {}) }
              : { status: "completed", stop: "end", ...(usage ? { usage } : {}) },
        )
      }
      case "extension_ui_request":
        return this.dialog(m)
    }
  }

  private end(end: TurnEnd) {
    if (this.opts.onTurnEnd) this.opts.onTurnEnd(end)
    else this.sink.turnEnded(end)
  }

  /** A tool call, as the item its tool shows as. */
  toolCall(id: string, name: string, args: Json, status: "running" | "completed") {
    const body = toolBody(name, args, status)
    this.tools.set(id, body.variant)
    this.sink.item(id, body)
  }

  /** A tool's result, on the item of its call. */
  toolResult(id: string, result: unknown, isError: boolean) {
    const kind = this.tools.get(id)
    if (!kind) return
    const status = isError ? "failed" : "completed"
    if (kind === "command" || kind === "tool")
      this.sink.patch(id, { status, output: clip(resultText(result)) })
    else this.sink.patch(id, { status })
  }

  private update(e: Json) {
    const idx = Number(e.contentIndex ?? 0)
    const id = `pi-${this.message}-${idx}`
    const reasoning = String(e.type).startsWith("thinking")
    const body = (text: string): ItemBody =>
      reasoning
        ? { variant: "reasoning", value: { text, summary: false } }
        : { variant: "assistant", value: { text } }
    switch (e.type) {
      case "text_start":
      case "thinking_start":
        this.blocks.set(idx, id)
        return this.sink.item(id, body(""), { streaming: true })
      case "text_delta":
      case "thinking_delta":
        if (!this.blocks.has(idx)) {
          this.blocks.set(idx, id)
          return this.sink.item(id, body(String(e.delta ?? "")), { streaming: true })
        }
        return this.sink.delta(id, "text", String(e.delta ?? ""))
      case "text_end":
      case "thinking_end":
        return this.sink.item(id, body(typeof e.content === "string" ? e.content : contentText(e.content)))
    }
  }

  private messageEnd(msg: Json) {
    if (msg.role !== "assistant") return
    const u = msg.usage
    if (u) {
      const step: Usage = {
        inputTokens: Number(u.input ?? 0),
        outputTokens: Number(u.output ?? 0),
        cacheReadTokens: Number(u.cacheRead ?? 0),
        cacheWriteTokens: Number(u.cacheWrite ?? 0),
        costUsd: Number(u.cost?.total ?? 0),
      }
      this.usage = add(this.usage, step, Number(u.totalTokens ?? 0))
      this.turnUsage = add(this.turnUsage, step, Number(u.totalTokens ?? 0))
      this.sink.usage(this.usage)
    }
    if (msg.stopReason === "error" && msg.errorMessage) this.lastError = String(msg.errorMessage)
  }

  private dialog(m: Json) {
    const id = `pi-ui-${m.id}`
    const method = String(m.method)
    if (!["confirm", "select", "input", "editor"].includes(method)) return // fire-and-forget: nothing to answer
    this.pending.set(id, { raw: String(m.id), method })
    if (method === "confirm") {
      this.sink.request(id, {
        variant: "approval",
        value: {
          title: String(m.title ?? "An extension asks to go ahead"),
          ...(m.message ? { detail: String(m.message) } : {}),
          subject: { kind: "other", paths: [] },
          choices: [
            { id: "allow", label: "Yes", intent: "allow", scope: "once" },
            { id: "deny", label: "No", intent: "deny", scope: "once" },
          ],
        },
      })
      return
    }
    if (method === "select") {
      this.sink.request(id, {
        variant: "question",
        value: {
          questions: [
            {
              id: "q0",
              text: String(m.title ?? m.message ?? "An extension asks"),
              options: ((m.options ?? []) as unknown[]).map((label) => ({ label: String(label) })),
              multiple: false,
              free: false,
            },
          ],
        },
      })
      return
    }
    this.sink.request(id, {
      variant: "input",
      value: { prompt: String(m.title ?? m.message ?? "An extension asks") },
    })
  }
}

/** The item a Pi tool call shows as. */
export function toolBody(name: string, args: Json, status: "running" | "completed"): ItemBody {
  const path = String(args.path ?? args.file_path ?? "")
  switch (name) {
    case "bash":
      return { variant: "command", value: { command: String(args.command ?? ""), status } }
    case "write":
      return { variant: "fileChange", value: { changes: [{ path, op: "modify" }], status } }
    case "edit": {
      const edits: Json[] = Array.isArray(args.edits) ? args.edits : [args]
      const diff = edits.map((e) => diffOf(path, String(e.oldText ?? ""), String(e.newText ?? ""))).join("")
      return {
        variant: "fileChange",
        value: { changes: [{ path, op: "modify", ...(diff ? { diff } : {}) }], status },
      }
    }
  }
  const mcp = name.startsWith("mcp__") ? name.split("__") : undefined
  return {
    variant: "tool",
    value: {
      name: mcp ? mcp.slice(2).join("__") || name : name,
      title:
        name === "bash"
          ? String(args.command ?? "")
          : String(args.path ?? args.file_path ?? args.pattern ?? (mcp ? `${mcp[1]}: ${mcp[2]}` : "")),
      input: JSON.stringify(args),
      status,
      ...(mcp?.[1] ? { server: mcp[1] } : {}),
    },
  }
}

/** A unified diff of one replacement. */
function diffOf(path: string, before: string, after: string): string {
  if (before === after) return ""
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

function add(total: Usage | undefined, step: Usage, context: number): Usage {
  return {
    inputTokens: (total?.inputTokens ?? 0) + step.inputTokens,
    outputTokens: (total?.outputTokens ?? 0) + step.outputTokens,
    cacheReadTokens: (total?.cacheReadTokens ?? 0) + step.cacheReadTokens,
    cacheWriteTokens: (total?.cacheWriteTokens ?? 0) + step.cacheWriteTokens,
    costUsd: (total?.costUsd ?? 0) + (step.costUsd ?? 0),
    ...(context ? { contextTokens: context } : {}),
  }
}

export function contentText(c: unknown): string {
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((x: Json) => (x?.type === "text" ? String(x.text ?? "") : "")).join("")
  return ""
}

function resultText(r: unknown): string {
  if (!r) return ""
  if (typeof r === "string") return r
  return contentText((r as Json).content)
}

function clip(s: string) {
  return s.length > OUTPUT_MAX ? s.slice(0, OUTPUT_MAX) : s
}

function base64(data: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(bin)
}
