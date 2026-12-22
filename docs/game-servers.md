# Game servers

After this page you will have a game server running in its own container, with a console, files and backups.

## What you can run

Hearth offers Minecraft (Paper), Valheim, Factorio and Terraria (TShock). Each one is a template: the image, the ports, the settings it asks and the way it stops are described in one file, so every game gets the same page and the same controls.

Open **Games → New game server** and follow the five steps: a name, the game, memory and CPU, the port players connect to, and the licence.

- **Memory:** each game has a minimum. Minecraft also splits the limit between the game's heap and the runtime around it, and the form says how much each gets.
- **Port:** the number players use. If something else holds it, Hearth says which app before anything is created.
- **Licence:** Minecraft needs Mojang's EULA. Hearth sets the flag only because you agreed on that screen, and the agreement is recorded.

## The game page

- **Overview** - status, players, what the server is using against its limit, ports, and the data folder.
- **Console** - the live console. Type in it and press Enter; the up and down arrows repeat earlier commands. A viewer can watch but not type.
- **Settings** - the common settings as fields with plain names. Comments and keys Hearth does not know are kept.
- **Files** - the server's data folder: open, upload, download, rename and delete.
- **Backups** - back up now, keep a daily one, restore one.

## Stopping and starting

**Stop** asks the server to save first and only then stops it. The button shows **Stopping** while it saves; a world can take a minute. **Start** brings the same world back. **Restart** saves, stops and starts.

## Players

Minecraft and Factorio report a real player count. Valheim and Terraria are read from their log, so the number is marked estimated with a `?`.

## If it didn't work

**"The server is not ready for commands yet."** The container is running but the game has not opened its console. Wait for the log to say it started.

**"That port is already used by ..."** Another app holds the port. Stop it, or create this server on a different port.

**The server keeps restarting.** Open **Console** and read the last lines: a wrong Java version, a missing world, or too little memory each say so.
