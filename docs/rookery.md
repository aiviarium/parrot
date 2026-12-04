# On Rookery hosts

Agents run where the code and the agent CLIs are. On a Rookery host that is the host itself: Rookery installs the CLIs there, and they are signed in as the host's agent account. So the Parrot service runs on the host, as the agent account, next to the CLIs it starts.

Parrot brings a Rookery plugin for it, `rookery-plugin/` in this repository. The plugin installs the service and has rookeryd keep it running. Rookery doesn't name Parrot. It installs the plugin as it installs any plugin from a source.

## One node per host

A Rookery host is one Sparrow node, `host.<id>`, served by rookeryd. No other process on the host opens a node, so the service doesn't dial the hub there. It runs with `--stdio`, as a child of rookeryd, which relays its facet under the host's node:

```text
client ── hub ── rookeryd (node host.<id>) ── parrot serve --stdio (the agent account)
```

| Part | Does |
| --- | --- |
| rookeryd | Starts the service as the agent account and again when it ends. Publishes its facet as `host.<id>.svc.parrot.service.parrot` |
| rookeryd | Passes each call on with the principal, groups and context the hub set |
| The hub | Holds the interface document, which the plugin brings, so it accepts the facet's `implements` claim |
| Rookery's grants | Decide who may call the facet, as they do for every facet of the host |

Clients don't depend on the facet's name. The facet hash leaves the name out, and clients find the facet by its `implements` hash.

## The plugin

The plugin has two independent features: `parrot/service` runs the Parrot service, and `parrot/agents` installs and updates the coding agent CLIs. A host's profile can list either one on its own or both together.

```bash
rookery plugin source add git https://github.com/aiviarium/parrot --ref main
rookery plugin install SOURCE parrot
rookery profile set dev-1 --keep --feature parrot/service --feature parrot/agents
rookery apply dev-1
```

Rookery finds the plugin because its `plugin.json` is one level below the repository's root. Pin the source to a commit, and accept a newer one when you have read it.

### The service (`parrot/service`)

Applying `parrot/service` does this on the host, as root:

| Step | Does |
| --- | --- |
| Bun | Installs a pinned version, checked against its checksum, in `/usr/local/lib/parrot`. The host's own Bun is left alone |
| Sources | Fetches this repository at the feature's `ref` into `/opt/parrot`, with Sparrow, and installs the packages without running their lifecycle scripts, which would run as root. Sparrow's TypeScript package needs a build, which runs as the agent account |
| Command | None: rookeryd runs `parrot serve --stdio` with Bun, and the service reads the feature's config from `ROOKERY_CONFIG` |

Then rookeryd starts the service as the agent account. The service keeps its sessions in the agent's `~/.local/state/parrot`.

| Config | Means |
| --- | --- |
| `ref` | The commit, tag or branch of this repository to run. The default is a commit the plugin pins, so a new version of Parrot reaches hosts with a new version of the plugin. A branch such as `main` follows it on every apply. `terminals` and `fake` need a version that reads `ROOKERY_CONFIG`, and the apply fails saying so when `ref` is older |
| `terminals` | The agents in terminals to offer, one `ID=COMMAND` each. None by default. They add to any `--terminal` option |
| `fake` | Also offer the fake provider. Off by default |

The plugin's folder also holds `parrot.agents.cbor`, the interface document, which `bun run generate` rewrites whenever the interface changes. Rookery stores it with the plugin, and the hub holds it for as long as the plugin is installed and enabled.

A profile sets a value as `parrot/service:ref=COMMIT`.

Clients find a host's service by the `implements` hash among the host's facets. A host without the feature has none.

### Agent CLIs (`parrot/agents`)

Applying `parrot/agents` installs the chosen coding agent CLIs as the agent account, so both the service and rookeryd's terminal sessions find them on `PATH`. It works without `parrot/service` and without a host Node.js toolchain.

| Config | CLI | Binary | Default | Channel |
| --- | --- | --- | --- | --- |
| `claude` | Claude Code | `claude` | `true` | Anthropic's official installer |
| `codex` | Codex | `codex` | `true` | OpenAI's official installer |
| `opencode` | opencode | `opencode` | `false` | OpenCode v2 tarball on npm |
| `pi` | Pi | `pi` | `false` | `@earendil-works/pi-coding-agent` on npm, with Bun |
| `gemini` | Gemini CLI | `gemini` | `false` | `@google/gemini-cli` on npm, with Bun |

Each CLI installs into the agent account's home (`~/.local/bin`, `~/.opencode/bin` or `~/.local/share/parrot/agents` using Parrot's Bun at `/usr/local/lib/parrot/bun`, with `--ignore-scripts`) and links into `/usr/local/bin`. A profile enables or disables individual CLIs as `parrot/agents:opencode=true` or `parrot/agents:codex=false`.

