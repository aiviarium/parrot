// Signing in to a provider's CLI through the service: the scripted flow of the fake provider covers every step
// (a page and a code to enter, a code to paste back, the provider's new status, sign-out), and the Claude Code and
// Codex drivers run the same flow against the fake CLIs, which sign in and out in a state file.
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { AgentsClient, type SignInEvent } from "@aiviarium/parrot-api"
import { MetaKeys, memPair, Session } from "@aiviarium/sparrow"
import type { ParrotError } from "../src/errors"
import { ClaudeProvider } from "../src/providers/claude"
import { CodexProvider } from "../src/providers/codex"
import { FAKE_SIGN_IN } from "../src/providers/fake"
import { OpencodeProvider } from "../src/providers/opencode"
import { PiProvider } from "../src/providers/pi"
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
    const flow = signIn(runtime, "claude", "account")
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
    const flow = signIn(runtime, "claude", "account")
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
    // A CLI that is not there lists no ways to sign in, so the sign-in names none.
    const flow = signIn(runtime, "claude")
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
    const flow = signIn(runtime, "codex", "account")
    const step = await flow.step()
    expect(step.expectsCode).toBe(false)
    expect(step.auth).toMatchObject({ url: "https://example.com/fake-codex/device", code: "FAKE-12345" })
    expect(await flow.next()).toMatchObject({ variant: "finished", value: { id: "codex", status: "ready" } })
    expect(existsSync(state)).toBe(true)
    expect(await runtime.signOut("codex")).toMatchObject({ status: "signedOut" })
  })
})

const FAKE_PI = join(import.meta.dir, "../../parrot-agents/fake/fake-pi.mjs")
const FAKE_OPENCODE = join(import.meta.dir, "../../parrot-agents/fake/fake-opencode.mjs")

const signIn = (
  runtime: {
    signIn: (i: { provider: string; method?: string }, s: AbortSignal) => AsyncIterable<SignInEvent>
  },
  provider: string,
  method?: string,
) => new Flow(runtime.signIn({ provider, ...(method ? { method } : {}) }, new AbortController().signal))

describe("the ways to sign in", () => {
  test("a provider that lists some takes one of them, and one that lists none takes none", async () => {
    const fake = setup({ fake: { signedOut: true } })
    const agentDir = folder()
    const { runtime } = runtimeWith([
      new PiProvider({ command: [process.execPath, FAKE_PI], agentDir, env: { FAKE_PI_NEEDS_AUTH: "1" } }),
      new ClaudeProvider({
        command: [process.execPath, FAKE_CLAUDE],
        configDir: folder(),
        env: { FAKE_CLAUDE_HOME: folder() },
      }),
    ])
    const [pi, claude] = await runtime.listProviders()
    // No sign-in to a Claude or ChatGPT plan: only OpenRouter's account sign-in, which ends in a key, and keys.
    expect(pi!.signInMethods!.map((m) => m.id)).toEqual([
      "openrouter",
      "anthropic/key",
      "openai/key",
      "openrouter/key",
    ])
    expect(claude!.signInMethods!.map((m) => m.id)).toEqual(["account", "key"])
    expect((await fake.runtime.listProviders())[0]!.signInMethods).toBeUndefined()

    const none = await signIn(runtime, "pi")
      .next()
      .catch((e: ParrotError) => e)
    expect(none).toMatchObject({ code: "failed_precondition" })
    expect((none as Error).message).toContain("openrouter, anthropic/key")
    const unknown = await signIn(runtime, "pi", "nope")
      .next()
      .catch((e: ParrotError) => e)
    expect(unknown).toMatchObject({ code: "failed_precondition" })
    const extra = await signIn(fake.runtime, "fake", "anthropic")
      .next()
      .catch((e: ParrotError) => e)
    expect(extra).toMatchObject({ code: "failed_precondition" })
    expect((extra as Error).message).toContain("no sign-in method anthropic")
  })

  test("an empty code is refused", async () => {
    const { runtime } = setup({ fake: { signedOut: true } })
    const flow = signIn(runtime, "fake")
    await flow.step()
    const paste = await flow.step()
    expect(await code(runtime.answerSignIn({ provider: "fake", step: paste.id, code: " \n" }))).toBe(
      "invalid_argument",
    )
    // The step still waits for a code.
    await runtime.answerSignIn({ provider: "fake", step: paste.id, code: FAKE_SIGN_IN.paste })
    expect(await flow.next()).toMatchObject({ variant: "finished" })
  })
})

