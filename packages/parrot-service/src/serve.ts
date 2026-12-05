// Serving the facet. A Parrot service is a Sparrow node: it publishes its facet in Hello and answers the
// calls of whoever it connected to. Two ways to connect:
//
// - To a hub, dialling in over WebSocket with a link credential (core 10.2). The facet's name starts with
//   the node's id, and the session comes back with backoff whenever it ends.
// - On standard input and output, to a parent process that started the service and relays its facet, such
//   as a host daemon that publishes it under its own node. The session lasts as long as the process.

import { agentsDocument } from "@aiviarium/parrot-api"
import {
  type CloseInfo,
  type Conn,
  connectWebSocket,
  describeStatus,
  makeSchema,
  Session,
} from "@aiviarium/sparrow"
import { stdio } from "@aiviarium/sparrow/pipe"
import { parrotFacet, parrotHandlers } from "./facet"
import type { Runtime } from "./runtime"
import { messageOf } from "./session"
import { VERSION } from "./version"

export { VERSION }

function options(facet: string, runtime: Runtime) {
  return {
    schema: makeSchema(facet, VERSION, [parrotFacet(facet)], {
      // A hub checks the facet's `implements` against this document, which it may not hold yet.
      "sparrow.interfaceDocuments": [agentsDocument()],
    }),
    handlers: parrotHandlers(facet, runtime),
  }
}

/** Serves the facet on standard input and output until the parent ends the session. */
export async function serveStdio(runtime: Runtime, facet: string, log: (m: string) => void): Promise<void> {
  const session = await Session.connect(stdio(), options(facet, runtime))
  log(`serving ${facet} on standard input and output`)
  const closed = await session.closed
  log(`the parent ended the session: ${why(closed)}`)
}

/** Serves the facet on any connection, as the Sparrow client; for tests and other bindings. */
export function serveConn(
  conn: Conn,
  runtime: Runtime,
  facet: string,
  auth?: { scheme: string; credentials: unknown },
) {
  return Session.connect(conn, { ...options(facet, runtime), ...(auth ? { auth } : {}) })
}

export interface HubOptions {
  /** The hub's WebSocket URL, such as wss://hub.example.net/sparrow/ws. */
  url: string
  /** The node's id on the hub. */
  node: string
  /** The facet's name: the node's id, or a name under it. */
  facet: string
  /** The node's link credential. */
  credential: string
  signal: AbortSignal
  log: (message: string) => void
}

const BACKOFF_FIRST_MS = 500
const BACKOFF_MAX_MS = 30_000

/** Dials the hub and serves the facet, again after every session ends, until the signal aborts. */
export async function serveHub(runtime: Runtime, o: HubOptions): Promise<void> {
  if (o.facet !== o.node && !o.facet.startsWith(`${o.node}.`))
    throw new Error(
      `the facet ${o.facet} must be named after the node ${o.node}: ${o.node} or ${o.node}.<name>`,
    )
  let backoff = BACKOFF_FIRST_MS
  while (!o.signal.aborted) {
    let session: Session | undefined
    try {
      const conn = await connectWebSocket(o.url, { signal: o.signal, timeoutMs: 10_000 })
      session = await serveConn(conn, runtime, o.facet, { scheme: "link", credentials: o.credential })
      o.log(`serving ${o.facet} on ${o.url} as node ${o.node}`)
      backoff = BACKOFF_FIRST_MS
      const stop = () => void session?.close()
      o.signal.addEventListener("abort", stop, { once: true })
      const closed = await session.closed
      o.signal.removeEventListener("abort", stop)
      if (o.signal.aborted) return
      o.log(`the hub ended the session: ${why(closed)}`)
    } catch (e) {
      if (o.signal.aborted) return
      o.log(`cannot reach the hub at ${o.url}: ${messageOf(e)}`)
    }
    // Jitter keeps many services from dialling a restarted hub at the same moment.
    const wait = backoff / 2 + Math.random() * (backoff / 2)
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)
    await sleep(wait, o.signal)
  }
}

const why = (c: CloseInfo) => c.reason || describeStatus(c.code)

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const t = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
    function done() {
      clearTimeout(t)
      signal.removeEventListener("abort", done)
      resolve()
    }
  })
}
