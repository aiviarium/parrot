#!/usr/bin/env bash
# Checks this repository's tree, index.heron, with heron: installs the spec
# packages heron.lock pins from aiviarium/specs, then runs heron check. HERON
# names a heron binary; otherwise the version below is built into
# .heron/bin. `heron run setup --update` moves the pins to the specs' main.
set -euo pipefail
cd "$(dirname "$0")/.."
# heron is our own tool: pinned so that every checkout checks the same way.
version=86b2c793d3418f6c9cb31b443b63868c4549320f
heron="${HERON:-}"
if [ -z "$heron" ]; then
  heron="$PWD/.heron/bin/heron"
  if [ ! -x "$heron" ] || [ "$(cat .heron/bin/version 2>/dev/null)" != "$version" ]; then
    GOBIN="$PWD/.heron/bin" go install "github.com/aiviarium/heron/cmd/heron@$version"
    echo "$version" > .heron/bin/version
  fi
fi
# heron run setup syncs the prose styles of the spec's lints, which needs
# Vale: pinned, a CI tool, so the styles come out the same.
if ! command -v vale >/dev/null; then
  [ -x .heron/bin/vale ] || GOBIN="$PWD/.heron/bin" go install github.com/vale-cli/vale/v3/cmd/vale@v3.25.1
  export PATH="$PWD/.heron/bin:$PATH"
fi
"$heron" run setup
"$heron" check
