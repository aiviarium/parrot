// The release manifest that `parrot version --json` prints, and the version it reports.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { agentsInterface } from "@aiviarium/parrot-api"
import { releaseManifest } from "../src/manifest"
import { VERSION } from "../src/version"

const CLI = join(import.meta.dir, "../src/cli.ts")
const plugin = JSON.parse(readFileSync(join(import.meta.dir, "../../../rookery-plugin/plugin.json"), "utf8"))

async function parrot(...args: string[]) {
  const p = Bun.spawn([process.execPath, CLI, ...args], { stdout: "pipe", stderr: "pipe" })
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited])
  expect(code).toBe(0)
  return out
}

describe("version", () => {
  test("is the version of the plugin, the repository's one version", () => {
    expect(VERSION).toBe(plugin.version)
  })

  test("prints the component and the version", async () => {
    expect(await parrot("version")).toBe(`parrot ${plugin.version}\n`)
  })

  test("--json prints the release manifest", async () => {
    const manifest = JSON.parse(await parrot("version", "--json"))
    expect(manifest).toEqual(releaseManifest())
    expect(manifest).toMatchObject({
      schema: 1,
      component: "parrot",
      version: plugin.version,
      provides: { "parrot.agents": agentsInterface.version },
      requires: { "rookery.plugin-api": plugin.requires.rookery, "sparrow.protocol": "^2.0.0" },
    })
    expect(manifest.commit).toMatch(/^[0-9a-f]{40}$/)
  })
})
