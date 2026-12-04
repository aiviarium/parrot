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

- The program: Parrot's `cli.ts` in `/opt/parrot`, run with Bun,
  `/usr/local/lib/parrot/bun`. Rookery starts it with the feature's config in
  `ROOKERY_CONFIG`.
- Version: `{{ rookery_parrot_ref | default('the pinned commit') }}`, a commit of
  the Parrot repository. The plugin pins one, so an apply doesn't run newer
  code on its own. Set the feature's `ref` to a branch, such as `main`, to
  follow it; each apply then moves to the branch's newest commit.
- Sessions are kept in `~/.local/state/parrot/parrot.db`.
- Its facet is `host.<id>.svc.parrot.service.parrot`, and Rookery's grants for
  the host say who may call it.

### Agents in terminals

{% if (rookery_parrot_terminals | default([])) | length %}
These programs run as agents in this host's terminals:

{% for t in rookery_parrot_terminals | default([]) %}
- `{{ t }}`
{% endfor %}

{% else %}
No program is set up to run as an agent in a terminal.

{% endif %}
Each such session has a terminal on this host, labelled `parrot.session=<the
session's id>`. `Sessions.list` of the host's facet shows it, and anyone who may
use the host can attach to it. Parrot reads the screen through the host's
terminal profile for the program, so a program with no profile can't be one.
The conversation stays in the terminal; Parrot reports only when the agent works,
waits for a permission or a question, and ends.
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
it, or give the feature an API key: `anthropic_api_key`, `openai_api_key` or
`gemini_api_key`, which Rookery seals and the host keeps in
`~/.config/parrot/agents.env` (mode 0600), and in Codex's own store. Removing a CLI from the feature's config uninstalls it on the next apply.
{% endif %}

## When something is wrong

- `journalctl -u rookeryd` has the service's log lines: it writes them to its
  standard error, which rookeryd passes on.
- A provider that is `missing` in Parrot's list has no CLI on this host or, for a
  terminal agent, no terminal profile. Enable the CLI in `parrot/agents` (or
  install it for `{{ rookery_user }}`), and sign it in as that account.
