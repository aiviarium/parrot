import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { Item, Session, Turn } from "@aiviarium/parrot-api"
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

describe("sqlite store", () => {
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
