#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"
if ! command -v node >/dev/null 2>&1 || ! node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"; then
  echo "Nearcast requires Node.js 24 or later." >&2
  exit 1
fi
exec node app/host.mjs --lan --local-https --open
