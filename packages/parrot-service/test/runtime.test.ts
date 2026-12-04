import { describe, expect, test } from "bun:test"
import type { ParrotError } from "../src/errors"
import { idleAfter, setup, watch } from "./helpers"

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: ParrotError) => e.code ?? e.message,
  )

describe("providers", () => {
  test("lists the fake provider with its models, efforts, modes and features", async () => {
    const { runtime } = setup()
    const [p] = await runtime.listProviders()
    expect(p!.id).toBe("fake")
    expect(p!.status).toBe("ready")
    expect(p!.models.map((m) => m.id)).toEqual(["fake-small", "fake-large"])
    expect(p!.features).toContain("steer")
    expect(p!.defaultMode).toBe("default")
  })
})

describe("starting", () => {
  test("a session with a prompt streams its first turn", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start(
      {
        provider: "fake",
        cwd,
        prompt: { text: "Greet me [[text:Hello there, friend]]" },
        labels: { project: "notes" },
      },
      "user:alice",
    )
    expect(s.title).toBe("Greet me [[text:Hello there, friend]]")
    expect(s.origin).toBe("parrot")
    expect(s.createdBy).toBe("user:alice")
    expect(s.model).toBe("fake-small")
    expect(s.labels).toEqual({ project: "notes" })
    expect(s.native?.id).toBeString()
    const m = await watch(runtime, s.id).until(idleAfter(1), "the first turn to end")
    const [user] = m.of("user")
    expect(user!.body).toMatchObject({ variant: "user", value: { state: "sent" } })
    expect(user!.source).toBe("runtime")
    expect(m.texts()).toEqual(["Hello there, friend"])
    expect(m.of("assistant")[0]!.streaming).toBe(false)
    const [turn] = m.turnList()
    expect(turn).toMatchObject({ status: "completed", stop: "end", prompt: user!.id })
    expect(m.list.every((i) => i.turn === turn!.id)).toBe(true)
  })

  test("text streams in deltas to a watcher that is there", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd }, "")
    expect(s.state).toBe("idle")
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced, "synced")
    await runtime.prompt({ session: s.id, prompt: { text: "[[text:one two three]]" } })
    await m.until(idleAfter(1), "the turn to end")
    const deltas = m.events
      .filter((e) => e.body.variant === "delta")
      .map((e) => (e.body.value as { text: string }).text)
    expect(deltas).toEqual(["one ", "two ", "three"])
    expect(m.texts()).toEqual(["one two three"])
  })

  test("a prompt without directives is echoed", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "hi" } }, "")
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["You said: hi"])
  })

  test("refuses an unknown provider, one that is not ready, and a folder that does not exist", async () => {
    const { runtime, cwd } = setup()
    expect(await code(runtime.start({ provider: "nope", cwd }, ""))).toBe("not_found")
    expect(await code(runtime.start({ provider: "fake", cwd: `${cwd}/missing` }, ""))).toBe(
      "invalid_argument",
    )
    expect(await code(runtime.start({ provider: "fake", cwd: "relative" }, ""))).toBe("invalid_argument")
    const signedOut = setup({ fake: { status: "signedOut" } })
    expect(await code(signedOut.runtime.start({ provider: "fake", cwd }, ""))).toBe("failed_precondition")
  })

  test("a CLI that fails to start leaves no session behind", async () => {
    const { runtime, cwd } = setup()
    expect(
      await code(runtime.start({ provider: "fake", cwd, options: { fail: "no such binary" } }, "")),
    ).toBe("failed_precondition")
    expect(runtime.list({})).toEqual([])
  })
})

