import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { schema } from "@aiviarium/sparrow"
import { AgentsClient, agentsDocument, agentsFacets, agentsHash, agentsInterface, type Caller } from "../src"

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
    expect(agentsFacets({ facets }).map((f) => f.name)).toEqual(["host.a.parrot"])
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
