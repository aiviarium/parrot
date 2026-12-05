#!/usr/bin/env bash
# Packs Parrot's JS packages into DIR as parrot-api-VERSION.tgz, parrot-agents-VERSION.tgz and
# parrot-service-VERSION.tgz (scripts/dist.sh). Each is packed from a staging copy: its version set, private, scripts
# and devDependencies removed, and its dependencies on the other packages here pointed at their tarballs in the same
# release, since the tarballs resolve without a registry. The committed package.json files never change.
#
#   scripts/pack-js.sh DIR VERSION
set -euo pipefail
out="$(cd "$1" && pwd)"
version="$2"
root="$(cd "$(dirname "$0")/.." && pwd)"
releases="https://github.com/aiviarium/parrot/releases/download/v$version"
stage="$(mktemp -d "$out/.pack.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
for name in parrot-api parrot-agents parrot-service; do
  mkdir -p "$stage/$name"
  (cd "$root/packages/$name" && tar --exclude=node_modules -cf - .) | tar -xf - -C "$stage/$name"
  node -e '
    const fs = require("fs");
    const [file, version, releases] = process.argv.slice(1);
    const p = JSON.parse(fs.readFileSync(file, "utf8"));
    p.version = version;
    delete p.private; delete p.scripts; delete p.devDependencies;
    for (const [dep, spec] of Object.entries(p.dependencies || {})) {
      if (spec.startsWith("workspace:")) p.dependencies[dep] = `${releases}/${dep.replace("@aiviarium/", "")}-${version}.tgz`;
    }
    fs.writeFileSync(file, JSON.stringify(p, null, 2) + "\n");
  ' "$stage/$name/package.json" "$version" "$releases"
  (cd "$stage/$name" && npm pack --silent --pack-destination "$stage" >/dev/null)
  mv "$stage/aiviarium-$name-$version.tgz" "$out/$name-$version.tgz"
done
