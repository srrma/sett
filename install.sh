#!/usr/bin/env bash
# Installs Hearth on an existing Debian or Ubuntu system. Run it with sudo:
#
#   curl -fsSL https://get.hearth.sh/install.sh | sudo bash
#
# Re-running it is safe: it keeps your data, your settings and your Docker.
# It never installs a default password; the first page creates the owner.
set -euo pipefail

HEARTH_VERSION="${HEARTH_VERSION:-0.1.0}"
DATA_DIR="/var/lib/hearth"
STACKS_DIR="/opt/hearth/stacks"
APP_DIR="/opt/hearth/app"
ENV_FILE="/etc/hearth/hearth.env"
UNIT_FILE="/etc/systemd/system/hearth.service"
PORT="8080"
LISTEN=""
TARBALL=""
SKIP_DOCKER=0

say() { printf 'hearth installer: %s\n' "$*"; }
fail() { printf 'hearth installer: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Usage: install.sh [options]

Options:
  --port <number>      port for the web page (default 8080)
  --listen <address>   address to bind (default every address on this machine)
  --tarball <url|path> release bundle to install (default: the official release)
  --no-docker          do not install Docker if it is missing
  --data-dir <dir>     where the database and backups live (default /var/lib/hearth)
  --stacks-dir <dir>   where Compose stacks live (default /opt/hearth/stacks)
  -h, --help           this message
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --port) PORT="${2:-}"; shift 2 ;;
    --listen) LISTEN="${2:-}"; shift 2 ;;
    --tarball) TARBALL="${2:-}"; shift 2 ;;
    --no-docker) SKIP_DOCKER=1; shift ;;
    --data-dir) DATA_DIR="${2:-}"; shift 2 ;;
    --stacks-dir) STACKS_DIR="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) fail "unknown option \"$1\". Run with --help for usage." ;;
  esac
done

[ "$(id -u)" -eq 0 ] || fail "run this command with sudo."
case "$PORT" in
  ''|*[!0-9]*) fail "--port must be a number between 1 and 65535." ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || fail "--port must be a number between 1 and 65535."

# ---- the system -----------------------------------------------------------

[ -r /etc/os-release ] || fail "This system is not Debian or Ubuntu, so Hearth cannot install on it."
# shellcheck disable=SC1091
. /etc/os-release
DISTRO="${ID:-}"
CODENAME="${VERSION_CODENAME:-}"
VERSION_ID="${VERSION_ID:-}"
case "$DISTRO" in
  debian)
    case "$VERSION_ID" in 12|13) ;; *) fail "Hearth supports Debian 12 and 13; this is Debian $VERSION_ID." ;; esac
    ;;
  ubuntu)
    case "$VERSION_ID" in 22.04|24.04|26.04) ;; *) fail "Hearth supports Ubuntu 22.04, 24.04 and 26.04; this is Ubuntu $VERSION_ID." ;; esac
    ;;
  *) fail "Hearth supports Debian and Ubuntu; this is ${PRETTY_NAME:-an unknown system}." ;;
esac
[ -n "$CODENAME" ] || fail "This system does not say which release it is (/etc/os-release has no VERSION_CODENAME)."

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) NODE_ARCH="x64" ;;
  aarch64|arm64) NODE_ARCH="arm64" ;;
  *) fail "This processor ($ARCH) is not supported. Hearth runs on x86_64 and arm64." ;;
esac

MEM_MB="$(awk '/MemTotal/ { printf "%d", $2 / 1024 }' /proc/meminfo 2>/dev/null || echo 0)"
[ "$MEM_MB" -ge 900 ] || fail "Hearth needs at least 1 GB of memory; this machine reports ${MEM_MB} MB."

mkdir -p "$DATA_DIR"
FREE_KB="$(df -Pk "$DATA_DIR" | awk 'NR==2 { print $4 }')"
[ "${FREE_KB:-0}" -ge 2097152 ] || fail "Hearth needs 2 GB of free disk; this machine has $((FREE_KB / 1024)) MB free on $DATA_DIR."

say "installing Hearth $HEARTH_VERSION on ${PRETTY_NAME:-$DISTRO} ($ARCH)."

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg tar >/dev/null

# ---- Docker (never downgraded, never reinstalled) -------------------------

if ! command -v docker >/dev/null 2>&1; then
  if [ "$SKIP_DOCKER" -eq 1 ]; then
    say "Docker is not installed; starting Hearth anyway (it will say what is missing)."
  else
    say "installing Docker Engine and the Compose plugin."
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$DISTRO/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
      "$(dpkg --print-architecture)" "$DISTRO" "$CODENAME" > /etc/apt/sources.list.d/docker.list
    apt-get update -qq
    apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin >/dev/null
  fi
