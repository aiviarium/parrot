// Rookery's dev host (webdev) as the tests that need a real Rookery host start it.
import { connectWebSocket, Session } from "@aiviarium/sparrow"
import { within } from "./helpers"

export interface Info {
  url: string
  owner: string
  host: string
}

/** What webdev printed once it was up, and a way to stop it. */
export async function startWebdev(bin: string, args: string[] = []) {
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

/** Signs in to the host's hub as its owner, as a page does: the owner's token buys a ticket at the connect endpoint. */
export async function connectOwner(info: Info): Promise<Session> {
  const origin = info.url.replace(/\/$/, "")
  const res = await fetch(`${origin}/sparrow/connect`, {
    method: "POST",
    headers: { Authorization: `Bearer ${info.owner}`, "Content-Type": "application/json" },
    body: JSON.stringify({ client: { name: "parrot test", hostApi: "1" } }),
  })
  if (!res.ok) throw new Error(`the hub's connect endpoint said ${res.status}: ${await res.text()}`)
  const { ticket } = (await res.json()) as { ticket: string }
  return Session.connect(await connectWebSocket(`${origin.replace(/^http/, "ws")}/sparrow/ws`), {
    auth: { scheme: "bearer", credentials: ticket },
  })
}
