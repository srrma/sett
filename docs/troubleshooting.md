# Troubleshooting

Find the message you see. Each entry names the cause and the fix.

## "Docker is not answering on this machine"

Docker is stopped, or Sett cannot reach its socket.

```bash
sudo systemctl status docker
sudo systemctl start docker
```

If Docker is running, check that the socket exists:

```bash
ls -l /var/run/docker.sock
```

Reload the page. Metrics keep working while Docker is down; app and game controls do not.

## "This machine is not answering"

The other machine's agent is not connected.

```bash
ssh <that-machine> 'systemctl status sett-agent'
ssh <that-machine> 'journalctl -u sett-agent -n 30'
```

The common causes are a changed address for Sett, a changed key, or a stopped agent.
Re-running the install command from **Machines → Add machine** is safe.

## "That port is already used by <app>"

Two containers want the same port on the same machine. Stop the other app, or create this one
on a different port.

```bash
docker ps --format '{{.Names}}\t{{.Ports}}' | grep 25565
```

## "This app is not answering. It may still be starting."

The container is running but its health check fails or nothing is listening yet. Wait a
minute. If it stays:

1. Open **Logs** and read the last lines.
2. If the log shows a configuration error, fix it in **Settings**.
3. If the log is empty, the app may be waiting for something it cannot reach.

## "Minecraft ran out of memory" (exit code 137)

The container hit its memory limit and the kernel killed it. Raise the limit in **Limits**,
or lower `view-distance` and the world's player count.

Exit code 137 with no memory limit set means the machine itself is out of memory. Check the
dashboard's memory card.

## "Cannot prepare the Factorio data folder (permission denied)"

The Factorio image runs as user 845 and needs to own its folder:

```bash
sudo chown -R 845:845 /opt/sett/stacks/<server-name>/data
```

Then start the server again.

## "Sett refused this machine (401)"

The pairing token for adding a machine works once and lasts 15 minutes. It also stops working
after the machine is removed from Sett. Add the machine again and copy the new command.
On the machine itself, `journalctl -u sett-agent -n 30` shows the same line.

## "The hub key changed"

The agent was paired with a different Sett installation (reinstalled, moved, or renamed).
Copy a new command from **Machines → Add machine** and append `--accept-new-hub` if you trust
the new address.

## "message too large" when uploading a file

Uploads are limited to 1 GB per file. For larger worlds, copy them with `scp` or `rsync` into
the server's folder on the machine:

```bash
rsync -av ./MyWorld/ user@server:/opt/sett/stacks/<server-name>/data/world/
```

## "Insufficient disk space for a backup"

A backup needs free space roughly equal to the server's data folder. Free space, or move old
backups:

```bash
du -sh /var/lib/sett/backups/*
```

## The console connects but no output appears

The container is running without an attached terminal. Recreate it from its template so it
gets one. Existing servers created outside Sett are shown read-only for this reason.

## "Sett did not sign its challenge with the hub key"

The agent received a challenge that named the right key but was not signed with it, so it
cannot tell that it is talking to the real Sett. It stays disconnected on purpose.

- If Sett is older than the agent, update Sett: older versions did not sign.
- If both are current, treat it as a warning: something may be between this machine and
  Sett. Check the reverse proxy and the certificate in front of Sett.
- After reinstalling Sett, run the install command again with `--accept-new-hub`.

## The agent prints its help text and exits

An older agent started with no arguments looked for settings on the command line only.
Update the agent, then check that its settings file has a hub address and a token:

```bash
sudo systemctl status sett-agent
sudo cat /etc/sett-agent.env
```

Both `SETT_AGENT_HUB=` and `SETT_AGENT_TOKEN=` need a value after the `=`.

## This machine's readings are all zero

`SETT_HOST_PROC` or `SETT_HOST_SYS` was set to nothing, which older versions read as an
empty folder name. Update Sett, then either remove the two lines from Sett's env file or
give them the real paths:

```bash
sudo grep SETT_HOST /etc/sett/sett.env
```

## "Your account can watch this console but cannot type into it"

The account has the viewer role, which can read everything and change nothing. Ask an
administrator to give the account the operator role.

## The dashboard is empty after a restart

Give it a few seconds. The first sample after boot is taken immediately, then every ten
seconds. If it stays empty:

```bash
sudo systemctl restart sett
journalctl -u sett -n 50
```

## Login fails and the password is correct

Check the clock. Time-based one-time codes fail if the machine's clock is more than a minute
off:

```bash
timedatectl status
```

If two-factor is enabled and the authenticator is lost, use a recovery code, or reset from
the machine:

```bash
sudo sett user unlock you@home.lan
```

## Sett will not start after an upgrade

```bash
sudo sett doctor
```

This prints the operating system, Docker version, socket reachability, folder permissions,
free disk and database integrity. If the database is damaged, restore the most recent
automatic backup:

```bash
sudo sett db restore /var/lib/sett/backups/sett-<timestamp>.db
```

## If your message is not here

Open an issue at <https://github.com/srrma/sett/issues> with the exact message, what you did, and your system. Do not paste secrets, tokens or passwords.