describe("signing in to Pi", () => {
  function pi() {
    const agentDir = folder()
    const provider = new PiProvider({
      command: [process.execPath, FAKE_PI],
      agentDir,
      env: { FAKE_PI_NEEDS_AUTH: "1", FAKE_PI_LOGIN_MS: "100" },
    })
    return { agentDir, ...runtimeWith([provider]) }
  }

  test("to OpenRouter: the page, a pasted address on the terminal's input, and Pi has models after", async () => {
    const { runtime, agentDir } = pi()
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    expect((await runtime.listProviders())[0]!.detail).toContain("pi auth login <provider>")
    const flow = signIn(runtime, "pi", "openrouter")
    const step = await flow.step()
    expect(step.expectsCode).toBe(true)
    expect(step.auth.url).toStartWith("https://example.com/fake-pi/openrouter/auth")
    await runtime.answerSignIn({
      provider: "pi",
      step: step.id,
      code: "http://localhost:3000/callback?code=fake-code",
    })
    expect(await flow.next()).toMatchObject({
      variant: "finished",
      value: { id: "pi", status: "ready", credential: "apiKey" },
    })
    expect(Object.keys(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")))).toEqual(["openrouter"])
  })

  test("a refused address fails the sign-in, with its code and the pieces of it redacted", async () => {
    const { runtime } = pi()
    const flow = signIn(runtime, "pi", "openrouter")
    const step = await flow.step()
    await runtime.answerSignIn({
      provider: "pi",
      step: step.id,
      code: "http://localhost:3000/callback?code=wrong-secret-code&state=abc123xyz",
    })
    const e = (await flow.next().catch((x: ParrotError) => x)) as ParrotError
    expect(e.code).toBe("failed_precondition")
    expect(e.message).toContain("Login failed")
    expect(e.message).not.toContain("wrong-secret-code")
    expect(e.message).not.toContain("abc123xyz")
  })

  test("the Claude and ChatGPT plan sign-ins Pi has are not offered", async () => {
    const { runtime } = pi()
    for (const method of ["anthropic", "openai-codex", "openai"])
      expect(
        await signIn(runtime, "pi", method)
          .next()
          .catch((e: ParrotError) => e.code),
      ).toBe("failed_precondition")
  })

  test("signing out removes the credentials of the model providers the service signs in to", async () => {
    const { runtime, agentDir } = pi()
    const flow = signIn(runtime, "pi", "openrouter")
    const step = await flow.step()
    await runtime.answerSignIn({
      provider: "pi",
      step: step.id,
      code: "http://localhost:3000/callback?code=fake-code",
    })
    await flow.next()
    expect(await runtime.signOut("pi")).toMatchObject({ status: "signedOut" })
    expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))).toEqual({})
  })
})

describe("signing in to opencode", () => {
  function opencode() {
    const home = folder()
    const provider = new OpencodeProvider({
      command: [process.execPath, FAKE_OPENCODE],
      env: { FAKE_OPENCODE_HOME: home, FAKE_OPENCODE_LOGIN_MS: "100" },
    })
    return { home, ...runtimeWith([provider]) }
  }
  test("lists API keys only: no sign-in to a ChatGPT or Copilot plan", async () => {
    const [p] = await opencode().runtime.listProviders()
    expect(p!.signInMethods!.map((m) => m.id)).toEqual(["anthropic/key", "openai/key"])
  })

  test("refuses the plan sign-ins opencode has, and starts no login for them", async () => {
    const { runtime, home } = opencode()
    for (const method of ["openai/chatgpt-headless", "github-copilot/device"])
      expect(
        await signIn(runtime, "opencode", method)
          .next()
          .catch((e: ParrotError) => e.code),
      ).toBe("failed_precondition")
    expect(existsSync(join(home, "credentials.list"))).toBe(false)
  })
})

// A made-up key. What the CLIs and the files hold is checked against it, and so is everything the service says.
const KEY = "sk-made-up-0123456789"

/** Every place a key could leak to: what the client is told, and what an error says. */
const leaks = (flow: Flow) => JSON.stringify(flow.events).includes(KEY)

/** Signs in with an API key: the step that asks for it takes a secret and nothing else. */
async function giveKey(runtime: ReturnType<typeof runtimeWith>["runtime"], flow: Flow, provider: string) {
  const step = await flow.step()
  expect(step).toMatchObject({ expectsCode: true, secret: true })
  expect(step.auth.url).toBeUndefined()
  await runtime.answerSignIn({ provider, step: step.id, code: `${KEY}\n` })
}