describe("items", () => {
  test("tools, commands, edits and plans", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start(
      {
        provider: "fake",
        cwd,
        prompt: {
          text: '[[think:hmm]] [[tool:search {"q":"x"}]] [[command:ls]] [[edit:src/a.ts]] [[plan:one|two]]',
        },
      },
      "",
    )
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.of("reasoning")[0]!.body.value).toEqual({ text: "hmm", summary: false })
    expect(m.of("tool")[0]!.body.value).toMatchObject({
      name: "search",
      input: '{"q":"x"}',
      status: "completed",
      output: "ok",
    })
    expect(m.of("command")[0]!.body.value).toMatchObject({
      command: "ls",
      output: "$ ls\ndone\n",
      exitCode: 0,
    })
    expect(m.of("fileChange")[0]!.body.value).toMatchObject({ changes: [{ path: "src/a.ts", op: "modify" }] })
    expect(m.of("plan")[0]!.body.value).toMatchObject({
      steps: [
        { text: "one", status: "inProgress" },
        { text: "two", status: "pending" },
      ],
      status: "draft",
    })
  })

  test("a failed turn says why", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[fail:out of tokens]]" } }, "")
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.turnList()[0]).toMatchObject({ status: "failed", error: "out of tokens" })
  })

  test("usage reaches the session and the turn", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[usage:120,40]]" } }, "")
    const m = await watch(runtime, s.id).until(idleAfter(1), "the turn")
    expect(m.turnList()[0]!.usage).toMatchObject({ inputTokens: 120, outputTokens: 40 })
    expect(runtime.get(s.id).usage).toMatchObject({ inputTokens: 120, outputTokens: 40 })
  })
})

describe("requests", () => {
  test("an approval waits for an answer, and the first answer wins", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[approve:rm -rf build]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1 && x.session?.state === "waiting", "the approval")
    const [req] = m.open()
    expect(req!.body).toMatchObject({
      variant: "approval",
      value: { subject: { kind: "command", command: "rm -rf build" } },
    })
    expect(req!.item).toBe(m.of("command")[0]!.id)
    expect(runtime.requests({}).map((r) => r.id)).toEqual([req!.id])
    expect(runtime.get(s.id).requests).toBe(1)

    expect(await code(runtime.answer({ session: s.id, request: req!.id, choice: "maybe" }, ""))).toBe(
      "invalid_argument",
    )
    const answered = await runtime.answer({ session: s.id, request: req!.id, choice: "allow" }, "user:bob")
    expect(answered).toMatchObject({
      status: "answered",
      answer: { choice: "allow" },
      answeredBy: "user:bob",
    })
    expect(await code(runtime.answer({ session: s.id, request: req!.id, choice: "deny" }, ""))).toBe(
      "aborted",
    )

    await m.until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["Approved."])
    expect(m.of("command")[0]!.body.value).toMatchObject({ status: "completed" })
    expect(runtime.requests({})).toEqual([])
  })

  test("a denial carries its message to the agent", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[approve:deploy]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the approval")
    await runtime.answer({ session: s.id, request: m.open()[0]!.id, choice: "deny", text: "Not today." }, "")
    await m.until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["Denied. Not today."])
    expect(m.of("command")[0]!.body.value).toMatchObject({ status: "declined" })
  })

  test("questions take answers by question id", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start(
      { provider: "fake", cwd, prompt: { text: "[[ask:Which colour?|red|blue]]" } },
      "",
    )
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the question")
    const req = m.open()[0]!
    expect(req.body).toMatchObject({
      variant: "question",
      value: { questions: [{ id: "q1", text: "Which colour?" }] },
    })
    expect(
      await code(
        runtime.answer({ session: s.id, request: req.id, answers: [{ question: "q9", values: [] }] }, ""),
      ),
    ).toBe("invalid_argument")
    await runtime.answer(
      { session: s.id, request: req.id, answers: [{ question: "q1", values: ["blue"] }] },
      "",
    )
    await m.until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["You answered: blue"])
  })

  test("an interrupt cancels the open request", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[approve:deploy]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the approval")
    await runtime.interrupt(s.id)
    await m.until(idleAfter(1), "the turn")
    expect([...m.requests.values()][0]!.status).toBe("cancelled")
    expect(m.turnList()[0]!.status).toBe("interrupted")
  })
})