The CLIs track their latest releases rather than a pinned version:

- On each apply, every enabled CLI installs at its vendor's latest release or updates to it, verifying the checksums the vendor publishes. Disabling a CLI uninstalls it on the next apply.
- Between applies, each CLI's built-in updater stays enabled.

The feature also brings terminal profiles for `opencode`, `pi` and `gemini` in `/etc/rookery/tui.d`, beside Rookery's built-in profiles for Claude Code and Codex.

Install puts the binaries in place without credentials. Sign each CLI in as the agent account after the apply, before starting sessions with it, or give the feature an API key.

#### API keys

Three optional fields of the feature take a key to use instead of signing in. They are `secret` fields: the hub seals them, no read of the profile returns them, and the host receives them only while an apply runs.

| Config | For | Where the host keeps it |
| --- | --- | --- |
| `anthropic_api_key` | Claude Code, opencode, Pi | `ANTHROPIC_API_KEY` in `~/.config/parrot/agents.env` |
| `openai_api_key` | Codex, opencode, Pi | Codex's own store, through `codex login --with-api-key` on its standard input; `OPENAI_API_KEY` in `agents.env` for the others |
| `gemini_api_key` | Gemini CLI, Pi | `GEMINI_API_KEY` in `agents.env` |

`agents.env` belongs to the agent account, mode 0600, in a folder of mode 0700. The service reads it each time it starts a CLI, so a key set by an apply reaches the next session without a restart. It ignores the file if others can read it. A key set in the service's own environment wins over the file. No key is in a command's arguments, a log or a diff: every task that reads one sets `no_log`. A key may have no spaces or line breaks.

Give a key with `rookery profile set HOST --keep --feature parrot/agents --secret parrot/agents:anthropic_api_key`, which reads it from standard input or asks for it. A write that leaves it out keeps it, and `--clear-secret` removes it: the next apply deletes the file, or signs Codex out of the key it was given. A key in the profile is applied every time, so it replaces what a later sign-in to Codex stored.

## Agents in terminals

Some agent CLIs have no protocol to speak, only a screen. The `terminal` provider runs one in a terminal of the host and reads the screen through Rookery:

```bash
parrot serve --stdio --terminal claude-tui=claude
```

Or set `terminals` to `claude-tui=claude` in the feature's config. The provider needs a terminal profile on the host for the program, such as the ones Rookery has for Claude Code and Codex. A feature of any plugin can add one with `terminalProfiles`. Rookery's page on terminal profiles says how to write one.

| Part | Does |
| --- | --- |
| Terminal | `Terminals.run` starts the program in the session's folder, as the agent account |
| Label | The terminal has the label `parrot.session=<the session's id>`, so a client that lists the host's sessions finds the agent's terminal |
| Prompt | Once the profile's `idle` state holds, `Terminals.act` runs its `submit` action, or `submit-paste` for a prompt of several lines. The host calls an agent idle as soon as its output stops, which is also true while it starts and the profile has not read its prompt yet, so the provider waits for the profile's state. It fails with the state the profile reads if the prompt does not show within a minute |
| State | The host's agent state for the terminal is the session's: `working` is a running turn, and `idle` for a moment ends it |
| Dialogs | A terminal blocked on a permission becomes an approval, and one blocked on a question becomes a question with the dialog's options. Answering runs the profile's `approve`, `deny` or `choose` action. A dialog answered in the terminal withdraws the request |
| Interrupt | `Terminals.interrupt` presses the program's stop key, and the turn ends interrupted |
| End | Stopping the session closes the terminal. When the program exits, the session ends with its exit code |

The conversation stays in the terminal. The session shows when the agent works, what it asks and when it stops, and a notice says where the rest is. A turn that a person starts by typing in the terminal is a turn of the session too.

If no profile recognises the program, it fails to start, and the provider is `missing` while the host has no profile for it. A turn is over once the agent has been idle for a moment, because a profile's `idle` can hold between two steps of the agent's work.

The provider works only for a service that rookeryd started: it reaches the host's terminals on the same session as its own facet, through the host named in `ROOKERY_NODE`. On a node of its own the option is refused.

## A node of its own

Anywhere else, the service is a node of its own. The hub's document needs:

| Entry | Holds |
| --- | --- |
| A node | Its id, such as `parrot.studio`, and a link credential it dials in with |
| `ref.interfaces` | The interface documents the service claims, which `parrot interface` writes |
| Grants | Who may use the node's facet |

Then the service dials in:

```bash
parrot serve --hub wss://hub.example.net/sparrow/ws --node parrot.studio --credential-file ~/.config/parrot/link
```

The facet is named after the node. [Getting started](quick-start.md) does all of this with a local hub.
