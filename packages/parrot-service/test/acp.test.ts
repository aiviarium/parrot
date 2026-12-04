// An ACP agent as a provider, against the fake ACP agent of @aiviarium/parrot-agents.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { AcpProvider, acpAgent } from "../src/providers/acp"
import { folder, idleAfter, runtimeWith, watch } from "./helpers"

const FAKE = join(import.meta.dir, "../../parrot-agents/fake/fake-acp.mjs")

function acp() {
  const provider = new AcpProvider({
    id: "fake-acp",
    command: [process.execPath, FAKE],
    env: { FAKE_ACP_HOME: folder() },
  })
  return { provider, ...runtimeWith([provider]) }
}

describe("an ACP agent", () => {
  test("is named on the command line as ID=COMMAND", () => {
    expect(acpAgent("gemini=gemini --experimental-acp")).toEqual({
      id: "gemini",
      command: ["gemini", "--experimental-acp"],
    })
    expect(() => acpAgent("gemini")).toThrow("ID=COMMAND")
    expect(() => acpAgent("Bad Id=x")).toThrow("ID=COMMAND")
  })

  test("says what initialize says, and what a session offers once one ran", async () => {
    const { runtime, cwd, provider } = acp()
    const [p] = await runtime.listProviders()
    expect(p).toMatchObject({ id: "fake-acp", label: "Fake ACP agent", status: "ready", version: "0.0.0" })
    expect(p!.features).toEqual(["interrupt", "usage", "resume", "images", "files"])
    await runtime.start({ provider: "fake-acp", cwd }, "")
    const after = await provider.info()
    expect(after.models.map((m) => m.id)).toEqual(["fake-small", "fake-large"])
    expect(after.modes.map((m) => m.id)).toEqual(["default", "bypassPermissions"])
    expect(after.features).toContain("liveModel")
  })

  test("a program that is not there is missing", async () => {
    const r = runtimeWith([new AcpProvider({ id: "gone", command: [join(folder(), "no-agent")] })])
    expect((await r.runtime.listProviders())[0]).toMatchObject({ status: "missing" })
  })

  test("a turn with an edit and a plan, a permission answered with the agent's own option", async () => {
    const { runtime, cwd } = acp()
    const s = await runtime.start(
      {
        provider: "fake-acp",
        cwd,
        prompt: { text: "[[think:Hmm]] [[edit:a.txt|old|new]] [[plan:One|Two]] [[bash:echo hi]]" },
      },
      "",
    )
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the permission")
    const r = m.open()[0]!
    expect(r.body).toMatchObject({
      variant: "approval",
      value: { subject: { kind: "command", command: "echo hi" } },
    })
    expect((r.body.value as { choices: { id: string }[] }).choices.map((c) => c.id)).toEqual([
      "allow_always",
      "allow",
      "reject",
    ])
    await runtime.answer({ session: s.id, request: r.id, choice: "allow" }, "")
    await m.until(idleAfter(1), "the turn")
    expect(m.of("reasoning")[0]!.body.value).toMatchObject({ text: "Hmm" })
    expect(m.of("fileChange")[0]!.body.value).toMatchObject({
      changes: [{ path: join(cwd, "a.txt"), op: "modify" }],
      status: "completed",
    })
    expect(m.of("plan")[0]!.body.value).toMatchObject({ steps: [{ text: "One" }, { text: "Two" }] })
    expect(m.of("command")[0]!.body.value).toMatchObject({
      command: "echo hi",
      status: "completed",
      output: "hi\n",
    })
    expect(m.texts()).toEqual(["Ran it."])
    expect(m.turnList()[0]).toMatchObject({
      status: "completed",
      usage: { inputTokens: 10, outputTokens: 20 },
    })
  })

  test("a prompt during a turn waits in the queue; an interrupt cancels; settings carry over when it resumes", async () => {
    const { runtime, cwd } = acp()
    const s = await runtime.start({ provider: "fake-acp", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    expect((await runtime.prompt({ session: s.id, prompt: { text: "later" } })).delivered).toBe("queued")
    await runtime.interrupt(s.id)
    await m.until(
      (x) => x.turnList()[0]?.status === "interrupted" && x.session?.state === "idle",
      "the interrupt",
    )
    await runtime.configure({ session: s.id, model: "fake-large", mode: "bypassPermissions" })
    await runtime.stop(s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "[[settings]] [[recall]]" } })
    await m.until(
      (x) => x.texts().length >= 2 && x.session?.state === "idle" && !x.session.queued,
      "the resumed turns",
    )
    expect(m.texts()).toEqual([
      "You said: later",
      "Settings: mode=bypassPermissions model=fake-large",
      "Before this you said: [[hold]] / later",
    ])
  })

  test("a refusal fails the turn", async () => {
    const { runtime, cwd } = acp()
    const s = await runtime.start({ provider: "fake-acp", cwd, prompt: { text: "[[refuse]]" } }, "")
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.turnList()[0]).toMatchObject({ status: "failed", error: "The agent refused to go on." })
  })
})
