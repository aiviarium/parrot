// A scripted agent with no CLI and no model, for tests and for trying a client. It reads directives in
// double brackets from each prompt, as the fake CLIs in @aiviarium/parrot-agents do, and acts them out
// step by step, yielding to the event loop between steps so streaming, steering and interrupts interleave
// as they would with a real CLI, without any timers:
//
//   [[text:Hello there]]       streams the text word by word
//   [[think:Let me see]]       reasoning
//   [[tool:search {"q":"x"}]]  a tool call that completes with "ok"
//   [[command:ls]]             a shell command with output
//   [[edit:src/a.ts]]          a file change with a diff
//   [[plan:one|two|three]]     a to-do list
//   [[approve:rm -rf build]]   asks to run a command and waits; says Approved. or Denied.
//   [[ask:Which one?|a|b]]     asks a question and waits; says what was answered
//   [[hold]]                   waits until the turn is steered or interrupted
//   [[usage:120,40]]           reports input and output tokens
//   [[fail:why]]               ends the turn with an error
//   [[exit:why]]               ends the CLI, as a crash would
//
// Without a directive it answers "You said: <prompt>". A session started with the option fail=<why> fails
// to start, as a CLI that is not there would. It can also read fake transcripts, JSON lines in a
// folder, one file per session, to discover, attach and follow sessions "started elsewhere":
//
//   {"type":"session","cwd":"/src/notes","title":"Notes"}   the first line
//   {"type":"user","id":"u1","text":"Hi"}                    a prompt; starts a turn
//   {"type":"assistant","id":"a1","text":"Hello"}
//   {"type":"tool","id":"t1","name":"search","input":{},"output":"ok"}
//   {"type":"end"}                                           ends the turn
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import type { Answer, Feature, ItemBody, NativeRef, ProviderStatus, Usage } from "@aiviarium/parrot-api"
import type {
  Binding,
  PromptPayload,
  Provider,
  ProviderInfo,
  Recorded,
  Settings,
  Sink,
  StartOptions,
} from "../provider"
import { askKey, type SignInFlow } from "../signin"
import { LineTail } from "../tail"

export interface FakeOptions {
  /** A folder of fake transcripts to discover, attach and follow. */
  transcripts?: string
  /** The status it reports. ready by default. */
  status?: ProviderStatus
  /** The features it reports. All of them by default. */
  features?: Feature[]
  /** Starts signed out: its status is signedOut until the scripted sign-in flow has run. */
  signedOut?: boolean
  /** Lists two ways to sign in, an account and an API key, and tells which one the sign-in used. */
  keySignIn?: boolean
  /** What its terms allow for unattended sessions on an account. apiKey by default. */
  automation?: "apiKey" | "accountWithConsent"
}

/** The scripted sign-in: a page to open with a code to enter there, then a code to paste back. */
export const FAKE_SIGN_IN = {
  url: "https://example.com/fake-agent/sign-in",
  code: "FAKE-1234",
  /** What the page shows and the person pastes back. Anything else fails the sign-in. */
  paste: "fake-code",
}

const ALL: Feature[] = [
  "steer",
  "interrupt",
  "resume",
  "attach",
  "follow",
  "images",
  "files",
  "liveModel",
  "liveEffort",
  "liveMode",
  "usage",
]

export class FakeProvider implements Provider {
  readonly id = "fake"
  /** Every binding it started, the last one last, so a test can reach the CLI it runs. */
  readonly bindings: FakeBinding[] = []

  private signedIn: boolean
  /** The key the last sign-in with the key method was given, for a test to see what reached the provider. */
  key: string | undefined

  /** Only a fake that starts signed out or lists sign-in methods signs in: the others stand for a CLI with no sign-in. */
  signIn?: (flow: SignInFlow, signal: AbortSignal, method?: string) => Promise<void>

  constructor(readonly options: FakeOptions = {}) {
    this.signedIn = !options.signedOut
    if (options.signedOut || options.keySignIn) {
      this.signIn = (flow, signal, method) => this.doSignIn(flow, signal, method)
    }
  }

  private async doSignIn(flow: SignInFlow, signal: AbortSignal, method?: string) {
    if (method === "key") {
      this.key = await askKey(flow, "Paste an API key for the fake agent.")
      signal.throwIfAborted()
      this.signedIn = true
      return
    }
    this.key = undefined
    flow.show({
      text: "Open the page and enter the code to sign in to the fake agent.",
      url: FAKE_SIGN_IN.url,
      code: FAKE_SIGN_IN.code,
    })
    const pasted = await flow.ask({
      text: "Paste the code the page shows.",
      url: FAKE_SIGN_IN.url,
    })
    signal.throwIfAborted()
    if (pasted !== FAKE_SIGN_IN.paste) throw new Error("the code is not the one the page shows")
    this.signedIn = true
  }

