// Editing the queue: a queued prompt can be changed, moved and sent now, and each of them leaves the queue,
// the log and the store agreeing, also when the CLI refuses.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { ParrotError } from "../src/errors"
import { SqliteStore } from "../src/sqlite"
import { folder, idleAfter, setup, watch } from "./helpers"

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: ParrotError) => e.code ?? e.message,
  )

/** A session whose first turn holds, with the given prompts queued behind it. */
async function queued(texts: string[], o: Parameters<typeof setup>[0] = {}) {
  const t = setup(o)
  const s = await t.runtime.start({ provider: "fake", cwd: t.cwd, prompt: { text: "[[hold]]" } }, "")
  const m = watch(t.runtime, s.id)
  await m.until((x) => x.session?.state === "running", "the turn to run")
  const items: string[] = []
  for (const text of texts) {
    const r = await t.runtime.prompt({ session: s.id, prompt: { text }, delivery: "queue" })
    items.push(r.item)
  }
  await m.until(
    (x) =>
      x.of("user").length >= 1 &&
      x.session?.queue?.length === texts.length &&
      texts.every((_, i) => x.items.has(items[i]!)),
    "the queue to show",
  )
  return { ...t, s, m, items }
}

const userText = (m: ReturnType<typeof watch>, item: string) =>
  (m.items.get(item)!.body.value as { text: string }).text

describe("edit", () => {
  test("replaces the text, attachments and context, and keeps the place", async () => {
    const { runtime, s, m, items, fake } = await queued(["one", "two", "three"])
    const attachments = [{ name: "a.txt", contentType: "text/plain", data: new TextEncoder().encode("hi") }]
    const context = [{ uri: "file:///src/a.ts", title: "a.ts", text: "const a = 1" }]
    await runtime.edit({ session: s.id, item: items[1]!, prompt: { text: "second", attachments, context } })
    expect(runtime.get(s.id).queue).toEqual(items)
    await m.until((x) => userText(x, items[1]!) === "second", "the edit to show")
    expect(m.items.get(items[1]!)!.body.value).toMatchObject({
      state: "queued",
      attachments: [{ name: "a.txt", contentType: "text/plain", size: 2 }],
      context,
    })
    await runtime.interrupt(s.id)
    await runtime.resume(s.id)
    await m.until(idleAfter(4), "the queue to drain")
    expect(fake.bindings[0]!.received.map((r) => r.prompt.text)).toEqual([
      "[[hold]]",
      "one",
      "second",
      "three",
    ])
    expect(fake.bindings[0]!.received[2]!.prompt.attachments).toEqual(attachments)
  })

  test("refuses a prompt already sent, and one that does not exist", async () => {
    const { runtime, s, m } = await queued([])
    const first = m.of("user")[0]!.id
    expect(await code(runtime.edit({ session: s.id, item: first, prompt: { text: "late" } }))).toBe(
      "failed_precondition",
    )
    expect(await code(runtime.edit({ session: s.id, item: "u_nope", prompt: { text: "x" } }))).toBe(
      "not_found",
    )
  })
})

describe("move", () => {
  test("puts a prompt before another, or at the end, and the queue runs in that order", async () => {
    const { runtime, s, m, items, fake } = await queued(["a", "b", "c", "d"])
    const [a, b, c, d] = items as [string, string, string, string]
    await runtime.move({ session: s.id, item: d, before: b })
    expect(runtime.get(s.id).queue).toEqual([a, d, b, c])
    await runtime.move({ session: s.id, item: a })
    expect(runtime.get(s.id).queue).toEqual([d, b, c, a])
    await runtime.move({ session: s.id, item: c, before: d })
    expect(runtime.get(s.id).queue).toEqual([c, d, b, a])
    await m.until((x) => x.session?.queue?.join() === [c, d, b, a].join(), "the order to show")
    await runtime.interrupt(s.id)
    await runtime.resume(s.id)
    await m.until(idleAfter(5), "the queue to drain")
    expect(fake.bindings[0]!.received.map((r) => r.prompt.text)).toEqual(["[[hold]]", "c", "d", "b", "a"])
  })

  test("refuses a place that is not in the queue, a prompt before itself, and a prompt already sent", async () => {
    const { runtime, s, m, items } = await queued(["a", "b"])
    expect(await code(runtime.move({ session: s.id, item: items[0]!, before: "u_nope" }))).toBe(
      "invalid_argument",
    )
    expect(await code(runtime.move({ session: s.id, item: items[0]!, before: items[0]! }))).toBe(
      "invalid_argument",
    )
    expect(await code(runtime.move({ session: s.id, item: m.of("user")[0]!.id }))).toBe("failed_precondition")
    expect(await code(runtime.move({ session: s.id, item: "u_nope" }))).toBe("not_found")
    expect(runtime.get(s.id).queue).toEqual(items)
  })

  test("a prompt that went to the front by an interrupt can be moved behind the others", async () => {
    const { runtime, s, m, items } = await queued(["a", "b"])
    await runtime.prompt({ session: s.id, prompt: { text: "urgent" }, delivery: "interrupt" })
    // The turn ends and the urgent prompt starts, so a and b still wait, in order.
    await m.until(
      (x) => x.turnList().length === 2 && x.session?.queue?.join() === items.join(),
      "the urgent prompt to start",
    )
    await runtime.move({ session: s.id, item: items[0]!, before: undefined })
    expect(runtime.get(s.id).queue).toEqual([items[1]!, items[0]!])
  })
})

