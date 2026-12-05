import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { Item, Request, Session, Turn } from "@aiviarium/parrot-api"
import type { ParrotError } from "../src/errors"
import { SqliteStore } from "../src/sqlite"
import { MemoryStore, type Store } from "../src/store"
import { folder, idleAfter, setup, watch } from "./helpers"

const at = new Date("2026-05-04T10:00:00Z")

const session = (id: string): Session => ({
  id,
  provider: "fake",
  title: "Notes",
  workspace: { path: "/src/notes", root: "/src/notes", branch: "main", worktree: false },
  state: "idle",
  origin: "parrot",
  labels: { project: "notes" },
  options: {},
  createdAt: at,
  updatedAt: at,
  queued: 0,
  queuePaused: false,
  requests: 0,
  live: false,
  following: false,
  seq: 3,
})

const item = (sessionId: string, id: string, seq: number, text: string): Item => ({
  id,
  session: sessionId,
  source: "native",
  at,
  streaming: false,
  seq,
  body: { variant: "assistant", value: { text } },
})

const turn = (sessionId: string, id: string): Turn => ({
  id,
  session: sessionId,
  status: "completed",
  startedAt: at,
})

const stores: [string, () => Store][] = [
  ["memory", () => new MemoryStore()],
  ["sqlite", () => new SqliteStore(join(folder(), "parrot.db"))],
]

for (const [name, make] of stores)
  describe(`${name} store`, () => {
    test("keeps sessions, items in the order they started, tombstones and turns", () => {
      const st = make()
      st.putSession(session("s1"))
      st.putItem(item("s1", "a", 1, "first"))
      st.putItem(item("s1", "b", 2, "second"))
      st.putItem(item("s1", "a", 4, "first, changed"))
      st.removeItem("s1", "b", 5)
      st.putTurn(turn("s1", "t1"), 6)
      expect(st.sessions()).toEqual([session("s1")])
      expect(st.items("s1")).toEqual([
        { item: item("s1", "a", 4, "first, changed") },
        { removed: "b", seq: 5 },
      ])
      expect(st.turns("s1")).toEqual([{ turn: turn("s1", "t1"), seq: 6 }])
      st.removeSession("s1")
      expect(st.sessions()).toEqual([])
      expect(st.items("s1")).toEqual([])
      expect(st.turns("s1")).toEqual([])
      st.close()
    })
  })

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: ParrotError) => e.code ?? e.message,
  )

const request = (sessionId: string, id: string, status: Request["status"] = "open"): Request => ({
  id,
  session: sessionId,
  status,
  createdAt: at,
  body: { variant: "input", value: { prompt: "Which branch?" } },
})

