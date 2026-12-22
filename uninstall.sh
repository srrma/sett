#!/usr/bin/env bash
# Removes Hearth from this machine. Run it with sudo:
#
#   sudo /opt/hearth/app/uninstall.sh            # keeps your data (default)
#   sudo /opt/hearth/app/uninstall.sh --remove-data
#
# It never touches your containers, images, Compose files or game data.
set -euo pipefail

DATA_DIR="${HEARTH_DATA_DIR:-/var/lib/hearth}"
STACKS_DIR="${HEARTH_STACKS_DIR:-/opt/hearth/stacks}"
APP_DIR="/opt/hearth/app"
ENV_FILE="/etc/hearth/hearth.env"
UNIT_FILE="/etc/systemd/system/hearth.service"
REMOVE_DATA=0

say() { printf 'hearth uninstaller: %s\n' "$*"; }
fail() { printf 'hearth uninstaller: %s\n' "$*" >&2; exit 1; }

case "${1:-}" in
  --remove-data) REMOVE_DATA=1 ;;
  --keep-data|"") ;;
  -h|--help)
    printf 'Usage: uninstall.sh [--keep-data|--remove-data]\n\n'
    printf 'Your containers, images, Compose files and game data are never touched.\n'
    exit 0
    ;;
  *) fail "unknown option \"$1\". Use --keep-data or --remove-data." ;;
esac

[ "$(id -u)" -eq 0 ] || fail "run this command with sudo."

if [ -f "$UNIT_FILE" ]; then
  systemctl disable --now hearth >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE"
  systemctl daemon-reload || true
fi
rm -rf "$APP_DIR"
rm -f "$ENV_FILE"
rmdir /etc/hearth 2>/dev/null || true
say "Hearth is stopped and its program is removed."

if [ "$REMOVE_DATA" -eq 1 ]; then
  # Hearth's own database, backups and secret. Stacks are the user's files.
  rm -rf "$DATA_DIR"
  say "Removed $DATA_DIR (database, backups and secret key)."
else
  say "Kept $DATA_DIR (database, backups and secret key)."
fi
say "Kept $STACKS_DIR and every container, image and game world. Nothing else was touched."
