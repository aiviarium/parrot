// One person, one account: the service records who signed in to the subscription a CLI runs on, and only that
// person runs sessions on it. An API key is shared by everyone with use.

import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { AgentsClient, type SignInEvent } from "@aiviarium/parrot-api"
import { MetaKeys, memPair, Session, type SparrowError } from "@aiviarium/sparrow"
import { ClaudeProvider } from "../src/providers/claude"
import { FAKE_SIGN_IN } from "../src/providers/fake"
import type { Runtime } from "../src/runtime"
import { serveConn } from "../src/serve"
import { SqliteStore } from "../src/sqlite"
import { MemoryStore } from "../src/store"
import { folder, runtimeWith, setup } from "./helpers"

const ALICE = "user:alice"
const BOB = "user:bob"

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: { code?: string }) => e.code ?? String(e),
  )

/** Signs in to the fake provider the way a client does, answering each step, and ends with the last event. */
async function signIn(
  runtime: Runtime,
  principal: string,
  o: { method?: "account" | "key"; replace?: boolean },
): Promise<SignInEvent | undefined> {
  let last: SignInEvent | undefined
  const stream = runtime.signIn(
    { provider: "fake", ...(o.method ? { method: o.method } : {}), ...(o.replace ? { replace: true } : {}) },
    new AbortController().signal,
    principal,
  )
  for await (const e of stream) {
    last = e
    if (e.variant === "step" && e.value.expectsCode)
      await runtime.answerSignIn({
        provider: "fake",
        step: e.value.id,
        code: e.value.secret ? "sk-made-up-key" : FAKE_SIGN_IN.paste,
      })
  }
  return last
}

const signedOut = () => setup({ fake: { signedOut: true, keySignIn: true } })
const provider = async (runtime: Runtime) => (await runtime.listProviders())[0]!

describe("whose account a CLI runs on", () => {
  test("the person who signed in to a subscription is its owner, and the provider says so", async () => {
    const { runtime } = signedOut()
    expect(await signIn(runtime, ALICE, { method: "account" })).toMatchObject({
      variant: "finished",
      value: { status: "ready", credential: "account", owner: ALICE },
    })
    expect(await provider(runtime)).toMatchObject({ credential: "account", owner: ALICE })
  })

  test("another person gets permission_denied to start, prompt, resume and promote, and a sentence to act on", async () => {
    const { runtime, cwd } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    const mine = await runtime.start({ provider: "fake", cwd, prompt: { text: "hi" } }, ALICE)
    await runtime.prompt({ session: mine.id, prompt: { text: "more" } }, ALICE)
    expect(await code(runtime.resume(mine.id, ALICE))).not.toBe("permission_denied")

    expect(await code(runtime.start({ provider: "fake", cwd }, BOB))).toBe("permission_denied")
    expect(await code(runtime.prompt({ session: mine.id, prompt: { text: "mine now" } }, BOB))).toBe(
      "permission_denied",
    )
    expect(await code(runtime.resume(mine.id, BOB))).toBe("permission_denied")
    expect(await code(runtime.promote({ session: mine.id, item: "i_none" }, BOB))).toBe("permission_denied")
    const e = await runtime.start({ provider: "fake", cwd }, BOB).catch((x: Error) => x)
    expect((e as Error).message).toContain(ALICE)
    expect((e as Error).message).toContain("API key")
    // Nothing of Bob's reached the session.
    expect(runtime.get(mine.id).queued).toBe(0)
  })

  test("an API key belongs to nobody: everyone with use runs on it", async () => {
    const { runtime, cwd } = signedOut()
    expect(await signIn(runtime, ALICE, { method: "key" })).toMatchObject({
      variant: "finished",
      value: { credential: "apiKey" },
    })
    expect((await provider(runtime)).owner).toBeUndefined()
    for (const who of [ALICE, BOB]) {
      const s = await runtime.start({ provider: "fake", cwd }, who)
      await runtime.prompt({ session: s.id, prompt: { text: "hi" } }, who)
    }
  })

  test("a call with no principal is the host's own and is not held to an owner", async () => {
    const { runtime, cwd } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    await runtime.start({ provider: "fake", cwd }, "")
  })

  test("an account that nobody signed in to through the service has no owner, and is closed to everyone", async () => {
    const { runtime, cwd } = setup({ fake: { keySignIn: true } })
    expect(await provider(runtime)).toMatchObject({ credential: "account" })
    expect((await provider(runtime)).owner).toBeUndefined()
    const e = await runtime.start({ provider: "fake", cwd }, BOB).catch((x: Error) => x)
    expect(e).toMatchObject({ code: "permission_denied" })
    expect((e as Error).message).toContain("sign out and sign in again")
  })
})

