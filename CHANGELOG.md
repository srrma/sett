# Changes

Notable changes to Sett are listed here, newest first.

## 0.3.10 - 2026-12-23

- Four catalogue entries show their official logo instead of a drawn one: Changedetection.io, Transmission, Deluge and Emby. Every app that publishes a logo now uses it.

## 0.3.9 - 2026-12-23

- **Three more catalogue apps**, each checked against its registry: Deluge (torrents), NZBGet (Usenet) and Emby (media).

## 0.3.8 - 2026-12-23

- **Miniflux in the catalogue**, the first app that needs a second container: the reader plus its PostgreSQL database, wired together with a health check, and both passwords made fresh per install.

## 0.3.7 - 2026-12-23

- **Four more catalogue apps** from the Homarr list, each registry-verified: Bazarr (subtitles), Lidarr (music), Jackett (indexer proxy) and Komga (comics and manga server).

## 0.3.6 - 2026-12-23

- **Two more catalogue apps from the Homarr integration list**, each with a registry-verified pinned image: Changedetection.io (watch a page, get told when it changes) and Transmission (the familiar BitTorrent client with its web UI).

## 0.3.5 - 2026-12-23

- The copy buttons work when Sett is opened over plain HTTP. The clipboard API only exists in a secure context, so the click used to throw before any promise existed; the old copy path is the fallback now, and the button says whether it copied.

## 0.3.4 - 2026-12-23

- A tab left open across an upgrade no longer dies on `Failed to fetch dynamically imported module`. The first missing chunk reloads the page once (with a guard against a loop), and the server now marks hashed assets immutable while `index.html` is always revalidated, so a stale page cannot survive.

## 0.3.3 - 2026-12-23

- **Caddy in the catalogue** (verified `caddy:2.11.9`, official logo): a reverse proxy with automatic HTTPS. It starts with a working Caddyfile on port 80, editable from the Files tab.

## 0.3.2 - 2026-12-23

- **Three more catalogue apps**, each with a registry-verified pinned image: IT-Tools (a page of small developer utilities), Linkding (searchable bookmarks with an archive) and Stirling PDF (merge, split, compress and OCR locally). Linkding generates its admin password per install.

## 0.3.1 - 2026-12-23

- Editing a game's settings keeps working after the game image takes ownership of its data folder. When the file belongs to another user, Sett writes the content through the game's own running container as that file's owner, instead of renaming the file and locking the game out; the owner stays put and a `.bak.1` is kept. Verified against a live Minecraft container (a file written as uid 1000 came out owned by 1000).

## 0.3.0 - 2026-12-23

- **Erase on purpose, not by accident.** Deleting a game server can now permanently erase its world and backups instead of moving the world aside, and deleting a stack Sett made can erase the whole stack folder. Both are unchecked by default, red, and state that they cannot be undone. `uninstall.sh --purge` is the third: it removes the stacks folder with the data. Two tests pin the destructive paths, including the guard that an imported stack outside Sett's root is never erased.

## 0.2.9 - 2026-12-23

- The built-in settings editor works when Sett runs as its own user and the game image owns the data folder. A new game's data folder gets a default ACL for the Sett user (when `setfacl` is available), which survives the image's chown; an existing server can be fixed once with `sudo setfacl -R -m u:sett:rwx <data> && sudo setfacl -R -d -m u:sett:rwx <data>`.

## 0.2.8 - 2026-12-23

- Stacks and Game servers no longer end in a dead-end error when the machine switcher points at a remote machine. They show the machine Sett runs on, say that the remote one is not managed yet, and offer to switch back. Creating a stack or a game always targets that local machine.

## 0.2.7 - 2026-12-23

- Editing a game setting no longer crashes with a null error: the field read its event after React had already cleared it. The value is read as the field changes, and the saved `server.properties` was checked on disk.

## 0.2.6 - 2026-12-23

- The game console no longer replays its whole log tail after a reconnect: once it has connected it asks for no history, so a Sett restart shows what happens next instead of the same 200 lines.
- A console command returns as soon as the game answers. Servers that send no terminator packet no longer hold the RCON socket for the full five-second timeout, which the two-minute player check did every time.

## 0.2.5 - 2026-12-23

- Opening an app, game or machine page no longer crashes with React error #310. Three pages called a hook after their loading return, so the number of hooks changed between the first and second render; every hook now runs before any return.
- The game settings editor reads its document again: the agent sent `Lines` and `Kind` while the page expects `lines` and `kind`, which crashed the tab with a flatMap error. The structs carry the browser's names now, with a test.

## 0.2.4 - 2026-12-23

