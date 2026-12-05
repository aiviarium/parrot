#!/usr/bin/env bash
# Builds the release assets into dist/: parrot-<os>-<arch> for four targets, the JS packages as tarballs
# (scripts/pack-js.sh), release.json and SHA256SUMS. The
# release workflow and its rehearsal run this same script. The version is the one in rookery-plugin/plugin.json,
# compiled in through src/version.ts, so there is no argument for it.
#
#   scripts/dist.sh    needs bun on the PATH, and `bun install` done
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/dist"
mkdir -p "$out"
find "$out" -mindepth 1 -maxdepth 1 -type f -delete

cd "$root"
bun scripts/generate-version.ts --check

PARROT_COMMIT="$(git -C "$root" rev-parse HEAD)"

# darwin and linux, on x64 and arm64: Rookery hosts, and a service beside Crow desktop's local hub.
for target in linux/amd64/linux-x64 linux/arm64/linux-arm64 darwin/amd64/darwin-x64 darwin/arm64/darwin-arm64; do
  os="${target%%/*}"
  rest="${target#*/}"
  arch="${rest%%/*}"
  bunTarget="bun-${rest#*/}"
  bun build --compile --minify --target="$bunTarget" \
    --define "process.env.PARROT_COMMIT=\"$PARROT_COMMIT\"" \
    --outfile "$out/parrot-$os-$arch" packages/parrot-service/src/cli.ts
done

# release.json is made by the built linux/amd64 binary, so the file and the binary cannot disagree.
"$out/parrot-linux-amd64" version --json > "$out/release.json"

"$root/scripts/pack-js.sh" "$out" "$(jq -r .version "$out/release.json")"

# One SHA256SUMS covers every asset, release.json included.
(cd "$out" && sha256sum -- * > SHA256SUMS)
