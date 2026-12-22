#!/usr/bin/env bash
# Stops and removes the Hearth agent. Containers on this machine are not touched.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  printf 'Run this with sudo.\n' >&2
  exit 1
fi
if command -v systemctl >/dev/null 2>&1 && [ -f /etc/systemd/system/hearth-agent.service ]; then
  systemctl disable --now hearth-agent >/dev/null 2>&1 || true
  rm -f /etc/systemd/system/hearth-agent.service /etc/hearth-agent.env
  systemctl daemon-reload || true
fi
if command -v docker >/dev/null 2>&1; then
  docker rm -f hearth-agent >/dev/null 2>&1 || true
fi
rm -rf /opt/hearth-agent
printf 'hearth-agent has been removed.\n'
