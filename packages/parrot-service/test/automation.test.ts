// Work that no person watches runs on API keys unless the account's owner chose otherwise, only so many turns
// run at once on one account, and a limit never makes the service change accounts.
import { describe, expect, test } from "bun:test"
import type { Session } from "@aiviarium/parrot-api"
import { FAKE_SIGN_IN, FakeProvider } from "../src/providers/fake"
import { Runtime } from "../src/runtime"
import { MemoryStore } from "../src/store"
import { folder, setup, watch } from "./helpers"

const ALICE = "user:alice"
const BOB = "user:bob"

const err = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code?: string; message: string }) => e,
  )

async function signIn(runtime: Runtime, principal: string, method: "account" | "key") {
  for await (const e of runtime.signIn({ provider: "fake", method }, new AbortController().signal, principal))
    if (e.variant === "step" && e.value.expectsCode)
      await runtime.answerSignIn({
        provider: "fake",
        step: e.value.id,
        code: e.value.secret ? "sk-made-up-key" : FAKE_SIGN_IN.paste,
      })
}

const withSignIn = (automation?: "apiKey" | "accountWithConsent") =>
  setup({ fake: { signedOut: true, keySignIn: true, ...(automation ? { automation } : {}) } })

describe("unattended sessions", () => {
  test("run on an API key, and the session says no person watches it", async () => {
    const { runtime, cwd } = withSignIn()
    await signIn(runtime, ALICE, "key")
    const s = await runtime.start({ provider: "fake", cwd, unattended: true }, BOB)
    expect(s).toMatchObject({ unattended: true })
    expect(s.accountChosenBy).toBeUndefined()
  })

  test("refuse a subscription by default, and say to use an API key", async () => {
    const { runtime, cwd } = withSignIn("accountWithConsent")
    await signIn(runtime, ALICE, "account")
    const e = await err(runtime.start({ provider: "fake", cwd, unattended: true }, ALICE))
    expect(e).toMatchObject({ code: "failed_precondition" })
    expect(e!.message).toContain("API key")
    expect(runtime.list({})).toEqual([])
  })

  test("take the owner's choice on a subscription, where the terms give one to automation, and record it", async () => {
    const { runtime, cwd } = withSignIn("accountWithConsent")
    await signIn(runtime, ALICE, "account")
    const s = await runtime.start({ provider: "fake", cwd, unattended: true, accountChosen: true }, ALICE)
    expect(s).toMatchObject({ unattended: true, accountChosenBy: ALICE })
    // Someone else's choice is not the owner's.
    expect(
      (await err(runtime.start({ provider: "fake", cwd, unattended: true, accountChosen: true }, BOB)))!.code,
    ).toBe("permission_denied")
  })

  test("refuse the choice where the terms keep automation to API keys", async () => {
    const { runtime, cwd } = withSignIn()
    await signIn(runtime, ALICE, "account")
    const e = await err(
      runtime.start({ provider: "fake", cwd, unattended: true, accountChosen: true }, ALICE),
    )
    expect(e).toMatchObject({ code: "failed_precondition" })
    expect(e!.message).toContain("don't give a subscription to unattended work")
  })

  test("a choice without unattended is a mistake", async () => {
    const { runtime, cwd } = withSignIn("accountWithConsent")
    await signIn(runtime, ALICE, "account")
    expect((await err(runtime.start({ provider: "fake", cwd, accountChosen: true }, ALICE)))!.code).toBe(
      "invalid_argument",
    )
  })

  test("a session that is watched runs on a subscription as before", async () => {
    const { runtime, cwd } = withSignIn()
    await signIn(runtime, ALICE, "account")
    const s = await runtime.start({ provider: "fake", cwd }, ALICE)
    expect(s.unattended).toBeUndefined()
  })

  test("a provider with no sign-in has no subscription to guard", async () => {
    const { runtime, cwd } = setup()
    await runtime.start({ provider: "fake", cwd, unattended: true }, ALICE)
  })

  test("one that began on an API key does not move to a subscription signed in to later", async () => {
    const { runtime, cwd } = withSignIn("accountWithConsent")
    await signIn(runtime, ALICE, "key")
    const s = await runtime.start(
      { provider: "fake", cwd, unattended: true, prompt: { text: "[[hold]]" } },
      "",
    )
    await runtime.prompt({ session: s.id, prompt: { text: "later" }, delivery: "queue" }, "")
    await signIn(runtime, ALICE, "account")
    expect(runtime.get(s.id)).toMatchObject({ queued: 1, queuePaused: true })
    const e = await err(runtime.prompt({ session: s.id, prompt: { text: "now" } }, ""))
    expect(e).toMatchObject({ code: "failed_precondition" })
    expect(e!.message).toContain("signed in to a subscription")
  })
})

/** Waits for the session to be in the state, as a client sees it. */
async function until(runtime: Runtime, id: string, pred: (s: Session) => boolean, what: string) {
  const m = watch(runtime, id)
  try {
    await m.until((x) => x.synced && !!x.session && pred(x.session), what)
  } finally {
    m.abort()
  }
}