describe("a credential the service can't tell", () => {
  test("is an account when the provider signs in: it has an owner, and others are refused", async () => {
    const { runtime, cwd } = setup({ fake: { signedOut: true } })
    const done = await signIn(runtime, ALICE, {})
    expect(done).toMatchObject({ variant: "finished", value: { status: "ready", owner: ALICE } })
    expect((done as { value: { credential?: string } }).value.credential).toBeUndefined()
    expect(await provider(runtime)).toMatchObject({ owner: ALICE })
    await runtime.start({ provider: "fake", cwd }, ALICE)
    expect(await code(runtime.start({ provider: "fake", cwd }, BOB))).toBe("permission_denied")
  })

  test("is nothing to own when the provider has no sign-in", async () => {
    const { runtime, cwd } = setup()
    for (const who of [ALICE, BOB]) await runtime.start({ provider: "fake", cwd }, who)
    expect((await provider(runtime)).owner).toBeUndefined()
  })
})

describe("signing in over someone's account", () => {
  test("another manager can't overwrite it without the owner signing out or replace", async () => {
    const { runtime, cwd } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    const e = await signIn(runtime, BOB, { method: "account" }).catch((x: Error) => x)
    expect(e).toMatchObject({ code: "failed_precondition" })
    expect((e as Error).message).toContain(ALICE)
    expect((e as Error).message).toContain("replace")
    expect(await provider(runtime)).toMatchObject({ owner: ALICE })
    // A key does not get round it either.
    expect(await signIn(runtime, BOB, { method: "key" }).catch((x: Error) => x.message)).toContain(ALICE)
    await runtime.start({ provider: "fake", cwd }, ALICE)
  })

  test("the owner signs in again without replace", async () => {
    const { runtime } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    expect(await signIn(runtime, ALICE, { method: "account" })).toMatchObject({ value: { owner: ALICE } })
  })

  test("replace hands the account to the manager who signed in, and the old owner is out", async () => {
    const { runtime, cwd } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    expect(await signIn(runtime, BOB, { method: "account", replace: true })).toMatchObject({
      value: { owner: BOB },
    })
    await runtime.start({ provider: "fake", cwd }, BOB)
    expect(await code(runtime.start({ provider: "fake", cwd }, ALICE))).toBe("permission_denied")
  })

  test("replacing with an API key leaves nobody an owner, and signing out forgets the owner", async () => {
    const { runtime, cwd } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    await signIn(runtime, BOB, { method: "key", replace: true })
    expect((await provider(runtime)).owner).toBeUndefined()
    await runtime.start({ provider: "fake", cwd }, ALICE)

    await signIn(runtime, ALICE, { method: "account", replace: true })
    expect(await provider(runtime)).toMatchObject({ owner: ALICE })
    expect(await runtime.signOut("fake")).toMatchObject({ status: "signedOut" })
    expect((await provider(runtime)).owner).toBeUndefined()
    // The next person to sign in owns it, with no one to wait for.
    expect(await signIn(runtime, BOB, { method: "account" })).toMatchObject({ value: { owner: BOB } })
  })

  test("prompts queued on one person's account wait for the next owner to send them on", async () => {
    const { runtime, cwd } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, ALICE)
    await runtime.prompt({ session: s.id, prompt: { text: "later" }, delivery: "queue" }, ALICE)
    expect(runtime.get(s.id)).toMatchObject({ queued: 1, queuePaused: false })
    await signIn(runtime, BOB, { method: "account", replace: true })
    expect(runtime.get(s.id)).toMatchObject({ queued: 1, queuePaused: true })
    expect(await code(runtime.resume(s.id, ALICE))).toBe("permission_denied")
  })

  test("the first sign-in pauses nothing, and an account that goes away pauses what waits", async () => {
    const store = new MemoryStore()
    const { runtime, cwd } = setup({ fake: { keySignIn: true }, store })
    const s = await runtime.start({ provider: "fake", cwd, prompt: { text: "[[hold]]" } }, "")
    await runtime.prompt({ session: s.id, prompt: { text: "later" }, delivery: "queue" }, "")
    // The account has no owner yet: the first person to sign in to it takes nothing from anyone.
    await signIn(runtime, ALICE, { method: "account" })
    expect(runtime.get(s.id)).toMatchObject({ queued: 1, queuePaused: false })
    await runtime.signOut("fake")
    expect(runtime.get(s.id)).toMatchObject({ queued: 1, queuePaused: true })
  })

  test("a failed or cancelled sign-in changes no owner", async () => {
    const { runtime } = signedOut()
    await signIn(runtime, ALICE, { method: "account" })
    const stream = runtime.signIn(
      { provider: "fake", method: "account", replace: true },
      new AbortController().signal,
      BOB,
    )
    const e = await (async () => {
      for await (const ev of stream)
        if (ev.variant === "step" && ev.value.expectsCode)
          await runtime.answerSignIn({ provider: "fake", step: ev.value.id, code: "wrong" })
    })().catch((x: Error) => x)
    expect(e).toMatchObject({ code: "failed_precondition" })
    expect((await provider(runtime)).owner).toBe(ALICE)
  })
})

