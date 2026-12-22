# Architecture notes

Why the code looks like this. Read before "cleaning up" something that seems odd.

> Maintainer documentation. Not user-facing.

## The server is Go now

The server, the agent and the shared wire contract were rewritten in Go. The
dashboard (`apps/web`) is still the React app and is served by the Go server as
static files. The old TypeScript implementation is kept in `apps/core` and
`apps/agent` for reference until the rewrite's parity review ends; the Go tree is
the product from here on.

| Concern | Go home |
| --- | --- |
| Server entry point | `cmd/hearth`, wiring in `internal/hub` |
| Agent entry point | `cmd/hearth-agent`, link in `internal/agentlink` |
| Agent work (collect, Docker, files, games, RPC) | `internal/agent` |
| Domain services (hosts, apps, stacks, games, ops) | `internal/core` |
| HTTP routes and WebSockets | `internal/httpapi` |
| Wire contract | `internal/wire` |
| SQL schema and migrations | `internal/db` |
| Game templates | `internal/gametemplates` |

Two deliberate clean-slate changes: the path guard is now thin request-side
validation over `os.Root` (the OS enforces confinement, race-free on Linux), and
backups are tar+zstd written in-process instead of shelling out to `tar`. Both
keep the product's promises; neither loosens a boundary.

## The local agent is in-process, on purpose

`cmd/hearth` builds the local agent in-process (`internal/core/local_client.go`) over the
same runtime a remote agent runs (`internal/agent`). The obvious alternative - run the agent
as a container and connect over `localhost` - fails in three predictable ways: the loopback
address differs inside a container network, the agent's container view of `/proc` is not the
host's, and every local call becomes a WebSocket round-trip that has to be debugged like a
remote one.

The abstraction that matters is `AgentClient`: one interface, two implementations (`inproc`,
`remote`). Feature code never branches on `kind`. If you find yourself writing
`if (host.kind === 'local')`, the interface is missing a method.

## Stacks are directories, SQLite is an index

Every stack is `/opt/hearth/stacks/<name>/compose.yaml`. The database row exists so the UI can
list things without shelling out. If the database is deleted, a rescan rebuilds stacks from
`docker ps` labels (`com.docker.compose.project`, `.working_dir`) and the containers keep
running.

Consequence: never store intent that only exists in the database. If a feature needs durable
user intent (a display name, a limit, a backup schedule), it belongs in the compose file or
in a column that can be reconstructed, with the reconstruction stated in the doc.

## We shell out to `docker compose`

Reimplementing Compose means reimplementing profiles, `depends_on` conditions, `!reset`
overrides, `.env` precedence, extension fields and interpolation. We use the binary the user
already has. The cost is parsing its stderr into user-facing messages; that mapping lives in
`internal/agent/docker/compose.go` and is the only place allowed to interpret Compose output.

## The path guard is the security boundary, not defensive coding

The guard normalises, joins, `realpath`s and prefix-checks. It exists because a game server's
data folder is user-controlled content: players upload worlds, plugins and `.jar` files. A
symlink inside `data/` pointing at `/etc` is a plausible accident and a trivial attack. Do
not skip the `realpath`, do not accept a client-supplied absolute path, and do not add a
second code path for "internal" callers — there are none.

Scope roots are resolved once per request from the database, never from the request body.

## Metrics: null, not zero

`MetricSample` uses `null` plus an `unavailable[]` list because a zero is a lie the UI cannot
distinguish from a real measurement. Charts and alert rules key off `null`. Adding a metric
means adding its "cannot measure" case to the honesty table — a metric with no such case is
unfinished.

Per-container numbers come from `/containers/{id}/stats`, with the cgroup v1/v2 distinction
handled in one place. Do not compute CPU percentages from deltas yourself; the documented
formula is the only one that matches `docker stats`.

## Imported stacks are read-only

A stack that exists outside `/opt/hearth/stacks` is shown, controllable, and not editable
until the user adopts it. This is deliberate: the most damaging thing a management UI can do
is silently rewrite a file the user maintains by hand. Adoption records the path; it does not
move or copy anything.

## One template format for games and apps

`internal/gametemplates` describes both. A non-game app template sets `console.mode: "log"`
and no `players` block, which is why the app gallery and the game gallery share a validator
and a wizard. Do not add a second catalogue format for apps.

## No install scripts from imported catalogues