- Opening the game list no longer freezes the whole server. It asked the database for each game's container while still reading its own rows, and with the one SQLite connection that query waited for ever - every page, sign-in included, then waited behind it. It reads the rows first now, and a test hangs without the fix.

## 0.2.3 - 2026-12-23

- A remote machine keeps reporting after it connects: the sampler for an agent host was created but never started, so its status went to "needs attention" and then offline about a minute after pairing. A registry test now proves the sampler runs and stops with the connection.
- The agent installer asks for the `amd64` release asset instead of the Node-era `x64` name, so adding a machine from an x86_64 host no longer answers 404.

## 0.2.2 - 2026-12-22

- The agent installer ships with the server again: `/install-agent.sh` answers on a native install and in the container instead of returning 404, because the script is now in the release bundle and the image, and the server also looks for it beside its own binary.

## 0.2.1 - 2026-12-22

- The container image carries the Docker CLI and the Compose plugin, so a container install can run stack actions and onboarding reports the real Compose version instead of "Not found".
- The local machine's Docker and Compose versions are detected instead of always being empty.
- The installer refuses a host without systemd before creating anything, prints the address it actually listens on, and the uninstaller no longer leaks that error.
- The Go third-party notice now covers linux/amd64 only, the platform we ship, so it is the same file on every machine.

## 0.2.0 - 2026-12-22

- **One repository, one product:** the TypeScript server and agent are gone; the Go server (`cmd/sett`), the agent (`cmd/sett-agent`) and the React dashboard are what remains. The SQLite schema, wire contract, secret formats and agent handshake are unchanged; the data directory, environment variables, cookies and service names moved from Hearth's to Sett's (`SETT_*`, `/var/lib/sett`, `sett.db`, `sett.service`), so an existing install's data is not picked up automatically.
- **A dashboard you already know how to use:** a persistent sidebar with grouped pages, a machine switcher shared by Apps, Stacks and Game servers, an alerts menu, a light/dark toggle, and a phone bottom bar. Home is an overview: one dense status strip, a real one-hour CPU/memory chart, the machine list and recent activity.
- **Readable numbers everywhere:** storage shows the fullest filesystem with the rest behind a disclosure (on Home and on each machine), the machine table pairs each percentage with a threshold-coloured bar and a tooltip, and the password change is one calm vertical form with an inline mismatch message.
- **Eight more catalogue apps:** Jellyseerr, Node-RED, Gotify, Dockge, Ollama, Glances, Traefik and 2FAuth, each with a verified pinned image and honest overlap/requires notes. Official logos are used wherever the project's licence allows one.
- **Relicensed to the Apache License 2.0**, with a NOTICE file. External code contributions are no longer accepted; bug reports still are.
- Backups are written in-process (tar + zstd), so no `tar` or `zstd` program is needed beside Sett.
- File access is confined with Go's `os.Root` instead of manual realpath checks, so an escaping symlink is refused by the operating system even if it changes mid-request.
- The two third-party licence notices are one `THIRD_PARTY_LICENSES.md` (JavaScript packages and Go modules), and the Playwright suite starts the Go server itself.
- A monitor’s first good answer is no longer announced as “back up”, and an alert rule with no delay fires on its first check instead of its second.
- An image update badge disappears when its service is removed, and two updates in one day leave one “go back” target: the latest.
- Charts sort their points, so a series sent newest-first still draws and hovers correctly.
- The release bundle and the image carry LICENSE, NOTICE and THIRD_PARTY_LICENSES.md; the bundle also includes uninstall.sh.

## 0.1.0 - 2026-12-21

- Release preparation: `install.sh` and `uninstall.sh` for Debian and Ubuntu, a multi-stage container image, a tag-triggered release workflow, `sett config set`, a password change that signs the other sessions out, and the complete public documentation set.

- **Onboarding is a checklist, not a tour:** Home shows what is left to set up (your first app, a game server, a second machine, a notification channel), each step opening the page that does it, with progress and a dismiss. Done steps tick themselves off from the real state.
- Loading lists keep their shape as skeletons instead of a spinner, a step change fades in over 150 ms (and not at all when the system asks for less motion), and **?** opens the keyboard-shortcut list.

- **Real history graphs, with a range picker.** Each machine’s page charts CPU, memory, network and the fullest disk over 1 hour, 24 hours, 7 days or 30 days from the stored readings, and a monitor’s history draws its answer time over 1 hour or 24 hours. Every chart shows the exact numbers on hover and has a **Show data** table, and gaps are drawn as gaps, not as zero.
- Every dialog’s close button now says “Close” to a screen reader.

