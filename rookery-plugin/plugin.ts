// Parrot on a Rookery host: installs the Parrot service and has rookeryd keep it running as the agent
// account, with its facet published under the host's node as host.<id>.svc.parrot.service.parrot.
import { definePlugin, feature, t, ui } from "@rookery/sdk"

// The commit of the Parrot repository that hosts run unless a profile sets another ref. A new version of Parrot
// reaches hosts by changing this with the plugin's version in plugin.json, so an apply never runs code that
// merged after the plugin was released. A profile that sets ref to a branch such as main follows it instead.
const PARROT_REF = "cace78f17d119d9d546a864c3e6bf5e1f4ee1cdc"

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
    feature("agents", {
      label: "Agent CLIs",
      description:
        "Coding agent CLIs for the agent account, kept at their latest releases and ready to sign in and run.",
      hostTypes: ["workstation", "nest"],
      packages: ["ca-certificates", "curl", "tar", "unzip"],
      tasks: "tasks/agents.yml",
      guide: "guide.md",
      terminalProfiles: ["tui/opencode.yaml", "tui/pi.yaml", "tui/gemini.yaml"],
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
        anthropic_api_key: ui(t.string, {
          label: "Anthropic API key",
          help: "For Claude Code, opencode and Pi to call Anthropic with, instead of signing in. Empty means none. The hub keeps it sealed and never shows it again; the host keeps it in a file only the agent account can read.",
          secret: true,
          default: "",
        }),
        openai_api_key: ui(t.string, {
          label: "OpenAI API key",
          help: "For Codex, opencode and Pi to call OpenAI with, instead of signing in. Codex is given it with `codex login --with-api-key`. Empty means none, and signs Codex out of a key it was given here. The hub keeps it sealed and never shows it again.",
          secret: true,
          default: "",
        }),
        gemini_api_key: ui(t.string, {
          label: "Gemini API key",
          help: "For Gemini CLI and Pi to call Google with, instead of signing in. Empty means none. The hub keeps it sealed and never shows it again.",
          secret: true,
          default: "",
        }),
      }),
    }),
  ],
  interfaces: ["interfaces/parrot.agents.cbor"],
})
