// Signing in to a provider's CLI through the service: the scripted flow of the fake provider covers every step
// (a page and a code to enter, a code to paste back, the provider's new status, sign-out), and the Claude Code and
// Codex drivers run the same flow against the fake CLIs, which sign in and out in a state file.
import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { AgentsClient, type SignInEvent } from "@aiviarium/parrot-api"
import { MetaKeys, memPair, Session } from "@aiviarium/sparrow"
import type { ParrotError } from "../src/errors"
import { ClaudeProvider } from "../src/providers/claude"
import { CodexProvider } from "../src/providers/codex"
import { FAKE_SIGN_IN } from "../src/providers/fake"
import { serveConn } from "../src/serve"
import { folder, runtimeWith, setup, within } from "./helpers"

const code = (p: Promise<unknown>) =>
  p.then(
    () => "ok",
    (e: ParrotError) => e.code ?? e.message,
  )

/** Reads a sign-in's events one by one, as a client does. */
class Flow {
  readonly events: SignInEvent[] = []
  readonly stop = new AbortController()
  private readonly it: AsyncIterator<SignInEvent>
  constructor(stream: AsyncIterable<SignInEvent>) {
    this.it = stream[Symbol.asyncIterator]()
  }
  async next(): Promise<SignInEvent | undefined> {
    const r = await within(this.it.next(), "the next sign-in event")
    if (r.done) return undefined
    this.events.push(r.value)
    return r.value
  }
  async step() {
    const e = await this.next()
    if (e?.variant !== "step") throw new Error(`expected a step, got ${JSON.stringify(e)}`)
    return e.value
  }
}

