// The service as a node of the reference hub of the pinned Sparrow release (scripts/test-hub.sh): it dials in with its link
// credential, the hub checks its facet against the interface document and forwards a person's calls with
// their principal. scripts/test-hub.sh builds the hub and runs this file; without PARROT_SPARROW it skips.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { AgentsClient, agentsFacets, type Event } from "@aiviarium/parrot-api"
import { connectWebSocket, Session } from "@aiviarium/sparrow"
import { DEADLINE_MS, folder, Model, within } from "./helpers"

const SPARROW = process.env.PARROT_SPARROW
const CLI = join(import.meta.dir, "../src/cli.ts")
// With PARROT_SERVICE_BIN set to a compiled parrot binary, the service under test is that binary, not the source.
const SERVICE_BIN = process.env.PARROT_SERVICE_BIN
const SERVICE = SERVICE_BIN ? [SERVICE_BIN] : [process.execPath, CLI]
const NODE = "parrot.test"
// Made-up credentials for a hub that lives as long as this test.
const ADMIN = "test-admin-token"
const ALICE = "test-alice-token"
const LINK = "test-parrot-link"

const procs: ReturnType<typeof Bun.spawn>[] = []

async function run(cmd: string[], stdin?: string) {
  const p = Bun.spawn(cmd, {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed: ${err || out}`)
  return out
}

/** Waits for a file to appear, checking every 20 ms until the deadline. */
async function fileAppears(path: string) {
  const deadline = Date.now() + DEADLINE_MS
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`${path} did not appear`)
    await Bun.sleep(20)
  }
}

describe.skipIf(!SPARROW)("on the reference hub", () => {
  let url = ""
  const cwd = folder()

  beforeAll(async () => {
    const dir = folder()
    const addrs = join(dir, "addrs.json")
    writeFileSync(
      join(dir, "hub.json"),
      JSON.stringify({
        websocket: "127.0.0.1:0",
        websocketPlain: true,
        dataDir: join(dir, "data"),
        bootstrap: [{ principal: "user:admin", credential: ADMIN }],
        tokens: [{ token: ALICE, principal: "user:alice" }],
        connectTimeoutMs: 3000,
        log: "error",
      }),
    )
    procs.push(
      Bun.spawn([SPARROW!, "hub", "-config", join(dir, "hub.json"), "-addr-file", addrs], {
        stderr: "inherit",
      }),
    )
    await fileAppears(addrs)
    url = JSON.parse(readFileSync(addrs, "utf8")).websocket

    const admin = [SPARROW!, "admin", "-url", url, "-token", ADMIN]
    await run([...admin, "set-secret", "parrot-link", "-"], LINK)
    const doc = join(dir, "doc.json")
    writeFileSync(
      doc,
      JSON.stringify({
        nodes: { [NODE]: { link: { credential: "parrot-link" } } },
        grants: [{ principal: "user:alice", target: NODE, level: "use" }],
      }),
    )
    await run([...admin, "commit", doc])

    procs.push(
      Bun.spawn([...SERVICE, "serve", "--hub", url, "--node", NODE, "--memory", "--provider", "fake"], {
        env: { ...process.env, PARROT_HUB_CREDENTIAL: LINK },
        stderr: "inherit",
      }),
    )
  })

  afterAll(async () => {
    for (const p of procs) p.kill()
    await Promise.all(procs.map((p) => p.exited))
  })

  test("a person's calls reach the service with their principal", async () => {
    let seen: () => void = () => {}
    const ready = new Promise<void>((r) => {
      seen = r
    })
    const hasFacet = (s: Session) => s.peerSchema && agentsFacets(s.peerSchema).length > 0
    const session = await Session.connect(await connectWebSocket(url), {
      auth: { scheme: "bearer", credentials: ALICE },
      onPeerSchemaUpdate: (s) => {
        if (hasFacet(s)) seen()
      },
    })
    if (hasFacet(session)) seen()
    await within(ready, "the service's facet on the hub")
    const [facet] = agentsFacets(session.peerSchema!)
    expect(facet!.name).toBe(NODE)

    const client = new AgentsClient(session, NODE)
    expect((await client.call("Providers.list", null)).map((p) => p.id)).toEqual(["fake"])
    const s = await client.call("Sessions.start", {
      provider: "fake",
      cwd,
      prompt: { text: "[[text:through the hub]]" },
    })
    expect(s.createdBy).toBe("user:alice")
    const ac = new AbortController()
    const m = new Model(
      client.stream("Sessions.watch", { session: s.id }, { signal: ac.signal }) as AsyncIterable<Event>,
    )
    await m.until((x) => x.texts().includes("through the hub") && x.session?.state === "idle", "the turn")
    ac.abort()
    await session.close()
  })
})

// The service's link to the hub is hybrid post-quantum (mono#153): Bun 1.4 and later offer X25519MLKEM768 in the TLS
// handshake of a wss:// WebSocket, and the Go hub logs the group a link negotiated at debug.
describe.skipIf(!SPARROW)("the key exchange of the link", () => {
  test("the hub logs X25519MLKEM768 for the service's WebSocket", async () => {
    const dir = folder()
    const addrs = join(dir, "addrs.json")
    writeFileSync(
      join(dir, "hub.json"),
      JSON.stringify({
        websocket: "127.0.0.1:0",
        selfSigned: true,
        hosts: ["127.0.0.1"],
        dataDir: join(dir, "data"),
        bootstrap: [{ principal: "user:admin", credential: ADMIN }],
        connectTimeoutMs: 3000,
        log: "debug",
      }),
    )
    const mine: ReturnType<typeof Bun.spawn>[] = []
    try {
      const hub = Bun.spawn([SPARROW!, "hub", "-config", join(dir, "hub.json"), "-addr-file", addrs], {
        stdout: "ignore",
        stderr: "pipe",
      })
      mine.push(hub)
      let log = ""
      const logged = (async () => {
        for await (const chunk of hub.stderr as ReadableStream<Uint8Array>)
          log += new TextDecoder().decode(chunk)
      })()
      void logged
      await fileAppears(addrs)
      const { websocket, certHash } = JSON.parse(readFileSync(addrs, "utf8")) as {
        websocket: string
        certHash: string
      }

      const admin = [SPARROW!, "admin", "-url", websocket, "-cert-hash", certHash, "-token", ADMIN]
      await run([...admin, "set-secret", "parrot-link", "-"], LINK)
      const doc = join(dir, "doc.json")
      writeFileSync(doc, JSON.stringify({ nodes: { [NODE]: { link: { credential: "parrot-link" } } } }))
      await run([...admin, "commit", doc])

      // The hub's certificate is self-signed: the test trusts it for the service alone.
      mine.push(
        Bun.spawn(
          [...SERVICE, "serve", "--hub", websocket, "--node", NODE, "--memory", "--provider", "fake"],
          {
            env: { ...process.env, PARROT_HUB_CREDENTIAL: LINK, NODE_TLS_REJECT_UNAUTHORIZED: "0" },
            stderr: "inherit",
          },
        ),
      )
      const deadline = Date.now() + DEADLINE_MS
      const linked = () =>
        log.split("\n").some((l) => l.includes(`principal=node:${NODE}`) && l.includes("tls_group="))
      while (!linked()) {
        if (Date.now() > deadline) throw new Error(`the hub never logged the service's link:\n${log}`)
        await Bun.sleep(20)
      }
      const groups = log
        .split("\n")
        .filter((l) => l.includes(`principal=node:${NODE}`))
        .map((l) => /tls_group=(\S+)/.exec(l)?.[1])
        .filter((g) => g !== undefined)
      expect(groups.length).toBeGreaterThan(0)
      for (const g of groups) expect(g).toBe("X25519MLKEM768")
    } finally {
      for (const p of mine) p.kill()
      await Promise.all(mine.map((p) => p.exited))
    }
  })
})
