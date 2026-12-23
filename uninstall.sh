#!/usr/bin/env bash
# Removes Sett from this machine. Run it with sudo:
#
#   sudo /opt/sett/app/uninstall.sh            # keeps your data (default)
#   sudo /opt/sett/app/uninstall.sh --remove-data
#   sudo /opt/sett/app/uninstall.sh --purge    # data and stacks, gone
#
# It never touches your containers, images, Compose files or game data.
set -euo pipefail

DATA_DIR="${SETT_DATA_DIR:-/var/lib/sett}"
STACKS_DIR="${SETT_STACKS_DIR:-/opt/sett/stacks}"
APP_DIR="/opt/sett/app"
ENV_FILE="/etc/sett/sett.env"
UNIT_FILE="/etc/systemd/system/sett.service"
REMOVE_DATA=0
PURGE=0

say() { printf 'sett uninstaller: %s\n' "$*"; }
fail() { printf 'sett uninstaller: %s\n' "$*" >&2; exit 1; }

case "${1:-}" in
  --remove-data) REMOVE_DATA=1 ;;
  --purge) REMOVE_DATA=1; PURGE=1 ;;
  --keep-data|"") ;;
  -h|--help)
    printf 'Usage: uninstall.sh [--keep-data|--remove-data|--purge]\n\n'
    printf 'Containers and images are never touched. --remove-data takes the database,\n'
    printf 'settings and secret; --purge also takes the stacks folder and its data.\n'
    exit 0
    ;;
  *) fail "unknown option \"$1\". Use --keep-data, --remove-data or --purge." ;;
esac

[ "$(id -u)" -eq 0 ] || fail "run this command with sudo."

if [ -f "$UNIT_FILE" ]; then
  systemctl disable --now sett >/dev/null 2>&1 || true
  rm -f "$UNIT_FILE"
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
rm -rf "$APP_DIR"
rm -f "$ENV_FILE"
rmdir /etc/sett 2>/dev/null || true
say "Sett is stopped and its program is removed."

if [ "$REMOVE_DATA" -eq 1 ]; then
  # Sett's own database, backups and secret. Stacks are the user's files.
  rm -rf "$DATA_DIR"
  say "Removed $DATA_DIR (database, backups and secret key)."
else
  say "Kept $DATA_DIR (database, backups and secret key)."
fi
if [ "$PURGE" -eq 1 ]; then
  # The explicit choice: the stack folders (and the data under them) go too.
  rm -rf "$STACKS_DIR"
  say "Removed $STACKS_DIR and everything in it."
else
  say "Kept $STACKS_DIR and every container, image and game world. Nothing else was touched."
fi
