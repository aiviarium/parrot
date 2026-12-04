// Parrot on a Rookery host: installs the Parrot service and has rookeryd keep it running as the agent
// account, with its facet published under the host's node as host.<id>.svc.parrot.service.parrot.
import { definePlugin, feature, t, ui } from "@rookery/sdk"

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
          help: "The branch, tag or commit of the Parrot repository to run. A commit keeps every apply on the same code.",
          default: "main",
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
      service: { command: ["/usr/local/bin/parrot-service"], facets: ["parrot"] },
    }),
  ],
  interfaces: ["interfaces/parrot.agents.cbor"],
})
