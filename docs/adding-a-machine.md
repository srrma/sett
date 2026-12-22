# Add another machine

After this page the second machine's CPU, memory, disks, apps and game servers appear in the
same dashboard as the first one.

You do not need to open a port on the second machine, and you do not need a public address
for it. It connects outward to Hearth.

## Add the machine

1. On Hearth, open **Machines** and choose **Add machine**.
2. Give it a name you will recognise, for example `nas`.
3. Copy the command shown on the screen. It looks like this:

```bash
curl -fsSL http://192.168.1.20:8080/install-agent.sh | sudo bash -s -- \
  --hub http://192.168.1.20:8080 \
  --token 4f9c2a1e8b7d \
  --key ssh-ed25519AAAAC3NzaC1lZDI1NTE5AAAAI...
```

4. Run it on the second machine with `sudo`.
5. Wait. The dialog changes to the machine's name within about ten seconds.

The token on that command works once and expires after 15 minutes. If it expires, close the
dialog and add the machine again.

## What gets installed

The command installs a small service called `hearth-agent` and starts it. The agent:

- reads CPU, memory, disk and network figures from the machine;
- talks to Docker on that machine;
- connects out to Hearth and stays connected.

It opens no listening port. Check it is running:

```bash
systemctl status hearth-agent
```

On a machine without systemd it runs as a container instead; check it with:

```bash
docker logs hearth-agent
```

## What you can do on the new machine

Metrics, app start, stop, restart, logs and app consoles work the same way as on the machine
Hearth runs on. Stack editing and game servers stay on the machine Hearth runs on, and a stack
request against another machine says that stacks are not available there.

## When the machine goes offline

If the agent stops, or the machine loses power, the machine turns grey in the dashboard and
shows when it was last seen. If the connection stays open but readings stop arriving, it first
shows as needing attention after 30 seconds and offline after 90 seconds. Nothing is deleted.
When the agent comes back, the figures resume and no duplicate machine appears.

To take a machine out of the dashboard without uninstalling anything:

1. Open **Machines**, select the machine, choose **Remove**.
2. On that machine, run:

```bash
sudo bash /opt/hearth-agent/uninstall.sh
```

## If it didn't work

**The dialog never changes from "waiting".** The second machine cannot reach Hearth. From
that machine:

```bash
curl -sS http://192.168.1.20:8080/api/v1/health
```

If this fails, the two machines are on different networks, or a firewall blocks port 8080
between them. If it succeeds, check `journalctl -u hearth-agent -n 50` for the reason.

**`Hearth refused this machine (401)`.** The token was used already, more than 15 minutes
passed, or the machine was removed from Hearth. Add the machine again and use the new command.

**`hub key changed`.** The agent remembers which Hearth it was paired with. If you reinstalled
Hearth or moved it to a new address, run the same command again with
`--accept-new-hub` appended.

**The machine shows online but has no containers.** Docker is not running on that machine:

```bash
sudo systemctl start docker
```

Containers appear within a minute.

**Metrics show "not available" for temperature.** Normal in a virtual machine, or on hardware
with no readable temperature sensor. Everything else still works.
