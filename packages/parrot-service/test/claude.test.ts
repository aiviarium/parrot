// The Claude Code provider against the fake Claude Code of @aiviarium/parrot-agents, which speaks stream-json
// and writes transcripts where the real CLI does, in a config folder of the test's own.
import { describe, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ParrotError } from "../src/errors"
import { ClaudeProvider, projectFolder } from "../src/providers/claude"
import { folder, idleAfter, runtimeWith, watch } from "./helpers"

const FAKE = join(import.meta.dir, "../../parrot-agents/fake/claude/fake-claude.mjs")

function claude(env: Record<string, string> = {}, configDir = folder()) {
  const provider = new ClaudeProvider({
    command: [process.execPath, FAKE],
    configDir,
    env: { FAKE_CLAUDE_HOME: folder(), ...env },
  })
  return { provider, configDir, ...runtimeWith([provider]) }
}

const text = (m: ReturnType<typeof watch>) => m.texts()

describe("the Claude Code provider", () => {
  test("says what the CLI offers, and that it is ready", async () => {
    const { runtime } = claude()
    const [p] = await runtime.listProviders()
    expect(p).toMatchObject({ id: "claude", label: "Claude Code", status: "ready", version: "2.1.325" })
    expect(p!.features).toEqual(
      expect.arrayContaining(["steer", "interrupt", "resume", "attach", "liveModel"]),
    )
    expect(p!.modes.map((m) => m.id)).toContain("manual")
  })

  test("a CLI that is not there is missing, one that is signed out says so", async () => {
    const missing = runtimeWith([
      new ClaudeProvider({ command: [join(folder(), "no-claude")], configDir: folder() }),
    ])
    expect((await missing.runtime.listProviders())[0]).toMatchObject({ status: "missing" })
    const out = claude({ FAKE_CLAUDE_SIGNED_OUT: "1" })
    expect((await out.runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
  })

  test("a key in the environment is not a sign-in: the CLI's own status decides", async () => {
    // The fake says, as the real CLI does, that a key in its environment is a sign-in with a key.
    const keyed = claude({ ANTHROPIC_API_KEY: "sk-made-up-key" })
    expect((await keyed.runtime.listProviders())[0]).toMatchObject({ status: "ready", credential: "apiKey" })
    const out = claude({ FAKE_CLAUDE_SIGNED_OUT: "1" })
    expect((await out.runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    const account = claude()
    expect((await account.runtime.listProviders())[0]).toMatchObject({
      status: "ready",
      credential: "account",
    })
  })

  test("a status that does not answer is an error, not a ready CLI", async () => {
    const { runtime } = claude({ FAKE_CLAUDE_STATUS_GARBAGE: "1" })
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "error" })
  })

  test("an attachment Claude Code cannot take is refused before anything changes", async () => {
    const { runtime, cwd } = claude()
    const zip = { name: "a.zip", contentType: "application/zip", data: new Uint8Array([80, 75]) }
    const code = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: ParrotError) => `${e.code}: ${e.message}`,
      )
    expect(
      await code(runtime.start({ provider: "claude", cwd, prompt: { text: "x", attachments: [zip] } }, "")),
    ).toContain("invalid_argument: Claude Code takes")
    expect(runtime.list({})).toEqual([])
    const s = await runtime.start({ provider: "claude", cwd }, "")
    expect(
      await code(runtime.prompt({ session: s.id, prompt: { text: "x", attachments: [zip] } })),
    ).toContain("invalid_argument")
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced, "synced")
    expect(m.of("user")).toEqual([])
    expect(runtime.get(s.id).state).toBe("idle")
    // A queued prompt cannot be edited into one the CLI would refuse.
    await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    const queued = await runtime.prompt({ session: s.id, prompt: { text: "later" }, delivery: "queue" })
    expect(
      await code(
        runtime.edit({ session: s.id, item: queued.item, prompt: { text: "later", attachments: [zip] } }),
      ),
    ).toContain("invalid_argument")
    expect(runtime.get(s.id).queued).toBe(1)
  })

  test("a turn streams, and the session gets the CLI's id and transcript", async () => {
    const { runtime, cwd, configDir, provider } = claude()
    const s = await runtime.start(
      { provider: "claude", cwd, prompt: { text: "[[think:Hmm]] [[text:Hello there]]" } },
      "",
    )
    expect(s.native?.path).toBe(join(configDir, "projects", projectFolder(cwd), `${s.native!.id}.jsonl`))
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(text(m)).toEqual(["Hello there"])
    expect(m.of("reasoning")[0]!.body.value).toMatchObject({ text: "Hmm" })
    expect(m.turnList()[0]).toMatchObject({
      status: "completed",
      usage: { inputTokens: 12, outputTokens: 34 },
    })
    expect(m.session).toMatchObject({ model: "fake-default", mode: "manual" })
    expect((await provider.info()).models.map((x) => x.id)).toEqual(["default", "fake-fast"])
  })

  test("a permission prompt is a request, and the answer reaches the CLI", async () => {
    const { runtime, cwd } = claude()
    const s = await runtime.start(
      { provider: "claude", cwd, prompt: { text: "[[bash:echo hi]] [[bash:echo no]]" } },
      "",
    )
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the first prompt")
    const [first] = m.open()
    expect(first!.body).toMatchObject({
      variant: "approval",
      value: { subject: { kind: "command", command: "echo hi" } },
    })
    await runtime.answer({ session: s.id, request: first!.id, choice: "allow" }, "")
    await m.until((x) => x.open().length === 1 && x.open()[0]!.id !== first!.id, "the second prompt")
    await runtime.answer(
      { session: s.id, request: m.open()[0]!.id, choice: "deny", text: "Not that one" },
      "",
    )
    await m.until(idleAfter(1), "the turn")
    const commands = m.of("command").map((i) => i.body.value)
    expect(commands).toMatchObject([
      { command: "echo hi", status: "completed", output: "hi\n" },
      { command: "echo no", status: "declined" },
    ])
    expect(text(m)).toEqual(["Ran it.", "I did not run it."])
  })

  test("questions and plans", async () => {
    const { runtime, cwd } = claude()
    const s = await runtime.start(
      {
        provider: "claude",
        cwd,
        mode: "plan",
        prompt: { text: "[[question:Tea or coffee?|Tea|Coffee]] [[plan:1. Brew]]" },
      },
      "",
    )
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the question")
    const q = m.open()[0]!
    expect(q.body).toMatchObject({
      variant: "question",
      value: { questions: [{ id: "q0", text: "Tea or coffee?" }] },
    })
    await runtime.answer({ session: s.id, request: q.id, answers: [{ question: "q0", values: ["Tea"] }] }, "")
    await m.until((x) => x.open().length === 1 && x.open()[0]!.id !== q.id, "the plan")
    const plan = m.open()[0]!
    expect(m.items.get(plan.item!)!.body).toMatchObject({
      variant: "plan",
      value: { text: "1. Brew", status: "proposed" },
    })
    await runtime.answer({ session: s.id, request: plan.id, choice: "allow" }, "")
    await m.until(idleAfter(1), "the turn")
    expect(text(m)).toEqual(["You picked Tea.", "Starting on the plan."])
    expect(m.items.get(plan.item!)!.body.value).toMatchObject({ status: "accepted" })
  })

  test("a prompt during a turn steers it, and an interrupt ends one", async () => {
    const { runtime, cwd } = claude()
    const s = await runtime.start({ provider: "claude", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn to run")
    expect((await runtime.prompt({ session: s.id, prompt: { text: "and this" } })).delivered).toBe("steered")
    await m.until(idleAfter(1), "the steered turn")
    expect(text(m)).toEqual(["Steered: and this"])
    expect(m.turnList()).toHaveLength(1)

    await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    await m.until((x) => x.session?.state === "running", "the second turn")
    await runtime.interrupt(s.id)
    await m.until(idleAfter(2), "the interrupt")
    expect(m.turnList()[1]!.status).toBe("interrupted")
  })

  test("settings change live, and the effort starts the CLI again on the same session", async () => {
    const { runtime, cwd } = claude()
    const s = await runtime.start(
      { provider: "claude", cwd, model: "fake-fast", effort: "low", mode: "acceptEdits" },
      "",
    )
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[args]]" } })
    await m.until(idleAfter(1), "the first turn")
    expect(text(m)[0]).toContain(`--session-id ${s.native!.id}`)
    expect(text(m)[0]).toContain("--model fake-fast --effort low --permission-mode acceptEdits")

    await runtime.configure({ session: s.id, effort: "high", mode: "plan" })
    await runtime.prompt({ session: s.id, prompt: { text: "[[args]] [[recall]]" } })
    await m.until(idleAfter(2), "the second turn")
    expect(text(m)[1]).toContain(`--resume ${s.native!.id}`)
    expect(text(m)[1]).toContain("--effort high --permission-mode plan")
    expect(text(m)[2]).toBe("Before this you said: [[args]]")
    expect(m.session).toMatchObject({ live: true, mode: "plan", effort: "high" })
  })

  test("a model the CLI took stays on the session when the mode after it was refused", async () => {
    const { runtime, cwd } = claude({ FAKE_CLAUDE_REFUSE_MODE: "1" })
    const s = await runtime.start({ provider: "claude", cwd, model: "default", effort: "low" }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.model !== undefined, "the session")
    const refused = await runtime
      .configure({ session: s.id, model: "fake-fast", mode: "plan", effort: "high" })
      .then(
        () => "ok",
        (e: ParrotError) => e.message,
      )
    expect(refused).toContain("the mode is not allowed here")
    // The model is what the CLI runs with; the mode and the effort, which were never applied, are as before.
    expect(runtime.get(s.id)).toMatchObject({ model: "fake-fast", effort: "low" })
    expect(runtime.get(s.id).mode).not.toBe("plan")
  })

  test("a prompt queued behind an effort change reaches the CLI that starts again, not the one that ends", async () => {
    const { runtime, cwd } = claude()
    const s = await runtime.start({ provider: "claude", cwd, effort: "low" }, "")
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    await m.until((x) => x.session?.state === "running", "the first turn")
    await runtime.prompt({ session: s.id, prompt: { text: "[[args]]" }, delivery: "queue" })
    // The effort is a flag, so it waits for the end of the turn, and then the CLI starts again.
    await runtime.configure({ session: s.id, effort: "high" })
    await runtime.prompt({ session: s.id, prompt: { text: "go on" }, delivery: "steer" })
    await m.until(idleAfter(2), "the queued turn")
    expect(text(m).at(-1)).toContain("--effort high")
    expect(m.turnList().map((t) => t.status)).toEqual(["completed", "completed"])
  })

  test("a stopped session resumes with its history in the CLI", async () => {
    const { runtime, cwd } = claude()
    const s = await runtime.start({ provider: "claude", cwd, prompt: { text: "remember tea" } }, "")
    const m = watch(runtime, s.id)
    await m.until(idleAfter(1), "the first turn")
    await runtime.stop(s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[recall]]" } })
    await m.until(idleAfter(2), "the resumed turn")
    expect(text(m)).toEqual(["You said: remember tea", "Before this you said: remember tea"])
  })

  test("a CLI that crashes fails its turn with what it said", async () => {
    const { runtime, cwd } = claude()
    const s = await runtime.start({ provider: "claude", cwd, prompt: { text: "[[crash]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "stopped", "the crash")
    expect(m.turnList()[0]).toMatchObject({ status: "failed", error: "fake-claude: crashing as asked" })
  })

  test("a session that cannot be resumed fails the start with the CLI's words", async () => {
    const { runtime, cwd, provider } = claude()
    const bad = provider.start(
      { session: "s", cwd, options: {}, resume: { id: "00000000-0000-4000-8000-000000000000" } },
      {} as never,
    )
    expect(await bad.catch((e: Error) => e.message)).toContain("No conversation found")
    expect(runtime.list({})).toEqual([])
  })
})

describe("Claude Code's transcripts", () => {
  test("sessions run elsewhere are discovered, attached and followed", async () => {
    const configDir = folder()
    const elsewhere = claude({}, configDir)
    const run = await elsewhere.runtime.start(
      { provider: "claude", cwd: elsewhere.cwd, prompt: { text: "first [[text:One]]" } },
      "",
    )
    await watch(elsewhere.runtime, run.id).until(idleAfter(1), "the turn elsewhere")
    await elsewhere.runtime.stop(run.id)

    const here = claude({}, configDir)
    const found = await here.runtime.discover({ provider: "claude", under: elsewhere.cwd })
    expect(found).toMatchObject([
      { native: { id: run.native!.id }, cwd: elsewhere.cwd, title: "first [[text:One]]" },
    ])
    expect(await here.runtime.discover({ under: join(elsewhere.cwd, "other") })).toEqual([])

    const s = await here.runtime.attach({ provider: "claude", native: run.native!.id }, "")
    expect(s).toMatchObject({ origin: "external", following: true, workspace: { path: elsewhere.cwd } })
    const m = await watch(here.runtime, s.id).until((x) => x.synced, "the history")
    expect(m.list.map((i) => [i.body.variant, i.source])).toEqual([
      ["user", "transcript"],
      ["assistant", "transcript"],
    ])
    expect(m.turnList().map((t) => t.status)).toEqual(["completed"])

    // Another process writes to the transcript: the session follows it.
    const line = (o: object) =>
      `${JSON.stringify({ sessionId: run.native!.id, cwd: elsewhere.cwd, isSidechain: false, ...o })}\n`
    appendFileSync(
      run.native!.path!,
      line({ type: "user", uuid: "u-x", message: { role: "user", content: "more" } }),
    )
    await m.until((x) => x.session?.state === "running" && x.items.has("u-x"), "the prompt from elsewhere")
    appendFileSync(
      run.native!.path!,
      line({
        type: "assistant",
        message: {
          id: "msg_x",
          role: "assistant",
          content: [{ type: "text", text: "Done." }],
          stop_reason: "end_turn",
        },
      }),
    )
    await m.until(idleAfter(2), "the turn from elsewhere")
    expect(text(m)).toEqual(["One", "Done."])

    // A prompt here resumes it in a CLI of this service.
    await here.runtime.prompt({ session: s.id, prompt: { text: "[[recall]]" } })
    await m.until((x) => x.texts().length === 3 && x.session?.state === "idle", "the resumed turn")
    expect(text(m)[2]).toBe("Before this you said: first [[text:One]] / more")
    expect(m.session).toMatchObject({ following: false, live: true })
  })

  test("a transcript without a folder or prompt is not listed", async () => {
    const configDir = folder()
    const dir = join(configDir, "projects", "-src-empty")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "11111111-1111-4111-8111-111111111111.jsonl"),
      `${JSON.stringify({ type: "summary", summary: "x" })}\n`,
    )
    const { runtime } = claude({}, configDir)
    expect(await runtime.discover({})).toEqual([])
    expect(
      await runtime
        .attach({ provider: "claude", native: "11111111-1111-4111-8111-111111111111" }, "")
        .catch((e: ParrotError) => e.code),
    ).toBe("not_found")
  })
})

describe("what the Claude Code CLI is handed", () => {
  test("never a subscription token, and only the Anthropic key of the key file", () => {
    const keys = join(folder(), "agents.env")
    writeFileSync(keys, "ANTHROPIC_API_KEY=sk-made-up-a\nOPENAI_API_KEY=sk-made-up-o\n", { mode: 0o600 })
    const env = new ClaudeProvider({
      command: ["claude"],
      configDir: folder(),
      env: { PARROT_AGENT_KEYS: keys, CLAUDE_CODE_OAUTH_TOKEN: "made-up-subscription-token" },
    }).env()
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBe("sk-made-up-a")
    expect(env.OPENAI_API_KEY).toBeUndefined()
  })
})
