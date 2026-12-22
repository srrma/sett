# Your first game server

After this page you will have a Minecraft server that you and your friends can join, managed
from the browser.

## Create the server

1. Open Hearth and choose **Game servers**.
2. Choose **Minecraft (Paper)**.
3. Fill in three things:
   - **Name** — what you will see in the list. "Family server" is fine.
   - **Players** — how many can be online at once. The default is 20.
   - **Memory** — how much RAM the game may use. 4 GB is a good start for a few players.
4. Tick the box confirming you accept the
   [Minecraft End User Licence Agreement](https://aka.ms/MinecraftEULA).
5. Choose **Create**.

The first start downloads the server and generates a world. This takes about a minute. The
page shows the console output while it happens, so you can watch the progress.

When the status turns to **Running**, the server is ready.

## Join the server

The server listens on port 25565. In Minecraft, choose **Multiplayer → Add Server** and enter
your machine's address:

```text
192.168.1.20:25565
```

The default game mode is survival with a normal difficulty. You can change both later in
**Settings**.

## Use the console

Open your server and choose **Console**. Everything the server prints appears here, and you
can type commands in the console itself, then press Enter. The up and down arrows repeat an
earlier command:

```text
list
```

answers with the players who are online:

```text
There are 1 of a max of 20 players online: Steve
```

To give yourself operator rights, replace `Steve` with your Minecraft name:

```text
op Steve
```

## Change a setting

Open **Settings**. The common options are shown as fields with plain names — server name,
difficulty, maximum players, whether players must be invited. Change one and choose
**Save**. Settings that need a restart say so, and offer the restart button.

Anything not shown as a field is available under **Advanced → Edit raw file**. Your comments
and any settings Hearth does not recognise are kept as they are.

## Files

Open **Files** to look inside the server's data folder. A folder opens with a click, and each
row's menu offers **Open**, **Download**, **Rename** and **Delete**. **Upload** copies a file
from your computer; you can also drop one onto the page. Deleting asks first, and Hearth's own
temporary files never appear in the list. A deleted file is gone unless you have a backup.

## Set limits

Open **Limits**. Two controls:

- **CPU** — how many cores the server may use.
- **Memory** — the total the container may use, including Java itself.

The form shows the split, for example "3 GB for the game, 1 GB for Java and the system". If
you set memory too close to the game's need, the server will be killed when the world grows;
the recommended value is on the same screen.

Changing a limit restarts the server. Players are disconnected, so do it when nobody is
playing.

## Stop it safely

Choose **Stop**. Hearth tells the server to save the world, waits for the save to finish, and
then stops it. This takes a few seconds and the status shows **Stopping**. Do not power off
the machine while a server is stopping.

## Back it up

Open **Backups** and choose **Back up now**. The archive is written to
`/var/lib/hearth/backups` on the machine.

Turn on **Back up every day** and pick an hour if you want Hearth to keep one for you, and
choose how many to keep (1 to 20). **Restore** puts an old copy back: the server is stopped,
the current folder is kept beside it as `data.pre-restore-…`, and the server starts again.
Nothing is thrown away, so a wrong restore is undoable.

The same steps work for Valheim, Factorio and Terraria; each game page has its own console,
settings and files.

## If it didn't work

**The status stays on "Starting" for more than five minutes.** Open **Console**. If it says
`You need to agree to the EULA`, delete the server and create it again with the EULA box
ticked. If it says `OutOfMemoryError`, raise the memory limit.

**`Port 25565 is already used by Minecraft (vanilla)`.** Another server is using the port.
Stop that server, or create this one on a different port and use that port when connecting.

**Players cannot connect but the server says Running.** Check that port 25565 is open on the
machine's firewall. If your friends are outside your home network, the port must be
forwarded on your router.

**The server crashes after a few minutes with an exit code.** Open **Logs**. The last lines
usually name the cause — a mod that does not match the game version, or a world that needs
more memory. Change the memory limit or the version in **Settings**.

**"This server has its remote console turned off".** The raw console is attached instead.
Commands still work; the coloured output is what changes.
