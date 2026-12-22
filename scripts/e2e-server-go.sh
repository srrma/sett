#!/usr/bin/env bash
# Starts a throwaway Sett for the Playwright suite: its own database and
# stacks folder under a temp directory, on a port the dev server does not use.
set -euo pipefail
dir="$(mktemp -d)"
mkdir -p "$dir/data" "$dir/stacks"
export SETT_DATA_DIR="$dir/data"
export SETT_STACKS_DIR="$dir/stacks"
export SETT_LISTEN=127.0.0.1:18110
export SETT_BIND_LAN=false
exec go run ./cmd/sett
