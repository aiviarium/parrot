# Parrot

This machine runs the Parrot service. It starts coding agents on this host,
keeps their sessions, and shows each session to clients as one Sparrow facet,
`parrot.agents`. You don't start it: Rookery runs it as `{{ rookery_user }}`
and starts it again if it ends.

## Where it is

- The program: Parrot's `cli.ts` in `/opt/parrot`, run with Bun,
  `/usr/local/lib/parrot/bun`. Rookery starts it with the feature's config in
  `ROOKERY_CONFIG`.
- Version: `{{ rookery_parrot_ref }}`, a commit of the Parrot repository. The plugin pins one, so an apply doesn't run newer code on its own. Set the feature's `ref` to a branch, such as `main`, to follow it; each apply then moves to the branch's newest commit.
- Sessions are kept in `~/.local/state/parrot/parrot.db`.
- Its facet is `host.<id>.svc.parrot.service.parrot`, and Rookery's grants for
  the host say who may call it.

## Agents in terminals

{% if rookery_parrot_terminals | length %}
These programs run as agents in this host's terminals:

{% for t in rookery_parrot_terminals %}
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

## When something is wrong

- `journalctl -u rookeryd` has the service's log lines: it writes them to its
  standard error, which rookeryd passes on.
- A provider that is `missing` in Parrot's list has no CLI on this host or, for a
  terminal agent, no terminal profile. Install the CLI for the account that runs
  the service, and sign it in as that account.