describe("turns at once on one account", () => {
  function limited(maxTurns: number | ({ default?: number } & Record<string, number>)) {
    const fake = new FakeProvider()
    const runtime = new Runtime({
      providers: [fake],
      store: new MemoryStore(),
      maxTurns,
      workspace: async (path) => ({ path, worktree: false }),
    })
    return { runtime, cwd: folder(), close: () => runtime.close() }
  }

  test("the rest wait in line and start as turns end, the one that asked first first", async () => {
    const { runtime, cwd, close } = limited(2)
    try {
      const ids: string[] = []
      for (const n of [1, 2, 3, 4]) {
        const s = await runtime.start({ provider: "fake", cwd, title: `s${n}` })
        ids.push(s.id)
        await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
      }
      expect(ids.map((id) => runtime.get(id).state)).toEqual(["running", "running", "idle", "idle"])
      expect(ids.map((id) => runtime.get(id).waiting)).toEqual([undefined, undefined, true, true])
      expect(runtime.get(ids[2]!)).toMatchObject({ queued: 1, queuePaused: false })

      await runtime.interrupt(ids[0]!)
      await until(runtime, ids[2]!, (s) => s.state === "running", "the third session to start")
      expect(runtime.get(ids[3]!)).toMatchObject({ state: "idle", waiting: true })
      expect(runtime.get(ids[2]!).waiting).toBeUndefined()

      await runtime.interrupt(ids[1]!)
      await until(runtime, ids[3]!, (s) => s.state === "running", "the fourth session to start")
      expect(runtime.get(ids[3]!).waiting).toBeUndefined()
    } finally {
      await close()
    }
  })

  test("a session's own queue does not jump the line", async () => {
    const { runtime, cwd, close } = limited(1)
    try {
      const a = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: a.id, prompt: { text: "[[hold]]" } })
      await runtime.prompt({ session: a.id, prompt: { text: "a second" }, delivery: "queue" })
      const b = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: b.id, prompt: { text: "[[hold]]" } })
      expect(runtime.get(b.id)).toMatchObject({ state: "idle", waiting: true })
      // The turn of a ends by itself and its own queue is not paused, but b asked first.
      await runtime.prompt({ session: a.id, prompt: { text: "[[text:done]]" }, delivery: "steer" })
      await until(runtime, b.id, (s) => s.state === "running", "b to start")
      expect(runtime.get(a.id)).toMatchObject({ state: "idle", queued: 1, waiting: true })
      await runtime.interrupt(b.id)
      await until(runtime, a.id, (s) => s.queued === 0 && !s.waiting, "a to go on")
    } finally {
      await close()
    }
  })

  test("a session that stops, or is paused, leaves the line", async () => {
    const { runtime, cwd, close } = limited(1)
    try {
      const a = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: a.id, prompt: { text: "[[hold]]" } })
      const b = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: b.id, prompt: { text: "b" } })
      const c = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: c.id, prompt: { text: "c" } })
      expect(runtime.get(c.id).waiting).toBe(true)
      await runtime.stop(b.id)
      expect(runtime.get(b.id).waiting).toBeUndefined()
      await runtime.interrupt(a.id)
      await until(runtime, c.id, (s) => s.state === "idle" && s.queued === 0 && !s.waiting, "c to run")
      expect(runtime.get(c.id).waiting).toBeUndefined()
    } finally {
      await close()
    }
  })

  test("promoting a queued prompt at the cap fails and leaves it queued", async () => {
    const { runtime, cwd, close } = limited(1)
    try {
      const a = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: a.id, prompt: { text: "[[hold]]" } })
      const b = await runtime.start({ provider: "fake", cwd })
      const sent = await runtime.prompt({ session: b.id, prompt: { text: "b" } })
      const e = await err(runtime.promote({ session: b.id, item: sent.item }))
      expect(e).toMatchObject({ code: "resource_exhausted" })
      expect(runtime.get(b.id).queued).toBe(1)
    } finally {
      await close()
    }
  })

  test("the cap is for each provider by id, and has to be a whole number of at least 1", async () => {
    const { runtime, cwd, close } = limited({ default: 5, fake: 1 })
    try {
      const a = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: a.id, prompt: { text: "[[hold]]" } })
      const b = await runtime.start({ provider: "fake", cwd })
      await runtime.prompt({ session: b.id, prompt: { text: "b" } })
      expect(runtime.get(b.id).waiting).toBe(true)
    } finally {
      await close()
    }
    for (const bad of [0, 1.5, -1]) expect(() => limited(bad)).toThrow("whole number")
  })

  test("a default of four lets three sessions run together", async () => {
    const { runtime, cwd } = setup()
    const ids: string[] = []
    for (let i = 0; i < 3; i++) {
      const s = await runtime.start({ provider: "fake", cwd })
      ids.push(s.id)
      await runtime.prompt({ session: s.id, prompt: { text: "[[hold]]" } })
    }
    expect(ids.map((id) => runtime.get(id).state)).toEqual(["running", "running", "running"])
  })
})

describe("a limit", () => {
  test("never changes the account, signs in or out, or retries by itself", async () => {
    const { runtime, cwd, fake } = withSignIn("accountWithConsent")
    await signIn(runtime, ALICE, "account")
    let signIns = 0
    let signOuts = 0
    const realIn = fake.signIn!
    fake.signIn = (...a) => {
      signIns++
      return realIn(...a)
    }
    const realOut = fake.signOut.bind(fake)
    fake.signOut = () => {
      signOuts++
      return realOut()
    }
    const before = await runtime.listProviders()
    const s = await runtime.start({ provider: "fake", cwd }, ALICE)
    for (const n of [1, 2, 3]) {
      await runtime.prompt(
        { session: s.id, prompt: { text: `[[fail:rate limit reached: try again later ${n}]]` } },
        ALICE,
      )
      await until(runtime, s.id, (x) => x.state === "idle" && x.seq > 0 && !x.turn, "the turn to fail")
    }
    expect(signIns).toBe(0)
    expect(signOuts).toBe(0)
    expect(await runtime.listProviders()).toEqual(before)
    // Each prompt ran once: nothing started a turn again by itself, and the queue stays empty.
    const history = runtime.history({ session: s.id })
    expect(history.items.filter((i) => i.body.variant === "user").length).toBe(3)
    expect(runtime.get(s.id).queued).toBe(0)
  })
})
