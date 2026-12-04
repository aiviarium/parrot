// Codex's app-server protocol (`codex app-server`, JSON-RPC 2.0 without the "jsonrpc" field, one JSON
// object per line over stdio), checked against CLI 0.167.1 by generating its schema
// (`codex app-server generate-ts --experimental`) and by running it:
//
// - We ask: `initialize` (then the `initialized` notification), `model/list`, `skills/list`,
//   `thread/start` or `thread/resume`, `turn/start` (with per-turn overrides of model, effort, approval
//   policy, sandbox policy and collaboration mode), `turn/steer` (needs the running turn's id),
//   `turn/interrupt`, `thread/compact/start` and `review/start`.
// - It tells: `turn/started`, `item/started` and `item/completed` (a `ThreadItem`: userMessage,
//   agentMessage, reasoning, commandExecution, fileChange, mcpToolCall, dynamicToolCall, webSearch, plan,
//   imageView, contextCompaction, collabAgentToolCall …), streamed deltas (`item/agentMessage/delta`,
//   `item/reasoning/summaryTextDelta`, `item/reasoning/textDelta`, `item/commandExecution/outputDelta`,
//   `item/plan/delta`), `turn/plan/updated`, `thread/tokenUsage/updated`, `turn/completed` (status
//   completed, interrupted or failed), `error`, and `serverRequest/resolved` when a request of its own was
//   settled elsewhere.
// - It asks (requests with an id, which may be the number 0): `item/commandExecution/requestApproval` and
//   `item/fileChange/requestApproval` (decisions accept, acceptForSession, decline, cancel),
//   `item/permissions/requestApproval`, `item/tool/requestUserInput` (questions with options),
//   `mcpServer/elicitation/request`, and the older `execCommandApproval` / `applyPatchApproval`.
//
// `CodexProtocol` turns that into parrot.agents items and requests on a Sink. It knows nothing of
// processes, so the tests feed it recorded lines, and the rollout reader feeds it a rollout's items.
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

/** How a mode id maps to Codex's approval policy, sandbox and collaboration mode. */
export const MODES: Record<string, { approval: string; sandbox: string; plan?: boolean }> = {
  default: { approval: "on-request", sandbox: "workspace-write" },
  "read-only": { approval: "on-request", sandbox: "read-only" },
  untrusted: { approval: "untrusted", sandbox: "workspace-write" },
  plan: { approval: "on-request", sandbox: "read-only", plan: true },
  full: { approval: "never", sandbox: "danger-full-access" },
}

/** The sandbox as `turn/start` wants it (a policy object, where `thread/start` takes the mode's name). */
export function sandboxPolicy(mode: string, cwd: string): Json {
  switch (mode) {
    case "read-only":
      return { type: "readOnly", networkAccess: false }
    case "danger-full-access":
      return { type: "dangerFullAccess" }
    default:
      return {
        type: "workspaceWrite",
        writableRoots: [cwd],
        networkAccess: false,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      }
  }
}

interface Pending {
  /** The request id as Codex sent it: a number or a string. */
  raw: string | number
  method: string
  params: Json
}

/** The longest output kept in an item. */
const OUTPUT_MAX = 64 * 1024

/** Commands the protocol offers as methods rather than as text. */
export const COMMANDS: Command[] = [
  { name: "compact", description: "Summarise the conversation to free context", kind: "command" },
  {
    name: "review",
    description: "Review the uncommitted changes",
    argumentHint: "[instructions]",
    kind: "command",
  },
]

/** What Codex says it offers: from `model/list` and `skills/list`. */
export interface CodexOffer {
  models?: Choice[]
  efforts?: Choice[]
  commands?: Command[]
}

export interface CodexOptions {
  /** Called with the end of every turn. The sink's turnEnded by default. */
  onTurnEnd?: (end: TurnEnd) => void
  /** Called with what Codex offers whenever it says. */
  onOffer?: (offer: CodexOffer) => void
}

export interface OpenOptions {
  version: string
  /** A thread to resume. */
  resume?: string
  model?: string
  effort?: string
  mode?: string
}

