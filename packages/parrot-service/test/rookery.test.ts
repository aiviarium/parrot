// The terminal provider against a real Rookery host: Rookery's dev host (webdev) runs the service as a feature's
// service, as rookeryd does, and a scripted agent runs in a real terminal that the host's own profile reads. A
// client reaches the service through the hub as a person would. scripts/test-rookery.sh builds webdev from
// deps/rookery and runs this file; without PARROT_WEBDEV it skips.
//
// The tests wait on what the service and the host report, never on a clock.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AgentsClient, agentsFacets, type Event } from "@aiviarium/parrot-api"
import { connectWebSocket, Session } from "@aiviarium/sparrow"
import { folder, idleAfter, Model, within } from "./helpers"

const WEBDEV = process.env.PARROT_WEBDEV
const CLI = join(import.meta.dir, "../src/cli.ts")
const INTERFACE = join(import.meta.dir, "../../../rookery-plugin/interfaces/parrot.agents.cbor")
const LABEL = "parrot.session"

setDefaultTimeout(30_000)

interface Info {
  url: string
  owner: string
  host: string
  fakeAgent: string
}

/** What webdev printed once it was up, and a way to stop it. */
async function startWebdev(bin: string, args: string[]) {
  const child = Bun.spawn([bin, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  let err = ""
  void (async () => {
    for await (const chunk of child.stderr) err += new TextDecoder().decode(chunk)
  })()
  const reader = child.stdout.getReader()
  let buf = ""
  const line = (async () => {
    for (;;) {
      const nl = buf.indexOf("\n")
      if (nl >= 0) return buf.slice(0, nl)
      const { done, value } = await reader.read()
      if (done) throw new Error(`webdev exited before it was up:\n${err}`)
      buf += new TextDecoder().decode(value)
    }
  })()
  const info = JSON.parse(await within(line, "webdev to start", 90_000)) as Info
  const stop = async () => {
    child.kill("SIGTERM")
    // It removes its state directory once everything in it has stopped.
    await within(child.exited, "webdev to stop", 15_000).catch(() => child.kill("SIGKILL"))
  }
  return { info, stop, stderr: () => err }
}

describe.skipIf(!WEBDEV)("on a Rookery host", () => {
  let stop: () => Promise<void> = async () => {}
  let session: Session
  let client: AgentsClient
  let hostNode = ""
  let agentDir = ""

  beforeAll(async () => {
    // Not folder(): that is removed after each test, and the agent has to last for all of them.
    agentDir = realpathSync(mkdtempSync(join(tmpdir(), "parrot-agent-")))
    // webdev splits -service at spaces, so no path in it may hold one.
    for (const p of [process.execPath, CLI, agentDir])
      if (p.includes(" ")) throw new Error(`${p} holds a space`)
    const web = await startWebdev(WEBDEV!, [
      "-agent-dir",
      agentDir,
      "-service",
      `${process.execPath} ${CLI} serve --stdio --memory`,
      "-service-facets",
      "parrot",
      "-service-config",
      JSON.stringify({ terminals: [`fake=${join(agentDir, "fake-agent")}`] }),
      "-interface",
      INTERFACE,
    ])
    stop = web.stop
    hostNode = `host.${web.info.host}`

    // As a page does: the owner's token buys a ticket at the hub's connect endpoint, and the session signs in with it.
    const origin = web.info.url.replace(/\/$/, "")
    const res = await fetch(`${origin}/sparrow/connect`, {
      method: "POST",
      headers: { Authorization: `Bearer ${web.info.owner}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client: { name: "parrot test", hostApi: "1" } }),
    })
    if (!res.ok) throw new Error(`the hub's connect endpoint said ${res.status}: ${await res.text()}`)
    const { ticket } = (await res.json()) as { ticket: string }
    let seen: () => void = () => {}
    const ready = new Promise<void>((r) => {
      seen = r
    })
    const hasFacet = (s: Session) => s.peerSchema && agentsFacets(s.peerSchema).length > 0
    session = await Session.connect(await connectWebSocket(`${origin.replace(/^http/, "ws")}/sparrow/ws`), {
      auth: { scheme: "bearer", credentials: ticket },
      onPeerSchemaUpdate: (s) => {
        if (hasFacet(s)) seen()
      },
    })
    if (hasFacet(session)) seen()
    await within(
      ready,
      `the service's facet on the host (webdev said:\n${web.stderr().slice(-2000)})`,
      60_000,
    )
    client = new AgentsClient(session, agentsFacets(session.peerSchema!)[0]!.name)
  }, 180_000)

  afterAll(async () => {
    await session?.close().catch(() => {})
    await stop()
    if (agentDir) rmSync(agentDir, { recursive: true, force: true })
  })

  /** Starts a session on the fake agent and watches it. */
  async function start(prompt?: string) {
    const s = await client.call("Sessions.start", {
      provider: "fake",
      cwd: folder(),
      ...(prompt ? { prompt: { text: prompt } } : {}),
    })
    const ac = new AbortController()
    const m = new Model(
      client.stream("Sessions.watch", { session: s.id }, { signal: ac.signal }) as AsyncIterable<Event>,
    )
    return { s, m, stop: () => ac.abort() }
  }

  /** The host's terminal of a session, found by its label. */
  async function terminalOf(id: string) {
    const all = (await session.call(hostNode, "Sessions.list", null)) as {
      id: string
      labels: Record<string, string>
    }[]
    const t = all.find((x) => x.labels[LABEL] === id)
    if (!t) throw new Error(`no terminal of the host is labelled ${LABEL}=${id}`)
    return t
  }

  /** The text on the terminal's screen. */
  async function screen(id: string) {
    const t = await terminalOf(id)
    const s = (await session.call(hostNode, "Sessions.screen", {
      session: t.id,
      ansi: false,
      history: 50,
    })) as { lines: string[] }
    return s.lines.join("\n")
  }

  /** Waits until the terminal's screen shows the text, polling the host once the service has done its part. */
  async function shows(id: string, text: string) {
    await within(
      (async () => {
        while (!(await screen(id)).includes(text)) await new Promise((r) => setImmediate(r))
      })(),
      `the screen to show ${text}`,
    )
  }

  test("the provider is ready, and its terminal is labelled with the session", async () => {
    const providers = await client.call("Providers.list", null)
    expect(providers.find((p) => p.id === "fake")).toMatchObject({ status: "ready" })
    const { s, stop } = await start()
    expect((await terminalOf(s.id)).labels[LABEL]).toBe(s.id)
    stop()
  })

  test("a prompt is a turn that starts and ends with the agent's work", async () => {
    const { s, m, stop } = await start("hello there")
    await m.until(idleAfter(1), "the turn")
    expect(m.turnList()[0]).toMatchObject({ status: "completed" })
    expect(m.events.some((e) => e.body.variant === "turn" && e.body.value.status === "running")).toBe(true)
    await shows(s.id, "You said: hello there")
    stop()
  })

  test("a permission is asked, and approving it runs the command in the terminal", async () => {
    const { s, m, stop } = await start("[[approve]]")
    await m.until((x) => x.open().length === 1, "the request")
    const r = m.open()[0]!
    expect(r.body).toMatchObject({
      variant: "approval",
      value: { choices: [{ id: "allow" }, { id: "deny" }] },
    })
    await client.call("Requests.answer", { session: s.id, request: r.id, choice: "allow" })
    await m.until(idleAfter(1), "the turn")
    expect(m.open()).toEqual([])
    await shows(s.id, "Ran: echo hello")
    stop()
  })

  test("denying it stops the command", async () => {
    const { s, m, stop } = await start("[[approve]]")
    await m.until((x) => x.open().length === 1, "the request")
    await client.call("Requests.answer", { session: s.id, request: m.open()[0]!.id, choice: "deny" })
    await m.until(idleAfter(1), "the turn")
    await shows(s.id, "Denied")
    stop()
  })

  test("a question lists the dialog's options, and the answer is picked in the terminal", async () => {
    const { s, m, stop } = await start("[[ask]]")
    await m.until((x) => x.open().length === 1, "the request")
    const r = m.open()[0]!
    expect(r.body).toMatchObject({
      variant: "question",
      value: { questions: [{ options: [{ label: "Red" }, { label: "Green" }, { label: "Blue" }] }] },
    })
    await client.call("Requests.answer", {
      session: s.id,
      request: r.id,
      answers: [{ question: "q1", values: ["Green"] }],
    })
    await m.until(idleAfter(1), "the turn")
    await shows(s.id, "Picked Green")
    stop()
  })

  test("an interrupt ends the turn as interrupted", async () => {
    const { s, m, stop } = await start("[[hold]]")
    await m.until((x) => x.turnList().some((t) => t.status === "running"), "the turn to run")
    await client.call("Sessions.interrupt", s.id)
    await m.until(idleAfter(1), "the turn")
    expect(m.turnList()[0]).toMatchObject({ status: "interrupted" })
    await shows(s.id, "Interrupted")
    stop()
  })

  test("the agent exiting ends the session with its exit code", async () => {
    const { m, stop } = await start("[[exit 3]]")
    await m.until((x) => x.session?.state === "stopped", "the end")
    expect(m.session?.error ?? "").toContain("code 3")
    stop()
  })
})
