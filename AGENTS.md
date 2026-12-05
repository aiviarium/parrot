# Working on Parrot

Parrot runs coding agents on the machine where the code and the agent CLIs are, and serves them as a Sparrow facet implementing `parrot.agents`. It is TypeScript on Bun. This file is for coding agents working in this repository.

The Rust runtime that came before is at the tag `rust-final`.

## Layout

| Path | What it is |
| --- | --- |
| `packages/parrot-api/` | `@aiviarium/parrot-api`, what clients depend on. `definition/agents.ts` defines the interface with the builder in `definition/idl.ts`. `src/generated.ts`, `interfaces/` and `../../docs/reference/interface.md` are generated from it. `src/client.ts` has the typed client and the helpers to find facets |
| `packages/parrot-service/` | `@aiviarium/parrot-service`, the service. `runtime.ts` holds every session and `session.ts` one session. `provider.ts` is the contract with providers, and `providers/` holds them, the fake one among them. `rookery-config.ts` reads the feature's config it gets. `cli-process.ts` runs a CLI as a child process. `facet.ts` serves the runtime as a Sparrow facet, `serve.ts` connects it to a hub or a parent process, and `cli.ts` is the `parrot` command. `store.ts` and `sqlite.ts` keep sessions, and `tail.ts` follows transcripts |
| `packages/parrot-agents/` | `@aiviarium/parrot-agents`: translators for the CLIs' wire protocols and transcripts in `src/`, reporting to the `Sink` in `src/sink.ts`, and fake CLIs in `fake/` |
| `rookery-plugin/` | The Rookery plugin, `parrot/service`: `plugin.json` and `plugin.ts`, the Ansible tasks that install the service on a host, the agent status hooks in `hooks/` (`status.sh` and the installer `agent-hooks.ts`), and the feature's service, which rookeryd starts with the feature's config in `ROOKERY_CONFIG`, a guide for agents on the host, and `interfaces/parrot.agents.cbor`, which `bun run generate` writes. It needs nothing of Rookery at run time. See `docs/rookery.md` |
| `deps/sparrow/` | Sparrow, a pinned submodule. Its TypeScript package is a workspace member that `bun install` builds, and `scripts/test-hub.sh` builds its Go hub |
| `deps/rookery/` | Rookery, a pinned submodule that is not a workspace member and is never installed. `scripts/test-rookery.sh` builds its dev host, webdev, from it. The plugin SDK comes from `deps/rookery/sdk`, through `paths` in `packages/parrot-service/tsconfig.json`, so a host that runs the service needs only Sparrow. The root `package.json` lists `@aiviarium/sparrow` so the SDK's sources, which are outside every workspace, find it |
| `scripts/` | `test-hub.sh`, the tests on the reference hub, and `test-rookery.sh`, the tests on a Rookery host. `dist.sh` builds the release assets into `dist/`, and `generate-version.ts` writes `packages/parrot-service/src/version.ts` |
| `site/` | The documentation site, following aiviarium/docs-base. `site/AGENTS.md` says how it is built |
| `docs/` | The documentation pages, which read on GitHub and build the site |

## Build and check

These are what CI runs:

```bash
bun install --frozen-lockfile
bun run check            # Biome
bun run check:credentials  # no code reads a CLI's credential files or token variables
bun run typecheck
bun run generate:check  # the interface documents, and version.ts from plugin.json
bun run test
scripts/test-hub.sh      # Go 1.24 or later
scripts/test-rookery.sh  # Go as deps/rookery/go.work says
vale --minAlertLevel=warning README.md AGENTS.md packages/*/README.md docs site/AGENTS.md

cd site
npm ci
npm run check   # typecheck, lint, link check and build
```

Clone with `--recurse-submodules`, or run `git submodule update --init`, before `bun install`. To move to another Sparrow or Rookery commit, check it out in `deps/sparrow` or `deps/rookery` and commit the submodule. A Rookery commit must be on its main branch, and the plugin must still pass `rookery plugin check rookery-plugin`, which needs a Rookery build and Bun.

`bun run test` takes about 5 seconds, most of it starting fake CLIs, and `scripts/test-hub.sh` about 2 with a warm Go build cache. `scripts/test-rookery.sh` takes about 20 seconds with a warm Go build cache, most of it building webdev. CI runs the TypeScript, hub and Rookery jobs side by side for a change to `packages/`, `deps/`, `scripts/` or the Bun and Biome files at the root. It builds the documentation site for a change to `docs/` or `site/`, and a change to Markdown alone runs only Vale. Started by hand, CI runs everything.

## Tests