describe("signing in with an API key", () => {
  test("asks for a secret, and the provider says it is signed in by key until it is signed out", async () => {
    const { runtime, fake } = setup({ fake: { signedOut: true, keySignIn: true } })
    const flow = signIn(runtime, "fake", "key")
    await giveKey(runtime, flow, "fake")
    expect(await flow.next()).toMatchObject({
      variant: "finished",
      value: { id: "fake", status: "ready", credential: "apiKey" },
    })
    expect(fake.key).toBe(KEY)
    expect(leaks(flow)).toBe(false)
    expect(await runtime.signOut("fake")).toMatchObject({ status: "signedOut" })
    expect((await runtime.listProviders())[0]!.credential).toBeUndefined()
    expect(fake.key).toBeUndefined()
  })

  test("signing in with the account says so", async () => {
    const { runtime } = setup({ fake: { signedOut: true, keySignIn: true } })
    const flow = signIn(runtime, "fake", "account")
    await flow.step()
    const paste = await flow.step()
    await runtime.answerSignIn({ provider: "fake", step: paste.id, code: FAKE_SIGN_IN.paste })
    expect(await flow.next()).toMatchObject({ value: { credential: "account" } })
  })

  test("a key that is not one word fails the sign-in without saying what it was", async () => {
    const { runtime, fake } = setup({ fake: { signedOut: true, keySignIn: true } })
    const flow = signIn(runtime, "fake", "key")
    const step = await flow.step()
    await runtime.answerSignIn({ provider: "fake", step: step.id, code: "sk-made up\nline" })
    const e = (await flow.next().catch((x: ParrotError) => x)) as ParrotError
    expect(e.code).toBe("failed_precondition")
    expect(e.message).toContain("an API key is one word")
    expect(e.message).not.toContain("made up")
    expect(fake.key).toBeUndefined()
  })

  test("a client that signs in over Sparrow sends the key as an answer, and sees it nowhere", async () => {
    const { runtime } = setup({ fake: { signedOut: true, keySignIn: true } })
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
    const [fake] = await client.call("Providers.list", null)
    expect(fake!.signInMethods!.map((m) => m.id)).toEqual(["account", "key"])
    const flow = new Flow(
      client.stream("Providers.signIn", { provider: "fake", method: "key" }) as AsyncIterable<SignInEvent>,
    )
    const step = await flow.step()
    expect(step.secret).toBe(true)
    await client.call("Providers.answerSignIn", { provider: "fake", step: step.id, code: KEY })
    expect(await flow.next()).toMatchObject({ variant: "finished", value: { credential: "apiKey" } })
    expect(leaks(flow)).toBe(false)
    await node.close()
  })
})

describe("signing in to Claude Code with an API key", () => {
  function claude() {
    const dir = folder()
    const file = join(dir, "config", "agents.env")
    const provider = new ClaudeProvider({
      command: [process.execPath, FAKE_CLAUDE],
      configDir: folder(),
      env: { FAKE_CLAUDE_HOME: folder(), FAKE_CLAUDE_SIGNED_OUT: "1", PARROT_AGENT_KEYS: file },
    })
    return { file, provider, ...runtimeWith([provider]) }
  }

  test("keeps the key where only the agent account reads it, and gives it to the CLI", async () => {
    const { runtime, file, provider } = claude()
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    const flow = signIn(runtime, "claude", "key")
    await giveKey(runtime, flow, "claude")
    expect(await flow.next()).toMatchObject({
      variant: "finished",
      value: { id: "claude", status: "ready", credential: "apiKey" },
    })
    expect(readFileSync(file, "utf8")).toBe(`ANTHROPIC_API_KEY=${KEY}\n`)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(file)).mode & 0o777).toBe(0o700)
    expect(provider.env().ANTHROPIC_API_KEY).toBe(KEY)
    expect(leaks(flow)).toBe(false)
  })

  test("signing out removes the key", async () => {
    const { runtime, file } = claude()
    const flow = signIn(runtime, "claude", "key")
    await giveKey(runtime, flow, "claude")
    await flow.next()
    expect(await runtime.signOut("claude")).toMatchObject({ status: "signedOut" })
    expect(existsSync(file)).toBe(false)
  })

  test("a cancelled or failed sign-in to an account keeps the key, and a finished one removes it", async () => {
    const { runtime, file } = claude()
    const keyed = signIn(runtime, "claude", "key")
    await giveKey(runtime, keyed, "claude")
    await keyed.next()

    // Cancelled while it waits for the code.
    const cancelled = signIn(runtime, "claude", "account")
    await cancelled.step()
    cancelled.stop.abort()
    expect(existsSync(file)).toBe(true)

    // Refused code.
    const refused = signIn(runtime, "claude", "account")
    const step = await refused.step()
    await runtime.answerSignIn({ provider: "claude", step: step.id, code: "wrong-code" })
    expect(await refused.next().catch((e: ParrotError) => e.code)).toBe("failed_precondition")
    expect(readFileSync(file, "utf8")).toBe(`ANTHROPIC_API_KEY=${KEY}\n`)

    // The right code: the account is signed in, and the key no longer takes its place.
    const done = signIn(runtime, "claude", "account")
    const paste = await done.step()
    await runtime.answerSignIn({ provider: "claude", step: paste.id, code: "fake-code" })
    expect(await done.next()).toMatchObject({ variant: "finished" })
    expect(existsSync(file)).toBe(false)
  })
})

