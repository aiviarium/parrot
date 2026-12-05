// The opencode provider against the fake opencode server of @aiviarium/parrot-agents, which serves the v2
// routes and event stream and keeps sessions in a folder of the test's own.
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { OpencodeProvider } from "../src/providers/opencode"
import { folder, idleAfter, runtimeWith, watch } from "./helpers"

const FAKE = join(import.meta.dir, "../../parrot-agents/fake/fake-opencode.mjs")

function opencode(home = folder(), env: Record<string, string> = { FAKE_OPENCODE_ENV_KEY: "1" }) {
  const provider = new OpencodeProvider({
    command: [process.execPath, FAKE],
    env: { FAKE_OPENCODE_HOME: home, ...env },
  })
  return { provider, home, ...runtimeWith([provider]) }
}

describe("the opencode provider", () => {
  test("lists its models and commands, and is ready", async () => {
    const [p] = await opencode().runtime.listProviders()
    expect(p).toMatchObject({ id: "opencode", label: "opencode", status: "ready", version: "2.4.4" })
    expect(p!.models.map((m) => m.id)).toEqual(["fake/fake-1", "fake/fake-2"])
    expect(p!.commands.map((c) => c.name)).toEqual(["review"])
    expect(p!.modes.map((m) => m.id)).toEqual(["build", "plan"])
  })

  test("is signed out without a credential, and says how to sign in", async () => {
    const [p] = await opencode(folder(), {}).runtime.listProviders()
    expect(p).toMatchObject({ status: "signedOut" })
    expect(p!.signInMethods?.length).toBeGreaterThan(0)
  })

  test("a probe starts no server of its own: one run finds the offer, and later listings reuse it", async () => {
    const log = join(folder(), "servers.log")
    const { runtime, provider } = opencode(folder(), {
      FAKE_OPENCODE_ENV_KEY: "1",
      FAKE_OPENCODE_SERVER_LOG: log,
    })
    await runtime.listProviders()
    const started = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0)
    expect(started()).toBe(1)
    for (let i = 0; i < 3; i++) {
      provider.refresh()
      await runtime.listProviders()
    }
    expect(started()).toBe(1)
  })

  test("a turn streams, with reasoning, a tool and a subagent", async () => {
    const { runtime, cwd } = opencode()
    const s = await runtime.start(
      {
        provider: "opencode",
        cwd,
        model: "fake/fake-2",
        prompt: {
          text: '[[think:Hmm]] [[tool:read {"filePath":"a.txt"}]] [[subagent:Look around]] [[text:Here]]',
        },
      },
      "",
    )
    expect(s.native?.id).toStartWith("ses_")
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.of("reasoning")[0]!.body.value).toMatchObject({ text: "Hmm" })
    expect(m.of("tool")[0]!.body.value).toMatchObject({
      name: "read",
      status: "completed",
      output: "ok",
      input: '{"filePath":"a.txt"}',
    })
    expect(m.of("subagent")[0]!.body.value).toEqual({ title: "Look around", status: "completed" })
    expect(m.texts()).toEqual(["It is done.", "Here"])
    expect(m.turnList()[0]).toMatchObject({
      status: "completed",
      usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.002 },
    })
  })

  test("a permission is a request, and the reply reaches the server", async () => {
    const { runtime, cwd } = opencode()
    const s = await runtime.start(
      { provider: "opencode", cwd, prompt: { text: "[[bash:echo hi]] [[bash:echo no]]" } },
      "",
    )
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the first permission")
    const first = m.open()[0]!
    expect(first.body).toMatchObject({
      variant: "approval",
      value: { subject: { kind: "command", command: "echo hi" } },
    })
    await runtime.answer({ session: s.id, request: first.id, choice: "allowSession" }, "")
    await m.until((x) => x.open().some((r) => r.id !== first.id), "the second permission")
    await runtime.answer({ session: s.id, request: m.open()[0]!.id, choice: "deny" }, "")
    await m.until(idleAfter(1), "the turn")
    expect(m.of("command").map((i) => i.body.value)).toMatchObject([
      { command: "echo hi", status: "completed", output: "hi\n" },
      { command: "echo no", status: "failed" },
    ])
    expect(m.texts()).toEqual(["Ran it.", "I did not run it."])
  })

  test("steering, interrupts, the model, failures and resuming", async () => {
    const { runtime, cwd } = opencode()
    const s = await runtime.start({ provider: "opencode", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    expect((await runtime.prompt({ session: s.id, prompt: { text: "this too" } })).delivered).toBe("steered")
    await m.until(idleAfter(1), "the steered turn")
    expect(m.texts()).toEqual(["Steered: this too"])

    await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    await m.until((x) => x.session?.state === "running", "the second turn")
    await runtime.interrupt(s.id)
    await m.until(idleAfter(2), "the interrupt")
    await runtime.prompt({ session: s.id, prompt: { text: "[[fail:Overloaded]]" } })
    await m.until(idleAfter(3), "the failure")
    expect(m.turnList().map((t) => [t.status, t.error])).toEqual([
      ["completed", undefined],
      ["interrupted", undefined],
      ["failed", "Overloaded"],
    ])

    await runtime.configure({ session: s.id, model: "fake/fake-2" })
    await runtime.stop(s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]] [[recall]]" } })
    await m.until(idleAfter(4), "the resumed turn")
    expect(m.texts().slice(-2)).toEqual([
      "Settings: model=fake/fake-2",
      "Before this you said: [[hold]] / this too / [[hold]] / [[fail:Overloaded]]",
    ])
  })
})

