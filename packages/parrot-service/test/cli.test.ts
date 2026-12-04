// The parrot command as a parent process starts it: serving on standard input and output.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { AgentsClient, agentsDocument, agentsInterface, type Event } from "@aiviarium/parrot-api"
import { cbor, Session } from "@aiviarium/sparrow"
import { spawn } from "@aiviarium/sparrow/pipe"
import { folder, Model, within } from "./helpers"

const CLI = join(import.meta.dir, "../src/cli.ts")

describe("parrot serve --stdio", () => {
  test("serves the facet to its parent until the parent ends the session", async () => {
    const cwd = folder()
    const state = folder()
    const { conn, exited } = spawn(
      process.execPath,
      [CLI, "serve", "--stdio", "--provider", "fake", "--state-dir", state],
      {
        killAfterMs: 5_000,
      },
    )
    const parent = await within(Session.accept(conn, {}), "the handshake")
    const client = new AgentsClient(parent, "parrot")
    expect((await client.call("Providers.list", null)).map((p) => p.id)).toEqual(["fake"])
    const s = await client.call("Sessions.start", {
      provider: "fake",
      cwd,
      prompt: { text: "[[text:ready]]" },
    })
    const ac = new AbortController()
    const m = new Model(
      client.stream("Sessions.watch", { session: s.id }, { signal: ac.signal }) as AsyncIterable<Event>,
    )
    await m.until((x) => x.texts().includes("ready") && x.session?.state === "idle", "the turn")
    ac.abort()
    // A call after the cancel returns once the service has ended the watch, so closing leaves nothing open.
    await client.call("Providers.list", null)
    await parent.close()
    expect(await within(exited, "the service to exit")).toEqual({ code: 0, signal: null })
  })
})

describe("parrot serve --fake-sign-in", () => {
  test("starts the fake provider signed out, and a client signs it in", async () => {
    const { conn, exited } = spawn(
      process.execPath,
      [CLI, "serve", "--stdio", "--memory", "--provider", "fake", "--fake-sign-in"],
      { killAfterMs: 5_000 },
    )
    const parent = await within(Session.accept(conn, {}), "the handshake")
    const client = new AgentsClient(parent, "parrot")
    const [fake] = await client.call("Providers.list", null)
    expect(fake).toMatchObject({ id: "fake", status: "signedOut" })
    expect(fake?.signInMethods?.map((m) => m.id)).toEqual(["account", "key"])
    const steps = client
      .stream("Providers.signIn", { provider: "fake", method: "account" })
      [Symbol.asyncIterator]()
    await within(steps.next(), "the page to open")
    const paste = await within(steps.next(), "the code to paste")
    if (paste.done || paste.value.variant !== "step") throw new Error("expected a step")
    await client.call("Providers.answerSignIn", {
      provider: "fake",
      step: paste.value.value.id,
      code: "fake-code",
    })
    expect((await within(steps.next(), "the end")).value).toMatchObject({
      variant: "finished",
      value: { status: "ready" },
    })
    await parent.close()
    expect(await within(exited, "the service to exit")).toEqual({ code: 0, signal: null })
  })
})

describe("an agent in a terminal", () => {
  const serve = (...args: string[]) =>
    spawn(process.execPath, [CLI, "serve", "--stdio", "--memory", ...args], {
      env: { ...process.env, ROOKERY_NODE: "host.test" },
      killAfterMs: 5_000,
    })

  test("named fake is its own provider, not the fake one", async () => {
    const { conn, exited } = serve("--terminal", "fake=tool")
    const parent = await within(Session.accept(conn, {}), "the handshake")
    const client = new AgentsClient(parent, "parrot")
    const providers = await client.call("Providers.list", null)
    expect(providers.map((p) => p.id)).toContain("fake")
    expect(providers.find((p) => p.id === "fake")!.features).toEqual(["interrupt"])
    await parent.close()
    await within(exited, "the service to exit")
  })

  test("sharing an id with another provider is refused", async () => {
    const { exited } = serve("--terminal", "fake=tool", "--fake")
    expect((await within(exited, "the service to exit")).code).not.toBe(0)
  })
})

describe("parrot interface", () => {
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, CLI, ...args], { stdout: "pipe", stderr: "pipe" })
    const [out, code] = await Promise.all([new Response(p.stdout).bytes(), p.exited])
    return { out, code }
  }

  test("writes the interface document, or its hash", async () => {
    const doc = await run("interface")
    expect(doc.code).toBe(0)
    expect(Buffer.from(doc.out).equals(Buffer.from(agentsDocument()))).toBe(true)
    const hash = await run("interface", "--hash")
    expect(new TextDecoder().decode(hash.out)).toBe(`${agentsInterface.hash}\n`)
    const ext = await run("interface", "--ref-interfaces")
    const list = cbor.decode(Buffer.from(new TextDecoder().decode(ext.out).trim(), "hex")) as Uint8Array[]
    expect(Buffer.from(list[0]!).equals(Buffer.from(agentsDocument()))).toBe(true)
  })

  test("serve refuses to start without a place to serve", async () => {
    expect((await run("serve")).code).toBe(2)
    expect((await run("serve", "--hub", "ws://192.0.2.1:9/sparrow/ws")).code).toBe(2)
  })
})
