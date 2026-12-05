// Parrot on a Rookery host: installs the Parrot service at the commit the admin accepted for this plugin's
// source, and has rookeryd keep it running as the agent account, with its facet published under the host's node
// as host.<id>.svc.parrot.service.parrot.
import { definePlugin, feature, type Migrate, t, ui } from "@rookery/sdk"

// Fields earlier versions had and this one dropped: the service's ref and terminals (it follows the plugin's source,
// 0.9.0), and the agents' API keys (now a way to sign in, not a setting). A profile from before keeps the rest.
const dropped: Record<string, string[]> = {
  service: ["ref", "terminals"],
  agents: ["anthropic_api_key", "openai_api_key", "gemini_api_key"],
}

export const migrate: Migrate = (feature, _from, config) =>
  Object.fromEntries(Object.entries(config).filter(([k]) => !dropped[feature]?.includes(k)))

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
        fake: ui(t.bool, {
          label: "Fake agent",
          help: "Also offer the fake provider, a scripted agent for trying a client with no model.",
          default: false,
        }),
        maxTurns: ui(t.int, {
          label: "Turns at once",
          help: "How many turns run at once on one provider's account, a whole number of at least 1. The rest wait in line, so parallel sessions don't storm an account's limits.",
          default: 4,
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
    feature("agents", {
      label: "Agent CLIs",
      description:
        "Coding agent CLIs for the agent account, kept at their latest releases and ready to sign in and run.",
      hostTypes: ["workstation", "nest"],
      packages: ["ca-certificates", "curl", "tar", "unzip"],
      tasks: "tasks/agents.yml",
      guide: "guide.md",
      config: t.struct({
        claude: ui(t.bool, {
          label: "Claude Code",
          help: "Install and update Claude Code (`claude`) from Anthropic's release channel.",
          default: true,
        }),
        codex: ui(t.bool, {
          label: "Codex",
          help: "Install and update OpenAI Codex (`codex`) from OpenAI's release channel.",
          default: true,
        }),
        opencode: ui(t.bool, {
          label: "opencode",
          help: "Install and update opencode (`opencode`) from OpenCode's release channel.",
          default: false,
        }),
        pi: ui(t.bool, {
          label: "Pi",
          help: "Install and update Pi (`pi`, `@earendil-works/pi-coding-agent`) from npm.",
          default: false,
        }),
        gemini: ui(t.bool, {
          label: "Gemini CLI",
          help: "Install and update Gemini CLI (`gemini`, `@google/gemini-cli`) from npm.",
          default: false,
        }),
        statusHooks: ui(t.bool, {
          label: "Agent status in terminals",
          help: "Add hooks to Claude Code's and Codex's own settings that tell the host's terminal what the agent is doing. Only Parrot's entries are added or removed.",
          default: true,
          group: "Options",
        }),
      }),
    }),
  ],
  interfaces: ["interfaces/parrot.agents.cbor"],
})
