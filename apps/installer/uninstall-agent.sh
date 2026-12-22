#!/usr/bin/env bash
# Stops and removes the Sett agent. Containers on this machine are not touched.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  printf 'Run this with sudo.\n' >&2
  exit 1
fi
if command -v systemctl >/dev/null 2>&1 && [ -f /etc/systemd/system/sett-agent.service ]; then
  systemctl disable --now sett-agent >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/sett-agent.service /etc/sett-agent.env
  systemctl daemon-reload || true
fi
if command -v docker >/dev/null 2>&1; then
  docker rm -f sett-agent >/dev/null 2>&1 || true
fi
rm -rf /opt/sett-agent
printf 'sett-agent has been removed.\n'