  async signOut() {
    this.signedIn = false
    this.key = undefined
  }

  async info(): Promise<ProviderInfo> {
    return {
      id: this.id,
      label: "Fake agent",
      status: this.signedIn ? (this.options.status ?? "ready") : "signedOut",
      ...(this.signedIn ? {} : { detail: "The fake agent is signed out: sign in through Providers.signIn" }),
      ...(this.options.keySignIn
        ? {
            signInMethods: [
              { id: "account", label: "Fake account" },
              { id: "key", label: "Fake API key" },
            ],
          }
        : {}),
      ...(this.signedIn && this.options.keySignIn ? { credential: this.key ? "apiKey" : "account" } : {}),
      ...(this.options.automation ? { automation: this.options.automation } : {}),
      version: "1.0.0",
      features: [...(this.options.features ?? ALL)],
      models: [
        { id: "fake-small", label: "Fake small", efforts: ["low", "high"] },
        { id: "fake-large", label: "Fake large", efforts: [] },
      ],
      efforts: [
        { id: "low", label: "Low", efforts: [] },
        { id: "medium", label: "Medium", efforts: [] },
        { id: "high", label: "High", efforts: [] },
      ],
      modes: [
        { id: "default", label: "Ask first", efforts: [] },
        { id: "plan", label: "Plan", efforts: [] },
        { id: "auto", label: "Auto", efforts: [] },
      ],
      defaultModel: "fake-small",
      defaultEffort: "medium",
      defaultMode: "default",
      commands: [{ name: "compact", description: "Summarise the conversation", kind: "command" }],
    }
  }

  async start(opts: StartOptions, sink: Sink): Promise<Binding> {
    if (opts.options.fail) throw new Error(opts.options.fail)
    const b = new FakeBinding(opts, sink)
    this.bindings.push(b)
    return b
  }

  async discover(q: { under?: string; limit?: number }): Promise<Recorded[]> {
    const dir = this.options.transcripts
    if (!dir) return []
    const names = (await readdir(dir).catch(() => [])).filter((n) => n.endsWith(".jsonl"))
    const out: Recorded[] = []
    for (const name of names) {
      const path = join(dir, name)
      const meta = parseLine((await readFile(path, "utf8")).split("\n")[0] ?? "")
      if (meta?.type !== "session") continue
      const cwd = String(meta.cwd ?? "")
      if (q.under && cwd !== q.under && !cwd.startsWith(`${q.under.replace(/\/$/, "")}/`)) continue
      out.push({
        native: { id: name.slice(0, -".jsonl".length), path },
        cwd,
        title: String(meta.title ?? ""),
        updatedAt: (await stat(path)).mtime,
      })
    }
    out.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    return q.limit ? out.slice(0, q.limit) : out
  }

  async open(native: NativeRef, sink: Sink, o: { follow: boolean; signal: AbortSignal }): Promise<Recorded> {
    const dir = this.options.transcripts
    if (!dir) throw new Error("the fake provider has no transcripts folder")
    const path = native.path ?? join(dir, `${native.id}.jsonl`)
    const reader = new TranscriptReader(path, sink)
    await reader.tail.read()
    if (!reader.meta) throw new Error(`${path} is not a fake transcript`)
    if (o.follow) reader.tail.follow(o.signal)
    return {
      native: { id: native.id, path },
      cwd: String(reader.meta.cwd ?? ""),
      title: String(reader.meta.title ?? ""),
      updatedAt: (await stat(path)).mtime,
    }
  }
}

/** Turns the lines of a fake transcript into what a sink takes. */
class TranscriptReader {
  meta: Record<string, unknown> | undefined
  readonly tail: LineTail

  constructor(
    path: string,
    private readonly sink: Sink,
  ) {
    this.tail = new LineTail(path, (line) => this.apply(parseLine(line)))
  }

  private apply(m: Record<string, any> | undefined) {
    if (!m) return
    const id = String(m.id ?? "")
    switch (m.type) {
      case "session":
        this.meta = m
        return
      case "user":
        this.sink.turnStarted(id)
        this.sink.item(id, {
          variant: "user",
          value: { text: String(m.text ?? ""), attachments: [], context: [], state: "sent" },
        })
        return
      case "assistant":
        this.sink.item(id, { variant: "assistant", value: { text: String(m.text ?? "") } })
        return
      case "tool":
        this.sink.item(id, {
          variant: "tool",
          value: {
            name: String(m.name ?? ""),
            input: JSON.stringify(m.input ?? {}),
            output: String(m.output ?? ""),
            status: "completed",
          },
        })
        return
      case "end":
        this.sink.turnEnded({ status: "completed", stop: "end" })
        return
    }
  }
}

