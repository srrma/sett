# Install

After this page you will have Hearth running on a Debian or Ubuntu machine, reachable from
your browser, with an account only you can use.

## Before you start

You need an SSH session on the machine and a user that can run `sudo`. Check the system:

```bash
cat /etc/os-release | head -2
uname -m
docker --version
```

The machine must be Debian 12 or 13, or Ubuntu 22.04, 24.04 or 26.04, on x86_64 or arm64.
Docker is optional at this point — the installer adds it if it is missing.

Free some space if the disk is nearly full:

```bash
df -h / /var /opt
```

You want at least 2 GB free.

## Install

```bash
curl -fsSL https://get.hearth.sh/install.sh | sudo bash
```

The installer:

1. checks the system and stops with an explanation if it is unsupported;
2. installs Docker Engine and the Compose plugin if they are not already present;
3. creates the `hearth` user and the folders `/var/lib/hearth` and `/opt/hearth/stacks`;
4. installs and starts the `hearth` service;
5. prints the address to open.

Open the printed address in a browser, for example `http://192.168.1.20:8080`. Create your
account on the page that appears.

## Install with Docker instead

If you prefer to run Hearth as a container, create a folder and one file:

```bash
mkdir -p ~/hearth && cd ~/hearth
```

```yaml
# compose.yaml
services:
  hearth:
    image: ghcr.io/srrma/hearth:0.1.0
    restart: unless-stopped
    ports:
      - '8080:8080'
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - hearth-data:/var/lib/hearth
      - /opt/hearth/stacks:/opt/hearth/stacks
      - /proc:/host/proc:ro
      - /sys:/host/sys:ro
    environment:
      HEARTH_HOST_PROC: /host/proc
      HEARTH_HOST_SYS: /host/sys

volumes:
  hearth-data:
```

```bash
docker compose up -d
```

The `/proc` and `/sys` mounts are what let Hearth report the machine's real CPU and memory
instead of the container's. Leave them in place.

## Open the firewall, if you have one

If `ufw` is active, allow the port from your own network only:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 8080 proto tcp
```

If you use a reverse proxy, terminate TLS there and forward to port 8080.

## Check it worked

```bash
systemctl is-active hearth
curl -s http://localhost:8080/api/v1/health
```

The first command prints `active`. The second prints a JSON object containing
`"status":"ok"`.

## Choose your own address

To serve Hearth on a different port:

```bash
sudo hearth config set listen :9000
sudo systemctl restart hearth
```

To keep it on localhost only, for use behind a reverse proxy:

```bash
sudo hearth config set bind_lan false
sudo systemctl restart hearth
```

## If it didn't work

**`Hearth supports Debian and Ubuntu` during install.** The system is not a supported
distribution. Use Debian 12/13 or Ubuntu 22.04/24.04/26.04, or the Docker method above on a
supported system.

**The page does not load, `curl` works on the server.** A firewall is blocking port 8080
between your computer and the server. Open it as shown above, or use an SSH tunnel:
`ssh -L 8080:localhost:8080 user@server` and open `http://localhost:8080`.

**`Docker is not answering on this machine` in the browser.** Docker is stopped or the
socket is missing. Start it with `sudo systemctl start docker`, then reload the page.

**The installer stops at "disk space".** There is less than 2 GB free. Free space, then run
the same command again — the installer is safe to re-run.
