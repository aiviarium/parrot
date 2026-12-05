#!/bin/sh
# Downloads Rookery's dev host (webdev) and rookery from the Rookery release Parrot pins (the version of @rookery/sdk
# in package.json), checked against its SHA256SUMS, builds the service binary from this repository, and runs the tests
# that need a real Rookery host, after Rookery's check of the plugin. The release-install test also needs
# ansible-playbook on the PATH. Linux on x86-64 only: webdev is released for it alone.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
v=$(sed -n 's#.*aiviarium/rookery/releases/download/v\([^/]*\)/rookery-sdk-.*#\1#p' "$root/package.json" | head -n 1)
[ -n "$v" ] || { echo "no Rookery release URL in package.json" >&2; exit 1; }
cache="$root/.cache/rookery-$v"
if [ ! -x "$cache/rookery" ]; then
  mkdir -p "$cache"
  base="https://github.com/aiviarium/rookery/releases/download/v$v"
  curl -fsSL -o "$cache/SHA256SUMS" "$base/SHA256SUMS"
  for f in webdev-linux-amd64 rookery-linux-amd64; do
    curl -fsSL -o "$cache/$f" "$base/$f"
    (cd "$cache" && grep " $f\$" SHA256SUMS | sha256sum -c - >/dev/null)
    chmod +x "$cache/$f"
  done
  mv "$cache/webdev-linux-amd64" "$cache/webdev"
  mv "$cache/rookery-linux-amd64" "$cache/rookery"
fi
# Rookery's own check of the plugin: its manifest, its definition and what it requires of the host.
"$cache/rookery" plugin check "$root/rookery-plugin"
bun scripts/generate-version.ts --check
bun build --compile --outfile "$root/.cache/parrot" "$root/packages/parrot-service/src/cli.ts"
cd "$root/packages/parrot-service"
PARROT_WEBDEV="$cache/webdev" PARROT_RELEASE_BIN="$root/.cache/parrot" bun test test/rookery.test.ts test/release-install.test.ts
