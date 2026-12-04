// An agent that has only a terminal screen, against a scripted Rookery host: terminals the test moves from
// state to state, as a host's profile would report them.
import { describe, expect, test } from "bun:test"
import type { host } from "@rookery/api"
import type { HostCalls, HostMethod, HostMethods } from "../src/hostlink"
import { SESSION_LABEL, TerminalProvider, terminalAgent } from "../src/providers/terminal"
import { idleAfter, runtimeWith, watch, within } from "./helpers"

type Event = host.SessionEvent

/** A host with a terminal profile for `tool`, whose terminals the test drives. */
class ScriptedHost implements HostCalls {
  readonly calls: { method: string; input: unknown }[] = []
  readonly sessions = new Map<string, host.Session>()
  profiles: {
    id: string
    command: string
    source: string
    states: string[]
    actions: never[]
    error?: string
  }[] = [{ id: "tool", command: "tool", source: "builtin", states: [], actions: [] }]
  /** The state a new terminal starts in; none: no profile recognises its screen. */
  startState: string | undefined = "idle"
  tree: Partial<host.TerminalTree> = { nodes: [] }
  /** What the host says to a wait for the profile's state; a test replaces it to hold or fail the wait. */
  waitFor: (input: host.TerminalWaitFor) => Promise<host.TerminalCondition> = async () => ({
    met: true,
    state: "idle",
    states: ["idle"],
    offset: 0,
  })
  private readonly listeners = new Set<(e: Event) => void>()
  private count = 0

  async call<M extends HostMethod>(
    method: M,
    input: HostMethods[M]["input"],
  ): Promise<HostMethods[M]["output"]> {
    this.calls.push({ method, input })
    const out = (v: unknown) => v as HostMethods[M]["output"]
    switch (method) {
      case "Terminals.status":
        return out({ available: true, managed: true, path: "", missing: [] })
      case "Terminals.profiles":
        return out(this.profiles)
      case "Terminals.run": {
        const run = input as host.TerminalRun
        const id = `term-${++this.count}`
        const s = {
          id,
          kind: "terminal",
          title: run.title,
          command: run.command,
          cwd: run.cwd,
          labels: run.labels,
          state: "running",
          ...(this.startState ? { agent: { state: this.startState } } : {}),
        } as unknown as host.Session
        this.sessions.set(id, s)
        return out(s)
      }
      case "Terminals.tree":
        return out(this.tree)
      case "Terminals.waitFor":
        return out(await this.waitFor(input as host.TerminalWaitFor))
      case "Terminals.act":
      case "Terminals.interrupt":
        return out({})
      case "Sessions.close":
        this.exit(input as string, 0)
        return out(null)
      default:
        throw new Error(`the scripted host has no ${method}`)
    }
  }

  async *stream<M extends HostMethod>(
    _method: M,
    _input: HostMethods[M]["input"],
    signal: AbortSignal,
  ): AsyncIterable<HostMethods[M]["output"]> {
    const queue: Event[] = [{ kind: "snapshot", sessions: [...this.sessions.values()] }]
    let wake: (() => void) | undefined
    const push = (e: Event) => {
      queue.push(e)
      wake?.()
    }
    this.listeners.add(push)
    const stop = () => wake?.()
    signal.addEventListener("abort", stop)
    try {
      while (!signal.aborted) {
        const e = queue.shift()
        if (e) yield e as HostMethods[M]["output"]
        else await new Promise<void>((r) => (wake = r))
      }
    } finally {
      this.listeners.delete(push)
    }
  }

  private emit(s: host.Session) {
    for (const l of this.listeners) l({ kind: "changed", sessions: [s] })
  }

  /** What the terminal's agent does now, as the host's profile reports it. */
  agent(id: string, state: string, blockedOn?: string) {
    const s = {
      ...this.sessions.get(id)!,
      agent: { state, ...(blockedOn ? { blockedOn } : {}) },
    } as host.Session
    this.sessions.set(id, s)
    this.emit(s)
  }

  exit(id: string, exitCode: number) {
    const s = { ...this.sessions.get(id)!, state: "exited", exitCode } as host.Session
    this.sessions.set(id, s)
    this.emit(s)
  }

  acts() {
    return this.calls.filter((c) => c.method === "Terminals.act").map((c) => c.input as host.TerminalAct)
  }
}

function terminal(h = new ScriptedHost(), o: { startMs?: number } = {}) {
  const provider = new TerminalProvider(terminalAgent("tool-tui=tool --flag"), h, { settleMs: 5, ...o })
  return { h, provider, ...runtimeWith([provider]) }
}

/** The calls until `pred` holds, so a test reads what the provider did without a sleep. */
const until = (what: string, pred: () => boolean) =>
  within(
    (async () => {
      while (!pred()) await new Promise((r) => setImmediate(r))
    })(),
    what,
  )

