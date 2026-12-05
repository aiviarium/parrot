// The status hooks against a real Rookery host: Rookery's dev host (webdev) runs a terminal, and a program in it
// reports through status.sh as Claude Code's hooks would, with a made-up payload. The host's own terminal status is
// what the test waits on. scripts/test-rookery.sh builds webdev from deps/rookery and runs this file; without
// PARROT_WEBDEV it skips.
//
// No CLI is started and nobody signs in: status.sh is run by a shell, the way a hook command runs it.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { connectWebSocket, Session } from "@aiviarium/sparrow"
import { folder, within } from "./helpers"

const WEBDEV = process.env.PARROT_WEBDEV
const STATUS = join(import.meta.dir, "../../../rookery-plugin/hooks/status.sh")

setDefaultTimeout(30_000)

interface Info {
  url: string
  owner: string
  host: string
}

interface Agent {
  state: string
  blockedOn?: string
  app?: string
  source?: string
}

interface HostSession {
  id: string
  agent?: Agent
}

/** What webdev printed once it was up, and a way to stop it. */
async function startWebdev(bin: string) {
  const child = Bun.spawn([bin], { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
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

describe.skipIf(!WEBDEV)("status hooks on a Rookery host", () => {
  let stop: () => Promise<void> = async () => {}
  let session: Session
  let host = ""

  beforeAll(async () => {
    const web = await startWebdev(WEBDEV!)
    stop = web.stop
    host = `host.${web.info.host}`
    // As a page does: the owner's token buys a ticket at the hub's connect endpoint, and the session signs in with it.
    const origin = web.info.url.replace(/\/$/, "")
    const res = await fetch(`${origin}/sparrow/connect`, {
      method: "POST",
      headers: { Authorization: `Bearer ${web.info.owner}`, "Content-Type": "application/json" },
      body: JSON.stringify({ client: { name: "parrot test", hostApi: "1" } }),
    })
    if (!res.ok) throw new Error(`the hub's connect endpoint said ${res.status}: ${await res.text()}`)
    const { ticket } = (await res.json()) as { ticket: string }
    session = await Session.connect(await connectWebSocket(`${origin.replace(/^http/, "ws")}/sparrow/ws`), {
      auth: { scheme: "bearer", credentials: ticket },
    })
  }, 180_000)

  afterAll(async () => {
    await session?.close().catch(() => {})
    await stop()
  })

  /** Runs a shell script in a new terminal of the host, and answers its id. */
  async function run(script: string): Promise<string> {
    const s = (await session.call(host, "Terminals.run", {
      command: ["sh", "-c", script],
      env: {},
      labels: {},
      keep: false,
    })) as HostSession
    return s.id
  }

  /** The agent status of the terminal, as the host lists it. */
  async function agentOf(id: string): Promise<Agent | undefined> {
    const all = (await session.call(host, "Sessions.list", null)) as HostSession[]
    return all.find((s) => s.id === id)?.agent
  }

  /** Polls the host until the terminal's agent status satisfies the check, with the report's source. */
  async function until(id: string, what: string, ok: (a: Agent | undefined) => boolean) {
    let last: Agent | undefined
    await within(
      (async () => {
        for (;;) {
          last = await agentOf(id)
          if (ok(last)) return
          await new Promise((r) => setTimeout(r, 25))
        }
      })(),
      `${what} (the last status was ${JSON.stringify(last)})`,
    )
    return last
  }

  // A hook's command is a shell that runs the script with the event's JSON on its input.
  const hook = (cli: string, event: string, payload: string) =>
    `printf %s '${payload}' | ${STATUS} ${cli} ${event}`

  test("a Claude Code permission request shows as a blocked terminal reported through the socket", async () => {
    const id = await run(
      `${hook("claude", "UserPromptSubmit", '{"prompt":"hi"}')} >/dev/null
${hook("claude", "PermissionRequest", '{"tool_name":"Bash"}')} >/dev/null
exec sleep 120`,
    )
    expect(
      await until(id, "the permission request", (a) => a?.state === "blocked" && a.source === "report"),
    ).toMatchObject({ state: "blocked", blockedOn: "permission", app: "claude-code", source: "report" })
  })

  test("the states follow the events of a turn, and the end of the session clears them", async () => {
    // The program waits for a file between events, so the test sees each state in turn.
    const gates = folder()
    const gate = (n: number) => join(gates, `go${n}`)
    const wait = (n: number) => `while [ ! -e ${gate(n)} ]; do sleep 0.05; done`
    const id = await run(
      `${hook("claude", "UserPromptSubmit", "{}")} >/dev/null
${wait(1)}
${hook("claude", "PreToolUse", '{"tool_name":"AskUserQuestion"}')} >/dev/null
${wait(2)}
${hook("claude", "Stop", "{}")} >/dev/null
${wait(3)}
${hook("claude", "SessionEnd", "{}")} >/dev/null
exec sleep 120`,
    )
    expect(await until(id, "working", (a) => a?.state === "working")).toMatchObject({
      app: "claude-code",
      source: "report",
    })
    writeFileSync(gate(1), "")
    expect(await until(id, "the question", (a) => a?.state === "blocked")).toMatchObject({
      blockedOn: "question",
    })
    writeFileSync(gate(2), "")
    await until(id, "done", (a) => a?.state === "done")
    writeFileSync(gate(3), "")
    await until(id, "the report to clear", (a) => a === undefined)
  })

  test("a child's tool event changes nothing", async () => {
    const gates = folder()
    const gate = join(gates, "go")
    const id = await run(
      `${hook("claude", "UserPromptSubmit", "{}")} >/dev/null
${hook("claude", "PermissionRequest", '{"tool_name":"Bash"}')} >/dev/null
while [ ! -e ${gate} ]; do sleep 0.05; done
${hook("claude", "PostToolUse", '{"agent_id":"a1"}')} >/dev/null
${hook("claude", "SessionStart", "{}")} >/dev/null
exec sleep 120`,
    )
    await until(id, "the permission request", (a) => a?.state === "blocked")
    writeFileSync(gate, "")
    // SessionStart comes after the child's event, so once it shows, the child's event has been taken or dropped.
    expect(await until(id, "idle", (a) => a?.state === "idle")).toMatchObject({ source: "report" })
  })
})