describe("promote", () => {
  test("joins the running turn as a steer, and leaves the queue", async () => {
    const { runtime, s, m, items, fake } = await queued(["a", "b"])
    const r = await runtime.promote({ session: s.id, item: items[1]! })
    expect(r).toMatchObject({ item: items[1], delivered: "steered", turn: m.session!.turn })
    expect(runtime.get(s.id)).toMatchObject({ queued: 1, queue: [items[0]] })
    await m.until(idleAfter(2), "both turns")
    expect(m.items.get(items[1]!)!.body.value).toMatchObject({ state: "steered" })
    expect(fake.bindings[0]!.received.map((x) => [x.how, x.prompt.text])).toEqual([
      ["send", "[[hold]]"],
      ["steer", "b"],
      ["send", "a"],
    ])
  })

  test("a steer the CLI refuses leaves the prompt where it was", async () => {
    const { runtime, s, m, items, fake } = await queued(["a", "b", "c"])
    fake.bindings[0]!.steer = async () => {
      throw new Error("not now")
    }
    expect(await code(runtime.promote({ session: s.id, item: items[1]! }))).toBe("not now")
    expect(runtime.get(s.id)).toMatchObject({ queued: 3, queue: items })
    expect(m.items.get(items[1]!)!.body.value).toMatchObject({ state: "queued" })
  })

  test("a provider that cannot steer refuses, and the prompt stays queued", async () => {
    const { runtime, s, items } = await queued(["a"], { fake: { features: ["interrupt"] } })
    expect(await code(runtime.promote({ session: s.id, item: items[0]! }))).toBe("unimplemented")
    expect(runtime.get(s.id).queue).toEqual(items)
  })

  test("with no turn running it starts the next turn ahead of a paused queue", async () => {
    const { runtime, s, m, items, fake } = await queued(["a", "b", "c"])
    await runtime.interrupt(s.id)
    await m.until((x) => x.session?.state === "idle" && x.session.queuePaused === true, "the paused queue")
    const r = await runtime.promote({ session: s.id, item: items[2]! })
    expect(r.delivered).toBe("started")
    await m.until(idleAfter(2), "the promoted turn")
    expect(m.items.get(items[2]!)!.turn).toBe(r.turn!)
    expect(fake.bindings[0]!.received.map((x) => x.prompt.text)).toEqual(["[[hold]]", "c"])
    // The rest still wait for a person.
    expect(runtime.get(s.id)).toMatchObject({ queued: 2, queuePaused: true, queue: [items[0], items[1]] })
  })

  test("refuses a prompt already sent", async () => {
    const { runtime, s, m } = await queued([])
    expect(await code(runtime.promote({ session: s.id, item: m.of("user")[0]!.id }))).toBe(
      "failed_precondition",
    )
    expect(await code(runtime.promote({ session: s.id, item: "u_nope" }))).toBe("not_found")
  })
})

describe("a restarted service", () => {
  test("keeps an edited and reordered queue", async () => {
    const path = join(folder(), "parrot.db")
    const first = await queued(["a", "b", "c"], { store: new SqliteStore(path) })
    const [a, b, c] = first.items as [string, string, string]
    await first.runtime.move({ session: first.s.id, item: c, before: a })
    await first.runtime.edit({ session: first.s.id, item: b, prompt: { text: "B" } })
    await first.runtime.interrupt(first.s.id)
    await first.m.until((x) => x.session?.queuePaused === true && x.session.state === "idle", "the pause")

    const second = setup({ store: new SqliteStore(path) })
    expect(second.runtime.get(first.s.id)).toMatchObject({ queue: [c, a, b], queuePaused: true })
    const w = watch(second.runtime, first.s.id)
    await second.runtime.resume(first.s.id)
    await w.until(idleAfter(3), "the queue to drain")
    expect(second.fake.bindings[0]!.received.map((r) => r.prompt.text)).toEqual(["c", "a", "B"])
    await first.runtime.close()
  })
})
