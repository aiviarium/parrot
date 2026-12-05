#!/bin/sh
# Builds Rookery's dev host (webdev) from deps/rookery and the service binary from this repository, and runs the tests
# that need a real Rookery host, after Rookery's check of the plugin. The release-install test also needs ansible-playbook on the PATH.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$root/.cache"
go build -C "$root/deps/rookery" -o "$root/.cache/webdev" ./rookery/cmd/webdev
go build -C "$root/deps/rookery" -o "$root/.cache/rookery" ./rookery/cmd/rookery
# Rookery's own check of the plugin: its manifest, its definition and what it requires of the host.
"$root/.cache/rookery" plugin check "$root/rookery-plugin"
bun scripts/generate-version.ts --check
bun build --compile --outfile "$root/.cache/parrot" "$root/packages/parrot-service/src/cli.ts"
cd "$root/packages/parrot-service"
PARROT_WEBDEV="$root/.cache/webdev" PARROT_RELEASE_BIN="$root/.cache/parrot" bun test test/rookery.test.ts test/release-install.test.ts
