# Hearth

One web page for your homelab: every machine, every app, every game server. Runs on the
Debian or Ubuntu system you already have.

[![CI](https://github.com/srrma/hearth/actions/workflows/ci.yml/badge.svg)](https://github.com/srrma/hearth/actions/workflows/ci.yml)
[![Licence: Apache 2.0](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)
[![Release](https://img.shields.io/github/v/release/srrma/hearth?sort=semver)](https://github.com/srrma/hearth/releases)
[![Go 1.27](https://img.shields.io/badge/go-1.27-00ADD8?logo=go&logoColor=white)](go.mod)
[![pnpm 12](https://img.shields.io/badge/pnpm-12-f69220?logo=pnpm&logoColor=white)](package.json)

## What it does

- **One dashboard for every machine.** CPU, memory, swap, disk, network and uptime for the
  computer Hearth runs on and for any other Linux machine you add.
- **Apps.** Start, stop, restart, read the logs and update any Docker container, grouped the
  way your Compose files group them.
- **Game servers.** Create a Minecraft, Valheim, Factorio or Terraria server from a template,
  watch its console live, type commands, edit its settings, limit its CPU and memory, and back
  it up.
- **Monitors and alerts.** Check a web page, port, machine or app; get one message when
  something goes down and one when it comes back.
- **A catalogue of common apps.** Jellyfin, Nextcloud, Home Assistant, Pi-hole, Vaultwarden,
  Gitea and many more, each with what it does and what it needs, ready to install as a stack.
- **Nothing exotic.** No new operating system, no kernel changes, no RAID setup. It is an
  application on top of what you already run.

## Install

On a Debian 12/13 or Ubuntu 22.04/24.04/26.04 machine:

```bash
curl -fsSL https://raw.githubusercontent.com/srrma/hearth/main/install.sh | sudo bash
```

Then open `http://<your-server-ip>:8080` and create your account. The first page asks for a
password; there is no default one.

Prefer containers? See [docs/install.md](docs/install.md) for the Compose file and the
systemd setup.

To run from source (Go 1.27+ for the server; Node 22+ and pnpm 12 for the dashboard):

```bash
pnpm install && pnpm --filter @hearth/web build
HEARTH_DATA_DIR=~/.hearth/data HEARTH_STACKS_DIR=~/.hearth/stacks go run ./cmd/hearth
```

The Go server also runs on macOS for development, with a portable collector in
place of the Linux `/proc` one.

## What you need

- Debian 12 or 13, Ubuntu 22.04, 24.04 or 26.04 (bare metal or a virtual machine, both work)
- x86_64 or arm64
- Docker Engine 24 or newer with the Compose plugin (the installer can add it)
- 1 GB of free memory and 2 GB of free disk
- Root at install time; Hearth runs as its own user afterwards

## What it does not do

Hearth manages containers and machines, not the operating system:

- It does not install, partition, boot, or repair your server.
- It does not create or manage virtual machines.
- It does not manage Kubernetes.
- It does not touch disks, RAID or filesystems.
- It manages Linux machines only.

Removing Hearth leaves your containers, your Compose files and your game data exactly where
they are.

## Security

Hearth can control Docker, which means anyone signed in can control the machine. Keep it on
your own network or behind a VPN, and use a strong password. The full posture is in
[docs/security.md](docs/security.md), and how to report a problem is in [SECURITY.md](SECURITY.md).

## Documentation

- [Install](docs/install.md)
- [Your first game server](docs/first-server.md)
- [Apps](docs/apps.md)
- [Stacks](docs/stacks.md)
- [Game servers](docs/game-servers.md)
- [Add another machine](docs/adding-a-machine.md)
- [Backups](docs/backups.md)
- [Updates](docs/updates.md)
- [Monitors, alerts and notifications](docs/monitors.md)
- [Settings](docs/settings.md)
- [Common questions](docs/faq.md)
- [Security](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Uninstall](docs/uninstall.md)

If an agent is doing this for you, [docs/ai](docs/ai/README.md) is the same documentation written for it to follow.

## If it didn't work

- **The installer stops on an unsupported system.** Hearth runs on Debian 12/13 and Ubuntu 22.04/24.04/26.04; the message names what it found.
- **The page does not open.** Check `systemctl status hearth`, then that port 8080 is open in your firewall.
- **Docker is not answering.** Start it with `sudo systemctl start docker` and reload the page.

[The troubleshooting page](docs/troubleshooting.md) has one entry per message.

## Contributing

Hearth does not accept external code contributions: pull requests are closed. Bug reports
are still welcome as issues - read [CONTRIBUTING.md](CONTRIBUTING.md) first. A security
problem goes through [SECURITY.md](SECURITY.md), never a public issue.

## Licence

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
