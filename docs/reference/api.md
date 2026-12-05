# The API package

`@aiviarium/parrot-api` is what a client of Parrot depends on. It has the types of every value of `parrot.agents@1`, the interface document and a typed client. It depends only on `@aiviarium/sparrow`, for matching versions, and works with any Sparrow session.

## Exports

| Export | Is |
| --- | --- |
| `Session`, `Item`, `Event`, `Request` and every other type | The interface's types, as the Sparrow codec holds their values |
| `Methods` | Every method by `Service.method`, with its input, output and shape |
| `AgentsClient` | A typed client of one facet: `call` for unary methods, `stream` for streams |
| `findAgents(schema)` | The facets of a schema that implement `parrot.agents` in this package's major version, even one minor version older or newer, and the problems: an older minor version, another major version, or no service |
| `agentsFacets(schema)` | The facets of `findAgents`, without its problems |
| `agentsKnown` | The documents in `interfaces/`, by name, version and hash |
| `agentsInterface` | The interface's name, version, hash and methods, and its document as base64 |
| `agentsHash`, `agentsDocument()` | The hash a facet's `implements` holds, and the document as bytes |
| `interfaces/parrot.agents@<version>.cbor` | Every published document, for a hub that checks `implements` claims |

## Calling a service

```ts
import { AgentsClient, agentsFacets } from "@aiviarium/parrot-api"

for (const facet of agentsFacets(session.peerSchema!)) {
  const parrot = new AgentsClient(session, facet.name)
  const sessions = await parrot.call("Sessions.list", { labels: { project: "notes" } })
}
```

`AgentsClient` takes anything with Sparrow's `call` and `stream`, so a test can pass a fake. The method name picks the input and output types, and a stream's output is the type of one item.

## Values

Values are what `@aiviarium/sparrow`'s codec makes of them:

| Schema type | TypeScript |
| --- | --- |
| struct | An object; optional fields may be absent |
| enum | The value's name, such as `"running"` |
| union | `{ variant, value }` |
| timestamp | `Date` |
| int, uint | `number` |
| bytes | `Uint8Array` |

Inputs leave optional fields out. Lists and maps in inputs are optional too, so `{ session: id }` is a whole `WatchInput`.

## Versions

The package's version follows semver over the interface:

| Release | Holds | A client |
| --- | --- | --- |
| Patch | Wording, fixes to the package's own code | Needs nothing |
| Minor | Additions to the interface: fields, enum values, variants, types, methods | Keeps working without updating; updates to use what is new |
| Major | A new major version of the interface, a new interface beside the old one | Updates when it moves to the new interface |

A client never has to update for a minor release, because Sparrow decodes with the service's schema, not with the client's. A value from a newer service can carry fields this package doesn't name. It can also hold an enum value as its number, or a variant as `{ variant: <tag number>, value }`; the types include both forms, `number` and `UnknownVariant`.

A newer client calling an older service uses only what that service's facet has. Before it sends a field or calls a method added in a later minor version, it checks the facet in its session's schema.
