# Getting started

This page runs a Sparrow hub on your machine, serves the fake provider on it and starts a session from TypeScript. It needs Bun 1.3 or later and Go 1.24 or later for the hub.

## Build

```bash
git clone --recurse-submodules https://github.com/aiviarium/parrot
cd parrot
bun install
go build -C deps/sparrow/go -o "$PWD/.cache/sparrow" ./cmd/sparrow
```

`.cache/sparrow` is the reference hub, built from the Sparrow commit Parrot pins.

## Start a hub

Write a configuration with an administrator and a person, both with made-up tokens, and start the hub:

```bash
mkdir -p .cache/hub
cat > .cache/hub/hub.json <<'EOF'
{
  "websocket": "127.0.0.1:7600",
  "websocketPlain": true,
  "dataDir": ".cache/hub/data",
  "bootstrap": [{ "principal": "user:admin", "credential": "local-admin-token" }],
  "tokens": [{ "token": "local-alice-token", "principal": "user:alice" }]
}
EOF
.cache/sparrow hub -config .cache/hub/hub.json
```

## Register the service

In another terminal, store the service's link credential in the hub and commit a document with its node, its grants and the interface document:

```bash
admin=".cache/sparrow admin -url ws://127.0.0.1:7600/sparrow/ws -token local-admin-token"
head -c 32 /dev/urandom | base64 | tr -d '\n' > .cache/hub/link
$admin set-secret parrot-link - < .cache/hub/link
cat > .cache/hub/doc.json <<EOF
{
  "nodes": { "parrot.local": { "link": { "credential": "parrot-link" } } },
  "grants": [{ "principal": "user:alice", "target": "parrot.local", "level": "use" }],
  "extensions": { "ref.interfaces": "$(bun packages/parrot-service/src/cli.ts interface --ref-interfaces)" }
}
EOF
$admin commit .cache/hub/doc.json
```

`ref.interfaces` is the list of interface documents the hub holds, as hex. The hub checks the service's `implements` claim against it.

## Serve

```bash
bun packages/parrot-service/src/cli.ts serve --provider fake --memory \
  --hub ws://127.0.0.1:7600/sparrow/ws --node parrot.local --credential-file .cache/hub/link
```

`--memory` keeps sessions in memory. Without it, they go to `$XDG_STATE_HOME/parrot`.

## Start a session

`packages/parrot-service/examples/hello.ts` signs in as `user:alice`, starts a session with the fake provider in the current folder and prints what streams in:

```bash
bun packages/parrot-service/examples/hello.ts
```

```ts
const [facet] = agentsFacets(session.peerSchema!)
const parrot = new AgentsClient(session, facet.name)
const s = await parrot.call("Sessions.start", {
  provider: "fake",
  cwd: process.cwd(),
  prompt: { text: "[[think:Where to begin]] [[command:ls]] [[text:Here is the folder.]]" },
})
for await (const e of parrot.stream("Sessions.watch", { session: s.id })) console.log(e.body.variant)
```

It prints the providers, then the session, the turn and every item as it streams in, and stops once the session is idle. Change the prompt to `[[approve:make]]` and answer with `Requests.answer`, or to `[[hold]]` and steer the turn with a second prompt. [Providers](providers.md#the-fake-provider) lists every directive.
