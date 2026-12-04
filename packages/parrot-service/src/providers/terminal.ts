// An agent that has no protocol to speak, only a terminal screen, run in a Rookery host's terminal. The
// service starts the program as a terminal of the host and reads what it does from the terminal's
// accessibility tree: the host's profile for the program says when it is working, idle or blocked on a
// permission or a question, and names the actions that type a prompt and answer a dialog (see Rookery's
// "Terminal profiles"). Nothing here reads the screen itself, so a program with a profile works and one
// without is refused.
//
// The terminal carries the label `parrot.session=<session id>`, so a client that shows terminals finds the
// agent's. The conversation itself stays in the terminal: this provider reports the turns, the requests and
// the end of the program, not what the agent wrote.
import { basename } from "node:path"
import type { Answer } from "@aiviarium/parrot-api"
import type { HostCalls } from "../hostlink"
import type {
  Binding,
  PromptPayload,
  Provider,
  ProviderInfo,
  Settings,
  Sink,
  StartOptions,
} from "../provider"
import { messageOf } from "../session"

/** The label a terminal of a session carries. */
export const SESSION_LABEL = "parrot.session"

export interface TerminalAgent {
  /** The provider's id, such as claude-terminal. */
  id: string
  /** Its name for people. The id by default. */
  label?: string
  /** The program and its arguments, run on the host as its agent account. */
  command: string[]
}

/** A terminal agent named on the command line as `ID=COMMAND`, the command split at spaces. */
export function terminalAgent(spec: string): TerminalAgent {
  const i = spec.indexOf("=")
  const id = spec.slice(0, i).trim()
  const command = spec
    .slice(i + 1)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (i <= 0 || !/^[a-z0-9][a-z0-9-]*$/.test(id) || !command.length)
    throw new Error(`--terminal takes ID=COMMAND, such as claude-tui=claude, not ${JSON.stringify(spec)}`)
  return { id, command }
}

export interface TerminalOptions {
  /** How long the agent must stay idle before its turn counts as over. */
  settleMs?: number
  /** How long a terminal may take to draw a screen a profile recognises. */
  startMs?: number
}

const SETTLE_MS = 1_500
const START_MS = 60_000
const INFO_TTL_MS = 30_000
const SIZE = { cols: 120, rows: 40 }

export class TerminalProvider implements Provider {
  readonly id: string
  readonly settleMs: number
  readonly startMs: number
  private probed: { at: number; info: Promise<ProviderInfo> } | undefined

  constructor(
    readonly agent: TerminalAgent,
    readonly host: HostCalls,
    o: TerminalOptions = {},
  ) {
    this.id = agent.id
    this.settleMs = o.settleMs ?? SETTLE_MS
    this.startMs = o.startMs ?? START_MS
  }

  /** Forgets what the last probe found, so the next listing looks again. */
  refresh() {
    this.probed = undefined
  }

  async info(): Promise<ProviderInfo> {
    if (!this.probed || Date.now() - this.probed.at > INFO_TTL_MS)
      this.probed = { at: Date.now(), info: this.probe() }
    return this.probed.info
  }

  private async probe(): Promise<ProviderInfo> {
    const info: ProviderInfo = {
      id: this.id,
      label: this.agent.label ?? `${this.agent.command[0]} in a terminal`,
      status: "ready",
      features: ["interrupt"],
      models: [],
      efforts: [],
      modes: [],
      commands: [],
    }
    try {
      const status = await this.host.call("Terminals.status", null)
      if (!status.available)
        return {
          ...info,
          status: "error",
          detail: status.problem ?? "the host's terminals are not available",
        }
      const profiles = await this.host.call("Terminals.profiles", null)
      // A profile names the program's process, which is its file name, whichever way the command gives its path.
      const program = basename(this.agent.command[0]!)
      if (!profiles.some((p) => p.command === program && !p.error))
        return {
          ...info,
          status: "missing",
          detail: `the host has no terminal profile for ${program}`,
        }
      return info
    } catch (e) {
      return { ...info, status: "missing", detail: messageOf(e) }
    }
  }

  async start(opts: StartOptions, sink: Sink): Promise<Binding> {
    const b = new TerminalBinding(this, opts, sink)
    await b.spawn()
    return b
  }
}

/** How long a profile's action may take: its own limit, with a little over. */
const ACT_MS = 20_000

/** The state of a profile that reads an agent's prompt. */
const IDLE_STATE = "idle"

/** What the host says about the terminal's agent now. */
interface View {
  exited: boolean
  exitCode?: number
  /** working, idle or blocked; absent while no profile recognises the screen. */
  state?: string
  blockedOn?: string
}

/** One terminal for a session. */
export class TerminalBinding implements Binding {
  private terminal: string | undefined
  private view: View = { exited: false }
  private readonly stopped = new AbortController()
  private readonly waiters = new Set<() => void>()
  private ready = false
  private closing = false
  private turnOpen = false
  private interrupted = false
  private settle: ReturnType<typeof setTimeout> | undefined
  private open: { id: string; kind: "approval" | "question"; options: string[] } | undefined
  private requests = 0

