#!/usr/bin/env bash
# Installs the Hearth agent on a second machine. Run with sudo:
#   curl -fsSL http://<hub>:8080/install-agent.sh | sudo bash -s -- \
#     --hub http://<hub>:8080 --token <token> --key <hub-key>
set -euo pipefail

HUB="${HEARTH_AGENT_HUB:-}"
TOKEN="${HEARTH_AGENT_TOKEN:-}"
HUB_KEY="${HEARTH_AGENT_HUB_KEY:-}"
ACCEPT_NEW_HUB="${HEARTH_AGENT_ACCEPT_NEW_HUB:-0}"
DATA_DIR="${HEARTH_AGENT_DATA_DIR:-/var/lib/hearth-agent}"
APP_DIR="/opt/hearth-agent"
TARBALL_URL="${HEARTH_AGENT_TARBALL_URL:-}"
AGENT_IMAGE="${HEARTH_AGENT_IMAGE:-ghcr.io/srrma/hearth-agent:0.1.0}"
MODE="auto"

say() { printf 'hearth-agent installer: %s\n' "$*"; }
fail() { printf 'hearth-agent installer: %s\n' "$*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --hub) HUB="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --key) HUB_KEY="${2:-}"; shift 2 ;;
    --accept-new-hub) ACCEPT_NEW_HUB="1"; shift ;;
    --data-dir) DATA_DIR="${2:-}"; shift 2 ;;
    --tarball) TARBALL_URL="${2:-}"; shift 2 ;;
    --container) MODE="container"; shift ;;
    --systemd) MODE="systemd"; shift ;;
    --help|-h)
      cat <<'USAGE'
Usage: install-agent.sh --hub <url> --token <token> --key <hub-key> [options]

Options:
  --hub <url>          Hearth address, for example http://192.168.1.20:8080
  --token <token>      one-use pairing token from the Add machine dialog
  --key <hub-key>      Hearth public key shown in the install command
  --accept-new-hub     trust a new Hearth key after reinstalling Hearth
  --data-dir <dir>     agent state directory (default /var/lib/hearth-agent)
  --tarball <url|path> agent bundle to install
  --container          run the agent as a Docker container
  --systemd            run the agent as a systemd service
USAGE
      exit 0
      ;;
    *) fail "unknown option \"$1\". Run with --help for usage." ;;
  esac
done

[ "$(id -u)" -eq 0 ] || fail "run this command with sudo."
[ -n "$HUB" ] || fail "say where Hearth is with --hub."
[ -n "$TOKEN" ] || fail "say which pairing token to use with --token."
[ -n "$HUB_KEY" ] || fail "say which Hearth key to trust with --key."

case "$HUB" in
  http://*|https://*) ;;
  *) fail "--hub must start with http:// or https://." ;;
esac

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) AGENT_ARCH="x64" ;;
  aarch64|arm64) AGENT_ARCH="arm64" ;;
  *) fail "this machine's processor ($ARCH) is not supported by the agent package." ;;
esac

if [ -z "$TARBALL_URL" ]; then
  TARBALL_URL="https://github.com/srrma/hearth/releases/latest/download/hearth-agent-linux-${AGENT_ARCH}.tar.gz"
fi

write_uninstaller() {
  mkdir -p /opt/hearth-agent
  cat > /opt/hearth-agent/uninstall.sh <<'UNINSTALL'
#!/usr/bin/env bash
# Stops and removes the Hearth agent. Your machine's containers are not touched.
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
UNINSTALL
  chmod 755 /opt/hearth-agent/uninstall.sh
}

if [ "$MODE" = "auto" ]; then
  if [ -d /run/systemd/system ]; then
    MODE="systemd"
  elif command -v docker >/dev/null 2>&1; then
    MODE="container"
  else
    fail "this machine has neither systemd nor Docker. Install Docker or a systemd distribution and try again."
  fi
fi

