// The Codex provider against the fake Codex of @aiviarium/parrot-agents, whose app server speaks the real
// one's protocol and writes rollouts where the real CLI does, in a Codex home of the test's own.
import { describe, expect, test } from "bun:test"
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { CodexProvider } from "../src/providers/codex"
import { folder, idleAfter, runtimeWith, watch } from "./helpers"

const FAKE = join(import.meta.dir, "../../parrot-agents/fake/codex/fake-codex.mjs")

function codex(env: Record<string, string> = {}, home = folder()) {
  const provider = new CodexProvider({
    command: [process.execPath, FAKE],
    home,
    env: { FAKE_CODEX_HOME: folder(), ...env },
  })
  return { provider, home, ...runtimeWith([provider]) }
}

describe("the Codex provider", () => {
  test("says what the CLI offers, its models among it, and that it is ready", async () => {
    const { runtime } = codex()
    const [p] = await runtime.listProviders()
    expect(p).toMatchObject({
      id: "codex",
      label: "Codex",
      status: "ready",
      version: "0.167.1",
      defaultMode: "default",
    })
    expect(p!.models.map((m) => m.id)).toEqual(["fake-mini", "fake-big"])
    expect(p!.efforts.map((e) => e.id)).toEqual(["low", "medium", "high"])
    expect(p!.modes.map((m) => m.id)).toEqual(["default", "read-only", "untrusted", "plan", "full"])
  })

  test("a CLI that is not there is missing, one that is signed out says so", async () => {
    const missing = runtimeWith([
      new CodexProvider({ command: [join(folder(), "no-codex")], home: folder() }),
    ])
    expect((await missing.runtime.listProviders())[0]).toMatchObject({ status: "missing" })
    expect((await codex({ FAKE_CODEX_SIGNED_OUT: "1" }).runtime.listProviders())[0]).toMatchObject({
      status: "signedOut",
    })
  })

  test("a key in the environment is not a sign-in: the CLI's own status decides", async () => {
    // The real `codex login status` reads only what the CLI stored, so a key variable alone is "Not logged in".
    const keyed = codex({
      FAKE_CODEX_SIGNED_OUT: "1",
      OPENAI_API_KEY: "sk-made-up-key",
      CODEX_API_KEY: "sk-made-up-2",
    })
    expect((await keyed.runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    expect((await codex().runtime.listProviders())[0]).toMatchObject({
      status: "ready",
      credential: "account",
    })
  })

  test("a turn streams, and the session gets the thread's id and rollout", async () => {
    const { runtime, cwd, home } = codex()
    const s = await runtime.start(
      { provider: "codex", cwd, prompt: { text: "[[think:Hmm]] [[text:Hello there]] [[plan:One|Two]]" } },
      "",
    )
    expect(s.native?.path).toStartWith(join(home, "sessions"))
    expect(s.native?.path).toEndWith(`-${s.native!.id}.jsonl`)
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["Hello there"])
    expect(m.of("reasoning")[0]!.body.value).toEqual({ text: "Hmm", summary: true })
    expect(m.of("plan")[0]!.body.value).toMatchObject({
      steps: [{ text: "One" }, { text: "Two" }],
      status: "draft",
    })
    expect(m.turnList()[0]).toMatchObject({
      status: "completed",
      usage: { inputTokens: 100, outputTokens: 50 },
    })
    expect(m.session).toMatchObject({ model: "fake-mini", mode: "default", usage: { contextWindow: 200000 } })
  })

  test("approvals and questions are requests, and the answers reach the CLI", async () => {
    const { runtime, cwd } = codex()
    const s = await runtime.start(
      {
        provider: "codex",
        cwd,
        prompt: { text: "[[bash:echo hi]] [[write:a.txt:x]] [[question:Tea or coffee?|Tea|Coffee]]" },
      },
      "",
    )
    const m = watch(runtime, s.id)
    const next = async (what: string, seen: Set<string>) => {
      await m.until((x) => x.open().some((r) => !seen.has(r.id)), what)
      const r = m.open().find((x) => !seen.has(x.id))!
      seen.add(r.id)
      return r
    }
    const seen = new Set<string>()
    const bash = await next("the command", seen)
    expect(bash.body).toMatchObject({
      variant: "approval",
      value: { subject: { kind: "command", command: "echo hi" } },
    })
    expect(m.items.get(bash.item!)!.body).toMatchObject({ variant: "command", value: { status: "pending" } })
    await runtime.answer({ session: s.id, request: bash.id, choice: "allowSession" }, "")
    const write = await next("the file", seen)
    expect(write.body).toMatchObject({ variant: "approval", value: { subject: { kind: "files" } } })
    await runtime.answer({ session: s.id, request: write.id, choice: "deny" }, "")
    const q = await next("the question", seen)
    await runtime.answer(
      { session: s.id, request: q.id, answers: [{ question: "q1", values: ["Coffee"] }] },
      "",
    )
    await m.until(idleAfter(1), "the turn")
    expect(m.of("command")[0]!.body.value).toMatchObject({
      command: "echo hi",
      status: "completed",
      output: "hi\n",
      exitCode: 0,
    })
    expect(m.of("fileChange")[0]!.body.value).toMatchObject({ status: "declined" })
    expect(m.texts()).toEqual(["Ran it.", "I did not write a.txt.", "You picked Coffee."])
  })

  test("a prompt during a turn steers it, and an interrupt ends one", async () => {
    const { runtime, cwd } = codex()
    const s = await runtime.start({ provider: "codex", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn to run")
    expect((await runtime.prompt({ session: s.id, prompt: { text: "and this" } })).delivered).toBe("steered")
    await m.until(idleAfter(1), "the steered turn")
    expect(m.texts()).toEqual(["Also: and this"])
    await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    await m.until((x) => x.session?.state === "running", "the second turn")
    await runtime.interrupt(s.id)
    await m.until(idleAfter(2), "the interrupt")
    expect(m.turnList().map((t) => t.status)).toEqual(["completed", "interrupted"])
  })

  test("settings travel with the next turn", async () => {
    const { runtime, cwd } = codex()
    const s = await runtime.start(
      { provider: "codex", cwd, model: "fake-big", effort: "high", mode: "plan" },
      "",
    )
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]]" } })
    await m.until(idleAfter(1), "the first turn")
    expect(m.texts()[0]).toBe(
      "Settings: model=fake-big effort=high approval=on-request sandbox=readOnly mode=plan",
    )
    await runtime.configure({ session: s.id, model: "fake-mini", effort: "low", mode: "full" })
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]]" } })
    await m.until(idleAfter(2), "the second turn")
    expect(m.texts()[1]).toBe(
      "Settings: model=fake-mini effort=low approval=never sandbox=dangerFullAccess mode=default",
    )
  })

  test("a stopped session resumes its thread", async () => {
    const { runtime, cwd } = codex()
    const s = await runtime.start({ provider: "codex", cwd, prompt: { text: "remember tea" } }, "")
    const m = watch(runtime, s.id)
    await m.until(idleAfter(1), "the first turn")
    await runtime.stop(s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[recall]]" } })
    await m.until(idleAfter(2), "the resumed turn")
    expect(m.texts()).toEqual(["You said: remember tea", "Before this you said: remember tea"])
  })

  test("a CLI that crashes fails its turn with what it said", async () => {
    const { runtime, cwd } = codex()
    const s = await runtime.start({ provider: "codex", cwd, prompt: { text: "[[crash]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "stopped", "the crash")
    expect(m.turnList()[0]).toMatchObject({ status: "failed", error: "fake-codex: crashing as asked" })
  })
})

describe("Codex's rollouts", () => {
  test("threads run elsewhere are discovered, attached and followed, and a prompt resumes them", async () => {
    const home = folder()
    const elsewhere = codex({}, home)
    const run = await elsewhere.runtime.start(
      { provider: "codex", cwd: elsewhere.cwd, prompt: { text: "first [[text:One]]" } },
      "",
    )
    await watch(elsewhere.runtime, run.id).until(idleAfter(1), "the turn elsewhere")
    await elsewhere.runtime.stop(run.id)

    const here = codex({}, home)
    const found = await here.runtime.discover({ under: elsewhere.cwd })
    expect(found).toMatchObject([
      { provider: "codex", native: { id: run.native!.id }, cwd: elsewhere.cwd, title: "first [[text:One]]" },
    ])
    const s = await here.runtime.attach({ provider: "codex", native: run.native!.id }, "")
    expect(s).toMatchObject({ origin: "external", following: true, workspace: { path: elsewhere.cwd } })
    const m = await watch(here.runtime, s.id).until((x) => x.synced, "the history")
    expect(m.list.map((i) => [i.body.variant, i.source])).toEqual([
      ["user", "transcript"],
      ["assistant", "transcript"],
    ])

    const ev = (payload: object) =>
      `${JSON.stringify({ timestamp: "2026-05-04T10:00:00Z", type: "event_msg", payload })}\n`
    appendFileSync(run.native!.path!, ev({ type: "task_started", turn_id: "t-x" }))
    appendFileSync(
      run.native!.path!,
      ev({
        type: "item_completed",
        turn_id: "t-x",
        item: { type: "UserMessage", id: "um-x", content: [{ type: "text", text: "more" }] },
      }),
    )
    await m.until((x) => x.session?.state === "running" && x.items.has("um-x"), "the prompt from elsewhere")
    appendFileSync(
      run.native!.path!,
      ev({
        type: "item_completed",
        turn_id: "t-x",
        item: { type: "AgentMessage", id: "msg-x", content: [{ type: "Text", text: "Done." }] },
      }),
    )
    appendFileSync(run.native!.path!, ev({ type: "task_complete", turn_id: "t-x" }))
    await m.until(idleAfter(2), "the turn from elsewhere")

    await here.runtime.prompt({ session: s.id, prompt: { text: "[[recall]]" } })
    await m.until((x) => x.texts().length === 3 && x.session?.state === "idle", "the resumed turn")
    expect(m.texts()).toEqual(["One", "Done.", "Before this you said: first [[text:One]] / more"])
    expect(m.session).toMatchObject({ following: false, live: true })
  })
})
