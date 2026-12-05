// A session changes only once its CLI has taken what was sent to it, calls to one session take turns, and a
// removed session stays removed. Each case makes the CLI refuse or lag, which the fake provider lets a test
// do by replacing a method of the binding it started.
import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { ParrotError } from "../src/errors"
import { FakeProvider } from "../src/providers/fake"
import { Runtime } from "../src/runtime"
import { REQUESTS_KEPT } from "../src/session"
import { SqliteStore } from "../src/sqlite"
import { MemoryStore } from "../src/store"
import { DEADLINE_MS, folder, idleAfter, setup, watch, within } from "./helpers"

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: ParrotError) => e.code ?? e.message,
  )

/** What the session was told, from the log, which holds an item once it exists. */
const told = (runtime: Runtime, session: string) =>
  runtime
    .history({ session })
    .items.filter((i) => i.body.variant === "user")
    .map((i) => (i.body.value as { text: string }).text)

describe("what the CLI refuses leaves no trace", () => {
  test("an answer the CLI does not take leaves the request open, to be answered again", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[approve:deploy]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the approval")
    const req = m.open()[0]!
    const binding = fake.bindings[0]!
    const take = binding.answer.bind(binding)
    binding.answer = async () => {
      throw new Error("the CLI is gone")
    }
    expect(await code(runtime.answer({ session: s.id, request: req.id, choice: "allow" }, ""))).toBe(
      "failed_precondition",
    )
    expect(runtime.requests({}).map((r) => r.id)).toEqual([req.id])
    expect(runtime.get(s.id)).toMatchObject({ requests: 1, state: "waiting" })

    binding.answer = take
    const answered = await runtime.answer({ session: s.id, request: req.id, choice: "allow" }, "")
    expect(answered.status).toBe("answered")
    await m.until(idleAfter(1), "the turn")
    expect(m.texts()).toEqual(["Approved."])
  })

  test("two answers at once: one wins, and the other is told the request is closed", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[approve:deploy]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.open().length === 1, "the approval")
    const req = m.open()[0]!
    const binding = fake.bindings[0]!
    const take = binding.answer.bind(binding)
    const delivered: string[] = []
    binding.answer = async (id, a) => {
      delivered.push(a.choice ?? "")
      await take(id, a)
    }
    const results = await Promise.all([
      code(runtime.answer({ session: s.id, request: req.id, choice: "allow" }, "user:ann")),
      code(runtime.answer({ session: s.id, request: req.id, choice: "deny" }, "user:bob")),
    ])
    expect(results).toEqual(["ok", "aborted"])
    expect(delivered).toEqual(["allow"])
    await m.until(idleAfter(1), "the turn")
  })

  test("answered requests are pruned, and a watcher behind them starts over", async () => {
    const { runtime, cwd } = setup()
    const total = REQUESTS_KEPT + 3
    const text = Array.from({ length: total }, (_, i) => `[[approve:step ${i}]]`).join(" ")
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text } }, "")
    const first = watch(runtime, s.id)
    for (let i = 0; i < total; i++) {
      await first.until((x) => x.open().length === 1, `approval ${i}`)
      await runtime.answer({ session: s.id, request: first.open()[0]!.id, choice: "allow" }, "")
      await first.until((x) => x.open().length === 0, `answer ${i}`)
    }
    await first.until(idleAfter(1), "the turn")
    expect(first.requests.size).toBe(total)

    // A watcher that saw the first requests open cannot be told they closed, so it starts again.
    const behind = watch(runtime, s.id, 3)
    await behind.until((x) => x.synced, "the watcher")
    expect(behind.events[0]!.body.variant).toBe("reset")
    expect(behind.requests.size).toBe(REQUESTS_KEPT)
    const current = watch(runtime, s.id, runtime.get(s.id).seq)
    await current.until((x) => x.synced, "the current watcher")
    expect(current.events.some((e) => e.body.variant === "reset")).toBe(false)
  })

  test("a steer the CLI refuses leaves no steered prompt behind", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    const binding = fake.bindings[0]!
    const take = binding.steer.bind(binding)
    binding.steer = async () => {
      throw new Error("the CLI would not take it")
    }
    expect(await code(runtime.prompt({ session: s.id, prompt: { text: "lost" }, delivery: "steer" }))).toBe(
      "the CLI would not take it",
    )
    expect(told(runtime, s.id)).toEqual(["[[hold]]"])

    binding.steer = take
    await runtime.prompt({ session: s.id, prompt: { text: "kept" }, delivery: "steer" })
    await m.until(idleAfter(1), "the turn")
    expect(m.texts("user")).toEqual(["[[hold]]", "kept"])
  })

  test("settings the CLI refuses stay as they were", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, model: "fake-small", effort: "low" }, "")
    const binding = fake.bindings[0]!
    binding.configure = async () => {
      throw new Error("not now")
    }
    expect(
      await code(runtime.configure({ session: s.id, title: "New", model: "fake-large", effort: "high" })),
    ).toBe("not now")
    expect(runtime.get(s.id)).toMatchObject({ title: "", model: "fake-small", effort: "low" })
  })

  test("a prompt that cannot interrupt is refused whole: it is neither queued nor shown", async () => {
    const { runtime, cwd } = setup({ fake: { features: ["steer"] } })
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    expect(
      await code(runtime.prompt({ session: s.id, prompt: { text: "now" }, delivery: "interrupt" })),
    ).toBe("unimplemented")
    expect(await code(runtime.interrupt(s.id))).toBe("unimplemented")
    expect(runtime.get(s.id)).toMatchObject({ queued: 0, queuePaused: false })
    expect(told(runtime, s.id)).toEqual(["[[hold]]"])
  })

  test("an interrupt the CLI refuses takes its prompt out of the queue again", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    fake.bindings[0]!.interrupt = async () => {
      throw new Error("no interrupt")
    }
    expect(
      await code(runtime.prompt({ session: s.id, prompt: { text: "now" }, delivery: "interrupt" })),
    ).toBe("no interrupt")
    expect(runtime.get(s.id)).toMatchObject({ queued: 0, queuePaused: false })
    expect(told(runtime, s.id)).toEqual(["[[hold]]"])
  })
})