A Pterodactyl-style egg can carry a bash install script that runs as root with network access.
Hearth refuses them. Only images that install themselves — or templates we curated and
reviewed — are shipped. If a future catalogue entry needs an install step, it becomes a
curated template with a test that deploys it from scratch, not a runtime execution of
upstream bash.

## Why the UI has four statuses, not two

`running` is not `healthy`, and `exited` is not `crashed`. The four states (running, stopped,
crashed, unhealthy) are derived in one function and used by every surface. Collapsing them
into a boolean produced the exact failure users complain about elsewhere: a crash-looping
container shown as green because Docker says `running`.

Host offline outranks everything: if the machine is unreachable, its containers are
"unknown", not "stopped".

## Notifications keep the number of providers small

Five adapters, one message shape. The temptation is an adapter per service; the result is a
maintenance tax with no product value. A user who needs an exotic target runs a bridge
service themselves.

## Things we deliberately did not build

- A dashboard layout editor. The dashboard has an opinion; that is the feature.
- A plugin system. Templates are data; anything else is a fork.
- A built-in reverse proxy. TLS termination is the user's, with an example config.
- An in-app log store. A bounded ring buffer per container, stated in the UI.
- Automatic updates. Watching is automatic; changing is a human action with a backup first.

## The app list is a cache, and Docker owns the truth

`apps` is reconciled from `docker ps -a` on a timer, keyed by container id. The reconciliation
runs inside one transaction, deletes rows whose container disappeared, and writes an
`app.vanished` audit row. It updates the columns Docker knows and leaves `display_name` alone,
so a name the owner typed survives every rescan. Restarting Hearth never restarts a container:
the service only reads Docker at boot and on the timer.

A container is tied to a stack by its `com.docker.compose.project` label, never by a directory
guess; `working_dir` only decides whether Hearth owns that stack. Containers without the label
are standalone. Removing a stack-managed container is refused unless forced, so the page cannot
delete half a project behind the user's back.

## Docker facts live in two files

`internal/agent/docker/map.go` turns Docker's raw shapes into Hearth shapes — status from
`State.Status`, health from the parenthesised text only `docker ps` carries, the cgroup v1/v2
memory formula, CPU from the two counters. `internal/agent/docker/client.go` is a deliberately
narrow wrapper with no raw-API escape hatch; removal never passes `v`, because volumes are the
user's data. Do not add Docker calls elsewhere; widen this wrapper instead so the test fake
keeps covering them.

Logs are demultiplexed in `demux.go`. The header is `[stream, 0, 0, 0, size BE]`; a TTY
container sends raw bytes instead, so both cases are tested, including a frame split across
chunks and a UTF-8 character split across chunks. Lines are decoded once, in one place.

## Per-app stats: a sample, not a history

Hearth samples running containers on the same 60-second pass that refreshes the list and keeps
24 hours of points in memory, rolled up into 5-minute buckets when the page asks. The first
reading after boot reports zero rates, because one counter is not a rate. Nothing is written to
`container_samples` yet: the history job owns that table, and writing samples now would need a
schema and retention story before the scheduler exists.

The same honesty rule as host metrics applies: `memLimit` is `null` when Docker reports no
limit, and the UI says "No limit" rather than inventing the host total.

## A wedged Docker must not wedge Hearth

Every non-streaming Docker call in the agent wrapper is bounded. A daemon that accepts the
connection and never answers would otherwise hold an app action lock forever and, because
container stats used to share the collector's queue, stop host metrics as well. Stats now run
outside that queue (their counters are per container), and the wrapper raises a
`DOCKER_TIMEOUT` rather than waiting. The follow-log socket is deliberately not bounded: an
idle container is allowed to have no output.

Reconciliation coalesces: a second refresh rides the one already running. Shutdown sets a flag
that every await re-checks, so a slow refresh cannot write to a database that has just closed.

## Docker's answers that are not failures

A `304` from start, stop, pause or unpause means the container was already in that state. The
service treats it as success and re-inspects, because the cache was stale and the user's
request is already true. Turning it into a conflict would tell the user to retry something
that can never succeed.

The `apps` table is keyed by container id, and a Compose recreate changes that id while keeping
the name. A vanished row whose name is present again is written to the audit log as
`app.recreated`, not `app.vanished`; the old URL still 404s, which is honest, but the log does
not report a removal that did not happen.

## Stack actions run as jobs with one lock per stack

