# Install, upgrade, remove

Follow the steps in order. Stop at the first failed check and say exactly which one failed
instead of forcing the machine.

## 1. Can this machine run it

```bash
uname -m                                   # x86_64/amd64 or aarch64/arm64
cat /etc/os-release                        # ID=debian|ubuntu, VERSION_ID
free -m | awk '/MemTotal/ { print $2 }'     # at least 900
df -Pk /var/lib | awk 'NR==2 { print $4 }'  # at least 2097152
docker --version && docker compose version # Docker is optional, Compose is needed with it
id -u                                      # 0 when you are root
```

Supported: Debian 12 or 13, Ubuntu 22.04, 24.04 or 26.04, 64-bit. If the system is not one
of these, say so and offer the Docker path on a supported host; do not try to make it work.

## 2. Install (native, systemd)

```bash
curl -fsSL https://raw.githubusercontent.com/srrma/hearth/main/install.sh | sudo bash
# options, all optional:
#   --port 8080  --listen 127.0.0.1:8080  --no-docker  --tarball <url|path>
```

What it changes on the machine: apt packages (Docker Engine if missing, Node 22 if
missing), the `hearth` user in the `docker` group, `/var/lib/hearth` (0750),
`/opt/hearth/stacks`, `/opt/hearth/app`, `/etc/hearth/hearth.env`, and the
`hearth.service` unit. It is safe to re-run: it keeps the data folder and the env file.

Verify:

```bash
systemctl is-active hearth
curl -s http://localhost:8080/api/v1/health   # {"status":"ok",...}
```

Open the port for the owner's network, not for the world:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 8080 proto tcp   # adjust the subnet
```

Then tell the owner to open `http://<machine-ip>:8080` and create the account. There is no
default password. If they ask you to do it, use a password **they choose** (or generate one
and tell them to change it), never a reused or guessable one.

## 3. Install with Docker instead

The image is `ghcr.io/srrma/hearth:<version>`. The compose file is `deploy/docker-compose.yml`
in the repository; it mounts the Docker socket, `/var/lib/hearth`, `/opt/hearth/stacks`,
`/proc` and `/sys`.

```bash
docker compose -f deploy/docker-compose.yml up -d
curl -s http://localhost:8080/api/v1/health
```

The `/proc` and `/sys` mounts are what make the metrics the host's rather than the
container's. Do not remove them.

## 4. Upgrade

```bash
# native
curl -fsSL https://raw.githubusercontent.com/srrma/hearth/main/install.sh | sudo bash
# docker
docker compose -f deploy/docker-compose.yml pull && docker compose -f deploy/docker-compose.yml up -d
```

Then check the health endpoint and reload the page. Data and settings survive.

## 5. Remove

```bash
sudo /opt/hearth/app/uninstall.sh              # keeps /var/lib/hearth
sudo /opt/hearth/app/uninstall.sh --remove-data
```

Ask before `--remove-data`: it deletes the database, backups and the encryption key. The
uninstaller never touches containers, images, stacks or game worlds.

## If it doesn't work

| What you see                             | What it means                 | What to do                                                  |
| ---------------------------------------- | ----------------------------- | ----------------------------------------------------------- |
| `Hearth supports Debian and Ubuntu`      | unsupported system            | stop; name the system found                                 |
| `Hearth needs 2 GB of free disk`         | disk full                     | free space and re-run                                       |
| `That port is already in use`            | 8080 taken                    | re-run with `--port 9090`                                   |
| health says `"docker":"error"`           | daemon down or socket missing | `sudo systemctl start docker`; check `HEARTH_DOCKER_SOCKET` |
| `systemctl is-active hearth` is `failed` | the service did not start     | `journalctl -u hearth -n 40` and report the first error     |

More: `../troubleshooting.md` and `troubleshoot.md`.
