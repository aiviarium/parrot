// The Pi provider against the fake Pi of @aiviarium/parrot-agents, which speaks RPC mode and keeps its
// session files where Pi does, in an agent folder of the test's own.
import { describe, expect, test } from "bun:test"
import { appendFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PiProvider } from "../src/providers/pi"
import { folder, idleAfter, runtimeWith, watch } from "./helpers"

const FAKE = join(import.meta.dir, "../../parrot-agents/fake/fake-pi.mjs")

function pi(env: Record<string, string> = {}, agentDir = folder()) {
  const provider = new PiProvider({ command: [process.execPath, FAKE], agentDir, env })
  return { provider, agentDir, ...runtimeWith([provider]) }
}

describe("the Pi provider", () => {
  test("lists its models and thinking levels, and is ready", async () => {
    const [p] = await pi().runtime.listProviders()
    expect(p).toMatchObject({ id: "pi", label: "Pi", status: "ready", version: "1.8.0" })
    expect(p!.models.map((m) => m.id)).toEqual(["fake/fake-1", "fake/fake-2"])
    expect(p!.efforts.map((e) => e.id)).toEqual(["low", "medium", "high"])
  })

  test("a Pi with no model it may use is signed out", async () => {
    expect((await pi({ FAKE_PI_NO_MODELS: "1" }).runtime.listProviders())[0]).toMatchObject({
      status: "signedOut",
    })
    const missing = runtimeWith([new PiProvider({ command: [join(folder(), "no-pi")], agentDir: folder() })])
    expect((await missing.runtime.listProviders())[0]).toMatchObject({ status: "missing" })
  })

  test("a turn streams, with a command and an edit, and the session gets Pi's id and file", async () => {
    const { runtime, cwd, agentDir } = pi()
    const s = await runtime.start(
      {
        provider: "pi",
        cwd,
        prompt: { text: "[[think:Hmm]] [[bash:echo hi]] [[edit:a.txt|old|new]] [[text:Done here]]" },
      },
      "",
    )
    expect(s.native?.path).toStartWith(join(agentDir, "sessions"))
    expect(s.native?.path).toEndWith(`_${s.native!.id}.jsonl`)
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.of("reasoning")[0]!.body.value).toMatchObject({ text: "Hmm" })
    expect(m.of("command")[0]!.body.value).toMatchObject({
      command: "echo hi",
      status: "completed",
      output: "hi\n",
    })
    expect(m.of("fileChange")[0]!.body.value).toMatchObject({
      changes: [{ path: "a.txt", op: "modify" }],
      status: "completed",
    })
    expect(m.texts()).toEqual(["Ran it.", "Done here"])
    expect(m.turnList()[0]).toMatchObject({ status: "completed", usage: { inputTokens: 50 } })
    expect(m.session).toMatchObject({ model: "fake/fake-1" })
  })

  test("an extension's dialogs are requests", async () => {
    const { runtime, cwd } = pi()
    const s = await runtime.start(
      { provider: "pi", cwd, prompt: { text: "[[confirm:Migrate?]] [[select:Pick one|A|B]]" } },
      "",
    )
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the confirm")
    const c = m.open()[0]!
    expect(c.body).toMatchObject({ variant: "approval", value: { title: "Migrate?" } })
    await runtime.answer({ session: s.id, request: c.id, choice: "allow" }, "")
    await m.until((x) => x.open().length === 1 && x.open()[0]!.id !== c.id, "the select")
    await runtime.answer(
      { session: s.id, request: m.open()[0]!.id, answers: [{ question: "q0", values: ["B"] }] },
      "",
    )
    await m.until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["Confirmed.", "You picked B."])
  })

  test("steering, interrupts, live settings and resuming", async () => {
    const { runtime, cwd } = pi()
    const s = await runtime.start({ provider: "pi", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    expect((await runtime.prompt({ session: s.id, prompt: { text: "this too" } })).delivered).toBe("steered")
    await m.until(idleAfter(1), "the steered turn")
    expect(m.texts()).toEqual(["Steered: this too"])

    await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    await m.until((x) => x.session?.state === "running", "the second turn")
    await runtime.interrupt(s.id)
    await m.until(idleAfter(2), "the interrupt")
    expect(m.turnList()[1]!.status).toBe("interrupted")

    await runtime.configure({ session: s.id, model: "fake/fake-2", effort: "high" })
    await runtime.stop(s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]] [[recall]]" } })
    await m.until(idleAfter(3), "the resumed turn")
    expect(m.texts().slice(1)).toEqual([
      "Settings: model=fake/fake-2 thinking=high",
      "Before this you said: [[hold]] / this too / [[hold]]",
    ])
  })

  test("a CLI that crashes fails its turn with what it said", async () => {
    const { runtime, cwd } = pi()
    const s = await runtime.start({ provider: "pi", cwd, prompt: { text: "[[crash]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "stopped", "the crash")
    expect(m.turnList()[0]).toMatchObject({ status: "failed", error: "fake-pi: crashing as asked" })
  })
})

describe("Pi's session files", () => {
  test("sessions run elsewhere are discovered, attached, followed and resumed", async () => {
    const agentDir = folder()
    const elsewhere = pi({}, agentDir)
    const run = await elsewhere.runtime.start(
      { provider: "pi", cwd: elsewhere.cwd, prompt: { text: "first [[text:One]]" } },
      "",
    )
    await watch(elsewhere.runtime, run.id).until(idleAfter(1), "the turn elsewhere")
    await elsewhere.runtime.stop(run.id)

    const here = pi({}, agentDir)
    const found = await here.runtime.discover({ under: elsewhere.cwd })
    expect(found).toMatchObject([
      { provider: "pi", native: { id: run.native!.id }, cwd: elsewhere.cwd, title: "first [[text:One]]" },
    ])
    const s = await here.runtime.attach({ provider: "pi", native: run.native!.id }, "")
    expect(s).toMatchObject({ origin: "external", following: true })
    const m = await watch(here.runtime, s.id).until((x) => x.synced, "the history")
    expect(m.list.map((i) => [i.body.variant, i.source])).toEqual([
      ["user", "transcript"],
      ["assistant", "transcript"],
    ])

    const line = (o: object) =>
      `${JSON.stringify({ id: crypto.randomUUID().slice(0, 8), parentId: null, timestamp: "2026-05-04T10:00:00Z", ...o })}\n`
    appendFileSync(
      run.native!.path!,
      line({ type: "message", message: { role: "user", content: "more", timestamp: 1 } }),
    )
    await m.until((x) => x.session?.state === "running", "the prompt from elsewhere")
    appendFileSync(
      run.native!.path!,
      line({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          stopReason: "stop",
          timestamp: 2,
        },
      }),
    )
    await m.until(idleAfter(2), "the turn from elsewhere")

    await here.runtime.prompt({ session: s.id, prompt: { text: "[[recall]]" } })
    await m.until((x) => x.texts().length === 3 && x.session?.state === "idle", "the resumed turn")
    expect(m.texts()).toEqual(["One", "Done.", "Before this you said: first [[text:One]] / more"])
  })
})

describe("a plan of a subscription", () => {
  const plan = (agentDir: string, name: string, type = "oauth") =>
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [name]: { type } }))

  test("a Pi signed in to a Claude or ChatGPT plan is an error that says so, and starts no session", async () => {
    for (const [name, words] of [
      ["anthropic", "a Claude plan"],
      ["openai-codex", "a ChatGPT plan"],
    ] as const) {
      const { runtime, cwd, agentDir } = pi()
      plan(agentDir, name)
      const [p] = await runtime.listProviders()
      expect(p).toMatchObject({ id: "pi", status: "error" })
      expect(p!.detail).toContain(`signed in to ${words}`)
      expect(p!.detail).toContain("Use an API key")
      expect(p!.credential).toBeUndefined()
      await expect(runtime.start({ provider: "pi", cwd, prompt: { text: "hi" } }, "")).rejects.toMatchObject({
        code: "failed_precondition",
      })
    }
  })

  test("a plan signed in to after the last probe is found when a session starts", async () => {
    const { runtime, cwd, agentDir } = pi()
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "ready" })
    plan(agentDir, "anthropic")
    // The listing is still the cached one; the start looks again.
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "ready" })
    await expect(runtime.start({ provider: "pi", cwd, prompt: { text: "hi" } }, "")).rejects.toMatchObject({
      code: "failed_precondition",
      message: expect.stringContaining("signed in to a Claude plan"),
    })
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "error" })
  })

  test("an API key for the same provider is not a plan", async () => {
    const { runtime, agentDir } = pi()
    plan(agentDir, "anthropic", "api_key")
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "ready", credential: "apiKey" })
  })

  test("signing out removes the plan, and the provider is no longer an error", async () => {
    const { runtime, agentDir } = pi({ FAKE_PI_NEEDS_AUTH: "1" })
    plan(agentDir, "openai-codex")
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "error" })
    expect(await runtime.signOut("pi")).toMatchObject({ status: "signedOut" })
  })
})