if [ "$MODE" = "container" ]; then
  command -v docker >/dev/null 2>&1 || fail "Docker is needed for the container install."
  docker info >/dev/null 2>&1 || fail "Docker is not running. Start Docker and try again."
  mkdir -p "$DATA_DIR"
  ACCEPT_FLAG=""
  if [ "$ACCEPT_NEW_HUB" = "1" ]; then ACCEPT_FLAG="--accept-new-hub"; fi
  docker rm -f hearth-agent >/dev/null 2>&1 || true
  docker run -d \
    --name hearth-agent \
    --restart unless-stopped \
    --network host \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v /proc:/host/proc:ro \
    -v /sys:/host/sys:ro \
    -v "${DATA_DIR}:/var/lib/hearth-agent" \
    -e HEARTH_HOST_PROC=/host/proc \
    -e HEARTH_HOST_SYS=/host/sys \
    -e HEARTH_AGENT_DATA_DIR=/var/lib/hearth-agent \
    -e "HEARTH_AGENT_HUB=${HUB}" \
    -e "HEARTH_AGENT_TOKEN=${TOKEN}" \
    -e "HEARTH_AGENT_HUB_KEY=${HUB_KEY}" \
    -e "HEARTH_AGENT_ACCEPT_NEW_HUB=${ACCEPT_NEW_HUB}" \
    "${AGENT_IMAGE}" ${ACCEPT_FLAG} >/dev/null
  write_uninstaller
  say "container started. Check it with: docker logs hearth-agent"
  exit 0
fi

# Systemd install: Node 22+ and the agent bundle.
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  if command -v apt-get >/dev/null 2>&1; then
    say "installing Node.js 22"
    export DEBIAN_FRONTEND=noninteractive
    apt-get update -qq
    apt-get install -y -qq ca-certificates curl gnupg >/dev/null
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  else
    fail "Node.js 22 or newer is needed. Install it and run this command again."
  fi
fi

if ! id hearth-agent >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin hearth-agent
fi
if getent group docker >/dev/null 2>&1; then
  usermod -aG docker hearth-agent || true
fi

mkdir -p "$APP_DIR" "$DATA_DIR"
chown -R hearth-agent:hearth-agent "$DATA_DIR"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
BUNDLE="$TMP_DIR/agent.tar.gz"
case "$TARBALL_URL" in
  http://*|https://*) curl -fsSL "$TARBALL_URL" -o "$BUNDLE" ;;
  *) [ -f "$TARBALL_URL" ] || fail "agent bundle not found at $TARBALL_URL"; cp "$TARBALL_URL" "$BUNDLE" ;;
esac
rm -rf "${APP_DIR:?}/app"
mkdir -p "$APP_DIR/app"
tar -xzf "$BUNDLE" -C "$APP_DIR/app"
if [ -d "$APP_DIR/app/package" ]; then
  cp -a "$APP_DIR/app/package/." "$APP_DIR/app/"
  rm -rf "$APP_DIR/app/package"
fi
[ -f "$APP_DIR/app/dist/index.js" ] || fail "the agent bundle does not contain dist/index.js."

cat > /etc/hearth-agent.env <<EOF
HEARTH_AGENT_DATA_DIR=${DATA_DIR}
HEARTH_AGENT_HUB=${HUB}
HEARTH_AGENT_TOKEN=${TOKEN}
HEARTH_AGENT_HUB_KEY=${HUB_KEY}
HEARTH_AGENT_ACCEPT_NEW_HUB=${ACCEPT_NEW_HUB}
EOF
chmod 600 /etc/hearth-agent.env
chown root:root /etc/hearth-agent.env

NODE_BIN="$(command -v node)"
# systemd refuses to start a unit that names a group the machine does not have,
# so the line is written only when the group is there.
if getent group docker >/dev/null 2>&1; then
  DOCKER_GROUP_LINE="SupplementaryGroups=docker"
else
  DOCKER_GROUP_LINE="# No docker group on this machine."
  echo "note: this machine has no 'docker' group, so the agent cannot reach Docker until one exists." >&2
fi
cat > /etc/systemd/system/hearth-agent.service <<EOF
[Unit]
Description=Hearth remote agent
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=hearth-agent
Group=hearth-agent
${DOCKER_GROUP_LINE}
EnvironmentFile=/etc/hearth-agent.env
ExecStart=${NODE_BIN} ${APP_DIR}/app/dist/index.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ReadWritePaths=${DATA_DIR}

[Install]
WantedBy=multi-user.target
EOF

write_uninstaller

systemctl daemon-reload
systemctl enable --now hearth-agent
say "hearth-agent is running. It will appear in Hearth within a few seconds."
