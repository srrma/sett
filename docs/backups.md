# Backups

After this page you will know what Hearth backs up, where it goes, and how to put it back.

## What is backed up

- **A game server** - its whole data folder (worlds, settings, plugins) as one compressed archive.
- **The Hearth database** - only when you ask, with `hearth db backup`. It goes to `/var/lib/hearth/backups`.

Hearth does not back up your other apps automatically. Their data is in the folders and named volumes of their Compose files; copy those with your usual tool, or add a backup service to the stack.

## Backing up a game

Open the game, choose **Backups**, then **Back up now**. If the server runs, Hearth pauses its saving, asks it to flush the world, writes the archive, then lets it save again. That is what makes the archive consistent.

Turn on **Back up every day** and pick an hour to have Hearth keep one for you. **How many to keep** (1 to 20) decides how many old archives stay; the oldest goes first.

Archives live outside the stack, in `/var/lib/hearth/backups/<game id>/`, so deleting a stack cannot take the only copy with it.

## Restoring

Choose **Restore** on a backup and confirm. Hearth stops the server, unpacks the archive beside the data folder, moves the current folder to `data.pre-restore-<time>`, puts the backup in place and starts the server. **Nothing is deleted**: if this was the wrong backup, the old world is still on disk under that name.

## Copying a backup off the machine

```bash
scp user@server:/var/lib/hearth/backups/<game id>/*.tar.zst .
```

A backup on the same disk is not a backup of a failed disk.

## If it didn't work

**"There is not enough free disk space for a backup."** Free space on `/var/lib/hearth`, or delete an old archive.

**A restore finishes but the server will not start.** The old folder is still there as `data.pre-restore-...`; rename it back to `data` and start the server.
