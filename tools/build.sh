#!/bin/sh
# Builds the browser bundle into dist/: the Wasm module plus the thin HTML/JS shell.
# Usage: tools/build.sh          (needs `blood` on PATH and clang 19+)
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
out="${1:-$root/dist}"
mkdir -p "$out"
cd "$root"
blood build ichor-web --cdylib --target wasm32-unknown-unknown -o "$out/ichor.wasm"
cp web/shell/index.html web/shell/replay.html web/shell/leaderboard.html web/shell/puzzle.html \
   web/shell/ichor.js web/shell/duel.js web/shell/proof.js "$out/"
printf 'built %s/ichor.wasm (%s bytes)\n' "$out" "$(wc -c < "$out/ichor.wasm" | tr -d ' ')"