describe("the queue", () => {
  test("queued prompts wait for the turn, steered ones join it", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn to run")

    const queued = await runtime.prompt({ session: s.id, prompt: { text: "second" }, delivery: "queue" })
    expect(queued.delivered).toBe("queued")
    expect(runtime.get(s.id).queued).toBe(1)
    const steered = await runtime.prompt({ session: s.id, prompt: { text: "keep going" }, delivery: "steer" })
    expect(steered.delivered).toBe("steered")

    await m.until(idleAfter(2), "both turns")
    expect(m.texts()).toEqual(["Steered: keep going", "You said: second"])
    const [first, second] = m.turnList()
    expect(m.items.get(steered.item)!.turn).toBe(first!.id)
    expect(m.items.get(steered.item)!.body.value).toMatchObject({ state: "steered" })
    expect(m.items.get(queued.item)!.turn).toBe(second!.id)
    expect(m.items.get(queued.item)!.body.value).toMatchObject({ state: "sent" })
    expect(fake.bindings[0]!.received.map((r) => [r.how, r.prompt.text])).toEqual([
      ["send", "[[hold]]"],
      ["steer", "keep going"],
      ["send", "second"],
    ])
    expect(runtime.get(s.id).queued).toBe(0)
  })

  test("auto steers when the provider can, and queues when it cannot", async () => {
    for (const [features, delivered] of [
      [undefined, "steered"],
      [["interrupt"], "queued"],
    ] as const) {
      const { runtime, cwd } = setup({ fake: features ? { features: [...features] } : {} })
      const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
      const r = await runtime.prompt({ session: s.id, prompt: { text: "more" } })
      expect(r.delivered).toBe(delivered)
      await runtime.stop(s.id)
    }
  })

  test("steering fails with unimplemented when the provider cannot", async () => {
    const { runtime, cwd } = setup({ fake: { features: ["interrupt"] } })
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    expect(await code(runtime.prompt({ session: s.id, prompt: { text: "x" }, delivery: "steer" }))).toBe(
      "unimplemented",
    )
    await runtime.stop(s.id)
  })

  test("an interrupt pauses the queue, and the next prompt resumes it in order", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "a" }, delivery: "queue" })
    await runtime.prompt({ session: s.id, prompt: { text: "b" }, delivery: "queue" })
    await runtime.interrupt(s.id)
    await m.until(
      (x) => x.turnList()[0]?.status === "interrupted" && x.session?.state === "idle",
      "the interrupt",
    )
    expect(runtime.get(s.id)).toMatchObject({ queued: 2, queuePaused: true })

    const c = await runtime.prompt({ session: s.id, prompt: { text: "c" } })
    expect(c.delivered).toBe("queued")
    await m.until(idleAfter(4), "the queue to drain")
    expect(m.texts()).toEqual(["You said: a", "You said: b", "You said: c"])
    expect(runtime.get(s.id)).toMatchObject({ queued: 0, queuePaused: false })
  })

  test("a prompt that interrupts runs next", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "later" }, delivery: "queue" })
    const now = await runtime.prompt({ session: s.id, prompt: { text: "now" }, delivery: "interrupt" })
    expect(now.delivered).toBe("queued")
    await m.until(idleAfter(3), "the turns")
    expect(m.turnList().map((t) => t.status)).toEqual(["interrupted", "completed", "completed"])
    expect(m.texts()).toEqual(["You said: now", "You said: later"])
  })

  test("unqueue takes a prompt out, and refuses one already sent", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    const q = await runtime.prompt({ session: s.id, prompt: { text: "never" }, delivery: "queue" })
    await runtime.unqueue({ session: s.id, item: q.item })
    expect(runtime.get(s.id).queued).toBe(0)
    await m.until(
      (x) => (x.items.get(q.item)?.body.value as { state: string })?.state === "cancelled",
      "the cancel",
    )
    const first = m.of("user")[0]!.id
    expect(await code(runtime.unqueue({ session: s.id, item: first }))).toBe("failed_precondition")
    expect(await code(runtime.unqueue({ session: s.id, item: "u_nope" }))).toBe("not_found")
    await runtime.prompt({ session: s.id, prompt: { text: "go" }, delivery: "steer" })
    await m.until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["Steered: go"])
  })
})

