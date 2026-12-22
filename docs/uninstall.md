# Uninstall

After this page Hearth is gone from this machine and you know what stayed.

```bash
sudo /opt/hearth/app/uninstall.sh              # keeps your data
sudo /opt/hearth/app/uninstall.sh --remove-data
```

The uninstaller stops and disables the service, removes the program and the unit, and then:

- **Default (keep data):** `/var/lib/hearth` stays, with the database, backups and encryption key.
- **`--remove-data`:** `/var/lib/hearth` is removed as well. Stacks are not.

## What is never touched

- Every container, image, network and volume Hearth started or saw.
- `/opt/hearth/stacks`, including every Compose file and every game world.
- Your Docker installation and the `hearth` user.

Stop and remove leftover containers with Docker if you want to:

```bash
docker ps -a --format '{{.Names}}' | grep hearth
docker compose -p <stack name> down
```

## Putting it back

Reinstall, then keep the same `/var/lib/hearth`: the accounts, settings and history are read again from the database. If you removed the data, the first page asks you to create the owner account again.

## If it didn't work

**The service is still running.** Run the uninstaller with sudo again; it disables and removes the unit before anything else.

**You removed the data and want it back.** `/var/lib/hearth` is gone unless you have a copy in a backup. The stacks and game worlds are still in `/opt/hearth/stacks`.

**Hearth comes back after a reinstall with no accounts.** The data folder was removed, so the first page asks for a new owner account.