elif ! docker compose version >/dev/null 2>&1; then
  say "Docker is here; adding the Compose plugin."
  apt-get install -y -qq docker-compose-plugin >/dev/null
fi
if command -v docker >/dev/null 2>&1; then
  systemctl enable --now docker >/dev/null 2>&1 || true
fi

# ---- Node -----------------------------------------------------------------

NODE_MAJOR=0
if command -v node >/dev/null 2>&1; then NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"; fi
if [ "$NODE_MAJOR" -lt 22 ]; then
  say "installing Node.js 22."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs >/dev/null
fi

# ---- the hearth user and its folders ---------------------------------------

if ! id hearth >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin hearth
fi
if getent group docker >/dev/null 2>&1; then
  usermod -aG docker hearth || true
fi
mkdir -p "$DATA_DIR" "$STACKS_DIR" /etc/hearth
chown hearth:hearth "$DATA_DIR"
chmod 0750 "$DATA_DIR"
chown hearth:hearth "$STACKS_DIR"
chmod 0755 "$STACKS_DIR"

# ---- the application ------------------------------------------------------

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BUNDLE="$WORK/hearth.tar.gz"
if [ -z "$TARBALL" ]; then
  TARBALL="https://github.com/srrma/hearth/releases/download/v${HEARTH_VERSION}/hearth-${HEARTH_VERSION}.tar.gz"
fi
case "$TARBALL" in
  http://*|https://*) say "downloading $TARBALL"; curl -fL "$TARBALL" -o "$BUNDLE" ;;
  *) [ -f "$TARBALL" ] || fail "no release bundle at $TARBALL."; cp "$TARBALL" "$BUNDLE" ;;
esac
tar -xzf "$BUNDLE" -C "$WORK"
if [ -d "$WORK/package" ]; then
  mv "$WORK/package" "$WORK/app"
elif [ ! -d "$WORK/app" ]; then
  fail "The bundle does not contain the Hearth app."
fi
[ -f "$WORK/app/apps/core/dist/index.js" ] || fail "The bundle has no built core."
[ -d "$WORK/app/apps/web/dist" ] || fail "The bundle has no built web app."

systemctl stop hearth >/dev/null 2>&1 || true
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"
cp -a "$WORK/app/." "$APP_DIR/"
chown -R root:root "$APP_DIR"

# ---- settings, unit and start ---------------------------------------------

if [ ! -f "$ENV_FILE" ]; then
  {
    echo "HEARTH_DATA_DIR=$DATA_DIR"
    echo "HEARTH_STACKS_DIR=$STACKS_DIR"
    echo "HEARTH_LISTEN=${LISTEN:-:$PORT}"
    echo "HEARTH_DOCKER_SOCKET=/var/run/docker.sock"
    echo "# Set HEARTH_TRUST_PROXY=true only behind a reverse proxy you control."
  } > "$ENV_FILE"
  chmod 0644 "$ENV_FILE"
  say "wrote $ENV_FILE (kept on a re-run)."
else
  say "$ENV_FILE already exists; keeping it. Change the port there."
fi

cat > "$UNIT_FILE" <<'UNIT'
[Unit]
Description=Hearth homelab dashboard
Documentation=https://get.hearth.sh
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
Type=simple
User=hearth
Group=hearth
SupplementaryGroups=docker
WorkingDirectory=/opt/hearth/app
EnvironmentFile=-/etc/hearth/hearth.env
ExecStart=/usr/bin/node /opt/hearth/app/apps/core/dist/index.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ReadWritePaths=/var/lib/hearth /opt/hearth/stacks

[Install]
WantedBy=multi-user.target
UNIT
# Paths in the unit follow the options above.
sed -i "s|ReadWritePaths=.*|ReadWritePaths=$DATA_DIR $STACKS_DIR|" "$UNIT_FILE"

systemctl daemon-reload
systemctl enable hearth >/dev/null 2>&1 || true
systemctl restart hearth || fail "Hearth did not start. Read: journalctl -u hearth -n 40"

HOST_IP="$(hostname -I 2>/dev/null | awk '{ print $1 }' || true)"
say "Hearth $HEARTH_VERSION is running."
say "Open http://${HOST_IP:-localhost}:$PORT and create your account."
say "There is no default password. The first page asks you to make one."