A compose `up`, `pull` or `update` can take minutes. The HTTP request starts the work and
returns `{ jobId }`; a second action on the same stack gets `409 STACK_BUSY` instead of two
Compose processes fighting over the same project. The lock is released in the job's `finally`,
so a Docker failure releases it too. Job records live in memory (last 200, logs trimmed);
restarting Hearth forgets the progress view but the `audit_log` rows remain. Do not move
compose actions back into the request handler or drop the per-stack lock.

## Port checks happen before writing

Published host ports are parsed from the compose YAML (short and long syntax, ranges, udp)
and compared against `/proc/net/{tcp,tcp6,udp,udp6}` listeners merged with Docker's published
container ports. Ports already owned by the same compose project are ignored so editing a
running stack does not conflict with itself. The pre-check exists so a port conflict returns
a plain sentence naming the app before a temp folder is created; Docker still enforces the
truth at `up` time. On a non-Linux development host only Docker's published ports are visible.

## Stack files are written beside the originals

Create writes into a `.hearth-tmp-*` folder under the stacks root, validates with
`docker compose config -q` using that temp compose file, then renames the folder into place.
Edit writes dot-prefixed temp files inside the stack directory (relative paths and build
contexts stay valid), validates, then renames over the originals, cleaning leftovers in
`finally`. Compose files are 0644 and `.env` is 0600. A masked env value sent back by the UI
keeps the stored line for that key; replacing it changes the secret. Never rename a temp file
across filesystems or validate a copy outside the stack directory.

## Terminal bridge: two strategies, one channel contract

`exec` opens a TTY shell and passes raw bytes both ways with `exec.resize`. `attach` inspects
`Config.Tty`: a TTY container is raw, a non-TTY container uses Docker's 8-byte stream header
demultiplexed into channels 1 and 2 by `createChannelMux`. Both share one socket contract:
JSON text control frames plus 4-byte little-endian channel binary frames. Resize is ignored
in attach mode because the container PTY size was fixed at create time. Ctrl-C in attach mode
is stripped unless the user confirmed, on both the browser and the server. Closing either end
destroys the hijacked Docker stream exactly once; skipping that leaks file descriptors across
open/close cycles.

## The browser event bus and its sequence number

One `/ws/events` socket per page carries `host.metrics`, `app.state`, `stack.state`, `job`
and the other events, each with a global monotonic `seq`. `hello` reports the current `seq`
without incrementing it, so one page connecting does not look like a missed event to every
other page. A client only refetches on a gap in the unfiltered stream; a topic subscription
(like `hostmetrics`) inherently skips other events and must not treat those gaps as loss.
Home's metrics subscription is opt-in because `host.metrics` is excluded from the default
stream.

## Stack directories reconcile from disk on every list

`stacks.list()` scans the stacks root for folders with a compose file and inserts missing
rows, skipping temp folders and symlinked folders. The database row is an index; the files
on disk can rebuild it. Imported rows arrive from Docker's `com.docker.compose.project` and
`working_dir` labels during app sync and stay `managed: 0` until adopted.

## Remote hosts use the same services as the local one

`HostRegistry` owns one `HostServices` per host: an `AgentClient`, an `AppService`, a
`Sampler` and periodic app sync. The local host registers an in-process client at boot; the
agent WebSocket registers a `RemoteAgentClient` on `ready` and disconnects it on socket
close. Routes ask `registry.get(hostId)` or `registry.forApp(appId)` and never inspect
`host.kind`. Adding a `kind === 'local'` branch in a route or service is a regression: if a
feature needs to differ, add a method or capability to the service interface instead.

Pairing tokens are single-use, 15-minute, stored sha256-only rows. The agent WebSocket
accepts either a live pairing token (creating the host row, issuing the 32-byte host token
once, consuming the pairing token) or a per-host token matched by sha256 and the stored
agent ed25519 key. A host reconnect with the same token reuses the same row, closes the old
socket with the replaced flag, and never inserts a second host. Removing a host deletes its
rows and closes its socket; a later connection with the revoked token gets HTTP 401 before
the WebSocket upgrade.

The agent stores its ed25519 key in `$HEARTH_AGENT_DATA_DIR/agent/agent.key`, the TOFU hub
pin in `agent/hub.pub`, and the issued host token in `agent/host.token`. The hub key is
written at `$HEARTH_DATA_DIR/hub.key`; the install command carries it in the compact
`ssh-ed25519<base64>` form so the shell sees one token. `--accept-new-hub` bypasses both the
pin mismatch and the baked-in key check, and only a human should pass it after reinstalling
Hearth.