function parseLine(line: string): Record<string, any> | undefined {
  if (!line.trim()) return
  try {
    return JSON.parse(line)
  } catch {
    return
  }
}

interface Step {
  kind: string
  arg: string
}

/** The directives of a prompt, in order. */
export function parseScript(text: string): Step[] {
  const steps: Step[] = []
  for (const m of text.matchAll(/\[\[(\w+)(?::([\s\S]*?))?\]\]/g))
    steps.push({ kind: m[1]!, arg: m[2] ?? "" })
  return steps
}

/** Resolves on the next turn of the event loop. */
const tick = () => new Promise<void>((r) => setImmediate(r))

class Interrupted extends Error {}

/** One run of the fake CLI. */
export class FakeBinding implements Binding {
  readonly native: string
  private counter = 0
  private turn: { abort: AbortController; steered: PromptPayload[]; wake?: () => void } | undefined
  private readonly asked = new Map<string, (a: Answer) => void>()
  private closed = false
  /** Every prompt it got, in order, and how: send or steer. */
  readonly received: { how: "send" | "steer"; prompt: PromptPayload }[] = []
  settings: Settings

  constructor(
    readonly opts: StartOptions,
    private readonly sink: Sink,
  ) {
    this.native = opts.resume?.id ?? crypto.randomUUID()
    this.settings = { model: opts.model, effort: opts.effort, mode: opts.mode }
    sink.native({ id: this.native })
  }

  async send(prompt: PromptPayload) {
    if (this.closed) throw new Error("the fake CLI has ended")
    if (this.turn) throw new Error("a turn is running")
    this.received.push({ how: "send", prompt })
    const turn = { abort: new AbortController(), steered: [] as PromptPayload[] }
    this.turn = turn
    void this.act(prompt.text, turn)
  }

  async steer(prompt: PromptPayload) {
    if (!this.turn) throw new Error("no turn is running")
    this.received.push({ how: "steer", prompt })
    this.turn.steered.push(prompt)
    this.turn.wake?.()
  }

  async interrupt() {
    this.turn?.abort.abort()
    this.turn?.wake?.()
  }

  async answer(request: string, answer: Answer) {
    const resolve = this.asked.get(request)
    if (!resolve) throw new Error(`no request ${request} is open`)
    this.asked.delete(request)
    resolve(answer)
  }

  async configure(settings: Settings) {
    this.settings = { ...this.settings, ...settings }
    this.sink.settings(settings)
  }

  async close() {
    if (this.closed) return
    this.closed = true
    this.turn?.abort.abort()
    this.turn?.wake?.()
    this.sink.exited()
  }

  /** Ids unique to this run, as a CLI's are across its runs of one session. */
  private readonly prefix = crypto.randomUUID().slice(0, 8)

  private id(kind: string) {
    return `${this.prefix}-${kind}${++this.counter}`
  }