describe("signing in to the fake provider", () => {
  test("goes through every step, and the provider is ready after", async () => {
    const { runtime } = setup({ fake: { signedOut: true } })
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    const flow = new Flow(runtime.signIn({ provider: "fake" }, new AbortController().signal))

    const page = await flow.step()
    expect(page.expectsCode).toBe(false)
    expect(page.auth).toMatchObject({ url: FAKE_SIGN_IN.url, code: FAKE_SIGN_IN.code })
    expect(page.auth.text).toContain("Open the page")

    const paste = await flow.step()
    expect(paste.expectsCode).toBe(true)
    expect(paste.auth.url).toBe(FAKE_SIGN_IN.url)
    expect(paste.id).not.toBe(page.id)
    await runtime.answerSignIn({ provider: "fake", step: paste.id, code: `  ${FAKE_SIGN_IN.paste}\n` })

    const done = await flow.next()
    expect(done).toMatchObject({ variant: "finished", value: { id: "fake", status: "ready" } })
    expect(await flow.next()).toBeUndefined()
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "ready" })
  })

  test("a wrong code fails the sign-in with what went wrong, and the provider stays signed out", async () => {
    const { runtime } = setup({ fake: { signedOut: true } })
    const flow = new Flow(runtime.signIn({ provider: "fake" }, new AbortController().signal))
    await flow.step()
    const paste = await flow.step()
    await runtime.answerSignIn({ provider: "fake", step: paste.id, code: "nope" })
    const e = await flow.next().catch((x: ParrotError) => x)
    expect(e).toMatchObject({ code: "failed_precondition" })
    expect((e as Error).message).toContain("the code is not the one the page shows")
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
  })

  test("answering a step that is not open, or twice, fails", async () => {
    const { runtime } = setup({ fake: { signedOut: true } })
    expect(await code(runtime.answerSignIn({ provider: "fake", step: "g_none", code: "x" }))).toBe(
      "failed_precondition",
    )
    const flow = new Flow(runtime.signIn({ provider: "fake" }, new AbortController().signal))
    await flow.step()
    const paste = await flow.step()
    expect(await code(runtime.answerSignIn({ provider: "fake", step: "g_none", code: "x" }))).toBe(
      "failed_precondition",
    )
    await runtime.answerSignIn({ provider: "fake", step: paste.id, code: FAKE_SIGN_IN.paste })
    expect(await code(runtime.answerSignIn({ provider: "fake", step: paste.id, code: "x" }))).toBe(
      "failed_precondition",
    )
  })

  test("starting again replaces a running sign-in, and ending the call cancels it", async () => {
    const { runtime } = setup({ fake: { signedOut: true } })
    const first = new Flow(runtime.signIn({ provider: "fake" }, new AbortController().signal))
    await first.step()
    const oldPaste = await first.step()
    const second = new Flow(runtime.signIn({ provider: "fake" }, new AbortController().signal))
    // The first one ended quietly when the second took its place, and its step takes no answer any more.
    await within(drain(first), "the first sign-in to end")
    expect(
      await code(runtime.answerSignIn({ provider: "fake", step: oldPaste.id, code: FAKE_SIGN_IN.paste })),
    ).toBe("failed_precondition")
    await second.step()
    const paste = await second.step()
    const ended = new AbortController()
    const third = new Flow(runtime.signIn({ provider: "fake" }, ended.signal))
    await third.step()
    ended.abort()
    await within(drain(third), "the sign-in to end after the call ended")
    expect(
      await code(runtime.answerSignIn({ provider: "fake", step: paste.id, code: FAKE_SIGN_IN.paste })),
    ).toBe("failed_precondition")
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
  })

  test("closing the runtime ends a running sign-in", async () => {
    const { runtime } = setup({ fake: { signedOut: true } })
    const flow = new Flow(runtime.signIn({ provider: "fake" }, new AbortController().signal))
    await flow.step()
    await runtime.close()
    await within(drain(flow), "the sign-in to end with the runtime")
  })

  test("signing out makes the provider signed out, and a provider without sign-in says so", async () => {
    const { runtime } = setup()
    expect(await runtime.signOut("fake")).toMatchObject({ id: "fake", status: "signedOut" })
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    expect(await code(runtime.signOut("nope"))).toBe("not_found")
    const none = runtimeWith([
      new ClaudeProvider({ command: [join(folder(), "no-claude")], configDir: folder() }),
    ])
    // Claude has sign-in, so a missing CLI fails when it runs, not up front.
    expect(await code(none.runtime.signOut("claude"))).not.toBe("ok")
  })
})

async function drain(flow: Flow) {
  while (await flow.next());
}

describe("signing in through the facet", () => {
  test("a client signs in over Sparrow, step by step", async () => {
    const { runtime } = setup({ fake: { signedOut: true } })
    const [nodeEnd, hubEnd] = memPair({ lingerMs: 10 })
    const accepted = Session.accept(hubEnd, { authenticate: () => "node:host.studio" })
    const node = await serveConn(nodeEnd, runtime, "host.studio.parrot", {
      scheme: "link",
      credentials: "test-link",
    })
    const hub = await accepted
    const client = new AgentsClient(
      {
        call: (facet, method, input, opts) =>
          hub.call(facet, method, input, {
            ...opts,
            metadata: new Map([[MetaKeys.principal, "user:alice"]]),
          }),
        stream: (facet, method, input, opts) => hub.stream(facet, method, input, opts),
      },
      "host.studio.parrot",
    )
    expect((await client.call("Providers.list", null))[0]).toMatchObject({ status: "signedOut" })
    const flow = new Flow(
      client.stream("Providers.signIn", { provider: "fake" }) as AsyncIterable<SignInEvent>,
    )
    await flow.step()
    const paste = await flow.step()
    await client.call("Providers.answerSignIn", {
      provider: "fake",
      step: paste.id,
      code: FAKE_SIGN_IN.paste,
    })
    expect(await flow.next()).toMatchObject({ variant: "finished", value: { status: "ready" } })
    expect(await client.call("Providers.signOut", "fake")).toMatchObject({ status: "signedOut" })
    expect(
      await client
        .call("Providers.answerSignIn", { provider: "fake", step: "g_x", code: "x" })
        .catch((e: { code?: string }) => e.code),
    ).toBe("failed_precondition")
    await node.close()
  })
})

