#!/bin/sh
# Builds the browser bundle and the relay, then serves the room on one port: the relay serves
# the static files and answers /api/<room>/… so two tabs on the same origin can play.
# Usage: tools/serve.sh [port] [dist dir]
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
port="${1:-8080}"
dir="${2:-$root/dist}"
cd "$root"
tools/build.sh "$dir"
blood build ichor.relay.main -o "$root/ichor-relay"
exec "$root/ichor-relay" --port "$port" --dir "$dir"
