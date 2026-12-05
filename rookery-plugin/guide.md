# Parrot

This host uses Rookery's Parrot plugin, which brings two independent features:
`parrot/service` runs the Parrot service, and `parrot/agents` installs and
updates the coding agent CLIs as `{{ rookery_user }}`.

{% if rookery_feature is not defined or rookery_feature.id == 'parrot/service' or 'parrot/service' in (rookery_plugin_features | default([])) %}
## The service (`parrot/service`)

The Parrot service starts coding agents on this host, keeps their sessions, and
shows each session to clients as one Sparrow facet, `parrot.agents`. You don't
start it: Rookery runs it as `{{ rookery_user }}` and starts it again if it
ends.

- The program: the `parrot` binary of a Parrot release, `/usr/local/lib/parrot/parrot`,
  checked against the release's SHA-256. Rookery starts it with the feature's config in
  `ROOKERY_CONFIG`.
- Version: the release of the Parrot repository that was accepted for this plugin's source in
  Rookery, `{{ rookery_plugin_source_version | default('unknown') }}`. A newer release reaches
  the host once an admin accepts it for the source and applies.
- Sessions are kept in `~/.local/state/parrot/parrot.db`.
- Its facet is `host.<id>.svc.parrot.service.parrot`, and Rookery's grants for
  the host say who may call it.
{% endif %}

{% if rookery_feature is not defined or rookery_feature.id == 'parrot/agents' or 'parrot/agents' in (rookery_plugin_features | default([])) %}
## Agent CLIs (`parrot/agents`)

The selected coding agent CLIs are installed as `{{ rookery_user }}` from each
vendor's official channel at its latest release, linked onto `/usr/local/bin`
so both rookeryd's sessions and the service see them, and kept on their own
auto-update channels.

| CLI | Binary | Enabled |
| --- | --- | --- |
| Claude Code | `claude` | {{ 'yes' if (rookery_parrot_claude | default(false) | bool) else 'no' }} |
| Codex | `codex` | {{ 'yes' if (rookery_parrot_codex | default(false) | bool) else 'no' }} |
| opencode | `opencode` | {{ 'yes' if (rookery_parrot_opencode | default(false) | bool) else 'no' }} |
| Pi | `pi` | {{ 'yes' if (rookery_parrot_pi | default(false) | bool) else 'no' }} |
| Gemini CLI | `gemini` | {{ 'yes' if (rookery_parrot_gemini | default(false) | bool) else 'no' }} |

Sign each enabled CLI in as `{{ rookery_user }}` before starting sessions with
it: a client does that through Parrot, with an account or an API key. Removing a CLI from the feature's config uninstalls it on the next apply.

While `statusHooks` is on, Claude Code's `~/.claude/settings.json` and Codex's `~/.codex/hooks.json` hold hooks
from Parrot. They tell the terminal of this host what the agent is doing, and do nothing elsewhere. Only
Parrot's entries are added or removed, and your own hooks stay. Turn `statusHooks` off and apply to remove them.
If you remove the feature itself, they stay and do nothing. Codex asks you to review new hooks with `/hooks`.
{% endif %}

## When something is wrong

- `journalctl -u rookeryd` has the service's log lines: it writes them to its
  standard error, which rookeryd passes on.
- A provider that is `missing` in Parrot's list has no CLI on this host. Enable the CLI in `parrot/agents` (or
  install it for `{{ rookery_user }}`), and sign it in as that account.