describe("a removed session stays removed", () => {
  test("a refresh of its workspace that was under way does not write it back or announce it", async () => {
    let gate: Promise<void> | undefined
    const store = new MemoryStore()
    const runtime = new Runtime({
      providers: [new FakeProvider()],
      store,
      workspace: async (path) => {
        await gate
        return { path, worktree: gate !== undefined }
      },
    })
    try {
      const cwd = folder()
      const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
      const m = watch(runtime, s.id)
      await m.until((x) => x.session?.state === "running", "the turn")
      const list = runtime.watchList({}, new AbortController().signal)[Symbol.asyncIterator]()
      expect((await list.next()).value).toMatchObject({ variant: "session" })
      expect((await list.next()).value).toMatchObject({ variant: "synced" })

      // The turn ends, and the refresh of the workspace it starts waits at the gate.
      let release!: () => void
      gate = new Promise((resolve) => {
        release = resolve
      })
      await runtime.interrupt(s.id)
      await m.until((x) => x.turnList().every((t) => t.status !== "running"), "the end of the turn")
      await runtime.remove(s.id)
      for (let e = (await list.next()).value; e.variant !== "removed"; e = (await list.next()).value);

      release()
      // The refresh runs on the microtask queue; a macrotask later it has run to its end.
      await within(new Promise((r) => setImmediate(r)), "the refresh")
      expect(store.sessions()).toEqual([])
      expect(runtime.list({})).toEqual([])
      const next = list.next()
      await runtime.close()
      expect((await next).done).toBe(true)
    } finally {
      await runtime.close()
    }
  })

  test("calls that were queued behind the removal find the session gone", async () => {
    const { runtime, cwd } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    const removing = runtime.remove(s.id)
    const late = runtime.prompt({ session: s.id, prompt: { text: "too late" }, delivery: "queue" })
    await removing
    expect(await code(late)).toBe("not_found")
  })
})

describe("the SQLite store keeps what it could not write", () => {
  const session = (id: string) => ({
    id,
    provider: "fake",
    title: "Notes",
    workspace: { path: "/src/notes", worktree: false },
    state: "stopped" as const,
    origin: "parrot" as const,
    labels: {},
    options: {},
    createdAt: new Date("2026-05-04T10:00:00Z"),
    updatedAt: new Date("2026-05-04T10:00:00Z"),
    queued: 0,
    queuePaused: false,
    requests: 0,
    live: false,
    following: false,
    seq: 1,
  })

  test("a database another connection holds locked is reported, and the write lands once it is free", async () => {
    const path = join(folder(), "parrot.db")
    const errors: Error[] = []
    const store = new SqliteStore(path, { busyTimeoutMs: 0, retryMs: 5, onError: (e) => errors.push(e) })
    const other = new Database(path)
    try {
      other.exec("BEGIN IMMEDIATE")
      store.putSession(session("s1"))
      const deadline = Date.now() + DEADLINE_MS
      while (!errors.length) {
        if (Date.now() > deadline) throw new Error("the failed write was not reported")
        await new Promise((r) => setTimeout(r, 1))
      }
      other.exec("ROLLBACK")
      const read = () => other.query("SELECT id FROM sessions").all()
      while (!read().length) {
        if (Date.now() > deadline) throw new Error("the write was not tried again")
        await new Promise((r) => setTimeout(r, 1))
      }
      expect(read()).toEqual([{ id: "s1" }])
    } finally {
      other.close()
      store.close()
    }
  })

  test("a write that fails is not forgotten by a read that flushes", () => {
    const path = join(folder(), "parrot.db")
    const store = new SqliteStore(path, { busyTimeoutMs: 0, onError: () => {} })
    const other = new Database(path)
    try {
      other.exec("BEGIN IMMEDIATE")
      store.putSession(session("s1"))
      expect(() => store.sessions()).toThrow()
      other.exec("ROLLBACK")
      expect(store.sessions().map((s) => s.id)).toEqual(["s1"])
    } finally {
      other.close()
      store.close()
    }
  })
})
