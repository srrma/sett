# Recipes

Step-by-step procedures for the changes that come up often. Each one lists what must change
together, because changing one part alone leaves the product inconsistent.

> Maintainer documentation. Not user-facing.

## 1. Add a game or app template

1. Add the entry to `packages/game-templates`.
2. Metadata only: image (a pinned tag, never `:latest`), ports, environment, the config file
   the settings form edits, and the console mode.
3. No install scripts from an imported catalogue. If the upstream entry needs one, either the
   image installs itself or the template is curated and gets a test that deploys it.
4. Reject rules that must hold: no `privileged`, no published RCON port, no `:latest`.
5. Ship a test that creates the server from the template and asserts it reaches `running`.

### Worked example

`packages/game-templates/templates/terraria-tshock.json` is a complete game in one JSON
file. Nothing in `apps/core` or `apps/web` names it: the create wizard, console, files and
settings are all driven by the fields below.

```jsonc
{
  "id": "terraria-tshock", // file name, slug shape, stable
  "name": "Terraria (TShock)",
  "image": "ghcr.io/beardedio/terraria:tshock-6.2.1",
  "memory": { "minMb": 1024, "defaultMb": 2048, "recommendedMb": 4096, "heapOverheadMb": 0 },
  "ports": [{ "name": "game", "container": 7777, "protocol": "tcp", "label": "Game port" }],
  "dataTarget": "/config", // the only path files and backups reach
  "tty": true, // this image needs both, or world load fails
  "stdinOpen": true,
  "stopGraceSeconds": 90,
  "gracefulStop": { "commands": ["save", "exit"], "waitMs": 5000 },
  "backup": { "before": ["save"], "after": [] },
  "command": [
    // {answerKey} is filled from the answers
    "-world",
    "/config/Worlds/{worldName}.wld",
    "-autocreate",
    "{worldSize}",
    "-worldname",
    "{worldName}",
  ],
  "console": { "mode": "stdin" }, // or rcon (socket/exec), or log
  "players": { "method": "log", "joinRegex": "has joined", "leaveRegex": "has left" },
  "answers": [{ "key": "worldName", "type": "text", "label": "World name", "default": "Hearth" }],
}
```

Field rules worth knowing before you invent one:

- `dataTarget` is where the game's data lives in the container. `mounts` adds further
  folders beside it (`[{ "name": "server", "target": "/opt/valheim" }]` becomes
  `./server:/opt/valheim`), always relative to the stack folder. Prefer putting the folder
  the file manager should see at `dataTarget`.
- `command` is an argv list, never a shell string. A `{key}` names an answer; an unknown key
  is refused when the template loads.
- `seedFiles` writes a file into the data folder before the first start (for example
  Factorio's `server-settings.json`). It is written once, never overwritten.
- `dataOwner` makes Hearth give the data folder to the image's user (Factorio is 845). If the
  machine refuses, the user gets a plain permission message instead of a crash loop.
- `console.mode`: `stdin` attaches to the container, `rcon` sends through either a loopback
  socket (`transport: "socket"`, port never published) or the image's own client
  (`transport: "exec"`, `exec: ["rcon"]`), `log` is read-only.
- `players.method`: `rcon` with a `regex` (`(\\d+)` for a count-only game; a third group is
  the comma-separated names), `log` with `countRegex` or `joinRegex`+`leaveRegex` (always
  shown as estimated), or `none`.
- `backup.before`/`after` bracket every archive with the game's save commands.
- `install: "manual"` means the image needs a one-time step Hearth cannot run; the wizard
  says so instead of pretending it will just start.

The conformance test in `packages/game-templates/test/template.test.ts` runs a deliberately
awkward non-Minecraft image (`linuxserver/nginx`) through the same pipeline, so a new field
that only works for Java servers fails there.

`scripts/import-egg.ts` converts a Pterodactyl egg's metadata into this format. It refuses
install scripts (exit 2, printing the script) unless `--curate`, and never runs anything
from the egg.

## 2. Add a metric

1. Add the field to `metricSampleSchema` in `packages/shared/src/metrics.ts`.
2. Collect it in `apps/agent/src/collect/`, behind the `Collector` interface, so a fixture
   can feed it.
3. Say how it is stored and rolled up, and how long it is kept.
4. Add its "cannot measure" case and how the UI renders it.
5. Unit-test the maths with a fixture; test the null path as well as the value path.

## 3. Add an agent RPC method

1. Add the request and response shapes to `packages/shared/src/rpc.ts`.
2. Implement the handler in `apps/agent/src/runtime.ts` (the dispatcher itself is
   `apps/agent/src/rpc.ts`); add streaming methods to `longRunning` and cancel their timers
   on `context.signal`.
3. Implement the Core-side call in `apps/core/src/transport/remote.ts` behind `AgentClient`,
   so a remote host and the local host take the same path.
4. Give it a timeout and a documented error code; route errors to plain sentences in the HTTP
   route.
5. Add a contract test that round-trips the request and the response.

## 4. Add a screen

1. Add the route under `apps/web/src/routes/`.
2. Build the empty, loading and error states — a spinner-only page is unfinished.
3. Use the glossary words a non-technical person understands; keep the internal names behind
   the advanced toggle.
4. Every action that changes something states its consequence in plain words and asks for
   confirmation when data is at stake.
5. Add the matching public page under `docs/`, and run `pnpm docs:check`.

## 5. Add a notification provider

1. Write the adapter against the single message shape: level, title, body, link.
2. Send the same message from every provider so the templates stay shared.
3. Retry twice, and record the delivery result.
4. Add one test with a local receiver.
5. Add it to the settings screen, with a "Test" button.
