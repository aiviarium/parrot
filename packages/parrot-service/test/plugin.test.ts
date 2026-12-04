// The Rookery plugin in rookery-plugin/: what its definition promises is what the service does.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { agentsDocument, agentsInterface } from "@aiviarium/parrot-api"
import plugin from "../../../rookery-plugin/plugin"
import { rookeryConfig } from "../src/rookery-config"

const dir = join(import.meta.dir, "../../../rookery-plugin")
const read = (f: string) => readFileSync(join(dir, f))

describe("the Rookery plugin", () => {
  const feature = plugin.features?.find((f) => f.id === "service")

  test("runs the service on the host's pipe and publishes its facet", () => {
    expect(feature?.service?.facets).toEqual(["parrot"])
    // The service's own default for --stdio is the name the plugin publishes.
    expect(readFileSync(join(import.meta.dir, "../src/cli.ts"), "utf8")).toContain(`values.facet ?? "parrot"`)
  })

  test("brings the interface document the service claims", () => {
    expect(plugin.interfaces).toEqual(["interfaces/parrot.agents.cbor"])
    expect(Buffer.from(agentsDocument()).equals(read("interfaces/parrot.agents.cbor"))).toBe(true)
    expect(agentsInterface.name).toBe("parrot.agents")
  })

  test("its manifest names the definition and the permission features need", () => {
    const manifest = JSON.parse(read("plugin.json").toString())
    expect(manifest).toMatchObject({
      id: "parrot",
      entry: { definition: "plugin.ts" },
      permissions: ["machines:apply"],
    })
  })

  test("pins a commit by default, and installs packages without running their scripts as root", () => {
    expect(readFileSync(join(dir, "plugin.ts"), "utf8")).toMatch(/const PARROT_REF = "[0-9a-f]{40}"/)
    expect(readFileSync(join(dir, "plugin.ts"), "utf8")).toContain("default: PARROT_REF")
    const tasks = read("tasks/service.yml").toString()
    expect(tasks).toMatch(/bun install --frozen-lockfile --ignore-scripts/)
    expect(tasks).toContain("runuser")
  })

  test("reads the feature's config in the service, with a field for each one the feature declares", () => {
    const declared = [
      ...read("plugin.ts")
        .toString()
        .matchAll(/^ {8}(\w+): ui\(/gm),
    ].map((m) => m[1])
    expect(declared).toEqual(["ref", "terminals", "fake"])
    // ref is for the install; the service reads the others.
    const source = readFileSync(join(import.meta.dir, "../src/rookery-config.ts"), "utf8")
    for (const field of declared.filter((f) => f !== "ref")) expect(source).toContain(field)
    expect(feature?.service?.command.slice(-2)).toEqual(["serve", "--stdio"])
    const config = rookeryConfig({
      ROOKERY_CONFIG: JSON.stringify({ ref: "x", terminals: ["a=b"], fake: true }),
    })
    expect(config).toEqual({ terminals: ["a=b"], fake: true })
  })
})