describe("the owner is kept", () => {
  test("a service that restarts still knows whose account it is", async () => {
    const store = new MemoryStore()
    const first = setup({ fake: { signedOut: true, keySignIn: true }, store })
    await signIn(first.runtime, ALICE, { method: "account" })
    // The CLI keeps its sign-in, as a real one does; the service has to remember whose it is.
    const second = setup({ fake: { keySignIn: true }, store })
    expect(await provider(second.runtime)).toMatchObject({ credential: "account", owner: ALICE })
    expect(await code(second.runtime.start({ provider: "fake", cwd: second.cwd }, BOB))).toBe(
      "permission_denied",
    )
    await second.runtime.start({ provider: "fake", cwd: second.cwd }, ALICE)
  })

  test("in the database too", async () => {
    const path = join(folder(), "parrot.db")
    const first = new SqliteStore(path)
    first.putAccount({ provider: "fake", principal: ALICE, since: new Date(1_700_000_000_000) })
    first.putAccount({ provider: "other", principal: BOB, since: new Date(1_700_000_001_000) })
    first.removeAccount("other")
    first.close()
    const second = new SqliteStore(path)
    expect(second.accounts()).toEqual([
      { provider: "fake", principal: ALICE, since: new Date(1_700_000_000_000) },
    ])
    second.close()
  })
})

describe("over Sparrow", () => {
  test("the hub's principal decides, and a refusal is permission_denied", async () => {
    const { runtime, cwd } = signedOut()
    const [nodeEnd, hubEnd] = memPair({ lingerMs: 10 })
    const accepted = Session.accept(hubEnd, { authenticate: () => "node:host.studio" })
    const node = await serveConn(nodeEnd, runtime, "host.studio.parrot", {
      scheme: "link",
      credentials: "test-link",
    })
    const hub = await accepted
    const as = (principal: string) =>
      new AgentsClient(
        {
          call: (facet, method, input, opts) =>
            hub.call(facet, method, input, { ...opts, metadata: new Map([[MetaKeys.principal, principal]]) }),
          stream: (facet, method, input, opts) =>
            hub.stream(facet, method, input, {
              ...opts,
              metadata: new Map([[MetaKeys.principal, principal]]),
            }),
        },
        "host.studio.parrot",
      )
    const [alice, bob] = [as(ALICE), as(BOB)]
    const flow = alice.stream("Providers.signIn", { provider: "fake", method: "account" })
    for await (const e of flow as AsyncIterable<SignInEvent>)
      if (e.variant === "step" && e.value.expectsCode)
        await alice.call("Providers.answerSignIn", {
          provider: "fake",
          step: e.value.id,
          code: FAKE_SIGN_IN.paste,
        })
    expect((await bob.call("Providers.list", null))[0]).toMatchObject({ owner: ALICE })
    const s = await alice.call("Sessions.start", { provider: "fake", cwd })
    await alice.call("Sessions.prompt", { session: s.id, prompt: { text: "hi" } })
    const status = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: SparrowError) => e.code,
      )
    expect(await status(bob.call("Sessions.start", { provider: "fake", cwd }))).toBe("permission_denied")
    expect(await status(bob.call("Sessions.prompt", { session: s.id, prompt: { text: "x" } }))).toBe(
      "permission_denied",
    )
    expect(await status(bob.call("Sessions.resume", s.id))).toBe("permission_denied")
    await node.close()
  })
})

