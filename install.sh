#!/usr/bin/env bash
# Installs Sett on an existing Debian or Ubuntu system. Run it with sudo:
#
#   curl -fsSL https://get.sett.sh/install.sh | sudo bash
#
# Re-running it is safe: it keeps your data, your settings and your Docker.
# It never installs a default password; the first page creates the owner.
set -euo pipefail

SETT_VERSION="${SETT_VERSION:-0.3.10}"
DATA_DIR="/var/lib/sett"
STACKS_DIR="/opt/sett/stacks"
APP_DIR="/opt/sett/app"
ENV_FILE="/etc/sett/sett.env"
UNIT_FILE="/etc/systemd/system/sett.service"
PORT="8080"
LISTEN=""
TARBALL=""
SKIP_DOCKER=0

say() { printf 'sett installer: %s\n' "$*"; }
fail() { printf 'sett installer: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Usage: install.sh [options]

Options:
  --port <number>      port for the web page (default 8080)
  --listen <address>   address to bind (default every address on this machine)
  --tarball <url|path> release bundle to install (default: the official release)
  --no-docker          do not install Docker if it is missing
  --data-dir <dir>     where the database and backups live (default /var/lib/sett)
  --stacks-dir <dir>   where Compose stacks live (default /opt/sett/stacks)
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

[ -r /etc/os-release ] || fail "This system is not Debian or Ubuntu, so Sett cannot install on it."
# shellcheck disable=SC1091
. /etc/os-release
DISTRO="${ID:-}"
CODENAME="${VERSION_CODENAME:-}"
VERSION_ID="${VERSION_ID:-}"
case "$DISTRO" in
  debian)
    case "$VERSION_ID" in 12|13) ;; *) fail "Sett supports Debian 12 and 13; this is Debian $VERSION_ID." ;; esac
    ;;
  ubuntu)
    case "$VERSION_ID" in 22.04|24.04|26.04) ;; *) fail "Sett supports Ubuntu 22.04, 24.04 and 26.04; this is Ubuntu $VERSION_ID." ;; esac
    ;;
  *) fail "Sett supports Debian and Ubuntu; this is ${PRETTY_NAME:-an unknown system}." ;;
esac
[ -n "$CODENAME" ] || fail "This system does not say which release it is (/etc/os-release has no VERSION_CODENAME)."

ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) SETT_BIN="sett-linux-amd64" ;;
  aarch64|arm64) SETT_BIN="sett-linux-arm64" ;;
  *) fail "This processor ($ARCH) is not supported. Sett runs on x86_64 and arm64." ;;
esac

# Checked before anything is created: a container or chroot has no systemd, and
# finding that out after the user and folders exist is a mess to undo.
if ! command -v systemctl >/dev/null 2>&1; then
  fail "This machine has no systemd, so Sett cannot be installed as a service here. On a container host, run the Docker image instead (see deploy/docker-compose.yml)."
fi

MEM_MB="$(awk '/MemTotal/ { printf "%d", $2 / 1024 }' /proc/meminfo 2>/dev/null || echo 0)"
[ "$MEM_MB" -ge 900 ] || fail "Sett needs at least 1 GB of memory; this machine reports ${MEM_MB} MB."

mkdir -p "$DATA_DIR"
FREE_KB="$(df -Pk "$DATA_DIR" | awk 'NR==2 { print $4 }')"
[ "${FREE_KB:-0}" -ge 2097152 ] || fail "Sett needs 2 GB of free disk; this machine has $((FREE_KB / 1024)) MB free on $DATA_DIR."

say "installing Sett $SETT_VERSION on ${PRETTY_NAME:-$DISTRO} ($ARCH)."

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl gnupg tar >/dev/null

# ---- Docker (never downgraded, never reinstalled) -------------------------

if ! command -v docker >/dev/null 2>&1; then
  if [ "$SKIP_DOCKER" -eq 1 ]; then
    say "Docker is not installed; starting Sett anyway (it will say what is missing)."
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

# ---- the sett user and its folders ---------------------------------------

if ! id sett >/dev/null 2>&1; then
  useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin sett
fi
if getent group docker >/dev/null 2>&1; then
  usermod -aG docker sett || true
