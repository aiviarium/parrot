<h1><a href="https://github.com/aiviarium/parrot"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/aiviarium/.github/main/brand/lockups/lockup-parrot.svg"><img src="https://raw.githubusercontent.com/aiviarium/.github/main/brand/lockups/lockup-parrot-light.svg" alt="Parrot" height="56"></picture></a><br><a href="https://github.com/aiviarium/parrot/actions/workflows/ci.yml"><img src="https://aiviarium-badges.helight.workers.dev/parrot/github/actions/workflow/status/aiviarium/parrot/ci.yml?branch=main&label=CI" alt="CI"></a> <a href="#license"><img src="https://aiviarium-badges.helight.workers.dev/parrot/github/license/aiviarium/parrot" alt="License"></a></h1>

Coding agents as Sparrow services.

Parrot runs coding agents on the machine where the code and the agent CLIs are, and serves them on a [Sparrow](https://github.com/aiviarium/sparrow) hub. Each machine's service publishes one facet that implements the `parrot.agents` interface. Through it a client lists the agents, starts sessions in a folder, sends prompts and answers approvals. It follows turns as they stream in: messages, reasoning, tool calls, commands, file changes and plans. A client can do all of that without knowing which CLI runs the session.

Parrot speaks each CLI's own programmatic mode and reads its session transcripts, so sessions started outside Parrot can be found and attached. It has no user interface: Crow's Parrot integration draws one, and any Sparrow client can call the interface. [Rookery](https://rookery.helight.dev/) provisions the machines and installs the CLIs.

Parrot is early. The interface is version 1 and grows without breaking clients. The service and its providers change quickly.

## Quick start

Parrot needs [Bun](https://bun.sh) 1.3 or later. Clone it with its submodules, then serve the fake provider, a scripted agent, on a hub:

```bash
git clone --recurse-submodules https://github.com/aiviarium/parrot
cd parrot
bun install
bun packages/parrot-service/src/cli.ts serve --fake \
  --hub wss://hub.example.net/sparrow/ws --node parrot.studio --credential-file ~/.config/parrot/link
```

The hub must know the node `parrot.studio` and the link credential in that file, and hold the interface document that `parrot interface` writes. [Getting started](https://aiviarium.helight.dev/parrot/learn/quick-start/) sets up a local hub and calls the service from TypeScript.

## Documentation

The documentation is at [aiviarium.helight.dev/parrot](https://aiviarium.helight.dev/parrot/), built with the spec from [aiviarium/specs](https://github.com/aiviarium/specs) (`parrot/`).

- [Concepts](https://aiviarium.helight.dev/parrot/learn/concepts/) covers the service, providers, sessions, turns, items and requests.
- [Items and events](https://aiviarium.helight.dev/parrot/learn/items/) covers what a session holds and how a client follows it.
- [On Rookery hosts](https://aiviarium.helight.dev/parrot/learn/on-rookery/) says how the Rookery plugin runs the service on a host.
- [The interface](docs/reference/interface.md) lists every method and type of `parrot.agents@1`.

## What is in it

| Part | Holds |
| --- | --- |
| `packages/parrot-api` | `@aiviarium/parrot-api`: the interface definition, its TypeScript types, its document and a typed client. Clients depend on this alone |
| `packages/parrot-service` | `@aiviarium/parrot-service`: the runtime, its store, the providers and the `parrot` command |
| `packages/parrot-agents` | `@aiviarium/parrot-agents`: translators for the CLIs' protocols and transcripts, and fake CLIs |
| `deps/sparrow` | Sparrow, pinned as a submodule, for its TypeScript package and the reference hub the tests run |

The Rust runtime, its drivers and its terminal emulator ended at the tag `rust-final`.

## Build and test

```bash
bun install
bun run check          # Biome
bun run typecheck
bun run generate:check # the generated types, document and reference page are current
bun run test
scripts/test-hub.sh    # builds the reference hub (Go 1.24 or later) and runs the service on it
scripts/test-rookery.sh # builds Rookery's dev host and runs the status hooks in its terminals
```

The documentation site builds on Node 22 or later:

```bash
cd site
npm ci
npm run build
```

## Contributing

Read [AGENTS.md](AGENTS.md) for the layout, the checks and the conventions. Open an issue before a pull request.

## Third-party code

Some code follows other projects. [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) holds their notices.

## License

Licensed under either of the [Apache License, Version 2.0](LICENSE-APACHE) or the [MIT license](LICENSE-MIT), at your option. Contributions are licensed the same way.
