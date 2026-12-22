# Common questions

**Do I need Docker?** Yes, for apps and game servers. Hearth itself and its metrics run without it, and it says what is missing.

**Can I use my phone?** Yes. The layout has a bottom bar below tablet width, and the game console takes commands from the phone keyboard.

**Is it exposed to the internet?** No. Hearth listens on your network and has no default password. Put it behind a VPN or a reverse proxy you control if you need it from outside.

**Does it replace Portainer, Uptime Kuma or Homarr?** It does their core jobs - containers, uptime checks, a dashboard - and the catalogue still offers them, with a note, if you prefer them.

**Where is my data?** `/var/lib/hearth` holds the database, the encryption key and backups. `/opt/hearth/stacks` holds each stack's Compose files and game data.

**Can I have more than one user?** Yes: an administrator, operators who can change things, and viewers who can only look.

**What happens if I delete an app?** Its container goes; its volumes, folders and Compose files stay.

**What happens if I lose the database?** Stacks are rebuilt from Docker's own labels on the next scan. Accounts and saved settings are gone unless you have a `hearth db backup`.

**Which systems are supported?** Debian 12 and 13, Ubuntu 22.04, 24.04 and 26.04, on x86_64 or arm64, bare metal or a virtual machine.

## If it didn't work

If a page shows a message this list does not cover, [Troubleshooting](troubleshooting.md) has one entry per message with its cause and its fix.
