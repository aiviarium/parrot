// Reads Claude Code's session transcript, `~/.claude/projects/<folder>/<session id>.jsonl` (under
// `$CLAUDE_CONFIG_DIR` when that is set), one line at a time. Each line is one message: `assistant` lines
// carry one content block each (text, thinking, tool_use) and `user` lines the prompt (a string or text
// blocks) or tool results. `ClaudeProtocol` reads them as it reads stream-json, so items have the same ids
// on both paths. A prompt starts a turn, keyed by the line's uuid. The turn ends with an assistant line
// whose `stop_reason` is `end_turn` (or `stop_sequence`), or the `system` line the CLI writes after one.
import { ClaudeProtocol } from "./claude"
import type { Sink } from "./sink"

/** What a transcript's lines say about the session itself. */
export interface ClaudeTranscriptMeta {
  sessionId?: string
  cwd?: string
  /** The session's title: its summary, or its first prompt. */
  title?: string
}

/** Reads Claude Code's JSONL transcript into items through the stream-json translator. */
export class ClaudeTranscript {
  readonly meta: ClaudeTranscriptMeta = {}
  private readonly protocol: ClaudeProtocol
  private open = false

  constructor(private readonly sink: Sink) {
    this.protocol = new ClaudeProtocol(sink, () => {}, { onTurnEnd: () => {} })
  }

  line(text: string) {
    const m = parse(text)
    if (!m) return
    if (m.sessionId && !this.meta.sessionId) this.meta.sessionId = String(m.sessionId)
    if (m.cwd && !this.meta.cwd) this.meta.cwd = String(m.cwd)
    if (m.type === "summary" && m.summary) this.meta.title = String(m.summary)
    if (m.type === "custom-title" && m.customTitle) this.meta.title = String(m.customTitle)
    if (m.isSidechain || m.isMeta) return
    if (m.type === "assistant") {
      this.protocol.message(m)
      const stop = m.message?.stop_reason
      if (stop === "end_turn" || stop === "stop_sequence") this.end()
      return
    }
    if (m.type === "user") {
      const prompt = promptOf(m)
      if (prompt === undefined) {
        this.protocol.message(m)
        return
      }
      if (interrupted(m)) this.end("interrupted")
      if (!prompt) return
      this.meta.title ??= prompt.split("\n")[0]!.slice(0, 80)
      const id = String(m.uuid ?? "")
      // A prompt while a turn is open is a steer the CLI took in that turn.
      if (!this.open) {
        this.sink.turnStarted(id || undefined)
        this.open = true
      }
      this.sink.item(id, {
        variant: "user",
        value: { text: prompt, attachments: [], context: [], state: "sent" },
      })
      return
    }
    if (m.type === "system" && (m.subtype === "turn_duration" || m.subtype === "stop_hook_summary"))
      this.end()
    else if (m.type === "system") this.protocol.message(m)
    return
  }

  private end(status: "completed" | "interrupted" = "completed") {
    if (!this.open) return
    this.open = false
    this.sink.turnEnded(status === "completed" ? { status, stop: "end" } : { status, stop: "cancelled" })
  }
}

function parse(text: string): Record<string, any> | undefined {
  const t = text.trim()
  if (!t) return
  try {
    return JSON.parse(t)
  } catch {
    return
  }
}

/** The line the CLI writes when a person interrupts a turn. */
function interrupted(m: Record<string, any>): boolean {
  const c = m.message?.content
  const text =
    typeof c === "string"
      ? c
      : Array.isArray(c)
        ? String(c.find((b: any) => b?.type === "text")?.text ?? "")
        : ""
  return text.startsWith("[Request interrupted")
}

/** A user line's prompt: its text, "" for one that is the CLI's own, undefined for tool results. */
export function promptOf(m: Record<string, any>): string | undefined {
  const c = m.message?.content
  let text: string
  if (typeof c === "string") text = c
  else if (Array.isArray(c)) {
    if (c.some((b: any) => b?.type === "tool_result")) return undefined
    text = c
      .filter((b: any) => b?.type === "text")
      .map((b: any) => String(b.text ?? ""))
      .join("\n")
  } else return ""
  // Interruptions, slash command echoes and hook output are the CLI's, not the person's.
  if (!text.trim() || text.startsWith("[Request interrupted") || /^\s*</.test(text)) return ""
  return text
}
