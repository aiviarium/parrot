import { describe, expect, test } from "bun:test"
import { appendFileSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ParrotError } from "../src/errors"
import { folder, idleAfter, setup, watch } from "./helpers"

const line = (o: object) => `${JSON.stringify(o)}\n`

/** A folder of fake transcripts: one session in /src/notes, one in /src/other. */
function transcripts() {
  const dir = folder()
  writeFileSync(
    join(dir, "notes-1.jsonl"),
    line({ type: "session", cwd: "/src/notes", title: "Fix the build" }) +
      line({ type: "user", id: "u1", text: "Fix the build" }) +
      line({ type: "tool", id: "t1", name: "Bash", input: { command: "make" }, output: "ok" }) +
      line({ type: "assistant", id: "a1", text: "Fixed." }) +
      line({ type: "end" }),
  )
  writeFileSync(join(dir, "other-1.jsonl"), line({ type: "session", cwd: "/src/other", title: "Other" }))
  utimesSync(join(dir, "other-1.jsonl"), new Date("2026-01-01"), new Date("2026-01-01"))
  return dir
}

describe("discovering", () => {
  test("lists recorded sessions, newest first, within a folder", async () => {
    const { runtime } = setup({ fake: { transcripts: transcripts() } })
    const all = await runtime.discover({})
    expect(all.map((d) => d.native.id)).toEqual(["notes-1", "other-1"])
    expect(all[0]).toMatchObject({ provider: "fake", cwd: "/src/notes", title: "Fix the build" })
    expect((await runtime.discover({ under: "/src/notes" })).map((d) => d.native.id)).toEqual(["notes-1"])
    expect(await runtime.discover({ limit: 1 })).toHaveLength(1)
  })
})

describe("attaching", () => {
  test("reads the history from the transcript and marks the record attached", async () => {
    const { runtime } = setup({ fake: { transcripts: transcripts() } })
    const s = await runtime.attach(
      { provider: "fake", native: "notes-1", labels: { project: "notes" } },
      "user:alice",
    )
    expect(s).toMatchObject({
      origin: "external",
      title: "Fix the build",
      workspace: { path: "/src/notes" },
      native: { id: "notes-1" },
      labels: { project: "notes" },
      following: true,
      state: "idle",
    })
    const m = await watch(runtime, s.id).until((x) => x.synced, "synced")
    expect(m.list.map((i) => [i.body.variant, i.source])).toEqual([
      ["user", "transcript"],
      ["tool", "transcript"],
      ["assistant", "transcript"],
    ])
    expect(m.turnList().map((t) => t.status)).toEqual(["completed"])
    expect((await runtime.discover({ under: "/src/notes" }))[0]!.session).toBe(s.id)
    expect((await runtime.attach({ provider: "fake", native: "notes-1" }, "")).id).toBe(s.id)
  })

  test("reading the record again after a stop keeps its items and turns", async () => {
    const { runtime } = setup({ fake: { transcripts: transcripts() } })
    const s = await runtime.attach({ provider: "fake", native: "notes-1" }, "")
    await runtime.stop(s.id)
    expect(runtime.get(s.id).following).toBe(false)
    expect((await runtime.attach({ provider: "fake", native: "notes-1" }, "")).following).toBe(true)
    const m = await watch(runtime, s.id).until((x) => x.synced, "synced")
    expect(m.list.map((i) => i.id)).toEqual(["u1", "t1", "a1"])
    expect(m.turnList().map((t) => [t.id, t.status])).toEqual([["t-u1", "completed"]])
  })

  test("follows what the transcript gains while another process runs the session", async () => {
    const dir = transcripts()
    const { runtime } = setup({ fake: { transcripts: dir } })
    const s = await runtime.attach({ provider: "fake", native: "notes-1" }, "")
    const m = watch(runtime, s.id)
    await m.until((x) => x.synced, "synced")
    appendFileSync(join(dir, "notes-1.jsonl"), line({ type: "user", id: "u2", text: "And the tests" }))
    await m.until((x) => x.session?.state === "running" && x.items.has("u2"), "the new prompt")
    appendFileSync(
      join(dir, "notes-1.jsonl"),
      line({ type: "assistant", id: "a2", text: "Done." }) + line({ type: "end" }),
    )
    await m.until(idleAfter(2), "the turn to end")
    expect(m.texts()).toEqual(["Fixed.", "Done."])
  })

  test("a prompt stops following and resumes the session in a CLI of the service", async () => {
    const { runtime, fake } = setup({ fake: { transcripts: transcripts() } })
    const s = await runtime.attach({ provider: "fake", native: "notes-1" }, "")
    // The record's folder does not exist here; a resumed CLI works in it all the same.
    const m = watch(runtime, s.id)
    await runtime.prompt({ session: s.id, prompt: { text: "more" } })
    await m.until((x) => x.texts().includes("You said: more") && x.session?.state === "idle", "the turn")
    expect(m.session).toMatchObject({ following: false, live: true })
    expect(fake.bindings[0]!.opts.resume?.id).toBe("notes-1")
  })

  test("fails with not_found for a record that does not exist, and leaves nothing", async () => {
    const { runtime } = setup({ fake: { transcripts: transcripts() } })
    const r = await runtime.attach({ provider: "fake", native: "nope" }, "").catch((e: ParrotError) => e.code)
    expect(r).toBe("not_found")
    expect(runtime.list({})).toEqual([])
  })

  test("fails with unimplemented for a provider that cannot attach", async () => {
    const { runtime } = setup({ fake: { features: [] } })
    const r = await runtime.attach({ provider: "fake", native: "x" }, "").catch((e: ParrotError) => e.code)
    expect(r).toBe("unimplemented")
  })
})
