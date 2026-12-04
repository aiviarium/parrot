# On Rookery hosts

Agents run where the code and the agent CLIs are. On a Rookery host that is the host itself: Rookery installs the CLIs there, and they are signed in as the host's agent account. So the Parrot service runs on the host, as the agent account, next to the CLIs it starts.

## One node per host

A Rookery host is one Sparrow node, `host.<id>`, served by rookeryd. No other process on the host opens a node, so the service doesn't dial the hub there. It runs with `--stdio`, as a child of a process that relays its facet under the host's node:

```text
client ── hub ── rookeryd (node host.<id>) ── parrot serve --stdio (the agent account)
```

| Part | Does |
| --- | --- |
| The parent | Starts `parrot serve --stdio` as the agent account, and starts it again when it ends |
| The parent | Publishes the service's facet under its own node, with a name that starts with `host.<id>.` |
| The parent | Passes each call on with the principal, groups and context the hub set |
| The hub | Holds the interface document, so it accepts the facet's `implements` claim |
| Rookery's grants | Decide who may call the facet, as they do for every facet of the host |

Renaming a facet changes nothing a client depends on: the facet hash leaves the name out, and clients find the facet by its `implements` hash. The service names its facet `parrot` on standard input and output unless `--facet` says otherwise.

Rookery does not yet start services on hosts or relay their facets. Until it does, run the service with `--hub` as a node of its own, registered in the hub's document.

## A node of its own

Anywhere else, and on a host for now, the service is a node of its own. The hub's document needs:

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
