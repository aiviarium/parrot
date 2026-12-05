#!/bin/sh
# Downloads the reference hub of the Sparrow release Parrot pins, checked against its SHA256SUMS, and runs the tests
# that need a real hub. With PARROT_SERVICE_BIN set to a compiled parrot binary, such as dist/parrot-linux-amd64, the
# service under test is that binary.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
v=$("$root/scripts/sparrow-version.sh")
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) asset=sparrow-linux-amd64 ;;
  Linux-aarch64) asset=sparrow-linux-arm64 ;;
  Darwin-x86_64) asset=sparrow-darwin-amd64 ;;
  Darwin-arm64) asset=sparrow-darwin-arm64 ;;
  *) echo "no Sparrow release binary for $(uname -s) $(uname -m)" >&2; exit 1 ;;
esac
cache="$root/.cache/sparrow-$v"
if [ ! -x "$cache/$asset" ]; then
  mkdir -p "$cache"
  base="https://github.com/aiviarium/sparrow/releases/download/v$v"
  curl -fsSL -o "$cache/SHA256SUMS" "$base/SHA256SUMS"
  curl -fsSL -o "$cache/$asset" "$base/$asset"
  (cd "$cache" && grep " $asset\$" SHA256SUMS | sha256sum -c - >/dev/null)
  chmod +x "$cache/$asset"
fi
cd "$root/packages/parrot-service"
PARROT_SPARROW="$cache/$asset" bun test test/hub.test.ts
