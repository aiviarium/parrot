# Parrot documentation

Parrot runs coding agents on the machine where the code and the agent CLIs are, and serves them on a Sparrow hub. A Parrot service publishes one facet implementing the `parrot.agents` interface for its machine. Any client of the hub can then list the agents and start sessions in a folder. It sends prompts and answers approvals, and follows each turn as it streams in.

Parrot has no user interface. Crow's Parrot integration draws one, and any program with a Sparrow client can call the interface.

It is for people building a client over coding agents, running the service on their machines, or adding a provider for another agent CLI.

| Page | What it covers |
| --- | --- |
| [Getting started](quick-start.md) | A local hub, the service on it, and a first session from TypeScript |
| [Concepts](concepts.md) | The service, providers, sessions, turns, items and requests |
| [Items and events](items.md) | What a session holds, and how a client follows it |
| [Providers](providers.md) | What a provider does, and the fake one |
| [Claude Code](claude-code.md) | The `claude` provider |
| [Codex](codex.md) | The `codex` provider |
| [Pi](pi.md) | The `pi` provider |
| [opencode](opencode.md) | The `opencode` provider |
| [ACP agents](acp.md) | Any agent that speaks the Agent Client Protocol |
| [On Rookery hosts](rookery.md) | The Rookery plugin that runs the service on a host, and agents in terminals |
| [From the prototype](from-the-prototype.md) | Where Parrot came from, and what changed on the way |
| [The interface](reference/interface.md) | Every method and type of `parrot.agents@1` |
| [The API package](reference/api.md) | `@aiviarium/parrot-api`, what clients depend on |
| [The service](reference/service.md) | The `parrot` command, its options and where it keeps sessions |
| [Protocol translators](reference/agents.md) | `@aiviarium/parrot-agents` |

## Where to start

- To try Parrot, follow [Getting started](quick-start.md).
- To write a client, read [Concepts](concepts.md), [Items and events](items.md) and [the API package](reference/api.md).
- To add an agent CLI, read [Providers](providers.md).

## How it fits together

| Project | Is |
| --- | --- |
| [Sparrow](https://github.com/aiviarium/sparrow) | The protocol and the hub. A Parrot service is a node of a Sparrow hub |
| [Rookery](https://rookery.helight.dev/) | Provisioning and management for machines. It installs the agent CLIs and runs services on its hosts |
| [Crow](https://github.com/aiviarium/crow) | The app on Sparrow. Its Parrot integration is a client of the interface |
| Parrot | Coding agents on a machine, as one Sparrow interface |