const FAKE_CLAUDE = join(import.meta.dir, "../../parrot-agents/fake/claude/fake-claude.mjs")
const FAKE_CODEX = join(import.meta.dir, "../../parrot-agents/fake/codex/fake-codex.mjs")

describe("signing in to Claude Code", () => {
  function claude() {
    const state = join(folder(), "signed-in")
    const provider = new ClaudeProvider({
      command: [process.execPath, FAKE_CLAUDE],
      configDir: folder(),
      env: { FAKE_CLAUDE_HOME: folder(), FAKE_CLAUDE_STATE: state },
    })
    return { state, ...runtimeWith([provider]) }
  }

  test("opens the page, takes the pasted code on stdin, and is ready after; signing out undoes it", async () => {
    const { runtime, state } = claude()
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    const flow = new Flow(runtime.signIn({ provider: "claude" }, new AbortController().signal))
    const step = await flow.step()
    expect(step).toMatchObject({ expectsCode: true })
    expect(step.auth.url).toBe("https://example.com/fake-claude/oauth/authorize?code=true")
    await runtime.answerSignIn({ provider: "claude", step: step.id, code: "fake-code" })
    expect(await flow.next()).toMatchObject({ variant: "finished", value: { id: "claude", status: "ready" } })
    expect(existsSync(state)).toBe(true)
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "ready" })
    expect(await runtime.signOut("claude")).toMatchObject({ status: "signedOut" })
    expect(existsSync(state)).toBe(false)
  })

  test("a code the CLI refuses fails the sign-in with what the CLI said, with the code redacted", async () => {
    const { runtime, state } = claude()
    const flow = new Flow(runtime.signIn({ provider: "claude" }, new AbortController().signal))
    const step = await flow.step()
    await runtime.answerSignIn({ provider: "claude", step: step.id, code: "wrong-secret-code" })
    const e = (await flow.next().catch((x: ParrotError) => x)) as ParrotError
    expect(e.code).toBe("failed_precondition")
    // The fake CLI echoes the code it refused, as a real one may; the message does not.
    expect(e.message).toContain("Login failed: invalid code [code]")
    expect(e.message).not.toContain("wrong-secret-code")
    expect(existsSync(state)).toBe(false)
  })

  test("a CLI that is not there fails the sign-in, naming it", async () => {
    const { runtime } = runtimeWith([
      new ClaudeProvider({ command: [join(folder(), "no-claude")], configDir: folder() }),
    ])
    const flow = new Flow(runtime.signIn({ provider: "claude" }, new AbortController().signal))
    const e = (await flow.next().catch((x: ParrotError) => x)) as ParrotError
    expect(e.code).toBe("failed_precondition")
    expect(e.message).toContain("no-claude")
  })
})

describe("signing in to Codex", () => {
  test("shows the page and the code to enter, and is ready once the code was entered", async () => {
    const state = join(folder(), "signed-in")
    const provider = new CodexProvider({
      command: [process.execPath, FAKE_CODEX],
      home: folder(),
      env: { FAKE_CODEX_STATE: state, FAKE_CODEX_LOGIN_MS: "100" },
    })
    const { runtime } = runtimeWith([provider])
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    const flow = new Flow(runtime.signIn({ provider: "codex" }, new AbortController().signal))
    const step = await flow.step()
    expect(step.expectsCode).toBe(false)
    expect(step.auth).toMatchObject({ url: "https://example.com/fake-codex/device", code: "FAKE-12345" })
    expect(await flow.next()).toMatchObject({ variant: "finished", value: { id: "codex", status: "ready" } })
    expect(existsSync(state)).toBe(true)
    expect(await runtime.signOut("codex")).toMatchObject({ status: "signedOut" })
  })
})