The agent multiplexes JSON-RPC 2.0 control frames and 4-byte channel binary frames on the
socket. At most 8 non-stream requests run at once; streams are exempt from the 30 s timeout
and cancelled by `$/cancel` when the hub gives up. Backpressure drops whole channel frames
and sends one `info` notice rather than truncating a frame. The agent's own timers for
`host.stats`/`apps.stats` and Docker streams are disposed when the socket closes.

Remote stack management is not wired through the agent RPC yet: `HostServices.stacks` is
`null` for an agent host and the stack routes answer 501 `STACKS_UNSUPPORTED` based on the
missing service, not on `host.kind`. The local host keeps its disk-backed `StackService`.

## The hub proves its key, because a public key is public

The agent used to compare the challenge's `hubKey` with its pin and stop there. Anyone in
between could copy the real public key into a challenge of their own, collect the agent's
signature over a nonce they chose, and relay it to the real hub. Core now signs the nonce
with the hub private key (`signNonce`, which existed and was never called), and the agent
requires that signature whenever it has a key it trusts (the install command's key, or the
pin). First contact, with no trusted key at all, pins as before. An unproven challenge is a
terminal `unauthorized`, like a changed key: nothing changes by retrying. When core and an
older agent meet, the extra field is ignored; when a new agent meets an older hub, the
agent refuses and its message says to update Hearth. The TypeScript build had an adversarial relay test for this
(`test/link-identity.test.ts`); it has not been ported to the Go tests yet, so a change to
the handshake in `internal/agentlink` or `internal/httpapi/agenthub.go` needs a careful
manual relay check.

## A console command is an operator action

`kind=gamelog` opens at `viewer` because watching is reading; a `command` frame needs
`operator` and is answered with `{"t":"error","code":"FORBIDDEN"}` otherwise. The check is
per frame in `handleGameConsole`, not only in the page. Frames are parsed with
`gameConsoleClientFrameSchema`, so an empty or 1001-character command never reaches the
game. `GameService.command` writes `game.command` with `detail: {gameId, verb}` (first word
only) before running, and counts against `createWindowLimiter` (60/min/game); file writes
count against 20/min/game in the route. The limiter is in memory and forgets idle keys.

## File errors travel as codes

The agent's `fs.*` and `game.config.*` handlers wrap their work in `fileOp`, which turns
`ForbiddenPathError`, `FileOperationError` and the operating system's errno codes into `RpcFailure` with a
sentence and the documented code (-32001, -32002, -32003). Raw system messages with host
paths stay in `data` for the log. The games route maps those codes to HTTP (400/404/409,
else 422) and writes `file.refused` for -32001. The dispatcher also maps an escaped
`ForbiddenPathError` to -32001, so a handler that forgets `fileOp` still reports the right
code. `resolveInScope` refuses a missing path like an escaping one; that is the guard's
decision and it was left alone.

## Bounded reads, safe staging

`readFile` opens the file and reads exactly `min(size, maxBytes)`; the old
`readFileSync(...).subarray` read the whole world first. Over a remote link core asks for
128 KiB (`REMOTE_READ_BYTES`) because one reply must fit one 1 MiB link message. Uploads
stage in `<root>/.hearth-tmp`, which must be a real directory whose realpath is itself: the
game can write in its data folder, so a link of that name is a plausible escape. Temp names
carry 8 random bytes and are opened with `wx`. `atomicWriteInScope` refuses a target that
is a directory (it used to rotate the directory to `.bak.1` and put a file in its place)
and fsyncs before the rename.

## Host ports come from one function

`hostPorts(template, gamePort)` in `@hearth/game-templates` is the only place a host port
is chosen: the first port takes the game port, each further distinct container port takes
the next number, and a tcp/udp pair shares one. `game-service` reads `generated.ports`
instead of recomputing `gamePort + index`. The pre-check for a taken port is the stack
service's (`parsePublishedPorts` covers the loopback console port and udp); game-service
only translates `PortInUseError` into `GameInvalid`.

## Compose files have owners