for (const [name, make] of stores)
  describe(`${name} store, the queue, requests and CLIs`, () => {
    test("keeps queued prompts by position, with their attachments", () => {
      const st = make()
      const prompt = (text: string) => ({
        text,
        attachments: [{ name: "a.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]) }],
        context: [{ uri: "file:///src/a.ts", title: "a.ts", text: "const a = 1" }],
      })
      st.putQueued("s1", { item: "u2", position: 0, prompt: prompt("second") })
      st.putQueued("s1", { item: "u3", position: 1, prompt: prompt("third") })
      st.putQueued("s1", { item: "u1", position: -1, prompt: prompt("first") })
      st.putQueued("s2", { item: "other", position: 0, prompt: prompt("other session") })
      expect(st.queue("s1").map((q) => q.prompt.text)).toEqual(["first", "second", "third"])
      expect(st.queue("s1")[0]).toEqual({ item: "u1", position: -1, prompt: prompt("first") })
      st.removeQueued("s1", "u2")
      expect(st.queue("s1").map((q) => q.item)).toEqual(["u1", "u3"])
      st.removeSession("s1")
      expect(st.queue("s1")).toEqual([])
      expect(st.queue("s2")).toHaveLength(1)
      st.close()
    })

    test("keeps requests with their states, and remembers what was pruned", () => {
      const st = make()
      st.putRequest(request("s1", "r1"), 4)
      st.putRequest(request("s1", "r2"), 5)
      st.putRequest(request("s1", "r1", "answered"), 6)
      expect(st.requests("s1")).toEqual({
        requests: [
          { request: request("s1", "r2"), seq: 5 },
          { request: request("s1", "r1", "answered"), seq: 6 },
        ],
        prunedSeq: 0,
      })
      st.pruneRequests("s1", ["r1"], 6)
      expect(st.requests("s1")).toEqual({
        requests: [{ request: request("s1", "r2"), seq: 5 }],
        prunedSeq: 6,
      })
      st.removeSession("s1")
      expect(st.requests("s1")).toEqual({ requests: [], prunedSeq: 0 })
      st.close()
    })

    test("keeps the CLIs that run", () => {
      const st = make()
      st.putProcess({ pid: 4242, identity: "9001", program: "claude" })
      st.putProcess({ pid: 4243, identity: "9002", program: "codex" })
      st.removeProcess(4242)
      expect(st.processes()).toEqual([{ pid: 4243, identity: "9002", program: "codex" }])
      st.close()
    })
  })

describe("sqlite store", () => {
  test("a CLI is on disk as soon as it is recorded", () => {
    const path = join(folder(), "parrot.db")
    const st = new SqliteStore(path)
    st.putProcess({ pid: 4242, identity: "9001", program: "claude" })
    // Read by a second connection, with the first still open and its tick not over.
    const other = new SqliteStore(path)
    expect(other.processes()).toEqual([{ pid: 4242, identity: "9001", program: "claude" }])
    other.close()
    st.close()
  })

  test("keeps what was written across a reopen", async () => {
    const path = join(folder(), "state", "parrot.db")
    const a = new SqliteStore(path)
    a.putSession(session("s1"))
    a.putItem(item("s1", "x", 1, "kept"))
    // Writes of one tick go in at its end.
    await Promise.resolve()
    a.close()
    const b = new SqliteStore(path)
    expect(b.sessions()).toEqual([session("s1")])
    expect(b.items("s1")).toEqual([{ item: item("s1", "x", 1, "kept") }])
    b.close()
  })

  test("a removal after writes of the same tick removes them too", () => {
    const st = new SqliteStore(join(folder(), "parrot.db"))
    st.putSession(session("s1"))
    st.putItem(item("s1", "x", 1, "gone"))
    st.removeSession("s1")
    expect(st.sessions()).toEqual([])
    expect(st.items("s1")).toEqual([])
    st.close()
  })
})

describe("a restarted service", () => {
  test("keeps its sessions stopped, with their history, and resumes them", async () => {
    const path = join(folder(), "parrot.db")
    const first = setup({ store: new SqliteStore(path) })
    const s = await first.runtime.start({ provider: "fake", cwd: first.cwd, prompt: { text: "one" } }, "")
    const m = await watch(first.runtime, s.id).until(idleAfter(1), "the first turn")
    m.abort()
    // A turn left running when the service stops fails when the session is next read.
    await first.runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    const seq = first.runtime.get(s.id).seq
    await Promise.resolve()

    const second = setup({ store: new SqliteStore(path) })
    const back = second.runtime.get(s.id)
    expect(back).toMatchObject({ state: "stopped", live: false, title: "one", native: s.native })
    const w = watch(second.runtime, s.id)
    await w.until((x) => x.synced, "synced")
    expect(w.texts()).toEqual(["You said: one"])
    expect(w.turnList().map((t) => t.status)).toEqual(["completed", "failed"])
    expect(w.lastSeq).toBeGreaterThan(seq)

    await second.runtime.prompt({ session: s.id, prompt: { text: "two" } })
    await w.until((x) => x.texts().includes("You said: two"), "the resumed turn")
    expect(second.fake.bindings[0]!.opts.resume?.id).toBe(s.native!.id)
    await first.runtime.close()
    await second.runtime.close()
  })
})

describe("a restarted service keeps what waited", () => {
  test("queued prompts come back paused, in order and with their attachments, and resume sends them on", async () => {
    const path = join(folder(), "parrot.db")
    const first = setup({ store: new SqliteStore(path) })
    const s = await first.runtime.start(
      { provider: "fake", cwd: first.cwd, prompt: { text: "[[hold]]" } },
      "",
    )
    const m = watch(first.runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    const attachments = [{ name: "a.png", contentType: "image/png", data: new Uint8Array([1, 2, 3]) }]
    await first.runtime.prompt({ session: s.id, prompt: { text: "second", attachments }, delivery: "queue" })
    const dropped = await first.runtime.prompt({
      session: s.id,
      prompt: { text: "third" },
      delivery: "queue",
    })
    await first.runtime.prompt({ session: s.id, prompt: { text: "fourth" }, delivery: "queue" })
    await first.runtime.interrupt(s.id)
    await m.until((x) => x.session?.queuePaused === true && x.session.state === "idle", "the paused queue")
    expect(first.runtime.get(s.id).queued).toBe(3)

    // The first service is not closed: a crash gives it no time to write anything more.
    const second = setup({ store: new SqliteStore(path) })
    expect(second.runtime.get(s.id)).toMatchObject({
      queued: 3,
      queuePaused: true,
      state: "stopped",
      live: false,
    })
    const w = watch(second.runtime, s.id)
    await w.until((x) => x.synced, "synced")

    await second.runtime.unqueue({ session: s.id, item: dropped.item })
    expect(second.runtime.get(s.id).queued).toBe(2)
    expect(await code(second.runtime.resume("s_unknown"))).toBe("not_found")
    await second.runtime.resume(s.id)
    await w.until((x) => x.session?.queued === 0 && x.session.state === "idle", "the queue to drain")
    const received = second.fake.bindings[0]!.received
    expect(received.map((r) => r.prompt.text)).toEqual(["second", "fourth"])
    expect(received[0]!.prompt.attachments).toEqual(attachments)
    expect(second.runtime.get(s.id)).toMatchObject({ queued: 0, queuePaused: false })
    expect(await code(second.runtime.resume(s.id))).toBe("failed_precondition")
    await first.runtime.close()
  })

  test("a request that was open comes back closed as cancelled, and is not offered to anyone", async () => {
    const path = join(folder(), "parrot.db")
    const first = setup({ store: new SqliteStore(path) })
    const s = await first.runtime.start(
      { provider: "fake", cwd: first.cwd, prompt: { text: "[[approve:deploy]]" } },
      "",
    )
    const m = watch(first.runtime, s.id)
    await m.until((x) => x.open().length === 1, "the approval")
    const id = m.open()[0]!.id
    await Promise.resolve()

    const second = setup({ store: new SqliteStore(path) })
    expect(second.runtime.requests({})).toEqual([])
    expect(second.runtime.get(s.id).requests).toBe(0)
    const w = watch(second.runtime, s.id)
    await w.until((x) => x.synced, "synced")
    expect(w.requests.get(id)).toMatchObject({ status: "cancelled" })
    expect(await code(second.runtime.answer({ session: s.id, request: id, choice: "allow" }, ""))).toBe(
      "aborted",
    )
    await first.runtime.close()
  })

  test("a prompt the CLI did not take pauses the queue behind it, and the session shows why", async () => {
    const { runtime, cwd, fake } = setup()
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.session?.state === "running", "the turn")
    await runtime.prompt({ session: s.id, prompt: { text: "one" }, delivery: "queue" })
    await runtime.prompt({ session: s.id, prompt: { text: "two" }, delivery: "queue" })
    await runtime.interrupt(s.id)
    await m.until((x) => x.session?.queuePaused === true && x.session.state === "idle", "the paused queue")
    // The CLI refuses the next prompt it is sent, as one that crashed would.
    fake.bindings[0]!.send = async () => {
      throw new Error("the CLI is gone")
    }
    expect(await code(runtime.resume(s.id))).toBe("the CLI is gone")
    await m.until((x) => x.session?.error === "the CLI is gone", "the failure in the session")
    expect(m.turnList().at(-1)).toMatchObject({ status: "failed", error: "the CLI is gone" })
    expect(m.session).toMatchObject({ queued: 1, queuePaused: true })
  })
})