describe("opencode's sessions", () => {
  test("sessions kept elsewhere are discovered, attached and resumed", async () => {
    const home = folder()
    const elsewhere = opencode(home)
    const run = await elsewhere.runtime.start(
      { provider: "opencode", cwd: elsewhere.cwd, prompt: { text: "first [[text:One]]" } },
      "",
    )
    await watch(elsewhere.runtime, run.id).until(idleAfter(1), "the turn elsewhere")
    await elsewhere.runtime.stop(run.id)

    const here = opencode(home)
    const found = await here.runtime.discover({ under: elsewhere.cwd })
    expect(found).toMatchObject([
      {
        provider: "opencode",
        native: { id: run.native!.id },
        cwd: elsewhere.cwd,
        title: "first [[text:One]]",
      },
    ])
    const s = await here.runtime.attach({ provider: "opencode", native: run.native!.id }, "")
    expect(s).toMatchObject({ origin: "external", following: false, workspace: { path: elsewhere.cwd } })
    const m = await watch(here.runtime, s.id).until((x) => x.synced, "the history")
    expect(m.list.map((i) => [i.body.variant, i.source])).toEqual([
      ["user", "transcript"],
      ["assistant", "transcript"],
    ])
    expect(m.turnList().map((t) => t.status)).toEqual(["completed"])
    await here.runtime.prompt({ session: s.id, prompt: { text: "[[recall]]" } })
    await m.until((x) => x.texts().length === 2 && x.session?.state === "idle", "the resumed turn")
    expect(m.texts()).toEqual(["One", "Before this you said: first [[text:One]]"])
  })
})

describe("opencode's mode and effort", () => {
  test("a session starts in the agent and with the variant that were chosen, and both change later", async () => {
    const { runtime, cwd } = opencode()
    const s = await runtime.start(
      { provider: "opencode", cwd, model: "fake/fake-2", mode: "plan", effort: "high" },
      "",
    )
    expect(s).toMatchObject({ model: "fake/fake-2", mode: "plan", effort: "high" })
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]]" } })
    await m.until(idleAfter(1), "the first turn")
    await runtime.configure({ session: s.id, mode: "build", effort: "low" })
    expect(runtime.get(s.id)).toMatchObject({ mode: "build", effort: "low" })
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]]" } })
    await m.until(idleAfter(2), "the second turn")
    expect(m.texts()).toEqual([
      "Settings: model=fake/fake-2 variant=high agent=plan",
      "Settings: model=fake/fake-2 variant=low",
    ])
  })

  test("they are applied when a stopped session is taken up again", async () => {
    const { runtime, cwd } = opencode()
    const s = await runtime.start({ provider: "opencode", cwd, model: "fake/fake-1" }, "")
    await runtime.configure({ session: s.id, mode: "plan", model: "fake/fake-2", effort: "medium" })
    await runtime.stop(s.id)
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]]" } })
    await m.until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["Settings: model=fake/fake-2 variant=medium agent=plan"])
  })

  test("an effort needs a model, and a refused setting leaves the session as it was", async () => {
    const { runtime, cwd } = opencode()
    const s = await runtime.start({ provider: "opencode", cwd }, "")
    const refused = await runtime.configure({ session: s.id, effort: "high" }).then(
      () => "ok",
      (e: Error) => e.message,
    )
    expect(refused).toContain("needs a model")
    expect(runtime.get(s.id).effort).not.toBe("high")
  })
})

describe("a plan of a subscription", () => {
  const plan = (home: string, integration: string, method: string) =>
    writeFileSync(join(home, "credentials.list"), JSON.stringify([{ integration, method, id: "cred_1" }]))

  test("an opencode signed in to a ChatGPT or Copilot plan is an error that says so, and starts no session", async () => {
    for (const [integration, method, words] of [
      ["openai", "chatgpt-headless", "a ChatGPT plan"],
      ["github-copilot", "device", "a GitHub Copilot plan"],
    ] as const) {
      const { runtime, cwd, home } = opencode(folder(), {})
      plan(home, integration, method)
      const [p] = await runtime.listProviders()
      expect(p).toMatchObject({ id: "opencode", status: "error" })
      expect(p!.detail).toContain(`signed in to ${words}`)
      expect(p!.detail).toContain("Use an API key")
      await expect(
        runtime.start({ provider: "opencode", cwd, prompt: { text: "hi" } }, ""),
      ).rejects.toMatchObject({ code: "failed_precondition" })
    }
  })

  test("a plan signed in to after the last probe is found when a session starts", async () => {
    const { runtime, cwd, home } = opencode()
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "ready" })
    plan(home, "openai", "chatgpt-headless")
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "ready" })
    await expect(
      runtime.start({ provider: "opencode", cwd, prompt: { text: "hi" } }, ""),
    ).rejects.toMatchObject({ code: "failed_precondition" })
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "error" })
  })

  test("an API key is not a plan, and signing out removes a plan", async () => {
    const keyed = opencode(folder(), {})
    plan(keyed.home, "openai", "key")
    expect((await keyed.runtime.listProviders())[0]).toMatchObject({ status: "ready", credential: "apiKey" })
    const planned = opencode(folder(), {})
    plan(planned.home, "openai", "chatgpt-headless")
    expect((await planned.runtime.listProviders())[0]).toMatchObject({ status: "error" })
    expect(await planned.runtime.signOut("opencode")).toMatchObject({ status: "signedOut" })
  })
})
