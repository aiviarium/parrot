#!/bin/sh
# Prints the Sparrow release Parrot pins: the version in the URL of @aiviarium/sparrow in parrot-api's package.json,
# the one place it is named.
root=$(cd "$(dirname "$0")/.." && pwd)
v=$(sed -n 's#.*aiviarium/sparrow/releases/download/v\([^/]*\)/sparrow-.*#\1#p' "$root/packages/parrot-api/package.json" | head -n 1)
[ -n "$v" ] || { echo "no Sparrow release URL in packages/parrot-api/package.json" >&2; exit 1; }
echo "$v"
