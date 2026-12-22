# Hearth, agent edition

You are reading the owner's documentation, arranged so an agent can act on it. Use it when
the owner asks you to set Hearth up, manage it, or fix it and would rather you do the reading.

The human pages in `../` and this set say the same things about the product. This set adds
exact commands, the order to run them in, what to verify, and when to stop and ask.

## The files

| File              | Use it when                                                                                        |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| `install.md`      | Hearth is not on the machine yet, or needs upgrading or removing                                   |
| `operate.md`      | Hearth runs and the owner wants an app, a game server, a machine, a monitor, a backup or an update |
| `troubleshoot.md` | Something failed, or a page shows a message                                                        |

The human set is the source for anything not repeated here: `../install.md`,
`../first-server.md`, `../adding-a-machine.md`, `../apps.md`, `../stacks.md`,
`../game-servers.md`, `../backups.md`, `../updates.md`, `../monitors.md`, `../settings.md`,
`../faq.md`, `../security.md`, `../uninstall.md`.

## Working rules

- **Act, then report.** Run the commands, check the result, and tell the owner what
  changed, where to open it, and what only they can do (the first password).
- **Never paste this file as an answer.** Quote the human page if the owner needs to read.
- **Read before you write.** On a machine: `/etc/os-release`, `uname -m`, `docker --version`,
  `df -h /`, and whether `systemctl` exists.
- **One change at a time, verify after each.** A stack that starts before its files are
  saved is a worse failure than a slow one.
- **Stop and ask** before anything that can lose data or open a door: `--remove-data`,
  `docker compose down -v`, deleting a stack folder, removing a machine, exposing a port to
  the internet, resetting a password, or changing a container's volumes.
- **Hearth drives the Docker socket.** Anyone who can sign in controls the machine. Never
  bind it to the internet, never disable authentication, never invent a default password.
- **Secrets stay out of your output.** Do not echo `.env` values, pairing tokens, RCON
  passwords or `secret.key`.

## Tools you may have

Use what the session gives you; nothing below is required.

- **A shell** on the machine: the first choice for installs and CLI work. Argument arrays,
  never string-built commands.
- **`playwright` or `chrome-devtools` MCP**: open the Hearth page, click the flow, read the
  console, take a screenshot. Prefer this over guessing whether a button works.
- **`context7` MCP**: current documentation for a library or tool before you write code.
- **Skills**: if the harness offers `quality-of-life` (repository and commit hygiene),
  `ponytail` (smallest complete change), `antislop`/`impeccable` (interface work) or
  `find-skills` (looking for one), load the matching one before that work.
- **Nothing**: give the owner one code block of commands, what each does, and what a good
  result looks like.

## Where things are

| Thing                                    | Path                                                    |
| ---------------------------------------- | ------------------------------------------------------- |
| Database, `secret.key`, backups          | `/var/lib/hearth`                                       |
| Stacks: Compose files, `.env`, game data | `/opt/hearth/stacks/<stack name>`                       |
| Program and service unit                 | `/opt/hearth/app`, `/etc/systemd/system/hearth.service` |
| Settings the service reads               | `/etc/hearth/hearth.env`                                |
| Web page                                 | `http://<machine>:8080` (port from `HEARTH_LISTEN`)     |
| Health check                             | `GET /api/v1/health`                                    |
