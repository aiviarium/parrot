// The Rookery plugin in rookery-plugin/: what its definition promises is what the service and tasks do.
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { agentsDocument, agentsInterface } from "@aiviarium/parrot-api"
import plugin, { migrate } from "../../../rookery-plugin/plugin"
import { rookeryConfig } from "../src/rookery-config"
import { VERSION } from "../src/version"

const dir = join(import.meta.dir, "../../../rookery-plugin")
const read = (f: string) => readFileSync(join(dir, f), "utf8")

function configFieldsOf(featureId: string): Record<string, { kind: string; ann?: Record<string, unknown> }> {
  const f = plugin.features?.find((x) => x.id === featureId)
  if (f?.config?.desc.kind !== "struct") return {}
  return f.config.desc.fields as Record<string, { kind: string; ann?: Record<string, unknown> }>
}

describe("the Rookery plugin", () => {
  test("its tasks use only variables Rookery or the plugin define", () => {
    // What Rookery's feature run sets for every plugin's tasks.
    const fromRookery = [
      "rookery_user",
      "rookery_type",
      "rookery_agent",
      "rookery_level",
      "rookery_plugin_dir",
      "rookery_features",
      "rookery_feature",
      "rookery_etc",
      "rookery_home",
      "rookery_plugin_source_kind",
      "rookery_plugin_source_location",
      "rookery_plugin_source_commit",
      "rookery_plugin_source_version",
      "rookery_plugin_source_release",
      "rookery_plugin_source_sha256",
      // A folder for the binary other than the host's, which tests set.
      "rookery_parrot_bin_dir",
    ]
    const tasks = readdirSync(join(dir, "tasks")).map((f) => read(join("tasks", f)))
    const defined = new Set(fromRookery)
    // Each feature's config, as rookery_<plugin>_<field>.
    for (const f of plugin.features ?? [])
      for (const k of Object.keys(configFieldsOf(f.id))) defined.add(`rookery_parrot_${k}`)
    for (const t of tasks) {
      for (const m of t.matchAll(/^\s*(?:-\s+)?(rookery_[A-Za-z0-9_]+):/gm)) defined.add(m[1] as string)
      for (const m of t.matchAll(/(?:register|loop_var):\s*(rookery_[A-Za-z0-9_]+)/g))
        defined.add(m[1] as string)
    }
    const used = new Set(tasks.flatMap((t) => [...t.matchAll(/\brookery_[A-Za-z0-9_]+/g)].map((m) => m[0])))
    const undefinedVars = [...used].filter((v) => !defined.has(v))
    expect(undefinedVars).toEqual([])
  })

  const service = plugin.features?.find((f) => f.id === "service")
  const agents = plugin.features?.find((f) => f.id === "agents")

  test("runs the service on the host's pipe and publishes its facet", () => {
    expect(service?.service?.facets).toEqual(["parrot"])
    // The service's own default for --stdio is the name the plugin publishes.
    expect(readFileSync(join(import.meta.dir, "../src/cli.ts"), "utf8")).toContain(`values.facet ?? "parrot"`)
  })

  test("brings the interface document the service claims", () => {
    expect(plugin.interfaces).toEqual(["interfaces/parrot.agents.cbor"])
    expect(
      Buffer.from(agentsDocument()).equals(readFileSync(join(dir, "interfaces/parrot.agents.cbor"))),
    ).toBe(true)
    expect(agentsInterface.name).toBe("parrot.agents")
  })

  test("its manifest names the definition, the repository version, and the permission features need", () => {
    const manifest = JSON.parse(read("plugin.json"))
    expect(manifest).toMatchObject({
      id: "parrot",
      version: VERSION,
      entry: { definition: "plugin.ts" },
      permissions: ["machines:apply"],
    })
  })

  test("installs the accepted release's binary, checked against its recorded checksum, with no version in the feature's config", () => {
    const source = read("plugin.ts")
    expect(source).not.toMatch(/[0-9a-f]{40}/)
    expect(source).not.toContain("PARROT_REF")
    const tasks = read("tasks/service.yml")
    expect(tasks).toContain("{{ rookery_plugin_source_release }}")
    expect(tasks).toContain("rookery_plugin_source_sha256")
    expect(tasks).toMatch(/checksum: "sha256:/)
    // No clone, no packages, no build, and no Bun for the service.
    for (const gone of ["git:", "bun install", "bun run", "runuser", "tasks/bun.yml"])
      expect(tasks, gone).not.toContain(gone)
    // Hosts applied before lose the old sources.
    expect(tasks).toMatch(/- \/opt\/parrot\n/)
    expect(source).not.toContain("/opt/parrot")
    expect(service?.service?.command).toEqual(["/usr/local/lib/parrot/parrot", "serve", "--stdio"])
    expect(service?.packages).toEqual(["ca-certificates"])
    // The plugin asks for the release facts, so a Rookery without them refuses it with a reason.
    expect(JSON.parse(read("plugin.json")).requires.capabilities).toContain("plugin-releases")
    // No feature of the plugin takes a ref, a version or a commit.
    for (const feature of plugin.features ?? [])
      for (const name of Object.keys(configFieldsOf(feature.id)))
        expect(name).not.toMatch(/ref|version|commit/i)
    // Bun stays for the npm CLIs, checksum-verified.
    expect(read("tasks/bun.yml")).toContain("sha256:")
    expect(read("tasks/agents.yml")).toContain("tasks/bun.yml")
  })

  test("reads the service feature's config in the service, with a field for each one the feature declares", () => {
    const declared = Object.keys(configFieldsOf("service"))
    expect(declared).toEqual(["fake", "maxTurns"])
    // How many turns run at once is a whole number the admin can set, four by default, and nothing of a version.
    const turns = configFieldsOf("service").maxTurns!
    expect(turns.kind).toBe("int")
    expect(turns.ann?.["rookery.ui.default"]).toBe(4)
    const source = readFileSync(join(import.meta.dir, "../src/rookery-config.ts"), "utf8")
    for (const field of declared) expect(source).toContain(field)
    expect(service?.service?.command.slice(-2)).toEqual(["serve", "--stdio"])
    const config = rookeryConfig({ ROOKERY_CONFIG: JSON.stringify({ fake: true }) })
    expect(config).toEqual({ fake: true })
    expect(rookeryConfig({ ROOKERY_CONFIG: JSON.stringify({ fake: false, maxTurns: 2 }) })).toEqual({
      fake: false,
      maxTurns: 2,
    })
    for (const bad of [0, 1.5, -1, "3"])
      expect(() => rookeryConfig({ ROOKERY_CONFIG: JSON.stringify({ maxTurns: bad }) })).toThrow("maxTurns")
  })

  test("declares the agents feature independently of service, with labelled boolean switches and no version pin", () => {
    expect(agents).toBeDefined()
    expect(agents?.service).toBeUndefined()
    expect(agents?.requires ?? []).toEqual([])
    expect(agents?.hostTypes).toEqual(["workstation", "nest"])
    expect(agents?.tasks).toBe("tasks/agents.yml")
    expect(agents?.guide).toBe("guide.md")

    const fields = configFieldsOf("agents")
    expect(Object.keys(fields)).toEqual(["claude", "codex", "opencode", "pi", "gemini", "statusHooks"])
    for (const [name, desc] of Object.entries(fields)) {
      expect(desc.kind, name).toBe("bool")
      expect(typeof desc.ann?.["rookery.ui.label"]).toBe("string")
      expect(typeof desc.ann?.["rookery.ui.help"]).toBe("string")
      expect(typeof desc.ann?.["rookery.ui.default"]).toBe("boolean")
    }
    expect(fields.claude?.ann?.["rookery.ui.default"]).toBe(true)
    expect(fields.codex?.ann?.["rookery.ui.default"]).toBe(true)
    expect(fields.statusHooks?.ann?.["rookery.ui.default"]).toBe(true)
    // Not an agent CLI: a client lists only the ungrouped switches as agents.
    expect(fields.statusHooks?.ann?.["rookery.ui.group"]).toBe("Options")
    expect(fields).not.toHaveProperty("version")
    expect(fields).not.toHaveProperty("ref")
  })

  test("tasks/agents.yml converges every declared CLI as the agent account without disabling auto-update", () => {
    const agentsTasks = read("tasks/agents.yml")
    const npmTasks = read("tasks/npm-cli.yml")
    const verifyTasks = read("tasks/verify-cli.yml")
    const uninstallTasks = read("tasks/uninstall-cli.yml")
    const combined = `${agentsTasks}\n${npmTasks}\n${verifyTasks}\n${uninstallTasks}`

    // statusHooks is read by tasks/hooks.yml.
    for (const field of Object.keys(configFieldsOf("agents")).filter((f) => f !== "statusHooks")) {
      expect(agentsTasks).toContain(`rookery_parrot_${field}`)
    }
    for (const cli of ["claude", "codex", "opencode"]) {
      expect(agentsTasks).toContain(`/usr/local/bin/${cli}`)
    }
    for (const cli of ["pi", "gemini"]) {
      expect(agentsTasks).toContain(`id: ${cli}`)
    }
    expect(npmTasks).toContain("/usr/local/bin/{{ rookery_agents_cli.id }}")
    expect(combined).toContain("runuser")
    expect(combined).toContain("--ignore-scripts")
    expect(combined).toContain("state: absent")
    // Each CLI comes from its own installer: opencode's, Claude Code's and Codex's.
    for (const url of [
      "https://opencode.ai/install",
      "https://claude.ai/install.sh",
      "https://chatgpt.com/codex/install.sh",
    ])
      expect(agentsTasks).toContain(url)
    expect(combined).not.toContain("DISABLE_AUTOUPDATER")
    expect(combined).not.toContain("OPENCODE_DISABLE_AUTOUPDATE")
    expect(verifyTasks).toContain("--version")
    expect(verifyTasks).toContain("/var/lib/parrot-agents/")
  })

  test("tasks/hooks.yml hooks only Claude Code and Codex, and only while the setting is on", () => {
    expect(read("tasks/agents.yml")).toContain("tasks/hooks.yml")
    const hooks = read("tasks/hooks.yml")
    expect(hooks).toContain("rookery_parrot_statusHooks")
    expect(hooks).toContain("rookery_parrot_claude")
    expect(hooks).toContain("rookery_parrot_codex")
    for (const cli of ["pi", "opencode", "gemini"]) expect(hooks).not.toContain(cli)
    expect(hooks).toContain("runuser")
    // The files the tasks copy are in the plugin, and the program is runnable.
    for (const f of ["status.sh", "agent-hooks.ts"]) expect(existsSync(join(dir, "hooks", f))).toBe(true)
    expect(statSync(join(dir, "hooks/status.sh")).mode & 0o111).not.toBe(0)
  })

  test("holds no credential: a feature's config is installation choices, and keys come with a sign-in", () => {
    for (const feature of plugin.features ?? []) {
      for (const [name, desc] of Object.entries(configFieldsOf(feature.id))) {
        expect(desc.ann?.["rookery.ui.secret"], `${feature.id}.${name}`).toBeUndefined()
        expect(name, feature.id).not.toMatch(/key|token|secret|password/i)
      }
    }
    expect(existsSync(join(dir, "tasks/agent-keys.yml"))).toBe(false)
    for (const task of readdirSync(join(dir, "tasks")))
      expect(read(`tasks/${task}`), task).not.toMatch(/api_key/i)
  })

  test("uninstall tasks are gated on install markers, check /usr/local/bin symlinks, and never touch credential folders", () => {
    const agentsTasks = read("tasks/agents.yml")
    const npmTasks = read("tasks/npm-cli.yml")
    const uninstallTasks = read("tasks/uninstall-cli.yml")
    const combined = `${agentsTasks}\n${npmTasks}\n${uninstallTasks}`

    // Every uninstall path goes through uninstall-cli.yml and is gated on the per-CLI marker.
    expect(agentsTasks).toContain("tasks/uninstall-cli.yml")
    expect(npmTasks).toContain("tasks/uninstall-cli.yml")
    expect(uninstallTasks).toContain("/var/lib/parrot-agents/{{ rookery_agents_uninstall.id }}")
    expect(uninstallTasks).toContain("when: rookery_agents_uninstall_marker.stat.exists")

    // /usr/local/bin/<id> is removed only when stat confirms it is the symlink this feature created.
    expect(uninstallTasks).toContain("follow: false")
    expect(uninstallTasks).toContain("islnk")
    expect(uninstallTasks).toContain("lnk_target")
    expect(uninstallTasks).toContain("rookery_agents_uninstall.link_target")

    // Credential and config directories are never referenced or removed.
    for (const forbidden of ["/.claude", "/.config", "/.pi", "/.gemini"]) {
      expect(combined).not.toContain(forbidden)
    }
    // Only the standalone package directory inside .codex may be named, never .codex itself.
    const codexMatches = combined.match(/\.codex[^\s"']*/g) ?? []
    expect(codexMatches.length).toBeGreaterThan(0)
    for (const match of codexMatches) {
      expect(match).toBe(".codex/packages/standalone")
    }
  })
})

describe("the plugin's migrate", () => {
  test("drops the fields 0.9.0 removed and keeps the rest", () => {
    expect(
      migrate("service", "0.8.1", {
        ref: "0123456789abcdef0123456789abcdef01234567",
        terminals: [],
        fake: true,
      }),
    ).toEqual({
      fake: true,
    })
    expect(
      migrate("agents", "0.8.1", { claude: true, codex: false, anthropic_api_key: "", openai_api_key: "" }),
    ).toEqual({
      claude: true,
      codex: false,
    })
  })
  test("leaves a config that already fits as it is", () => {
    expect(migrate("agents", "0.9.0", { claude: true })).toEqual({ claude: true })
    expect(migrate("other", "0.1.0", { ref: "x" })).toEqual({ ref: "x" })
  })
  test("what it leaves of an old config fits each feature's config", () => {
    const old: Record<string, string[]> = {
      service: ["ref", "terminals"],
      agents: ["anthropic_api_key", "openai_api_key", "gemini_api_key"],
    }
    for (const f of plugin.features ?? []) {
      const fields = f.config?.desc.kind === "struct" ? Object.keys(f.config.desc.fields) : []
      const before = Object.fromEntries([...fields, ...(old[f.id] ?? [])].map((k) => [k, null]))
      expect(Object.keys(migrate(f.id, "0.8.1", before)).sort()).toEqual([...fields].sort())
    }
  })
})