describe("settings and lifecycle", () => {
  test("configure changes settings live and replaces labels", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, labels: { a: "1" } }, "")
    const c = await runtime.configure({
      session: s.id,
      model: "fake-large",
      mode: "plan",
      title: "Renamed",
      labels: { b: "2" },
    })
    expect(c).toMatchObject({ model: "fake-large", mode: "plan", title: "Renamed", labels: { b: "2" } })
    expect(fake.bindings[0]!.settings).toMatchObject({ model: "fake-large", mode: "plan", effort: "medium" })
  })

  test("a stopped session resumes on the next prompt with the same native session", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "one" } }, "")
    const m = watch(runtime, s.id)
    await m.until(idleAfter(1), "the first turn")
    const stopped = await runtime.stop(s.id)
    expect(stopped).toMatchObject({ state: "stopped", live: false })
    await runtime.prompt({ session: s.id, prompt: { text: "two" } })
    await m.until(idleAfter(2), "the second turn")
    expect(fake.bindings).toHaveLength(2)
    expect(fake.bindings[1]!.opts.resume?.id).toBe(s.native!.id)
    expect(m.texts()).toEqual(["You said: one", "You said: two"])
  })

  test("a CLI that crashes fails its turn and leaves the session stopped with the error", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[exit:segfault]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "stopped", "the crash")
    expect(m.turnList()[0]).toMatchObject({ status: "failed", error: "segfault" })
    expect(m.session).toMatchObject({ live: false, error: "segfault" })
  })

  test("remove forgets the session and ends its watchers", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced, "synced")
    await runtime.remove(s.id)
    expect(await m.end()).toBeUndefined()
    expect(await code(Promise.resolve().then(() => runtime.get(s.id)))).toBe("not_found")
  })
})

describe("watching", () => {
  test("from a seq sends only what changed after it, and a seq from the future resets", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "one" } }, "")
    const first = await watch(runtime, s.id).until(idleAfter(1), "the first turn")
    first.abort()
    const seen = first.lastSeq
    expect(seen).toBe(runtime.get(s.id).seq)

    await runtime.prompt({ session: s.id, prompt: { text: "two" } })
    const again = watch(runtime, s.id, seen)
    await again.until((x) => x.synced && x.texts().includes("You said: two"), "the second turn")
    expect(again.texts()).toEqual(["You said: two"])
    expect(again.events.every((e) => e.seq === 0 || e.seq > seen)).toBe(true)

    const future = watch(runtime, s.id, 1_000_000)
    await future.until((x) => x.synced, "synced")
    expect(future.events[0]!.body.variant).toBe("reset")
    expect(future.texts()).toEqual(["You said: one", "You said: two"])
  })

  test("the list sends matching sessions, then changes, and drops those that stop matching", async () => {
    const { runtime, cwd } = setup()
    const a = await runtime.start({ provider: "fake", cwd, labels: { project: "x" } }, "")
    const ac = new AbortController()
    const it = runtime.watchList({ labels: { project: "x" } }, ac.signal)[Symbol.asyncIterator]()
    const next = async () => (await it.next()).value!
    expect(await next()).toMatchObject({ variant: "session", value: { id: a.id } })
    expect((await next()).variant).toBe("synced")

    const b = await runtime.start({ provider: "fake", cwd, labels: { project: "x" } }, "")
    expect(await next()).toMatchObject({ variant: "session", value: { id: b.id } })
    await runtime.start({ provider: "fake", cwd, labels: { project: "y" } }, "")
    await runtime.configure({ session: a.id, labels: { project: "y" } })
    expect(await next()).toEqual({ variant: "removed", value: a.id })
    ac.abort()
    expect((await it.next()).done).toBe(true)
  })

  test("list filters by folder, checkout, provider and state", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd }, "")
    expect(runtime.list({ under: cwd }).map((x) => x.id)).toEqual([s.id])
    expect(runtime.list({ under: `${cwd}/sub` })).toEqual([])
    expect(runtime.list({ under: cwd.slice(0, -1) })).toEqual([])
    expect(runtime.list({ provider: "fake", states: ["idle"] })).toHaveLength(1)
    expect(runtime.list({ states: ["running"] })).toEqual([])
    expect(runtime.list({ root: "/elsewhere" })).toEqual([])
  })

  test("history pages back from the newest item", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd }, "")
    for (const text of ["a", "b", "c"]) {
      const m = watch(runtime, s.id)
      await runtime.prompt({ session: s.id, prompt: { text } })
      await m.until((x) => x.texts().includes(`You said: ${text}`) && x.session?.state === "idle", text)
      m.abort()
    }
    const last = runtime.history({ session: s.id, limit: 2 })
    expect(last.more).toBe(true)
    expect(last.items.map((i) => (i.body.value as { text: string }).text)).toEqual(["c", "You said: c"])
    const before = runtime.history({ session: s.id, before: last.items[0]!.id })
    expect(before.more).toBe(false)
    expect(before.items).toHaveLength(4)
  })
})