- **The catalogue shows each app’s real logo** (from Simple Icons, CC0) instead of a generic glyph, wherever the project publishes one; the rest keep a drawn icon. The NOTICE credits the source and the trademarks.

- **The app catalogue is a browsable shelf of 29 apps**, each with an icon, a plain-language paragraph, tags, the ports and folders it creates, and a warning when Sett already does the same job. It adds Audiobookshelf, Radarr, Prowlarr, SABnzbd, Grafana, AdGuard Home, Homarr, Nginx Proxy Manager, Memos and FreshRSS beside the existing entries, and every image tag was checked against its registry.

- **The stack catalogue now covers the apps a homelab usually runs**: Jellyfin, Navidrome, Sonarr, qBittorrent, Nextcloud, Syncthing, Home Assistant, Vaultwarden, Gitea, Uptime Kuma, Dozzle, Pi-hole, ntfy, Ollama with Open WebUI, Portainer and Watchtower, grouped by category and searchable. Entries that repeat something Sett already does say so before you install them.

- **Telegram is a notification channel**, beside ntfy, Discord, Slack, email, webhooks and Apprise: a bot token and a chat id.
- The new-stack page always offers the empty editor, so a Compose file can be pasted or written without turning on advanced details first.

- **The console, the shell and the Compose editor follow the page’s light or dark theme**, with a colour palette that stays readable on either. The game console used to keep a palette made for a white background on a black pane, which made dark game colours disappear.

- The new game and new stack pages are centred and use the width of the window, and **Stacks** is back in the top navigation.

- **A command palette on `⌘K` / `Ctrl-K`** searches every page, app, game server, stack and machine, plus the few actions that are safe from there, and each entry says what it will do.
- **Advanced details are a switch, not a permission.** With it off, YAML editors, image names and digests, container ids, the shell tab and console-mode badges are hidden; your role still decides what you can do.
- On a phone the navigation is a bottom bar (Home, Apps, Games, More), every page fits 360 px without sideways scrolling, and touch targets are at least 44 px.
- The first run is a three-step wizard: what Sett is, live checks of Docker, Compose, the stacks folder and disk with copy-paste fixes, then your account. Afterwards a dismissible "What next?" card points at the first game server and the first extra machine.
- Charts have a **Show data** table for people who cannot read the graph, and all motion is turned off when the system asks for less.
- Pages load on demand: the first screen is about 212 KB gzipped instead of 504 KB, and the terminal and editor arrive only when a page needs them.
- A Playwright suite (`pnpm e2e`) drives first run, navigation, the palette, advanced mode and the phone layout against a throwaway server.

- Starting a stack has two choices: a template, or an empty file you paste into or write yourself. The separate "paste" option only repeated the empty editor.

- **Monitors, alerts and notifications.** Watch a web page, a port, a machine or an app; keep a month of latency history; and get one message when something goes down and one when it comes back, not a message per check. Alert rules cover CPU, memory, swap, disk, temperature and a machine going offline, each with a delay so a short spike stays quiet. Send to ntfy, Discord, Slack, email, any webhook or your own Apprise endpoint, with a test button and encrypted secrets.
- **Image updates are checked without downloading anything.** Sett asks the registry for each image's digest, marks the apps and stacks that have a newer one, and keeps the image you had before an update for a day so **Go back to the previous version** works.
- The Home page has a **Recent activity** feed and an update strip, and app and stack pages carry an **Update** badge.
- The licence gate now checks every package in the workspace, not only the root's tools, and understands a dual licence such as "(MIT OR CC0-1.0)".

- **The game console is a real terminal.** Type commands directly in it and press Enter; the
  separate command box is gone, the game's own colours render, and the up and down arrows
  repeat earlier commands. Incoming log lines never overwrite what you are typing.
- **Files can be uploaded and downloaded.** Upload with the button or by dropping a file on
  the page, download any file from its row menu, open folders with breadcrumbs, rename, and
  delete after a confirmation. Sett's temporary files are hidden from the list.
- The **new game** and **new stack** pages use the width of the window instead of a narrow
  column, and the stack editors are taller.

- **The game page shows what the server is using now**: memory against its limit and CPU percent, and the Settings tab appears only when that game has a settings file to edit.
- `sett config set <key> <value>` changes one setting in the service's environment file, as the install page describes.
- Every response now carries a strict content security policy and the usual hardening headers, and a change coming from another site is refused even if it has the CSRF header.
- **Terraria starts**: numeric command-line arguments are written as text in the Compose file Sett writes, so Compose no longer refuses the command.
- Backups are compressed by Sett itself, so no separate `zstd` program has to be installed, and one that would not fit on the disk is refused with a plain sentence before anything is written.
- Unpacking an archive never follows a link out of the game's data folder, and editing a setting that appears twice now changes both lines.

