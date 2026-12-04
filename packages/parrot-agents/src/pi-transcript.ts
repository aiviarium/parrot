// Reads a Pi session file, `~/.pi/agent/sessions/--<path>--/<timestamp>_<session id>.jsonl`, one line at a
// time. The first line is the session's header, with its id and folder; `session_info` names it. Each
// `message` entry holds a user prompt, an assistant message (text, thinking and tool-call blocks, its usage
// and stop reason) or a tool result. A prompt starts a turn, keyed by its entry's id, and an assistant
// message that stops for anything but a tool call ends it. Items get the ids `PiProtocol` gives them live.
import { contentText, PiProtocol } from "./pi"
import type { Sink } from "./sink"

type Json = Record<string, any>

export interface PiSessionMeta {
  sessionId?: string
  cwd?: string
  /** The session's name, or its first prompt. */
  title?: string
}

export class PiTranscript {
  readonly meta: PiSessionMeta = {}
  private readonly protocol: PiProtocol
  private open = false
  private named = false

  constructor(private readonly sink: Sink) {
    this.protocol = new PiProtocol(sink, () => {}, { onTurnEnd: () => {} })
  }

  line(text: string) {
    const t = text.trim()
    if (!t) return
    let e: Json
    try {
      e = JSON.parse(t)
    } catch {
      return
    }
    switch (e.type) {
      case "session":
        this.meta.sessionId ??= e.id ? String(e.id) : undefined
        this.meta.cwd ??= e.cwd ? String(e.cwd) : undefined
        return
      case "session_info":
        if (e.name) {
          this.meta.title = String(e.name)
          this.named = true
        }
        return
      case "compaction":
        this.sink.item(String(e.id), {
          variant: "compaction",
          value: { auto: !e.fromHook, ...(e.summary ? { summary: String(e.summary) } : {}) },
        })
        return
      case "message":
        return this.message(String(e.id), e.message ?? {})
    }
  }

  private message(id: string, m: Json) {
    switch (m.role) {
      case "user": {
        const text = contentText(m.content)
        if (!text.trim()) return
        if (!this.named) this.meta.title ??= text.split("\n")[0]!.slice(0, 80)
        // A prompt while a turn is open steered it.
        if (!this.open) {
          this.sink.turnStarted(id)
          this.open = true
        }
        this.sink.item(id, { variant: "user", value: { text, attachments: [], context: [], state: "sent" } })
        return
      }
      case "assistant": {
        const key = m.timestamp ? String(m.timestamp) : id
        for (const [i, b] of ((m.content ?? []) as Json[]).entries()) {
          if (b.type === "text" && String(b.text ?? "").trim())
            this.sink.item(`pi-${key}-${i}`, { variant: "assistant", value: { text: String(b.text) } })
          else if (b.type === "thinking" && String(b.thinking ?? "").trim())
            this.sink.item(`pi-${key}-${i}`, {
              variant: "reasoning",
              value: { text: String(b.thinking), summary: false },
            })
          else if (b.type === "toolCall")
            this.protocol.toolCall(String(b.id), String(b.name), b.arguments ?? {}, "running")
        }
        if (m.stopReason && m.stopReason !== "toolUse" && this.open) {
          this.open = false
          this.sink.turnEnded(
            m.stopReason === "aborted"
              ? { status: "interrupted", stop: "cancelled" }
              : m.stopReason === "error"
                ? { status: "failed", stop: "error", error: String(m.errorMessage ?? "Pi failed the turn") }
                : { status: "completed", stop: String(m.stopReason) },
          )
        }
        return
      }
      case "toolResult":
        this.protocol.toolResult(String(m.toolCallId), { content: m.content }, !!m.isError)
        return
    }
  }
}
