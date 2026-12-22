# Operate it

One task per section. Each says what to do, how to know it worked, and when to stop.

The interface is at `http://<machine>:8080`. The API is under `/api/v1` and needs the
session cookie; a browser page is the normal path, and the CLI below covers the rest.

## Add another machine

**Do:** on the owner's Hearth, open **Machines → Add machine**, copy the one-line command,
and run it with `sudo` on the other Linux machine. It installs `hearth-agent` and pairs it.
**Verify:** the machine shows as Online within 10 s and its CPU/memory appear.
**Stop and ask** if the other machine is not Debian/Ubuntu or is on a different network.

## Install an app from the catalogue

**Do:** **Stacks → New stack → Browse catalogue**, choose the app, read its ports and
folders, then **Use this template** and **Save stack**.
**Verify:** the stack page shows its services running, and the app answers on its port.
**Stop and ask** before installing anything that repeats Hearth's own job (Portainer,
Watchtower, Uptime Kuma): the catalogue warns, but the choice is the owner's.

## Write a custom stack

**Do:** **Stacks → New stack → Start empty**, paste the Compose file (or write it), set a
stack name, and save. Hearth validates with Docker Compose before keeping anything.
**Verify:** the services appear with a running state.
**Notes:** only one stack may hold a given host port; Hearth names the app that holds it.
Stacks live in `/opt/hearth/stacks/<name>` with a 0644 `compose.yaml` and a 0600 `.env`.

## Create a game server

**Do:** **Games → New game server**, name it, pick the game, memory and port, accept the
licence, create.
**Verify:** the game page is Running; the console answers a command (`list`).
**First start** can take minutes (a download and a world). Say that instead of waiting
silently.
**Stop and ask** before deleting a server or restoring a backup over a world.

## Watch something: monitor, alert, notification

1. **Settings → Add channel** (ntfy topic URL, Discord/Slack webhook, email, webhook,
   Apprise, Telegram). Press the paper plane to send a test.
2. **Monitors → Add monitor**: a web page, port, ping or app, with an interval.
3. **Monitors → Alert rules → Add rule**: CPU, memory, swap, disk, temperature or offline,
   with a limit and a delay.
   **Verify:** the check shows Up; stop the target and it turns Down after two failures, and
   the channel receives one message (and one "back up" later).

## Back up and restore

**Do:** game page → **Backups → Back up now**. The archive is in
`/var/lib/hearth/backups/<game id>/`. Restore with **Restore** and confirm.
**Verify:** the archive exists (`ls -lh`) and a restore leaves `data.pre-restore-<ts>`
beside the data folder.
**Stop and ask** before deleting an archive: there may be no other copy.
Copy archives off the machine (`scp`) for anything irreplaceable.

## Update and roll back

**Do:** the **Update** badge on Apps or Stacks appears when the registry has a newer image.
Stack page → **Update**, or app page → **Get the newest version**. For 24 h the stack page
offers **Go back to the previous version**.
**Verify:** the container restarted with the new image; the app answers.
**Never** update without being asked: watching is automatic, changing is the owner's call.

## Console and files

- Game page → **Console**: type in the terminal, Enter sends, arrows recall. A viewer can
  watch but not type.
- Game page → **Files**: breadcrumbs, upload (button or drop), download, rename, delete with
  confirmation. The scope is the game's data folder and nothing outside it.
  **Stop and ask** before deleting a world file.

## The CLI, when the page is not enough

```bash
hearth --version                 # print, or "version" for core/web/protocol
hearth db backup                 # copy the DB to /var/lib/hearth/backups
hearth db restore <file>          # refuses while Hearth runs
hearth user unlock <email>        # re-enable a disabled account
hearth config set listen :9000    # one setting in /etc/hearth/hearth.env
```