describe("the account the CLI says it is signed in to", () => {
  const FAKE_CLAUDE = join(import.meta.dir, "../../parrot-agents/fake/claude/fake-claude.mjs")

  function claude() {
    const state = join(folder(), "signed-in")
    const provider = new ClaudeProvider({
      command: [process.execPath, FAKE_CLAUDE],
      configDir: folder(),
      env: {
        FAKE_CLAUDE_HOME: folder(),
        FAKE_CLAUDE_STATE: state,
        FAKE_CLAUDE_LOGIN_AS: "alice@example.com",
      },
    })
    const store = new MemoryStore()
    const { runtime, cwd } = runtimeWith([provider], store)
    return { runtime, cwd, provider, state, store }
  }

  async function signInAs(runtime: Runtime, principal: string) {
    for await (const e of runtime.signIn(
      { provider: "claude", method: "account" },
      new AbortController().signal,
      principal,
    ))
      if (e.variant === "step" && e.value.expectsCode)
        await runtime.answerSignIn({ provider: "claude", step: e.value.id, code: "fake-code" })
  }

  const owner = async (runtime: Runtime) => (await runtime.listProviders())[0]!.owner

  test("the owner is bound to a digest of what the status reports, never to the email", async () => {
    const { runtime, store } = claude()
    await signInAs(runtime, ALICE)
    expect(await owner(runtime)).toBe(ALICE)
    const [record] = store.accounts()
    expect(record!.identity).toMatch(/^[0-9a-f]{64}$/)
    expect(record!.identity).not.toContain("example")
  })

  test("a sign-in again outside the service as another account leaves the account nobody's", async () => {
    const { runtime, cwd, provider, state } = claude()
    await signInAs(runtime, ALICE)
    await runtime.start({ provider: "claude", cwd }, ALICE)
    writeFileSync(state, "bob@example.com\n")
    // The identity is asked again after a few seconds; a refresh stands for that.
    provider.refresh()
    expect(await owner(runtime)).toBeUndefined()
    const e = await runtime.start({ provider: "claude", cwd }, ALICE).catch((x: Error) => x)
    expect(e).toMatchObject({ code: "permission_denied" })
    expect((e as Error).message).toContain("signed in to again outside it")
    expect(await code(runtime.start({ provider: "claude", cwd }, BOB))).toBe("permission_denied")
    // A manager signs in through the service, with no replace to ask for: nobody owned the account.
    await signInAs(runtime, BOB)
    expect(await owner(runtime)).toBe(BOB)
  })

  test("a sign-in again as the same account keeps the owner", async () => {
    const { runtime, cwd, provider, state } = claude()
    await signInAs(runtime, ALICE)
    writeFileSync(state, "Alice@Example.com\n")
    provider.refresh()
    expect(await owner(runtime)).toBe(ALICE)
    await runtime.start({ provider: "claude", cwd }, ALICE)
  })

  test("a CLI that names no account is held to its owner as before", async () => {
    const { runtime, provider, state } = claude()
    await signInAs(runtime, ALICE)
    writeFileSync(state, "signed in\n")
    provider.refresh()
    expect(await owner(runtime)).toBe(ALICE)
  })
})

describe("the identity in the database", () => {
  test("is kept, and a database from before the column gets it", () => {
    const path = join(folder(), "parrot.db")
    const old = new Database(path)
    old.exec(
      "CREATE TABLE accounts (provider TEXT PRIMARY KEY, principal TEXT NOT NULL, since INTEGER NOT NULL)",
    )
    old.run("INSERT INTO accounts VALUES ('fake', 'user:alice', 1700000000000)")
    old.close()
    const store = new SqliteStore(path)
    expect(store.accounts()).toEqual([
      { provider: "fake", principal: ALICE, since: new Date(1_700_000_000_000) },
    ])
    store.putAccount({
      provider: "claude",
      principal: BOB,
      since: new Date(1_700_000_001_000),
      identity: "ab12",
    })
    store.close()
    const again = new SqliteStore(path)
    expect(again.accounts().find((a) => a.provider === "claude")).toMatchObject({ identity: "ab12" })
    again.close()
  })
})
