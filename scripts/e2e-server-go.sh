#!/usr/bin/env bash
# Starts a throwaway Hearth for the Playwright suite: its own database and
# stacks folder under a temp directory, on a port the dev server does not use.
set -euo pipefail
dir="$(mktemp -d)"
mkdir -p "$dir/data" "$dir/stacks"
export HEARTH_DATA_DIR="$dir/data"
export HEARTH_STACKS_DIR="$dir/stacks"
export HEARTH_LISTEN=127.0.0.1:18110
export HEARTH_BIND_LAN=false
exec go run ./cmd/hearth