describe("an agent in a terminal", () => {
  test("is named on the command line as ID=COMMAND", () => {
    expect(terminalAgent("claude-tui=claude --verbose")).toEqual({
      id: "claude-tui",
      command: ["claude", "--verbose"],
    })
    expect(() => terminalAgent("claude")).toThrow("ID=COMMAND")
    expect(() => terminalAgent("Bad Id=x")).toThrow("ID=COMMAND")
  })

  test("is ready when the host has a profile for its program, missing when it has none", async () => {
    const { runtime } = terminal()
    expect((await runtime.listProviders())[0]).toMatchObject({
      id: "tool-tui",
      status: "ready",
      features: ["interrupt"],
    })
    const h = new ScriptedHost()
    h.profiles = []
    const gone = terminal(h)
    expect((await gone.runtime.listProviders())[0]).toMatchObject({ status: "missing" })
    expect((await gone.runtime.listProviders())[0]!.detail).toContain("no terminal profile for tool")
  })

  test("is ready for a program the command gives by its path, whose profile names its file", async () => {
    const provider = new TerminalProvider(terminalAgent("tool-tui=/opt/tool/tool"), new ScriptedHost(), {})
    const { runtime } = runtimeWith([provider])
    expect((await runtime.listProviders())[0]).toMatchObject({ id: "tool-tui", status: "ready" })
  })

  test("starts the program in a terminal labelled with the session, and types a prompt into it", async () => {
    const { runtime, cwd, h } = terminal()
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const run = h.calls.find((c) => c.method === "Terminals.run")!.input as host.TerminalRun
    expect(run).toMatchObject({ command: ["tool", "--flag"], cwd, labels: { [SESSION_LABEL]: s.id } })
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced && x.of("notice").length === 1, "the notice")
    expect(m.of("notice")[0]!.body.value).toMatchObject({ text: expect.stringContaining("terminal") })

    await runtime.prompt({ session: s.id, prompt: { text: "Fix the tests" } })
    await until("the prompt", () => h.acts().length === 1)
    expect(h.acts()[0]).toMatchObject({
      session: "term-1",
      action: "submit",
      vars: { text: "Fix the tests" },
    })
    h.agent("term-1", "working")
    h.agent("term-1", "idle")
    await m.until(idleAfter(1), "the turn")
    expect(m.turnList()[0]).toMatchObject({ status: "completed" })
  })

  test("pastes a prompt of several lines", async () => {
    const { runtime, cwd, h } = terminal()
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    await runtime.prompt({ session: s.id, prompt: { text: "One\nTwo" } })
    await until("the prompt", () => h.acts().length === 1)
    expect(h.acts()[0]).toMatchObject({ action: "submit-paste", vars: { text: "One\nTwo" } })
  })

  test("a turn the person starts in the terminal is a turn too", async () => {
    const { runtime, cwd, h } = terminal()
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced, "the watch")
    h.agent("term-1", "working")
    await m.until((x) => x.turnList()[0]?.status === "running", "the turn to start")
    h.agent("term-1", "idle")
    await m.until(idleAfter(1), "the turn to end")
  })

  test("asks a permission the terminal waits on, and answers it with the profile's action", async () => {
    const { runtime, cwd, h } = terminal()
    h.tree = {
      nodes: [
        { id: "d", role: "dialog", text: "Run rm -rf build?\n 1. Yes\n 2. No", tags: ["approval"] },
        { id: "c", parent: "d", role: "menu", text: "", tags: ["choices"] },
      ] as host.TerminalNode[],
    }
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "Clean up" } })
    await until("the prompt", () => h.acts().length === 1)
    h.agent("term-1", "working")
    h.agent("term-1", "blocked", "permission")
    await m.until((x) => x.open().length === 1, "the request")
    const r = m.open()[0]!
    expect(r.body).toMatchObject({
      variant: "approval",
      value: { title: "Run rm -rf build?", choices: [{ id: "allow" }, { id: "deny" }] },
    })
    await runtime.answer({ session: s.id, request: r.id, choice: "allow" }, "")
    expect(h.acts().map((a) => a.action)).toEqual(["submit", "approve"])
    h.agent("term-1", "working")
    h.agent("term-1", "idle")
    await m.until(idleAfter(1), "the turn")
    expect(m.open()).toEqual([])
  })

  test("a request answered in the terminal itself is withdrawn", async () => {
    const { runtime, cwd, h } = terminal()
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const m = watch(runtime, s.id)
    h.agent("term-1", "working")
    h.agent("term-1", "blocked", "permission")
    await m.until((x) => x.requests.size === 1, "the request")
    h.agent("term-1", "working")
    await m.until((x) => [...x.requests.values()].every((r) => r.status !== "open"), "the withdrawal")
  })

  test("a question lists the dialog's options and answers with the chosen one", async () => {
    const { runtime, cwd, h } = terminal()
    h.tree = {
      nodes: [
        { id: "q", role: "dialog", text: "Which one?", tags: ["question"] },
        { id: "c", parent: "q", role: "menu", text: "", tags: ["choices"] },
        { id: "c1", parent: "c", role: "menuitem", label: "Red", text: "1. Red", tags: [] },
        { id: "c2", parent: "c", role: "menuitem", label: "Blue", text: "2. Blue", tags: [] },
      ] as host.TerminalNode[],
    }
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const m = watch(runtime, s.id)
    h.agent("term-1", "working")
    h.agent("term-1", "blocked", "question")
    await m.until((x) => x.open().length === 1, "the request")
    const r = m.open()[0]!
    expect(r.body).toMatchObject({
      variant: "question",
      value: { questions: [{ text: "Which one?", options: [{ label: "Red" }, { label: "Blue" }] }] },
    })
    await runtime.answer(
      { session: s.id, request: r.id, answers: [{ question: "q1", values: ["Blue"] }] },
      "",
    )
    expect(h.acts()).toEqual([{ session: "term-1", action: "choose", vars: { option: "Blue" } }])
  })

  test("an interrupt presses the stop key and the turn ends interrupted", async () => {
    const { runtime, cwd, h } = terminal()
    const s = await runtime.start({ provider: "tool-tui", cwd, prompt: { text: "Long job" } }, "")
    const m = watch(runtime, s.id)
    await until("the prompt", () => h.acts().length === 1)
    h.agent("term-1", "working")
    await runtime.interrupt(s.id)
    expect(h.calls.some((c) => c.method === "Terminals.interrupt")).toBe(true)
    h.agent("term-1", "idle")
    await m.until(idleAfter(1), "the turn")
    expect(m.turnList()[0]).toMatchObject({ status: "interrupted" })
  })

  test("the program ending ends the session, with its exit code", async () => {
    const { runtime, cwd, h } = terminal()
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced, "the watch")
    h.exit("term-1", 3)
    await m.until((x) => x.session?.state === "stopped", "the end")
    expect(m.session?.error ?? "").toContain("code 3")
  })

  test("a prompt waits for the profile to read the prompt, not only for the host to call the agent idle", async () => {
    const h = new ScriptedHost()
    // The host calls an agent idle once its output stops, also while a profile has yet to recognise its screen.
    h.profiles[0]!.states = ["starting", "idle", "working"]
    let seen!: () => void
    const profileIdle = new Promise<void>((r) => {
      seen = r
    })
    h.waitFor = async () => {
      await profileIdle
      return { met: true, state: "idle", states: ["idle"], offset: 1 }
    }
    const { runtime, cwd } = terminal(h)
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const sent = runtime.prompt({ session: s.id, prompt: { text: "Fix the tests" } })
    await until("the wait", () => h.calls.some((c) => c.method === "Terminals.waitFor"))
    expect(h.calls.find((c) => c.method === "Terminals.waitFor")!.input).toMatchObject({
      session: "term-1",
      state: "idle",
    })
    expect(h.acts()).toEqual([])
    seen()
    await sent
    await until("the prompt", () => h.acts().length === 1)
    expect(h.acts()[0]).toMatchObject({ action: "submit", vars: { text: "Fix the tests" } })
  })

  test("a prompt fails saying what the profile reads when the prompt never shows", async () => {
    const h = new ScriptedHost()
    h.profiles[0]!.states = ["starting", "idle"]
    h.waitFor = async () => ({
      met: false,
      why: "the state is not idle",
      state: "starting",
      states: ["starting"],
      offset: 0,
    })
    const { runtime, cwd } = terminal(h, { startMs: 50 })
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    await expect(runtime.prompt({ session: s.id, prompt: { text: "Hello" } })).rejects.toThrow(
      "tool did not show its prompt within 0 s: its profile reads the screen as starting (the state is not idle)",
    )
    expect(h.acts()).toEqual([])
  })

  test("a prompt that ends the program ends the session with its code, without waiting for the action", async () => {
    const h = new ScriptedHost()
    const call = h.call.bind(h)
    // The profile's action waits for a screen the program never draws again.
    let acting = false
    h.call = ((method, input) => {
      if (method !== "Terminals.act") return call(method, input)
      acting = true
      return new Promise(() => {})
    }) as typeof h.call
    const { runtime, cwd } = terminal(h)
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced, "the watch")
    const sent = runtime.prompt({ session: s.id, prompt: { text: "/exit" } })
    await until("the action", () => acting)
    h.exit("term-1", 3)
    await sent
    await m.until((x) => x.session?.state === "stopped", "the end")
    expect(m.session?.error ?? "").toContain("code 3")
  })

  test("a program no profile recognises fails to start, and its terminal is closed", async () => {
    const h = new ScriptedHost()
    h.startState = undefined
    const { runtime, cwd } = terminal(h, { startMs: 20 })
    await expect(runtime.start({ provider: "tool-tui", cwd }, "")).rejects.toThrow(
      "terminal profile for tool",
    )
    expect(h.calls.some((c) => c.method === "Sessions.close")).toBe(true)
  })

  test("stopping the session closes the terminal", async () => {
    const { runtime, cwd, h } = terminal()
    const s = await runtime.start({ provider: "tool-tui", cwd }, "")
    await runtime.stop(s.id)
    expect(h.calls.filter((c) => c.method === "Sessions.close")).toEqual([
      { method: "Sessions.close", input: "term-1" },
    ])
  })
})