- Most tests drive the runtime directly, or through a Sparrow session over the in-memory binding, with the fake provider and the memory store. `test/helpers.ts` has `setup`, folders that clean up after themselves, and `Model`, which applies watch events as a client would.
- Every wait has a deadline (`within`, `Model.until`). Nothing waits for a fixed time to let something happen.
- `test/hub.test.ts` runs only with `PARROT_SPARROW` set to a built hub, which `scripts/test-hub.sh` does.
- `test/rookery.test.ts` runs only with `PARROT_WEBDEV` set to a built webdev, Rookery's dev host, which `scripts/test-rookery.sh` does. A shell in a host terminal runs `status.sh` with made-up hook payloads, and the tests wait on the status the host reports for the terminal.
- `test/hooks.test.ts` holds the status hooks' installer and `status.sh` to their rules, in temporary homes with fake CLIs and a fake `curl`.
- A provider is tested against fake CLIs from `packages/parrot-agents/fake`, never a real model. `test/plugin.test.ts` holds the plugin to the service: the facet name, the interface document and the flags its command uses.

## Changes that need a step more

- A change to the interface: edit `packages/parrot-api/definition/agents.ts` and raise its `VERSION`, minor for anything added and patch for wording. Then run `bun run generate`. A published version's document never changes; `bun run generate` refuses to overwrite one, and a test holds every new version to the published ones of its major version. Until a version is merged, `bun scripts/generate.ts --unpublished` in `packages/parrot-api` lets its document change.
- Inside version 1 the interface only grows: optional fields at the end of a struct, enum values, union variants, types and methods. Anything else is a new major version, a new interface beside the old one.
- A change to the interface that clients can see has a `CHANGELOG.md` entry in `@aiviarium/parrot-api`, under the interface's version. A change that adds to the interface is a minor one, and clients keep working without updating.

## Versions and releases

The repository has one version, the `version` in `rookery-plugin/plugin.json`, because Rookery's plugin sources read it from the commit. `bun run generate` copies it to `packages/parrot-service/src/version.ts`, which is committed and which `generate:check` holds. The packages' own `version` fields stay `0.0.0-dev`, since nothing is published to npm yet. Clients of `parrot-api` check the version of `parrot.agents`, not its package version. Inside 0.x a breaking change raises the minor and a patch never breaks.

To release:

1. Set `version` in `rookery-plugin/plugin.json`, run `bun run generate`, and merge that to main.
2. Tag the merge commit `vX.Y.Z`, or `vX.Y.Z-rc.N` after setting the version to that. `.github/workflows/release.yml` refuses a tag that isn't the plugin's version or isn't on main. It builds `parrot-<os>-<arch>` for linux and darwin on amd64 and arm64 with `scripts/dist.sh`. `release.json` is the linux/amd64 binary's `parrot version --json`. The release holds them with `SHA256SUMS` and a build attestation. A tag with `-rc` is a pre-release.
3. To rehearse, run `gh workflow run release.yml --ref BRANCH`. It builds everything and uploads `dist` as a workflow artifact. The run builds only: it makes no release. `scripts/dist.sh` does the same locally.

`PARROT_SERVICE_BIN=dist/parrot-linux-amd64 scripts/test-hub.sh` runs the hub tests against a compiled binary.

## Provider safety

Parrot drives agent CLIs on people's own provider accounts, and a banned account is the worst thing it can cause. What each provider allows is in the [provider policy](https://github.com/aiviarium/specs/blob/main/parrot/spec/providers/policy.heron.md), and these rules bind every change:

- **Official clients only.** Run each provider's own CLI as published. Never extract, copy, proxy or reuse its subscription tokens, and never offer a sign-in of our own. The service itself calls a provider with API keys only.
- **The CLI owns sign-in.** Run its login with the person present. Never ask for a password or a cookie, and never read a CLI's credential files or token variables: ask the CLI's own status command. `bun run check:credentials` fails a read of one, and an exception goes in its allowlist with the reason.
- **One person, one account.** A subscription sign-in belongs to the person who made it. A shared host runs on API keys.
- **No limit evasion.** Never switch accounts by ourselves when a limit is reached. Cap the sessions on one account, and back off between retries.
- **Automation uses API keys** unless a subscription's owner chose it on the record, where the provider's terms allow it.
- **Honest identity.** No spoofed user agent, client id or header.
- **Tolerate protocol changes.** Pin no CLI version, detect the version, and degrade in words.

Adding a provider means adding its row to the policy and having it reviewed, and so does a change to what a provider's terms allow.

## Conventions

- No plan files here. What a change decides goes into the spec in aiviarium/specs, or its planning tree while open, and open work into an issue. CI fails on files such as `plans/`, `PLAN.md` or `STATUS.md`.
- Write a short, specific commit subject, and add a body only when it explains something the diff does not.
- Commits and pull requests carry no attribution trailers, such as `Co-Authored-By` or `Assisted-by`, and no links to sessions.
- A comment gives the reason for the code in a sentence. Neither code nor docs refer to plans or decisions made elsewhere.
- Documentation is written for people, in short sentences and with tables for lookups. It has to pass Vale.
- Tests and fixtures use made-up names, keys and addresses, never a real account or machine.
- Secrets never go into argv, logs or the repository. The hub credential comes from a file or the environment.