fi
mkdir -p "$DATA_DIR" "$STACKS_DIR" /etc/sett
chown sett:sett "$DATA_DIR"
chmod 0750 "$DATA_DIR"
chown sett:sett "$STACKS_DIR"
chmod 0755 "$STACKS_DIR"

# ---- the application ------------------------------------------------------

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
BUNDLE="$WORK/sett.tar.gz"
if [ -z "$TARBALL" ]; then
  TARBALL="https://github.com/srrma/sett/releases/download/v${SETT_VERSION}/sett-${SETT_VERSION}.tar.gz"
fi
case "$TARBALL" in
  http://*|https://*) say "downloading $TARBALL"; curl -fL "$TARBALL" -o "$BUNDLE" ;;
  *) [ -f "$TARBALL" ] || fail "no release bundle at $TARBALL."; cp "$TARBALL" "$BUNDLE" ;;
esac
tar -xzf "$BUNDLE" -C "$WORK"
if [ -d "$WORK/package" ]; then
  mv "$WORK/package" "$WORK/app"
elif [ ! -d "$WORK/app" ]; then
  fail "The bundle does not contain the Sett app."
fi
[ -x "$WORK/app/$SETT_BIN" ] || fail "The bundle has no Sett binary for $ARCH."
[ -d "$WORK/app/web/dist" ] || fail "The bundle has no built web app."

systemctl stop sett >/dev/null 2>&1 || true
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR"
cp -a "$WORK/app/." "$APP_DIR/"
# The bundle carries one binary per architecture; keep the one this machine runs.
mv "$APP_DIR/$SETT_BIN" "$APP_DIR/sett"
chmod 0755 "$APP_DIR/sett"
rm -f "$APP_DIR"/sett-linux-*
chown -R root:root "$APP_DIR"

# ---- settings, unit and start ---------------------------------------------

if [ ! -f "$ENV_FILE" ]; then
  {
    echo "SETT_DATA_DIR=$DATA_DIR"
    echo "SETT_STACKS_DIR=$STACKS_DIR"
    echo "SETT_LISTEN=${LISTEN:-:$PORT}"
    echo "SETT_DOCKER_SOCKET=/var/run/docker.sock"
    echo "SETT_WEB_ROOT=$APP_DIR/web/dist"
    echo "# Set SETT_TRUST_PROXY=true only behind a reverse proxy you control."
  } > "$ENV_FILE"
  chmod 0644 "$ENV_FILE"
  say "wrote $ENV_FILE (kept on a re-run)."
else
  say "$ENV_FILE already exists; keeping it. Change the port there."
fi

cat > "$UNIT_FILE" <<'UNIT'
[Unit]
Description=Sett homelab dashboard
Documentation=https://get.sett.sh
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
Type=simple
User=sett
Group=sett
SupplementaryGroups=docker
WorkingDirectory=/opt/sett/app
EnvironmentFile=-/etc/sett/sett.env
Environment=SETT_WEB_ROOT=/opt/sett/app/web/dist
ExecStart=/opt/sett/app/sett
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ReadWritePaths=/var/lib/sett /opt/sett/stacks

[Install]
WantedBy=multi-user.target
UNIT
# Paths in the unit follow the options above.
sed -i "s|ReadWritePaths=.*|ReadWritePaths=$DATA_DIR $STACKS_DIR|" "$UNIT_FILE"

systemctl daemon-reload
systemctl enable sett >/dev/null 2>&1 || true
systemctl restart sett || fail "Sett did not start. Read: journalctl -u sett -n 40"

HOST_IP="$(hostname -I 2>/dev/null | awk '{ print $1 }' || true)"
# Say where it actually answers: an explicit --listen address wins over the
# machine's first address.
OPEN_HOST="${HOST_IP:-localhost}"
case "$LISTEN" in
  *:*) EXPLICIT_HOST="${LISTEN%:*}"; [ -n "$EXPLICIT_HOST" ] && OPEN_HOST="$EXPLICIT_HOST" ;;
esac
say "Sett $SETT_VERSION is running."
say "Open http://${OPEN_HOST}:$PORT and create your account."
say "There is no default password. The first page asks you to make one."