`setLimits` renders the compose file the stored inputs would produce and compares it with
the file on disk (CRLF-normalised). A mismatch means someone edited it by hand, and the
change is refused with a pointer to the editor, because a regenerated file would silently
drop the edit. This works because secrets are placeholders (`${RCON_PASSWORD}`): the render
is deterministic. Secrets never enter the compose file; `generateGame` returns them
separately and core writes them to `.env`.

## Pairing tokens are taken before use

`consumePairingToken` returns whether it deleted a row, and the hub calls it before
`createAgentHost`. The Go server keeps one SQLite connection, so statements serialize; the
consume-before-create order stays correct even if a future change adds concurrency between them.

## Backups are written by Hearth, not with `tar --zstd`

`tar --zstd` shells out to a `zstd` program that a fresh Debian does not install and
a fresh Debian does not install and the agent container does not carry.
`internal/agent/games/backup.go` therefore writes the archive itself: Go's `archive/tar`
through a pure-Go zstd writer (`klauspost/compress`), and back on restore. Do not
"simplify" this to shelling out to `tar --zstd`: it works on the developer's machine only
by accident.

A restore unpacks into a sibling folder, renames the live data folder to
`data.pre-restore-<ts>`, then swaps the new folder in. A failed unpack removes only the
staging folder it created; a failed swap puts the old folder back and names both paths.
A backup is also refused before writing when free space cannot hold it
(`INSUFFICIENT_DISK`), and retention only ever deletes `.tar.zst` archives.

## A game's data folder is the one the file manager must see

`dataTarget` is the only path the file UI and the backup job reach, so for Valheim it is
`/config` (worlds, logs, the image's own backups), not `/opt/valheim` (downloaded server
files). The image's server directory is a second `mounts` entry (`./server`), which is a
stack-relative folder like the data folder and is covered by the same guard. Factorio is
the opposite: its whole state is `/factorio`, and `dataOwner` exists because the image
runs as uid 845.

## The WebSocket server has one message limit

`@fastify/websocket` makes one `WebSocket.Server` per plugin instance, and two instances
would both handle `upgrade` and route it twice. The limit is therefore one number for page
sockets and the agent link together: 1 MiB. The agent keeps its own output under it (log
lines are cut at 64 KiB in `demux.go`, remote file reads at 128 KiB).

## Monitors run in Hearth, not in the browser

`monitor-service` owns a 15-second scheduler in core; each monitor's own interval decides
whether it is due. A probe is one promise with a timeout (fetch, a TCP connect, `ping` as an
argument array, or an app inspect), and the state machine needs two failures to go down and
two successes to come back. Every check is a `monitor_events` row (latency history) and the
retention job keeps a month. Notifications go out only on a status change, never per check.

## Alerts fire once and remember across restarts

`alert_state` is the memory: one row per rule and host with `pending`/`firing`/`ok`, the time
the condition started and the last value. `for_s` is a pending window, so a pull's CPU spike
never fires. A restart reads the rows instead of re-notifying, which is why the state lives
in SQLite and not in a Map. Default rules are seeded once (a settings flag) and then belong
to the user.

## Notification secrets are encrypted per field

A channel's config is JSON, and each field the kind marks secret is stored as
`encryptSecret(...)` (`v1:nonce:ciphertext`). The API returns dots for those fields; a dotted
value sent back on update keeps the stored secret. Delivery retries twice and writes
`notification.sent` or `notification.failed` to the audit log with the attempt count.

## Registry digests are read, never pulled

`internal/core/updates.go` speaks the registry v2 API: GET the manifest, answer a bearer challenge
through its token endpoint, read `Docker-Content-Digest` (hash the body when the registry
omits it). That is what `docker manifest inspect` does, without needing the docker CLI in the
agent container. A digest-pinned reference is reported as pinned and never requested. The
local side comes from the app row's `RepoDigests`, or an image inspect when the row has none.

## Rollback retags the old image

Before a stack update, `image_rollbacks` keeps each service's previous RepoDigest for 24 h.
Rollback tags that digest back onto the compose image name (`docker tag` through the agent)
and runs `up -d`; the compose file is not edited. The image pulled by the update stays in the
local store, so pulling again brings it back.

## The licence gate walks the workspace

`pnpm licenses list` at the root only reports the root's own dependencies, which hid every
app dependency from the gate. The script runs it with `-r`, so all workspace packages are
included, and it reads SPDX expressions: `OR` passes when one side is allowed, `AND` needs
both.
