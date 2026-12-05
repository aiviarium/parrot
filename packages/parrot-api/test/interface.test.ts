import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { schema } from "@aiviarium/sparrow"
import {
  AgentsClient,
  agentsDocument,
  agentsFacets,
  agentsHash,
  agentsInterface,
  agentsKnown,
  type Caller,
  findAgents,
} from "../src"

const iface = schema.decodeInterface(agentsDocument())

/** A facet that carries exactly the interface's definitions. */
const facetOf = (i: schema.Interface, id = 16): schema.Facet => ({
  id,
  name: "parrot",
  version: i.version,
  types: i.types,
  services: i.services,
  sigils: i.sigils,
  implements: schema.interfaceHash(i),
  retired: [],
  annotations: {},
})

describe("the interface document", () => {
  test("is valid, and its hash is the one the package names", () => {
    schema.validateInterface(iface)
    expect(Buffer.from(schema.interfaceHash(iface)).toString("hex")).toBe(agentsInterface.hash)
    expect(agentsHash).toEqual(schema.interfaceHash(iface))
  })

  test("a facet of its definitions implements it", () => {
    schema.verifyImplements(facetOf(iface), iface)
  })

  test("is a compatible successor of every published version of its major version", () => {
    const dir = join(import.meta.dir, "../interfaces")
    const files = readdirSync(dir).filter((f) => f.startsWith(`${agentsInterface.name}@1.`))
    expect(files).toContain(`${agentsInterface.name}@${agentsInterface.version}.cbor`)
    for (const f of files) {
      const old = schema.decodeInterface(new Uint8Array(readFileSync(join(dir, f))))
      schema.checkCompatible(facetOf(old), facetOf(iface))
    }
  })

  test("lets only people with manage sign a provider in or out, and everyone use the rest", () => {
    const level = (service: string, method: string) =>
      iface.services.find((x) => x.name === service)!.methods.find((x) => x.name === method)!.annotations[
        "sparrow.level"
      ]
    for (const m of ["signIn", "answerSignIn", "signOut"]) expect(level("Providers", m)).toBe("manage")
    expect(level("Providers", "list")).toBe("use")
    expect(level("Sessions", "start")).toBe("use")
  })

  test("names every method the method table lists, with its shape", () => {
    for (const [name, m] of Object.entries(agentsInterface.methods)) {
      const [service, method] = name.split(".")
      const s = iface.services.find((x) => x.name === service)!
      const def = s.methods.find((x) => x.name === method)!
      expect(def.id).toBe(m.id)
      expect(schema.isStream(def.output)).toBe(m.kind === "serverStream")
    }
  })
})

describe("agentsFacets", () => {
  test("finds the facets that implement the interface", () => {
    const facets = [
      { id: 16, name: "host.a.parrot", implements: agentsHash },
      { id: 17, name: "host.a", implements: new Uint8Array(33) },
      { id: 18, name: "notes", implements: null },
    ]
    expect(agentsFacets({ facets, annotations: {} }).map((f) => f.name)).toEqual(["host.a.parrot"])
  })
})

describe("agentsKnown", () => {
  test("lists the documents in interfaces/, each by the hash a facet's implements holds", () => {
    const dir = join(import.meta.dir, "../interfaces")
    const want = readdirSync(dir)
      .filter((f) => f.startsWith(`${agentsInterface.name}@`))
      .map((f) => {
        const d = schema.decodeInterface(new Uint8Array(readFileSync(join(dir, f))))
        return {
          hash: Buffer.from(schema.interfaceHash(d)).toString("hex"),
          name: d.name,
          version: d.version,
        }
      })
    const have = agentsKnown.map((k) => ({
      hash: Buffer.from(k.hash).toString("hex"),
      name: k.name,
      version: k.version,
    }))
    expect(have.length).toBe(want.length)
    expect(have).toEqual(expect.arrayContaining(want))
    expect(have).toContainEqual({
      hash: agentsInterface.hash,
      name: agentsInterface.name,
      version: agentsInterface.version,
    })
  })
})

describe("findAgents", () => {
  const shipped = (version: string) => agentsKnown.find((k) => k.version === version)!.hash
  const unknown = new Uint8Array(33).fill(7)
  const facet = (id: number, implementsHash: Uint8Array | null) => ({
    id,
    name: `host.${id}.parrot`,
    implements: implementsHash,
  })
  const schemaOf = (
    facets: ReturnType<typeof facet>[],
    annotated: [Uint8Array, [string, string]][] = [],
  ) => ({
    facets,
    annotations: annotated.length ? { "sparrow.interfaces": new Map(annotated) } : {},
  })

  test("finds the current version without a problem", () => {
    const found = findAgents(schemaOf([facet(16, agentsHash)]))
    expect(found.facets.map((f) => f.id)).toEqual([16])
    expect(found.problems).toEqual([])
  })

  test("finds a shipped older minor version and warns", () => {
    const found = findAgents(schemaOf([facet(16, shipped("1.2.0"))]))
    expect(found.facets.map((f) => f.id)).toEqual([16])
    expect(found.problems).toEqual([
      {
        contract: "parrot.agents",
        have: "1.2.0",
        want: `^${agentsInterface.version}`,
        kind: "older-minor",
        severity: "warning",
      },
    ])
  })

  test("finds a newer minor version that the hub names, without a problem", () => {
    const found = findAgents(
      schemaOf([facet(20, unknown), facet(16, agentsHash)], [[unknown, ["parrot.agents", "1.9.0"]]]),
    )
    expect(found.facets.map((f) => f.id)).toEqual([16, 20])
    expect(found.problems).toEqual([])
  })

  test("leaves out a newer major version and reports it", () => {
    const found = findAgents(schemaOf([facet(16, unknown)], [[unknown, ["parrot.agents", "2.0.0"]]]))
    expect(found.facets).toEqual([])
    expect(found.problems.map((p) => [p.kind, p.have, p.severity])).toEqual([
      ["newer-major", "2.0.0", "error"],
    ])
  })

  test("reports a schema without a service as missing", () => {
    const found = findAgents(schemaOf([facet(16, null), facet(17, unknown)]))
    expect(found.facets).toEqual([])
    expect(found.problems.map((p) => [p.kind, p.have])).toEqual([["missing", ""]])
  })

  test("agentsFacets returns the facets and ignores the problems", () => {
    const s = schemaOf([facet(16, shipped("1.2.0"))])
    expect(agentsFacets(s)).toEqual(findAgents(s).facets)
  })
})

describe("AgentsClient", () => {
  test("calls the facet it was made for", async () => {
    const calls: unknown[][] = []
    const caller: Caller = {
      call: async (...args) => {
        calls.push(args)
        return []
      },
      stream: (...args) => {
        calls.push(args)
        return (async function* () {})()
      },
    }
    const client = new AgentsClient(caller, "host.a.parrot")
    expect(await client.call("Providers.list", null)).toEqual([])
    for await (const _ of client.stream("Sessions.watch", { session: "s1" })) {
    }
    expect(calls).toEqual([
      ["host.a.parrot", "Providers.list", null, undefined],
      ["host.a.parrot", "Sessions.watch", { session: "s1" }, undefined],
    ])
  })
})