  constructor(
    private readonly provider: TerminalProvider,
    private readonly opts: StartOptions,
    private readonly sink: Sink,
  ) {}

  private get host() {
    return this.provider.host
  }

  async spawn() {
    const s = await this.host.call("Terminals.run", {
      command: this.provider.agent.command,
      title: `Parrot ${this.opts.session}`,
      cwd: this.opts.cwd,
      env: {},
      labels: { [SESSION_LABEL]: this.opts.session },
      keep: false,
      size: SIZE,
    })
    this.terminal = s.id
    this.see(s)
    void this.watch()
    try {
      await this.until(
        (v) => v.exited || v.state !== undefined,
        this.provider.startMs,
        "a screen a profile recognises",
      )
      if (this.view.exited)
        throw new Error(`${this.provider.agent.command[0]} ended while it started${this.exitText()}`)
    } catch (e) {
      await this.close()
      throw new Error(
        `${messageOf(e)}: the host needs a terminal profile for ${this.provider.agent.command[0]}, which a plugin adds with terminalProfiles`,
      )
    }
    this.ready = true
    this.sink.item(`notice-${this.opts.session}`, {
      variant: "notice",
      value: {
        level: "info",
        text: "This agent runs in a terminal on the host. Its conversation is in the terminal.",
      },
    })
    if (this.view.state === "blocked")
      this.sink.item(`notice-wait-${this.opts.session}`, {
        variant: "notice",
        value: { level: "warning", text: "The agent waits for you in its terminal." },
      })
    this.changed()
  }

  async send(prompt: PromptPayload) {
    const text = [prompt.text, ...prompt.context.map((c) => c.text)].join("\n\n").trim()
    await this.until((v) => v.exited || v.state === "idle", this.provider.startMs, "the agent to be idle")
    if (this.view.exited) throw new Error(`the agent ended${this.exitText()}`)
    await this.promptShown()
    if (this.view.exited) throw new Error(`the agent ended${this.exitText()}`)
    this.interrupted = false
    this.turnOpen = true
    // A prompt can end the program, such as /exit: the action then never sees the screen it expects, so the
    // program's end is what the prompt did.
    const stop = new AbortController()
    const gone = this.until((v) => v.exited, ACT_MS, "the agent to end", stop.signal)
    gone.catch(() => {})
    const acting = this.act(text.includes("\n") ? "submit-paste" : "submit", { text })
    acting.catch(() => {})
    try {
      await Promise.race([acting, gone])
    } catch (e) {
      this.turnOpen = false
      throw e
    } finally {
      // The wait for the end must not outlive the action: its timer would hold the process for ACT_MS.
      stop.abort()
    }
    this.changed()
  }

  /**
   * Waits until the profile reads the agent's prompt. The host's report that an agent is idle comes from its
   * output having stopped, which is also true while the agent starts and the profile has not yet recognised a
   * screen, and a profile's actions type only into a screen they recognise. So the report is not enough
   * to submit on: a slow start, such as a loaded machine or a program that takes seconds to draw, would fail
   * the action.
   */
  private async promptShown() {
    const program = basename(this.provider.agent.command[0]!)
    const profile = (await this.host.call("Terminals.profiles", null)).find(
      (p) => p.command === program && !p.error,
    )
    // A profile that names no idle state is waited for by its own actions.
    if (!profile?.states.includes(IDLE_STATE)) return
    const ms = this.provider.startMs
    const r = await this.host.call(
      "Terminals.waitFor",
      { session: this.terminal!, state: IDLE_STATE, settled: false, timeoutMs: ms },
      { timeoutMs: ms + 15_000, signal: this.stopped.signal },
    )
    if (!r.met && !this.view.exited)
      throw new Error(
        `${program} did not show its prompt within ${Math.round(ms / 1000)} s: its profile reads the screen as ${r.state ?? "unrecognised"}${r.why ? ` (${r.why})` : ""}`,
      )
  }

  async steer(): Promise<void> {
    throw new Error("an agent in a terminal takes no prompt while a turn runs")
  }

  async interrupt() {
    this.interrupted = true
    await this.host.call("Terminals.interrupt", { session: this.terminal! })
  }

  async answer(request: string, answer: Answer) {
    if (this.open?.id !== request) throw new Error(`the agent has no open request ${request}`)
    if (this.open.kind === "approval") {
      await this.act(answer.choice === "allow" ? "approve" : "deny", {})
      return
    }
    const picked = answer.answers[0]?.values[0] ?? answer.text
    if (!picked) throw new Error("the answer names no option")
    await this.act("choose", { option: picked })
  }

  async configure(_: Settings) {}

  async close() {
    this.closing = true
    clearTimeout(this.settle)
    this.stopped.abort()
    if (this.terminal && !this.view.exited)
      await this.host.call("Sessions.close", this.terminal).catch(() => {})
  }

