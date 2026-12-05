#!/bin/sh
# Builds the reference hub from deps/sparrow and runs the tests that need a real hub. With PARROT_SERVICE_BIN set
# to a compiled parrot binary, such as dist/parrot-linux-amd64, the service under test is that binary.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/.cache"
go build -C "$root/deps/sparrow/go" -o "$root/.cache/sparrow" ./cmd/sparrow
cd "$root/packages/parrot-service"
PARROT_SPARROW="$root/.cache/sparrow" bun test test/hub.test.ts
