#!/bin/sh
# Builds Rookery's dev host (webdev) from deps/rookery and runs the tests that need a real Rookery host.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/.cache"
go build -C "$root/deps/rookery" -o "$root/.cache/webdev" ./rookery/cmd/webdev
cd "$root/packages/parrot-service"
PARROT_WEBDEV="$root/.cache/webdev" bun test test/rookery.test.ts
