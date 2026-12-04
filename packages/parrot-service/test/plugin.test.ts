// The Rookery plugin in rookery-plugin/: what its definition promises is what the service and tasks do.
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { agentsDocument, agentsInterface } from "@aiviarium/parrot-api"
import plugin from "../../../rookery-plugin/plugin"
import { rookeryConfig } from "../src/rookery-config"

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
    ]
    const tasks = readdirSync(join(dir, "tasks")).map((f) => read(join("tasks", f)))
    const defined = new Set(fromRookery)
    // Each feature's config, as rookery_<plugin>_<field>.
    for (const f of plugin.features ?? [])
      for (const k of Object.keys(configFieldsOf(f.id))) defined.add(`rookery_parrot_${k}`)
    for (const t of tasks) {
      for (const m of t.matchAll(/^\s*(?:-\s+)?(rookery_[a-z0-9_]+):/gm)) defined.add(m[1] as string)
      for (const m of t.matchAll(/(?:register|loop_var):\s*(rookery_[a-z0-9_]+)/g))
        defined.add(m[1] as string)
    }
    const used = new Set(tasks.flatMap((t) => [...t.matchAll(/\brookery_[a-z0-9_]+/g)].map((m) => m[0])))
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

  test("its manifest names the definition, minor version, and the permission features need", () => {
    const manifest = JSON.parse(read("plugin.json"))
    expect(manifest).toMatchObject({
      id: "parrot",
      version: "0.8.1",
      entry: { definition: "plugin.ts" },
      permissions: ["machines:apply"],
    })
  })

  test("pins a commit by default, and installs packages without running their scripts as root", () => {
    expect(read("plugin.ts")).toMatch(/const PARROT_REF = "[0-9a-f]{40}"/)
    expect(read("plugin.ts")).toContain("default: PARROT_REF")
    const tasks = read("tasks/service.yml")
    expect(tasks).toMatch(/bun install --frozen-lockfile --ignore-scripts/)
    expect(tasks).toContain("runuser")
    expect(read("tasks/bun.yml")).toContain("sha256:")
  })

  test("reads the service feature's config in the service, with a field for each one the feature declares", () => {
    const declared = Object.keys(configFieldsOf("service"))
    expect(declared).toEqual(["ref", "terminals", "fake"])
    // ref is for the install; the service reads the others.
    const source = readFileSync(join(import.meta.dir, "../src/rookery-config.ts"), "utf8")
    for (const field of declared.filter((f) => f !== "ref")) expect(source).toContain(field)
    expect(service?.service?.command.slice(-2)).toEqual(["serve", "--stdio"])
    const config = rookeryConfig({
      ROOKERY_CONFIG: JSON.stringify({ ref: "x", terminals: ["a=b"], fake: true }),
    })
    expect(config).toEqual({ terminals: ["a=b"], fake: true })
  })

  test("declares the agents feature independently of service, with labelled boolean switches and no version pin", () => {
    expect(agents).toBeDefined()
    expect(agents?.service).toBeUndefined()
    expect(agents?.requires ?? []).toEqual([])
    expect(agents?.hostTypes).toEqual(["workstation", "nest"])
    expect(agents?.tasks).toBe("tasks/agents.yml")
    expect(agents?.guide).toBe("guide.md")

    const fields = configFieldsOf("agents")
    const keys = ["anthropic_api_key", "openai_api_key", "gemini_api_key"]
    expect(Object.keys(fields)).toEqual(["claude", "codex", "opencode", "pi", "gemini", ...keys])
    for (const [name, desc] of Object.entries(fields).filter(([n]) => !keys.includes(n))) {
      expect(desc.kind, name).toBe("bool")
      expect(typeof desc.ann?.["rookery.ui.label"]).toBe("string")
      expect(typeof desc.ann?.["rookery.ui.help"]).toBe("string")
      expect(typeof desc.ann?.["rookery.ui.default"]).toBe("boolean")
    }
    // The API keys are secret text with no key by default: the hub seals them and never returns them.
    for (const name of keys) {
      expect(fields[name]?.kind, name).toBe("string")
      expect(fields[name]?.ann?.["rookery.ui.secret"], name).toBe(true)
      expect(fields[name]?.ann?.["rookery.ui.default"], name).toBe("")
      expect(typeof fields[name]?.ann?.["rookery.ui.label"], name).toBe("string")
    }
    expect(fields.claude?.ann?.["rookery.ui.default"]).toBe(true)
    expect(fields.codex?.ann?.["rookery.ui.default"]).toBe(true)
    expect(fields).not.toHaveProperty("version")
    expect(fields).not.toHaveProperty("ref")
  })

  test("tasks/agents.yml converges every declared CLI as the agent account without disabling auto-update", () => {
    const agentsTasks = read("tasks/agents.yml")
    const npmTasks = read("tasks/npm-cli.yml")
    const verifyTasks = read("tasks/verify-cli.yml")
    const uninstallTasks = read("tasks/uninstall-cli.yml")
    const combined = `${agentsTasks}\n${npmTasks}\n${verifyTasks}\n${uninstallTasks}`

    const keyTasks = read("tasks/agent-keys.yml")
    for (const field of Object.keys(configFieldsOf("agents"))) {
      expect(`${agentsTasks}\n${keyTasks}`).toContain(`rookery_parrot_${field}`)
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
    expect(agentsTasks).toContain("sha1:")
    expect(agentsTasks).toContain("sha512-")
    expect(combined).not.toContain("DISABLE_AUTOUPDATER")
    expect(combined).not.toContain("OPENCODE_DISABLE_AUTOUPDATE")
    expect(verifyTasks).toContain("--version")
    expect(verifyTasks).toContain("/var/lib/parrot-agents/")
  })

  test("every task that touches an API key hides it from logs and diffs, and keeps it out of arguments", () => {
    const file = read("tasks/agent-keys.yml")
    expect(read("tasks/agents.yml")).toContain("tasks/agent-keys.yml")
    const tasks = Bun.YAML.parse(file) as Record<string, unknown>[]
    const keyed = tasks.filter((t) => /api_key|API_KEY/.test(JSON.stringify(t)))
    expect(keyed.length).toBeGreaterThan(0)
    for (const task of tasks) {
      // Every task of the file, since a task that registers output or reads a fact holds a key as well.
      expect(task.no_log, String(task.name)).toBe(true)
      expect(task.diff, String(task.name)).toBe(false)
    }
    // A key is never in a command's arguments or environment; Codex reads it on standard input.
    for (const task of tasks) {
      const command = task["ansible.builtin.command"] as { argv?: string[]; stdin?: string } | undefined
      if (!command) continue
      expect(JSON.stringify(command.argv), String(task.name)).not.toMatch(/api_key|API_KEY/)
      expect(JSON.stringify(task.environment ?? {}), String(task.name)).not.toMatch(/api_key|API_KEY/)
    }
    const login = tasks.find((t) => String(t.name).startsWith("Give Codex"))
    expect(login?.["ansible.builtin.command"]).toMatchObject({
      argv: expect.arrayContaining(["login", "--with-api-key"]),
      stdin: "{{ rookery_parrot_openai_api_key }}",
    })
    // The key file is the agent's alone, in a folder closed to others.
    const copy = tasks.find((t) => String(t.name).startsWith("Write the agent's API key file"))
    expect(copy?.["ansible.builtin.copy"]).toMatchObject({ mode: "0600", owner: "{{ rookery_user }}" })
    const dir = tasks.find((t) => String(t.name).startsWith("Ensure the folder of the API key file"))
    expect(dir?.["ansible.builtin.file"]).toMatchObject({ mode: "0700", owner: "{{ rookery_user }}" })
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

  test("ships terminal profiles for installed CLIs not already built into Rookery", () => {
    const profiles = agents?.terminalProfiles ?? []
    expect(profiles).toEqual(["tui/opencode.yaml", "tui/pi.yaml", "tui/gemini.yaml"])
    for (const file of profiles) {
      expect(existsSync(join(dir, file))).toBe(true)
      const content = read(file)
      expect(content).toContain("profile:")
      expect(content).toContain("match:")
    }
    expect(profiles.some((p) => p.includes("claude") || p.includes("codex"))).toBe(false)
  })
})
