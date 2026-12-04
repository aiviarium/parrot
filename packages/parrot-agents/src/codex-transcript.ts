// Reads a Codex rollout, `~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`, one line at a
// time. `session_meta` carries the thread's id and folder. `event_msg` lines of type `item_completed` hold
// each finished item, in the core's shape (PascalCase types, snake_case fields), which `threadItem`
// converts to the app server's for `CodexProtocol`. `task_started` and `task_complete` (or `turn_aborted`)
// bound a turn, keyed by Codex's turn id, and `token_count` holds the usage.
import { CodexProtocol, usageOf } from "./codex"
import type { Sink } from "./sink"

type Json = Record<string, any>

const camel = (k: string) => k.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())

/** A rollout's `item_completed` item (core shape) as the app server's `ThreadItem`. */
export function threadItem(it: Json): Json {
  const type = String(it.type ?? "")
  const out: Json = {}
  for (const [k, v] of Object.entries(it)) out[camel(k)] = v
  out.type = type.charAt(0).toLowerCase() + type.slice(1)
  switch (type) {
    case "AgentMessage":
      out.text = (it.content ?? [])
        .filter((c: Json) => c.type === "Text" || c.type === "text" || c.type === "output_text")
        .map((c: Json) => String(c.text ?? ""))
        .join("")
      break
    case "Reasoning":
      out.summary = it.summary_text ?? it.summary ?? []
      out.content = it.raw_content ?? it.content ?? []
      break
    case "CommandExecution": {
      const c = it.command
      out.command = Array.isArray(c)
        ? c.length === 3 && /sh$/.test(String(c[0])) && c[1] === "-lc"
          ? String(c[2])
          : c.map(String).join(" ")
        : String(c ?? "")
      out.aggregatedOutput = it.aggregated_output ?? null
      out.exitCode = it.exit_code ?? null
      break
    }
    case "FileChange":
    case "PatchApply": {
      out.type = "fileChange"
      const ch = it.changes ?? {}
      out.changes = Array.isArray(ch)
        ? ch
        : Object.entries(ch).map(([path, v]) => {
            const c = v as Json
            return {
              path,
              kind: { type: c?.type ?? "update", move_path: c?.move_path ?? null },
              diff: c?.unified_diff ?? c?.diff ?? c?.content ?? "",
            }
          })
      break
    }
    case "McpToolCall":
      out.arguments = it.arguments ?? it.invocation?.arguments ?? {}
      out.server = it.server ?? it.invocation?.server
      out.tool = it.tool ?? it.invocation?.tool
      break
  }
  return out
}

function userText(it: Json): string {
  return (it.content ?? [])
    .filter((c: Json) => c.type === "text" || c.type === "Text")
    .map((c: Json) => String(c.text ?? ""))
    .join("\n")
}

/** What a rollout says about the thread itself. */
export interface CodexRolloutMeta {
  threadId?: string
  cwd?: string
  /** The thread's first prompt. */
  title?: string
  /** The thread is a subagent's, which another thread started. */
  subagent?: boolean
}

/** Reads a Codex rollout into items through the app-server translator. */
export class CodexTranscript {
  readonly meta: CodexRolloutMeta = {}
  private readonly protocol: CodexProtocol
  private open: string | undefined

  constructor(private readonly sink: Sink) {
    this.protocol = new CodexProtocol(sink, () => {}, "", { onTurnEnd: () => {} })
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
    const p = m.payload ?? {}
    if (m.type === "session_meta") {
      this.meta.threadId ??= p.id ? String(p.id) : undefined
      this.meta.cwd ??= p.cwd ? String(p.cwd).replace(/^file:\/\//, "") : undefined
      // Codex names a subagent's thread by its source: an object rather than "cli" or "vscode".
      if (p.source && typeof p.source === "object") this.meta.subagent = true
      return
    }
    if (m.type !== "event_msg") return
    switch (p.type) {
      case "task_started":
        return this.start(p.turn_id)
      case "item_completed": {
        const it = p.item ?? {}
        if (it.type === "UserMessage") {
          const text = userText(it)
          this.meta.title ??= text.split("\n")[0]!.slice(0, 80)
          this.start(p.turn_id)
          this.sink.item(String(it.id ?? ""), {
            variant: "user",
            value: { text, attachments: [], context: [], state: "sent" },
          })
          return
        }
        this.protocol.item(threadItem(it), true)
        return
      }
      case "token_count":
        if (p.info)
          this.sink.usage(
            usageOf({
              total: camelUsage(p.info.total_token_usage),
              last: camelUsage(p.info.last_token_usage),
              modelContextWindow: p.info.model_context_window,
            }),
          )
        return
      case "task_complete":
        return this.end("completed")
      case "turn_aborted":
        return this.end("interrupted")
    }
  }

  private start(turnId: unknown) {
    if (this.open) return
    this.open = turnId ? String(turnId) : "turn"
    this.sink.turnStarted(turnId ? String(turnId) : undefined)
  }

  private end(status: "completed" | "interrupted") {
    if (!this.open) return
    this.open = undefined
    this.sink.turnEnded(status === "completed" ? { status, stop: "end" } : { status, stop: "cancelled" })
  }
}

function camelUsage(u: Json | undefined): Json {
  if (!u) return {}
  return {
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cachedInputTokens: u.cached_input_tokens,
    cacheWriteInputTokens: u.cache_write_input_tokens,
  }
}