- **All four games are offered**: Valheim, Factorio and Terraria (TShock) join Minecraft,
  each with its own ports, settings and console. Valheim's console is its live log, Factorio
  takes commands through the client inside its image, and Terraria gets a real interactive
  console. Valheim's world files are what the Files tab and backups see, and the server's
  own files live beside them.
- **Backups for every game.** Back up now, keep a daily one at a chosen hour, and restore an
  old one. A backup is the whole data folder as one archive outside it; a restore stops the
  server, keeps the old folder as `data.pre-restore-…`, unpacks, and starts it again, so both
  worlds stay on disk. Backups are refused in plain words when the disk is too full, and the
  number kept (1–20) is up to you.
- Player counts read from a game's log are shown with a `?` and marked estimated, because the
  log is the server's own best guess. A game that cannot report players says so instead of
  showing zero.
- Factorio's data folder is given to the user the game runs as (845), or the page says in
  plain words that Sett was not allowed to do it.
- When a game's startup command names a setting, changing that setting is reflected in the
  command on the next start; unknown settings are refused when the template loads.
- The **Console** for a read-only game says it is read-only, and every game's stop still
  saves first.

- **A game console takes commands from operators only.** A viewer can watch a server's live
  log but cannot type into it, and the server enforces that instead of relying on the page
  hiding the box. Each command is recorded by its first word, never with what follows it,
  and a game accepts at most 60 commands and 20 file changes a minute.
- A machine's agent now checks that Sett **signs** its challenge with the key it was
  installed with, so no one between a machine and Sett can stand in for Sett.
- Creating the first account with a password that is too short now says how long the
  password needs to be, instead of only that some details were not usable.
- The agent **starts correctly from its service file**: with no arguments it takes its
  settings from the environment, and a setting left blank no longer makes this machine's
  readings come back as zero.
- Game servers: a game with three ports gets three host ports; a server whose console port
  is taken is refused before anything is written; limits above what the machine has are
  refused in plain words; changing limits never overwrites a compose file that was edited by
  hand; a restart saves the world first; a stop shows "Stopping" while it saves; deleting a
  game removes its compose file, so the folder does not come back as a stack.
- The game **Files** tab never saves a file that was only partly loaded, asks before
  deleting, and is read-only for viewers. The game **Console** reconnects when its
  connection drops and says why when it cannot. Settings are read-only for viewers too.
- Reading a game file no longer loads the whole file, an upload cannot be redirected by a
  link inside the data folder, a write never replaces a folder, a rename never overwrites an
  existing name, and file problems appear as sentences with the right error code instead of
  an internal error.
- The PostgreSQL stack template keeps its password in the stack's env file, with a fresh
  value each time, instead of a known one in the compose file.
- Starting, stopping and updating a stack are given minutes rather than a minute, so a
  first image download or a slow stop no longer fails for taking too long.
- `sett db restore` removes the old write-ahead log beside the restored file.
- A machine with many containers no longer loses its connection to Sett: replies up to
  1 MiB are accepted.
- Opening a stream on a machine that has stopped answering gives up after 30 seconds
  instead of waiting for good.
- **Machines** adds another computer with one command. The new machine's CPU, memory,
  network, kernel and Docker versions appear beside this one, and its apps can be started,
  stopped, restarted and opened in the console. Machines show as offline when they stop
  answering, reconnect without creating a duplicate, and can be renamed, labelled or removed.
- The **Stacks** page creates a Compose stack from a template, a pasted file or an empty
  file. The compose file is checked with Docker Compose before anything is saved. Open a
  stack to start, stop, restart, pull or update it, read combined logs, and edit its compose
  and env files with comments and hidden values kept. A stack found outside Sett is shown
  read-only until an administrator adopts it, and a port already in use is named before
  saving.
- App pages have a **Console** tab for administrators. It opens a shell inside the container,
  says when the connection drops and offers **Reconnect**, and has a command row for phones.
- The dashboard and list pages update from one live connection instead of polling. If it
  drops, the page says it is reconnecting and catches up when it returns.
- The **Apps** page lists the containers on this machine grouped by Compose project, with
  their status, CPU, memory and addresses. From an app you can start, stop, restart, pause
  and unpause it, read its output as it arrives, and see its settings with secrets hidden.
- Sett now shows this machine's CPU, memory, swap, disk, network and uptime, and asks you to
  create your account the first time you open it.
- An app's page shows its real memory limit, pauses and restarts only where those actions make
  sense, and reports why it could not load instead of calling every failure a removal.
