# parrot-api

`@aiviarium/parrot-api` is what a client of Parrot depends on: the `parrot.agents` Sparrow interface, its
TypeScript types, its document and a typed client. It depends only on `@aiviarium/sparrow`, for matching versions. Any Sparrow session with
`call` and `stream` fits, such as a `Session` of `@aiviarium/sparrow`.

```ts
import { AgentsClient, agentsFacets } from "@aiviarium/parrot-api"

const [facet] = agentsFacets(session.peerSchema!)
const parrot = new AgentsClient(session, facet!.name)
const s = await parrot.call("Sessions.start", { provider: "claude", cwd: "/src/notes", prompt: { text: "Hi" } })
for await (const e of parrot.stream("Sessions.watch", { session: s.id })) console.log(e.body.variant)
```

## Layout

| Path | What it is |
| --- | --- |
| `definition/agents.ts` | The interface, written with the builder in `definition/idl.ts`, every ID given |
| `src/generated.ts` | Generated: the types, `Methods` and `agentsInterface` |
| `src/client.ts` | `AgentsClient`, `findAgents`, `agentsFacets`, `agentsHash` and `agentsDocument` |
| `src/known.ts` | Generated: `agentsKnown`, the name, version and hash of every document in `interfaces/` |
| `interfaces/` | Generated: the document of every published version, for a hub's list of interfaces |
| `scripts/generate.ts` | Writes the generated files and the reference page, `docs/reference/interface.md` |

## Versions

The package follows semver over the interface. A minor release adds to the interface and never forces a
client to update. Values from a newer service may hold fields, enum values and variants this package
doesn't know, and its types say how they arrive. A major release is a new interface.

A change to the definition raises `VERSION` in `definition/agents.ts`, then runs `bun run generate`. A
published document never changes, and a test holds every version to the published ones of its major
version.

## Development

```
bun run generate          # from this directory
bun run generate --check  # what CI runs
bunx tsc -p .
bun test
```

## License

MIT OR Apache-2.0
