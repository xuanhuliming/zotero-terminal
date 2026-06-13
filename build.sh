#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
DIST="$ROOT/dist"
XPI="$DIST/zotero-terminal-0.5.1.xpi"

mkdir -p "$DIST"
rm -f "$DIST"/zotero-terminal-*.xpi

cd "$ROOT"
zip -qr "$XPI" \
  manifest.json \
  bootstrap.js \
  content \
  icons \
  locale \
  vendor

printf 'Built %s\n' "$XPI"