describe("signing in to Codex with an API key", () => {
  function codex(env: Record<string, string> = {}) {
    const state = join(folder(), "signed-in")
    const provider = new CodexProvider({
      command: [process.execPath, FAKE_CODEX],
      home: folder(),
      env: { FAKE_CODEX_STATE: state, FAKE_CODEX_LOGIN_MS: "100", ...env },
    })
    return { state, ...runtimeWith([provider]) }
  }

  test("hands the key to `codex login --with-api-key` on its input, and is signed in by key after", async () => {
    const { runtime, state } = codex()
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    const flow = signIn(runtime, "codex", "key")
    await giveKey(runtime, flow, "codex")
    expect(await flow.next()).toMatchObject({
      variant: "finished",
      value: { id: "codex", status: "ready", credential: "apiKey" },
    })
    // The fake CLI keeps what it read from its standard input.
    expect(readFileSync(state, "utf8")).toBe(`api key: ${KEY}\n`)
    expect(leaks(flow)).toBe(false)
    expect(await runtime.signOut("codex")).toMatchObject({ status: "signedOut" })
    expect(existsSync(state)).toBe(false)
  })

  test("signing in with the account says so", async () => {
    const { runtime } = codex()
    const flow = signIn(runtime, "codex", "account")
    await flow.step()
    expect(await flow.next()).toMatchObject({ value: { credential: "account" } })
  })

  test("a key the CLI refuses fails the sign-in with the key left out of what it said", async () => {
    const { runtime } = codex({ FAKE_CODEX_REJECT_KEY: "1" })
    const flow = signIn(runtime, "codex", "key")
    await giveKey(runtime, flow, "codex")
    const e = (await flow.next().catch((x: ParrotError) => x)) as ParrotError
    expect(e.code).toBe("failed_precondition")
    expect(e.message).toContain("Invalid API key: [code]")
    expect(e.message).not.toContain(KEY)
  })
})

describe("signing in to Pi with an API key", () => {
  test("types the key at the line that asks for it, and Pi keeps it for the model provider", async () => {
    const agentDir = folder()
    const provider = new PiProvider({
      command: [process.execPath, FAKE_PI],
      agentDir,
      env: { FAKE_PI_NEEDS_AUTH: "1" },
    })
    const { runtime } = runtimeWith([provider])
    expect((await runtime.listProviders())[0]).toMatchObject({ status: "signedOut" })
    const flow = signIn(runtime, "pi", "openrouter/key")
    await giveKey(runtime, flow, "pi")
    expect(await flow.next()).toMatchObject({
      variant: "finished",
      value: { id: "pi", status: "ready", credential: "apiKey" },
    })
    expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))).toEqual({
      openrouter: { type: "api_key", key: KEY },
    })
    expect(leaks(flow)).toBe(false)
    expect(await runtime.signOut("pi")).toMatchObject({ status: "signedOut" })
    expect(JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8"))).toEqual({})
  })
})

describe("signing in to opencode with an API key", () => {
  test("types the key at the prompt, and opencode lists the credential as a key until it is removed", async () => {
    const home = folder()
    const provider = new OpencodeProvider({
      command: [process.execPath, FAKE_OPENCODE],
      env: { FAKE_OPENCODE_HOME: home },
    })
    const { runtime } = runtimeWith([provider])
    const flow = signIn(runtime, "opencode", "anthropic/key")
    await giveKey(runtime, flow, "opencode")
    expect(await flow.next()).toMatchObject({
      variant: "finished",
      value: { id: "opencode", credential: "apiKey" },
    })
    expect(JSON.parse(readFileSync(join(home, "credentials.list"), "utf8"))).toMatchObject([
      { integration: "anthropic", method: "key", key: KEY },
    ])
    expect(leaks(flow)).toBe(false)
    expect((await runtime.signOut("opencode")).credential).toBeUndefined()
    expect(JSON.parse(readFileSync(join(home, "credentials.list"), "utf8"))).toEqual([])
  })
})