  private act(action: string, vars: Record<string, string>) {
    return this.host.call("Terminals.act", { session: this.terminal!, action, vars })
  }

  private exitText() {
    return this.view.exitCode ? ` with code ${this.view.exitCode}` : ""
  }

  /** The host's view of the terminal, as its sessions change. */
  private async watch() {
    try {
      for await (const ev of this.host.stream("Sessions.watch", null, this.stopped.signal)) {
        if (ev.removed === this.terminal) this.see({ state: "exited" })
        for (const s of ev.sessions) if (s.id === this.terminal) this.see(s)
      }
    } catch (e) {
      if (!this.closing) this.end(`the host stopped reporting the terminal: ${messageOf(e)}`)
    }
  }

  private see(s: { state: string; exitCode?: number; agent?: { state?: string; blockedOn?: string } }) {
    this.view = {
      exited: s.state === "exited",
      ...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
      ...(s.agent?.state ? { state: s.agent.state } : {}),
      ...(s.agent?.blockedOn ? { blockedOn: s.agent.blockedOn } : {}),
    }
    for (const w of [...this.waiters]) w()
    if (this.ready) this.changed()
  }

  /** Resolves once the view satisfies the condition, or rejects at the deadline. */
  private until(cond: (v: View) => boolean, ms: number, what: string, cancel?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!cond(this.view)) return
        done()
        resolve()
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`))
      }, ms)
      const done = () => {
        clearTimeout(timer)
        this.waiters.delete(check)
      }
      this.waiters.add(check)
      cancel?.addEventListener("abort", () => {
        done()
        resolve()
      })
      check()
    })
  }

  /** Turns, requests and the end of the program, from what the view says now. */
  private changed() {
    if (this.closing) return
    const v = this.view
    clearTimeout(this.settle)
    if (v.exited) {
      this.end(v.exitCode ? `the agent exited with code ${v.exitCode}` : undefined)
      return
    }
    if (v.state === "blocked") void this.raise()
    else this.withdraw()
    if (v.state && v.state !== "idle" && !this.turnOpen) {
      this.turnOpen = true
      this.sink.turnStarted()
    }
    if (v.state === "idle" && this.turnOpen)
      this.settle = setTimeout(() => this.finish(), this.provider.settleMs)
  }

  private finish() {
    if (!this.turnOpen) return
    this.turnOpen = false
    this.sink.turnEnded({ status: this.interrupted ? "interrupted" : "completed" })
    this.interrupted = false
  }

  private end(error?: string) {
    if (this.turnOpen) {
      this.turnOpen = false
      this.sink.turnEnded(error ? { status: "failed", error } : { status: "interrupted" })
    }
    this.closing = true
    this.stopped.abort()
    this.sink.exited(error)
  }

  /** Asks the person what the dialog on the terminal asks. */
  private async raise() {
    if (this.open) return
    const id = `req-${this.opts.session}-${++this.requests}`
    this.open = { id, kind: "approval", options: [] }
    try {
      const tree = await this.host.call("Terminals.tree", { session: this.terminal! })
      if (this.open?.id !== id) return
      const tagged = (tag: string) => tree.nodes.find((n) => n.tags.includes(tag))
      const choices = tree.nodes.filter((n) => n.parent && tagged("choices")?.id === n.parent)
      const labels = choices.map((n) => n.label || n.text.trim()).filter(Boolean)
      if (this.view.blockedOn === "question" && labels.length) {
        const dialog = tagged("question")
        this.open = { id, kind: "question", options: labels }
        this.sink.request(id, {
          variant: "question",
          value: {
            questions: [
              {
                id: "q1",
                text: (dialog?.text ?? "The agent asks a question.").trim(),
                options: labels.map((label) => ({ label })),
                multiple: false,
                free: false,
              },
            ],
          },
        })
        return
      }
      if (this.view.blockedOn === "auth" || this.view.blockedOn === "question") {
        this.open = { id, kind: "approval", options: [] }
        this.sink.item(`notice-${id}`, {
          variant: "notice",
          value: { level: "warning", text: "The agent waits for you in its terminal." },
        })
        this.open = undefined
        return
      }
      const dialog = tagged("approval")
      const text = (dialog?.text ?? "").trim()
      this.sink.request(id, {
        variant: "approval",
        value: {
          title: text.split("\n")[0] || "The agent asks to go ahead",
          ...(text.includes("\n") ? { detail: text } : {}),
          subject: { kind: "other", paths: [] },
          choices: [
            { id: "allow", label: "Allow", intent: "allow", scope: "once" },
            { id: "deny", label: "Deny", intent: "deny", scope: "once" },
          ],
        },
      })
    } catch (e) {
      if (this.open?.id === id) this.open = undefined
      this.sink.item(`notice-${id}`, {
        variant: "notice",
        value: { level: "warning", text: `The agent waits for you in its terminal (${messageOf(e)}).` },
      })
    }
  }

  private withdraw() {
    if (!this.open) return
    const { id } = this.open
    this.open = undefined
    this.sink.withdrawn(id)
  }
}
