// The runtime as a Sparrow facet, called the way a hub calls a node that dialled in: the node is the
// Sparrow client and publishes the facet in Hello, and the hub calls it with the principal set.
import { describe, expect, test } from "bun:test"
import { AgentsClient, agentsFacets, agentsHash, type Event } from "@aiviarium/parrot-api"
import { MetaKeys, memPair, Session, type SparrowError, schema } from "@aiviarium/sparrow"
import { agentsDefinition } from "../src/codec"
import { serveConn, VERSION } from "../src/serve"
import { Model, setup } from "./helpers"

async function connect() {
  const { runtime, cwd } = setup()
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
        hub.call(facet, method, input, { ...opts, metadata: new Map([[MetaKeys.principal, "user:alice"]]) }),
      stream: (facet, method, input, opts) => hub.stream(facet, method, input, opts),
    },
    "host.studio.parrot",
  )
  return { runtime, cwd, node, hub, client }
}

describe("the facet", () => {
  test("implements parrot.agents@1 under the name it was given", async () => {
    const { hub, node } = await connect()
    const facets = agentsFacets(hub.peerSchema!)
    expect(facets.map((f) => f.name)).toEqual(["host.studio.parrot"])
    expect(facets[0]!.implements).toEqual(agentsHash)
    expect(facets[0]!.annotations["parrot.version"]).toBe(VERSION)
    schema.verifyImplements(facets[0]!, agentsDefinition)
    await node.close()
  })

  test("serves a session from start to finish, with the caller's principal", async () => {
    const { client, cwd, node } = await connect()
    expect((await client.call("Providers.list", null)).map((p) => p.id)).toEqual(["fake"])
    const s = await client.call("Sessions.start", { provider: "fake", cwd })
    expect(s.createdBy).toBe("user:alice")
    expect(s.workspace.path).toBe(cwd)
    const ac = new AbortController()
    const m = new Model(
      client.stream("Sessions.watch", { session: s.id }, { signal: ac.signal }) as AsyncIterable<Event>,
    )
    await m.until((x) => x.synced, "synced")
    await client.call("Sessions.prompt", { session: s.id, prompt: { text: "[[approve:make]]" } })
    await m.until((x) => x.open().length === 1, "the approval")
    const answered = await client.call("Requests.answer", {
      session: s.id,
      request: m.open()[0]!.id,
      choice: "allow",
    })
    expect(answered.answeredBy).toBe("user:alice")
    await m.until((x) => x.texts().includes("Approved.") && x.session?.state === "idle", "the turn")
    expect(m.events.some((e) => e.body.variant === "delta")).toBe(true)
    ac.abort()
    expect((await client.call("Sessions.history", { session: s.id })).items.length).toBe(m.list.length)
    await node.close()
  })

  test("answers the runtime's errors with their Sparrow statuses", async () => {
    const { client, cwd, node } = await connect()
    const status = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: SparrowError) => e.code,
      )
    expect(await status(client.call("Sessions.get", "s_missing"))).toBe("not_found")
    expect(await status(client.call("Sessions.start", { provider: "fake", cwd: "relative" }))).toBe(
      "invalid_argument",
    )
    const s = await client.call("Sessions.start", { provider: "fake", cwd })
    expect(
      await status(client.call("Requests.answer", { session: s.id, request: "r1", choice: "allow" })),
    ).toBe("not_found")
    const watchMissing = (async () => {
      for await (const _ of client.stream("Sessions.watch", { session: "s_missing" })) {
      }
    })()
    expect(await status(watchMissing)).toBe("not_found")
    await node.close()
  })

  test("the list watch streams through the hub", async () => {
    const { client, cwd, node } = await connect()
    const it = client.stream("Sessions.watchList", {})[Symbol.asyncIterator]()
    expect((await it.next()).value).toEqual({ variant: "synced", value: null })
    const s = await client.call("Sessions.start", { provider: "fake", cwd })
    expect((await it.next()).value).toMatchObject({ variant: "session", value: { id: s.id } })
    await it.return?.()
    await node.close()
  })
})
