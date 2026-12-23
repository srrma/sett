# Uninstall

After this page Sett is gone from this machine and you know what stayed.

```bash
sudo /opt/sett/app/uninstall.sh              # keeps your data
sudo /opt/sett/app/uninstall.sh --remove-data
sudo /opt/sett/app/uninstall.sh --purge       # data and stacks, gone
```

The uninstaller stops and disables the service, removes the program and the unit, and then:

- **Default (keep data):** `/var/lib/sett` stays, with the database, backups and encryption key.
- **`--remove-data`:** `/var/lib/sett` is removed as well. Stacks are not.
- **`--purge`:** also removes `/opt/sett/stacks` and everything in it. This is the one option that erases game worlds.

## What is never touched

- Every container, image, network and volume Sett started or saw.
- `/opt/sett/stacks`, including every Compose file and every game world (removed only with `--purge`).
- Your Docker installation and the `sett` user.

Stop and remove leftover containers with Docker if you want to:

```bash
docker ps -a --format '{{.Names}}' | grep sett
docker compose -p <stack name> down
```

## Putting it back

Reinstall, then keep the same `/var/lib/sett`: the accounts, settings and history are read again from the database. If you removed the data, the first page asks you to create the owner account again.

## If it didn't work

**The service is still running.** Run the uninstaller with sudo again; it disables and removes the unit before anything else.

**You removed the data and want it back.** `/var/lib/sett` is gone unless you have a copy in a backup. The stacks and game worlds are still in `/opt/sett/stacks`.

**Sett comes back after a reinstall with no accounts.** The data folder was removed, so the first page asks for a new owner account.
