// Parrot on a Rookery host: installs the Parrot service and has rookeryd keep it running as the agent
// account, with its facet published under the host's node as host.<id>.svc.parrot.service.parrot.
import { definePlugin, feature, t, ui } from "@rookery/sdk"

// The commit of the Parrot repository that hosts run unless a profile sets another ref. A new version of Parrot
// reaches hosts by changing this with the plugin's version in plugin.json, so an apply never runs code that
// merged after the plugin was released. A profile that sets ref to a branch such as main follows it instead.
const PARROT_REF = "4e93d2a0c5742052dbf650dcd8cfd750eac455c7"

export default definePlugin({
  features: [
    feature("service", {
      label: "Parrot",
      description:
        "The Parrot service: coding agents on this host, started and followed through one Sparrow facet.",
      hostTypes: ["workstation", "nest"],
      packages: ["ca-certificates", "git", "unzip"],
      tasks: "tasks/service.yml",
      guide: "guide.md",
      config: t.struct({
        ref: ui(t.string, {
          label: "Version",
          help: "The commit, tag or branch of the Parrot repository to run. The default is the commit this version of the plugin pins; a branch such as main follows it on every apply.",
          default: PARROT_REF,
        }),
        terminals: ui(t.list(t.string), {
          label: "Agents in terminals",
          help: "Programs with only a terminal screen to offer as agents, one ID=COMMAND a line, such as claude-tui=claude. The host needs a terminal profile for each program.",
          default: [],
        }),
        fake: ui(t.bool, {
          label: "Fake agent",
          help: "Also offer the fake provider, a scripted agent for trying a client with no model.",
          default: false,
        }),
      }),
      // One command for every host: the service reads the feature's config from ROOKERY_CONFIG.
      service: {
        command: [
          "/usr/local/lib/parrot/bun",
          "/opt/parrot/packages/parrot-service/src/cli.ts",
          "serve",
          "--stdio",
        ],
        facets: ["parrot"],
      },
    }),
  ],
  interfaces: ["interfaces/parrot.agents.cbor"],
})