export class CodexProtocol {
  /** Its requests to us, by request id (`codex-<id>`). */
  readonly pending = new Map<string, Pending>()
  private readonly waiting = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void }>()
  private counter = 0
  threadId: string | undefined
  /** The rollout file of the thread, where Codex keeps it. */
  threadPath: string | undefined
  turnId: string | undefined
  model: string | undefined
  effort: string | undefined
  mode = "default"
  /** Items it started, by id, with the kind they were given, for deltas and completion. */
  private readonly items = new Map<string, { kind: ItemBody["variant"] | "none"; text: string }>()
  private running = false
  private skillPaths = new Map<string, string>()
  /** The thread's total usage when the turn started, so the turn's own is the difference. */
  private turnBase: Usage | undefined
  private total: Usage | undefined
  /** Codex numbers its requests from 0 in each process, so their ids here carry a mark of this one. */
  private readonly mark = Math.random().toString(36).slice(2, 8)

  constructor(
    private readonly sink: Sink,
    private readonly write: (line: string) => void,
    private readonly cwd: string,
    private readonly opts: CodexOptions = {},
  ) {}

  // ── requests to Codex ──

  request(method: string, params: Json = {}, timeoutMs = 60_000): Promise<Json> {
    const id = `parrot-${++this.counter}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error(`Codex did not answer ${method} in ${timeoutMs} ms`))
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
      this.write(JSON.stringify({ id, method, params }))
    })
  }

  notify(method: string, params: Json = {}) {
    this.write(JSON.stringify({ method, params }))
  }

  closed(why: string) {
    for (const w of this.waiting.values()) w.reject(new Error(why))
    this.waiting.clear()
  }

  get busy() {
    return this.running
  }

  /** initialize and the models alone, to learn what Codex offers without opening a thread. */
  async probe(version: string) {
    await this.request("initialize", {
      clientInfo: { name: "parrot", title: "Parrot", version },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.notify("initialized")
    this.applyModels((await this.request("model/list", { limit: 100 })).data ?? [])
  }

  /** initialize, the models and skills, then a new thread or the old one. */
  async open(o: OpenOptions): Promise<string> {
    await this.request("initialize", {
      clientInfo: { name: "parrot", title: "Parrot", version: o.version },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.notify("initialized")
    try {
      this.applyModels((await this.request("model/list", { limit: 100 })).data ?? [])
    } catch {
      // An older Codex without model/list: the provider's defaults stay.
    }
    try {
      const sk = await this.request("skills/list", { cwds: [this.cwd] })
      const skills: Command[] = []
      for (const e of sk.data ?? [])
        for (const s of e.skills ?? [])
          if (s.enabled !== false) {
            skills.push({
              name: String(s.name),
              ...(s.shortDescription || s.description
                ? { description: String(s.shortDescription || s.description) }
                : {}),
              kind: "skill",
            })
            this.skillPaths.set(String(s.name), String(s.path))
          }
      this.opts.onOffer?.({ commands: [...COMMANDS, ...skills] })
    } catch {}
    this.mode = o.mode && MODES[o.mode] ? o.mode : "default"
    const m = MODES[this.mode]!
    const common: Json = {
      cwd: this.cwd,
      approvalPolicy: m.approval,
      sandbox: m.sandbox,
      ...(o.model ? { model: o.model } : {}),
    }
    const r = o.resume
      ? await this.request("thread/resume", { threadId: o.resume, excludeTurns: true, ...common })
      : await this.request("thread/start", { ...common, serviceName: "parrot" })
    this.threadId = String(r.thread?.id)
    if (r.thread?.path) this.threadPath = String(r.thread.path)
    this.model = o.model ?? r.model ?? r.thread?.model ?? undefined
    this.effort = o.effort ?? r.reasoningEffort ?? r.thread?.reasoningEffort ?? undefined
    this.sink.native({ id: this.threadId, ...(this.threadPath ? { path: this.threadPath } : {}) })
    this.sink.settings({
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      mode: this.mode,
    })
    return this.threadId
  }

  private applyModels(list: Json[]) {
    const visible = list.filter((x) => !x.hidden)
    if (!visible.length) return
    const models: Choice[] = visible.map((x) => ({
      id: String(x.id ?? x.model),
      label: String(x.displayName ?? x.id),
      ...(x.description ? { description: String(x.description) } : {}),
      efforts: (x.supportedReasoningEfforts ?? []).map((e: Json) => String(e.reasoningEffort)),
    }))
    const efforts = new Map<string, string>()
    for (const x of visible)
      for (const e of x.supportedReasoningEfforts ?? [])
        if (!efforts.has(String(e.reasoningEffort)))
          efforts.set(String(e.reasoningEffort), String(e.description ?? ""))
    this.opts.onOffer?.({
      models,
      ...(efforts.size
        ? {
            efforts: [...efforts].map(([id, description]) => ({
              id,
              label: id === "xhigh" ? "Extra high" : id[0]!.toUpperCase() + id.slice(1),
              ...(description ? { description } : {}),
              efforts: [],
            })),
          }
        : {}),
    })
  }

  /** The input of a turn: the context first, then what was written; images as data URLs. */
  input(prompt: PromptPayload): Json[] {
    const out: Json[] = []
    const texts: string[] = []
    for (const c of prompt.context)
      texts.push(
        `<context uri="${escapeAttr(c.uri)}"${c.title ? ` title="${escapeAttr(c.title)}"` : ""}>\n${c.text}\n</context>`,
      )
    for (const f of prompt.attachments) {
      if (f.contentType.startsWith("image/"))
        out.push({ type: "image", url: `data:${f.contentType};base64,${base64(f.data)}` })
      else texts.push(`<file name="${escapeAttr(f.name)}">\n${new TextDecoder().decode(f.data)}\n</file>`)
    }
    // `$skill` mentions: the protocol's skill input, so Codex loads it.
    for (const m of prompt.text.matchAll(/(?:^|\s)\$([\w.-]+)/g)) {
      const path = this.skillPaths.get(m[1]!)
      if (path) out.push({ type: "skill", name: m[1], path })
    }
    texts.push(prompt.text)
    out.unshift({ type: "text", text: texts.join("\n\n"), text_elements: [] })
    return out
  }

  /** Starts a turn. `/compact` and `/review` are protocol methods, not text. */
  async turn(prompt: PromptPayload) {
    const t = prompt.text.trim()
    this.running = true
    this.turnBase = this.total
    try {
      if (t === "/compact") {
        await this.request("thread/compact/start", { threadId: this.threadId })
        return
      }
      if (t === "/review" || t.startsWith("/review ")) {
        const instructions = t.slice(7).trim()
        await this.request("review/start", {
          threadId: this.threadId,
          target: instructions ? { type: "custom", instructions } : { type: "uncommittedChanges" },
        })
        return
      }
      const m = MODES[this.mode] ?? MODES.default!
      const r = await this.request("turn/start", {
        threadId: this.threadId,
        input: this.input(prompt),
        approvalPolicy: m.approval,
        sandboxPolicy: sandboxPolicy(m.sandbox, this.cwd),
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        ...(this.model
          ? {
              collaborationMode: {
                mode: m.plan ? "plan" : "default",
                settings: {
                  model: this.model,
                  reasoning_effort: this.effort ?? null,
                  developer_instructions: null,
                },
              },
            }
          : {}),
      })
      if (r.turn?.id) this.turnId = String(r.turn.id)
    } catch (e) {
      this.running = false
      throw e
    }
  }

  /** Adds to the running turn. False when no turn runs any more, so the prompt needs a turn of its own. */
  async steer(prompt: PromptPayload): Promise<boolean> {
    if (!this.turnId || !this.running) return false
    try {
      await this.request("turn/steer", {
        threadId: this.threadId,
        input: this.input(prompt),
        expectedTurnId: this.turnId,
      })
      return true
    } catch (e) {
      if (/no active turn/i.test(String((e as Error).message))) return false
      throw e
    }
  }

  async interrupt() {
    if (!this.turnId || !this.running) return
    try {
      await this.request("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }, 15_000)
    } catch (e) {
      // The turn ended while the interrupt was on its way: nothing is left to stop.
      if (!/no active turn/i.test(String((e as Error).message))) throw e
    }
  }

  /** Answers one of its requests. False when no such request is open. */
  answer(requestId: string, answer: Answer): boolean {
    const p = this.pending.get(requestId)
    if (!p) return false
    this.pending.delete(requestId)
    const allow = answer.choice === "allow" || answer.choice === "allowSession"
    const session = answer.choice === "allowSession"
    let result: Json
    switch (p.method) {
      case "item/commandExecution/requestApproval":
      case "item/fileChange/requestApproval":
        result = {
          decision: allow
            ? session
              ? "acceptForSession"
              : "accept"
            : answer.choice === "cancel"
              ? "cancel"
              : "decline",
        }
        break
      case "execCommandApproval":
      case "applyPatchApproval":
        result = { decision: allow ? (session ? "approved_for_session" : "approved") : "denied" }
        break
      case "item/permissions/requestApproval":
        result = allow
          ? { permissions: p.params.permissions ?? {}, scope: session ? "session" : "turn" }
          : { permissions: {}, scope: "turn" }
        break
      case "mcpServer/elicitation/request":
        result = { action: allow ? "accept" : "decline", content: allow ? {} : null, _meta: null }
        break
      case "item/tool/requestUserInput": {
        const answers: Json = {}
        for (const a of answer.answers ?? []) answers[a.question] = { answers: a.values }
        const qs = (p.params.questions ?? []) as Json[]
        if (!Object.keys(answers).length && answer.text && qs.length)
          answers[String(qs[0]!.id)] = { answers: [answer.text] }
        result = { answers }
        break
      }
      default:
        result = {}
    }
    this.write(JSON.stringify({ id: p.raw, result }))
    return true
  }

  // ── what Codex says ──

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
      if (m.error) w.reject(new Error(String(m.error.message ?? "Codex refused the request")))
      else w.resolve(m.result ?? {})
      return
    }
    if (m.id != null && m.method) return this.serverRequest(m.id, String(m.method), m.params ?? {})
    if (m.method) return this.notification(String(m.method), m.params ?? {})
  }

  private notification(method: string, p: Json) {
    switch (method) {
      case "turn/started":
        if (p.turn?.id) this.turnId = String(p.turn.id)
        this.running = true
        return
      case "item/started":
        return this.started(p.item ?? {})
      case "item/completed":
        return this.completed(p.item ?? {})
      case "item/agentMessage/delta":
      case "item/plan/delta":
        return this.textDelta(String(p.itemId), String(p.delta ?? ""))
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        return this.reasoningDelta(
          String(p.itemId),
          String(p.delta ?? ""),
          method.endsWith("summaryTextDelta"),
        )
      case "item/reasoning/summaryPartAdded":
        return this.reasoningDelta(String(p.itemId), "\n\n", true)
      case "item/commandExecution/outputDelta": {
        const it = this.items.get(String(p.itemId))
        if (it?.kind !== "command" || it.text.length >= OUTPUT_MAX) return
        it.text += String(p.delta ?? "")
        this.sink.delta(String(p.itemId), "output", String(p.delta ?? ""))
        return
      }
      case "turn/plan/updated":
        return this.sink.item(`plan-${p.turnId}`, {
          variant: "plan",
          value: {
            steps: (p.plan ?? []).map((s: Json) => ({
              text: String(s.step ?? ""),
              status:
                s.status === "completed" ? "completed" : s.status === "inProgress" ? "inProgress" : "pending",
            })),
            ...(p.explanation ? { text: String(p.explanation) } : {}),
            status: "draft",
          },
        })
      case "thread/tokenUsage/updated": {
        this.total = usageOf(p.tokenUsage ?? {})
        this.sink.usage(this.total)
        return
      }
      case "turn/completed": {
        const turn = p.turn ?? {}
        this.running = false
        // Requests left open belong to the turn that ended.
        for (const id of this.pending.keys()) this.sink.withdrawn(id)
        this.pending.clear()
        const usage = this.total ? minus(this.total, this.turnBase) : undefined
        const end: TurnEnd =
          turn.status === "failed"
            ? {
                status: "failed",
                stop: "error",
                error: String(turn.error?.message ?? "The turn failed."),
                ...(usage ? { usage } : {}),
              }
            : turn.status === "interrupted"
              ? { status: "interrupted", stop: "cancelled", ...(usage ? { usage } : {}) }
              : { status: "completed", stop: "end", ...(usage ? { usage } : {}) }
        this.turnBase = this.total
        if (this.opts.onTurnEnd) this.opts.onTurnEnd(end)
        else this.sink.turnEnded(end)
        return
      }
      case "error":
        if (!p.willRetry && p.error?.message)
          this.sink.item(`err-${++this.counter}`, {
            variant: "error",
            value: { message: String(p.error.message) },
          })
        return
      case "serverRequest/resolved":
        for (const [id, q] of this.pending)
          if (String(q.raw) === String(p.requestId)) {
            this.pending.delete(id)
            this.sink.withdrawn(id)
          }
        return
      case "model/rerouted":
        if (p.toModel) this.sink.settings({ model: String(p.toModel) })
        return
    }
  }

  private textDelta(id: string, text: string) {
    if (!text) return
    const it = this.items.get(id)
    if (!it) {
      this.items.set(id, { kind: "assistant", text })
      this.sink.item(id, { variant: "assistant", value: { text } }, { streaming: true })
      return
    }
    it.text += text
    this.sink.delta(id, "text", text)
  }

  private reasoningDelta(id: string, text: string, summary: boolean) {
    if (!text) return
    const it = this.items.get(id)
    // Shown once it has text; Codex often sends reasoning items with nothing in them.
    if (!it?.text) {
      if (!text.trim()) return
      this.items.set(id, { kind: "reasoning", text })
      this.sink.item(id, { variant: "reasoning", value: { text, summary } }, { streaming: true })
      return
    }
    it.text += text
    this.sink.delta(id, "text", text)
  }

  /** Reports a thread item that started or completed. */
  item(it: Json, done: boolean) {
    if (done) this.completed(it)
    else this.started(it)
  }

  private started(it: Json) {
    const id = String(it.id ?? "")
    if (!id) return
    switch (it.type) {
      case "userMessage":
        return
      case "agentMessage":
        this.items.set(id, { kind: "assistant", text: String(it.text ?? "") })
        this.sink.item(
          id,
          { variant: "assistant", value: { text: String(it.text ?? "") } },
          { streaming: true },
        )
        return
      case "reasoning":
        this.items.set(id, { kind: "reasoning", text: "" })
        return
      case "plan":
        this.items.set(id, { kind: "plan", text: String(it.text ?? "") })
        return
      default: {
        const body = bodyOf(it, false)
        if (!body) return
        this.items.set(id, { kind: body.variant, text: "" })
        this.sink.item(id, body, body.variant === "command" ? { streaming: true } : {})
      }
    }
  }

  private completed(it: Json) {
    const id = String(it.id ?? "")
    if (!id) return
    switch (it.type) {
      case "userMessage":
        return
      case "agentMessage":
        this.items.set(id, { kind: "assistant", text: String(it.text ?? "") })
        return this.sink.item(id, { variant: "assistant", value: { text: String(it.text ?? "") } })
      case "reasoning": {
        const summary = (it.summary ?? []) as unknown[]
        const text = (summary.length ? summary : (it.content ?? [])).map(String).join("\n\n")
        const had = this.items.get(id)?.text
        if (!text.trim() && !had) return
        return this.sink.item(id, {
          variant: "reasoning",
          value: { text: text || had || "", summary: summary.length > 0 },
        })
      }
      case "plan":
        return this.sink.item(id, {
          variant: "plan",
          value: { steps: [], text: String(it.text ?? ""), status: "proposed" },
        })
      case "contextCompaction":
        return this.sink.item(id, { variant: "compaction", value: { auto: true } })
      case "enteredReviewMode":
        return this.sink.item(id, {
          variant: "notice",
          value: { level: "info", text: "Reviewing the changes." },
        })
      case "exitedReviewMode":
        return this.sink.item(id, { variant: "assistant", value: { text: String(it.review ?? "") } })
      default: {
        const body = bodyOf(it, true)
        if (body) this.sink.item(id, body)
      }
    }
  }

  private serverRequest(raw: string | number, method: string, p: Json) {
    const id = `codex-${this.mark}-${raw}`
    const item = p.itemId ? { item: String(p.itemId) } : {}
    const choices = (offered: unknown[] | undefined): AnswerChoice[] => {
      const has = (d: string) => !offered?.length || offered.some((x) => x === d)
      return [
        { id: "allow", label: "Allow", intent: "allow", scope: "once" },
        ...(has("acceptForSession")
          ? [
              {
                id: "allowSession",
                label: "Allow for this session",
                intent: "allow",
                scope: "session",
              } as AnswerChoice,
            ]
          : []),
        { id: "deny", label: "Deny", intent: "deny", scope: "once" },
        ...(offered?.includes("cancel")
          ? [{ id: "cancel", label: "Deny and stop", intent: "deny", scope: "once" } as AnswerChoice]
          : []),
      ]
    }
    switch (method) {
      case "item/commandExecution/requestApproval":
      case "execCommandApproval": {
        const command = shortCommand(String(p.command ?? (p.command_array ?? []).join(" ") ?? ""))
        this.pending.set(id, { raw, method, params: p })
        if (p.itemId && this.items.get(String(p.itemId))?.kind === "command")
          this.sink.patch(String(p.itemId), { status: "pending" })
        this.sink.request(
          id,
          {
            variant: "approval",
            value: {
              title: "Run a command",
              ...(p.reason ? { detail: String(p.reason) } : {}),
              subject: { kind: "command", command, paths: [] },
              choices: choices(p.availableDecisions),
            },
          },
          item,
        )
        return
      }
      case "item/fileChange/requestApproval":
      case "applyPatchApproval": {
        this.pending.set(id, { raw, method, params: p })
        if (p.itemId && this.items.get(String(p.itemId))?.kind === "fileChange")
          this.sink.patch(String(p.itemId), { status: "pending" })
        this.sink.request(
          id,
          {
            variant: "approval",
            value: {
              title: "Edit files",
              ...(p.reason ? { detail: String(p.reason) } : {}),
              subject: { kind: "files", paths: Object.keys(p.fileChanges ?? {}) },
              choices: choices(p.availableDecisions),
            },
          },
          item,
        )
        return
      }
      case "item/permissions/requestApproval": {
        this.pending.set(id, { raw, method, params: p })
        const perms = p.permissions ?? {}
        this.sink.request(
          id,
          {
            variant: "approval",
            value: {
              title: "Allow more access",
              detail: [p.reason, ...describePermissions(perms)].filter(Boolean).join("\n"),
              subject: {
                kind: perms.network ? "network" : "files",
                paths: [...(perms.fileSystem?.write ?? []), ...(perms.fileSystem?.read ?? [])].map(String),
              },
              choices: choices(undefined),
            },
          },
          item,
        )
        return
      }
      case "mcpServer/elicitation/request": {
        this.pending.set(id, { raw, method, params: p })
        this.sink.request(id, {
          variant: "approval",
          value: {
            title: String(p.message ?? `${p.serverName} asks to go ahead`),
            ...(p.url ? { detail: String(p.url) } : {}),
            subject: { kind: "tool", tool: String(p.serverName ?? ""), paths: [] },
            choices: [
              { id: "allow", label: "Go ahead", intent: "allow", scope: "once" },
              { id: "deny", label: "Decline", intent: "deny", scope: "once" },
            ],
          },
        })
        return
      }
      case "item/tool/requestUserInput": {
        this.pending.set(id, { raw, method, params: p })
        this.sink.request(id, {
          variant: "question",
          value: {
            questions: ((p.questions ?? []) as Json[]).map((q) => ({
              id: String(q.id),
              text: String(q.question ?? ""),
              ...(q.header ? { header: String(q.header) } : {}),
              options: (q.options ?? []).map((o: Json) => ({
                label: String(o.label ?? ""),
                ...(o.description ? { description: String(o.description) } : {}),
              })),
              multiple: false,
              free: !!q.isOther,
            })),
          },
        })
        return
      }
      default:
        this.write(
          JSON.stringify({ id: raw, error: { code: -32601, message: `Parrot does not answer ${method}` } }),
        )
    }
  }
}

/** `/bin/bash -lc 'echo hi'` → `echo hi`. */
export function shortCommand(c: string): string {
  const m = c.match(/^\/bin\/(?:ba|z)?sh -lc (['"])([\s\S]*)\1$/)
  return m ? m[2]!.replace(/'\\''/g, "'") : c
}

/** A path Codex may give as a file URL. */
const pathOf = (p: unknown) => String(p ?? "").replace(/^file:\/\//, "")

function statusOf(s: unknown): StepStatus {
  switch (s) {
    case "inProgress":
      return "running"
    case "completed":
      return "completed"
    case "failed":
      return "failed"
    case "declined":
      return "declined"
    default:
      return "running"
  }
}

const cut = (s: string) => (s.length > OUTPUT_MAX ? s.slice(0, OUTPUT_MAX) : s)

/** The item a thread item shows as, or undefined for one that shows nothing. */
function bodyOf(it: Json, done: boolean): ItemBody | undefined {
  const status: StepStatus = it.status ? statusOf(it.status) : done ? "completed" : "running"
  switch (it.type) {
    case "commandExecution":
      return {
        variant: "command",
        value: {
          command: shortCommand(String(it.command ?? "")),
          ...(it.cwd ? { cwd: pathOf(it.cwd) } : {}),
          ...(it.aggregatedOutput != null ? { output: cut(String(it.aggregatedOutput)) } : {}),
          ...(typeof it.exitCode === "number" ? { exitCode: it.exitCode } : {}),
          status,
        },
      }
    case "fileChange":
      return {
        variant: "fileChange",
        value: {
          changes: ((it.changes ?? []) as Json[]).map((c): FileEdit => {
            const kind = c.kind?.type ?? c.kind
            const op =
              kind === "add" ? "add" : kind === "delete" ? "delete" : c.kind?.move_path ? "rename" : "modify"
            return {
              path: String(c.kind?.move_path ?? c.path),
              op,
              ...(op === "rename" ? { from: String(c.path) } : {}),
              ...(c.diff ? { diff: String(c.diff) } : {}),
            }
          }),
          status,
        },
      }
    case "mcpToolCall":
      return {
        variant: "tool",
        value: {
          name: String(it.tool ?? ""),
          title: `${it.server}: ${it.tool}`,
          input: JSON.stringify(it.arguments ?? {}),
          ...(mcpOutput(it) !== undefined ? { output: cut(mcpOutput(it)!) } : {}),
          status,
          server: String(it.server ?? ""),
          ...(it.error ? { error: String(it.error.message ?? it.error) } : {}),
        },
      }
    case "dynamicToolCall":
      return {
        variant: "tool",
        value: {
          name: String(it.tool ?? ""),
          title: String(it.tool ?? ""),
          input: JSON.stringify(it.arguments ?? {}),
          ...(it.contentItems
            ? { output: cut((it.contentItems as Json[]).map((c) => String(c.text ?? "")).join("\n")) }
            : {}),
          status: it.success === false ? "failed" : status,
        },
      }
    case "webSearch": {
      const url = it.action?.url ?? (it.action?.type === "open_page" ? it.query : undefined)
      return {
        variant: "web",
        value: {
          ...(url ? { url: String(url) } : { query: String(it.query ?? it.action?.query ?? "") }),
          status,
        },
      }
    }
    case "imageView":
      return {
        variant: "tool",
        value: {
          name: "view_image",
          title: pathOf(it.path),
          input: JSON.stringify({ path: pathOf(it.path) }),
          status: "completed",
        },
      }
    case "collabAgentToolCall":
      return { variant: "subagent", value: { title: String(it.prompt ?? it.tool ?? ""), status } }
    default:
      return undefined
  }
}

function mcpOutput(it: Json): string | undefined {
  if (it.error) return String(it.error.message ?? it.error)
  if (!it.result) return undefined
  return ((it.result.content ?? []) as Json[])
    .map((c) => (c?.type === "text" ? String(c.text ?? "") : c?.type === "image" ? "[image]" : ""))
    .filter(Boolean)
    .join("\n")
}

function describePermissions(p: Json): string[] {
  const out: string[] = []
  if (p.network) out.push("Network access")
  for (const path of p.fileSystem?.write ?? p.file_system?.write ?? []) out.push(`Write ${path}`)
  for (const path of p.fileSystem?.read ?? p.file_system?.read ?? []) out.push(`Read ${path}`)
  return out
}

export function usageOf(u: Json): Usage {
  const total = u.total ?? {}
  const last = u.last ?? {}
  return {
    inputTokens: Number(total.inputTokens ?? 0),
    outputTokens: Number(total.outputTokens ?? 0),
    cacheReadTokens: Number(total.cachedInputTokens ?? 0),
    cacheWriteTokens: Number(total.cacheWriteInputTokens ?? 0),
    contextTokens: Number(last.inputTokens ?? 0) + Number(last.outputTokens ?? 0),
    ...(u.modelContextWindow ? { contextWindow: Number(u.modelContextWindow) } : {}),
  }
}

/** A turn's usage: the thread's total now, less what it was when the turn started. */
function minus(now: Usage, before: Usage | undefined): Usage {
  if (!before) return now
  return {
    ...now,
    inputTokens: Math.max(0, now.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, now.outputTokens - before.outputTokens),
    cacheReadTokens: Math.max(0, now.cacheReadTokens - before.cacheReadTokens),
    cacheWriteTokens: Math.max(0, now.cacheWriteTokens - before.cacheWriteTokens),
  }
}

function escapeAttr(s: string) {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
}

function base64(data: Uint8Array): string {
  let bin = ""
  for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000))
  return btoa(bin)
}