  private async act(text: string, turn: NonNullable<FakeBinding["turn"]>) {
    const sink = this.sink
    let usage: Usage | undefined
    const check = () => {
      if (turn.abort.signal.aborted) throw new Interrupted()
    }
    try {
      const steps = parseScript(text)
      if (!steps.length) steps.push({ kind: "text", arg: `You said: ${text}` })
      for (const step of steps) {
        await tick()
        check()
        switch (step.kind) {
          case "text":
            await this.stream("assistant", step.arg, check)
            break
          case "think":
            await this.stream("reasoning", step.arg, check)
            break
          case "tool": {
            const [name, ...rest] = step.arg.split(" ")
            const id = this.id("tool")
            sink.item(id, {
              variant: "tool",
              value: { name: name!, title: name!, input: rest.join(" ") || "{}", status: "running" },
            })
            await tick()
            check()
            sink.patch(id, { status: "completed", output: "ok" })
            break
          }
          case "command": {
            const id = this.id("cmd")
            sink.item(
              id,
              { variant: "command", value: { command: step.arg, cwd: this.opts.cwd, status: "running" } },
              {
                streaming: true,
              },
            )
            for (const line of [`$ ${step.arg}\n`, "done\n"]) {
              await tick()
              check()
              sink.delta(id, "output", line)
            }
            sink.patch(id, { status: "completed", exitCode: 0 }, { streaming: false })
            break
          }
          case "edit":
            sink.item(this.id("edit"), {
              variant: "fileChange",
              value: {
                changes: [
                  {
                    path: step.arg,
                    op: "modify",
                    diff: `--- a/${step.arg}\n+++ b/${step.arg}\n@@ -1 +1 @@\n-old\n+new\n`,
                  },
                ],
                status: "completed",
              },
            })
            break
          case "plan":
            sink.item(this.id("plan"), {
              variant: "plan",
              value: {
                steps: step.arg
                  .split("|")
                  .map((s, i) => ({ text: s, status: i === 0 ? "inProgress" : "pending" })),
                status: "draft",
              },
            })
            break
          case "approve": {
            const tool = this.id("tool")
            sink.item(tool, {
              variant: "command",
              value: { command: step.arg, cwd: this.opts.cwd, status: "pending" },
            })
            const a = await this.ask(
              this.id("req"),
              {
                variant: "approval",
                value: {
                  title: "Run a command",
                  subject: { kind: "command", command: step.arg, paths: [] },
                  choices: [
                    { id: "allow", label: "Allow", intent: "allow", scope: "once" },
                    {
                      id: "allowSession",
                      label: "Allow for this session",
                      intent: "allow",
                      scope: "session",
                    },
                    { id: "deny", label: "Deny", intent: "deny", scope: "once" },
                  ],
                },
              },
              tool,
              turn,
            )
            const allowed = a.choice === "allow" || a.choice === "allowSession"
            sink.patch(
              tool,
              allowed ? { status: "completed", exitCode: 0, output: "done\n" } : { status: "declined" },
            )
            await this.stream(
              "assistant",
              allowed ? "Approved." : `Denied.${a.text ? ` ${a.text}` : ""}`,
              check,
            )
            break
          }
          case "ask": {
            const [q, ...options] = step.arg.split("|")
            const a = await this.ask(
              this.id("req"),
              {
                variant: "question",
                value: {
                  questions: [
                    {
                      id: "q1",
                      text: q!,
                      options: options.map((label) => ({ label })),
                      multiple: false,
                      free: true,
                    },
                  ],
                },
              },
              undefined,
              turn,
            )
            const said = a.answers.flatMap((x) => x.values).join(", ") || a.text || ""
            await this.stream("assistant", `You answered: ${said}`, check)
            break
          }
          case "hold":
            await this.until(turn, () => turn.steered.length > 0)
            break
          case "usage": {
            const [input, output] = step.arg.split(",").map((n) => Number(n.trim()) || 0)
            usage = { inputTokens: input!, outputTokens: output!, cacheReadTokens: 0, cacheWriteTokens: 0 }
            sink.usage(usage)
            break
          }
          case "fail":
            this.turn = undefined
            sink.turnEnded({ status: "failed", stop: "error", error: step.arg || "the fake turn failed" })
            return
          case "exit":
            this.turn = undefined
            this.closed = true
            sink.exited(step.arg || "the fake CLI crashed")
            return
        }
        // Prompts that steered the turn are answered as they arrive.
        while (turn.steered.length) {
          const p = turn.steered.shift()!
          await this.stream("assistant", `Steered: ${p.text}`, check)
        }
      }
      this.turn = undefined
      sink.turnEnded({ status: "completed", stop: "end", ...(usage ? { usage } : {}) })
    } catch (e) {
      this.turn = undefined
      for (const id of this.asked.keys()) sink.withdrawn(id)
      this.asked.clear()
      if (this.closed) return
      if (e instanceof Interrupted) sink.turnEnded({ status: "interrupted", stop: "cancelled" })
      else sink.turnEnded({ status: "failed", error: e instanceof Error ? e.message : String(e) })
    }
  }

  /** Streams text into a new item, word by word. */
  private async stream(kind: "assistant" | "reasoning", text: string, check: () => void) {
    const id = this.id(kind === "assistant" ? "msg" : "think")
    const body: ItemBody =
      kind === "assistant"
        ? { variant: "assistant", value: { text: "" } }
        : { variant: "reasoning", value: { text: "", summary: false } }
    this.sink.item(id, body, { streaming: true })
    for (const word of text.split(/(?<= )/)) {
      await tick()
      check()
      this.sink.delta(id, "text", word)
    }
    this.sink.patch(id, {}, { streaming: false })
  }

  private async ask(
    id: string,
    body: Parameters<Sink["request"]>[1],
    item: string | undefined,
    turn: NonNullable<FakeBinding["turn"]>,
  ): Promise<Answer> {
    let answer: Answer | undefined
    this.asked.set(id, (a) => {
      answer = a
      turn.wake?.()
    })
    this.sink.request(id, body, item ? { item } : {})
    await this.until(turn, () => answer !== undefined)
    return answer!
  }

  /** Waits until the condition holds, or the turn is interrupted. */
  private async until(turn: NonNullable<FakeBinding["turn"]>, ready: () => boolean) {
    while (!ready()) {
      if (turn.abort.signal.aborted) throw new Interrupted()
      await new Promise<void>((r) => {
        turn.wake = r
      })
      turn.wake = undefined
    }
    if (turn.abort.signal.aborted) throw new Interrupted()
  }
}
