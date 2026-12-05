// Starts a session with the fake provider through a hub and prints what streams in, as in the quick start (https://aiviarium.helight.dev/parrot/learn/quick-start/).
// PARROT_HUB and PARROT_TOKEN name another hub and a person's token on it.
import { AgentsClient, agentsFacets, type Event } from "@aiviarium/parrot-api"
import { connectWebSocket, Session } from "@aiviarium/sparrow"

const url = process.env.PARROT_HUB ?? "ws://127.0.0.1:7600/sparrow/ws"
const session = await Session.connect(await connectWebSocket(url), {
  auth: { scheme: "bearer", credentials: process.env.PARROT_TOKEN ?? "local-alice-token" },
})
const [facet] = agentsFacets(session.peerSchema!)
if (!facet) throw new Error(`no Parrot service on ${url} is visible to you`)
const parrot = new AgentsClient(session, facet.name)

console.log(await parrot.call("Providers.list", null))
const s = await parrot.call("Sessions.start", {
  provider: "fake",
  cwd: process.cwd(),
  prompt: { text: "[[think:Where to begin]] [[command:ls]] [[text:Here is the folder.]]" },
})
let synced = false
let idle = false
for await (const e of parrot.stream("Sessions.watch", { session: s.id }) as AsyncIterable<Event>) {
  console.log(e.body.variant, JSON.stringify(e.body.value).slice(0, 100))
  if (e.body.variant === "synced") synced = true
  if (e.body.variant === "session") idle = e.body.value.state === "idle"
  if (synced && idle) break
}
await session.close()
