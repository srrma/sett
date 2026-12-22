# When it fails

Read the exact message first, then the row. The API answers `{ "error": { "code",
"message", "requestId" } }`; the page shows the sentence, and the code is in this table.

## First moves, always

```bash
curl -s http://localhost:8080/api/v1/health   # db, docker, agents: ok|error
systemctl is-active hearth
journalctl -u hearth -n 60 --no-pager
docker ps -a --format '{{.Names}}\t{{.Status}}'
df -h /var/lib/hearth /opt/hearth/stacks
```

The `requestId` in the error body matches the log line: search the journal for it.

## Codes

| Code (HTTP)                                                                                                                                        | Usually means                                      | Do                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `UNAUTHENTICATED` (401)                                                                                                                            | no cookie, or the session expired                  | sign in again                                                                      |
| `FORBIDDEN` (403)                                                                                                                                  | the role is too low, or the CSRF header is missing | check the role; reload the page                                                    |
| `VALIDATION_FAILED` (400)                                                                                                                          | the body does not match the contract               | read `detail`; fix the request                                                     |
| `FORBIDDEN_PATH` (400)                                                                                                                             | a path tried to leave the game's data folder       | nothing to fix in the product; it is the guard. An audit row `file.refused` exists |
| `USE_STREAM` (400)                                                                                                                                 | live logs were asked for over plain HTTP           | use the WebSocket (`/api/v1/ws/stream`)                                            |
| `NOT_FOUND` (404)                                                                                                                                  | wrong id or URL                                    | re-read the page                                                                   |
| `APP_NOT_FOUND`, `STACK_NOT_FOUND`, `GAME_NOT_FOUND`, `JOB_NOT_FOUND`, `MONITOR_NOT_FOUND`, `ALERT_RULE_NOT_FOUND`, `NOTIFICATION_NOT_FOUND` (404) | the thing is gone, or was never there              | refresh the list                                                                   |
| `CONFLICT` (409)                                                                                                                                   | someone changed the same thing first               | read the message, reload, retry                                                    |
| `APP_BUSY`, `GAME_BUSY`, `STACK_BUSY` (409)                                                                                                        | an action is already running for it                | wait for the job to finish                                                         |
| `STACK_EXISTS` (409)                                                                                                                               | the stack name or folder is taken                  | choose another name                                                                |
| `HOST_HAS_STACKS` (409)                                                                                                                            | removing a machine that still has stacks           | remove the stacks, or `?force=1` if the owner agrees                               |
| `STACK_HAS_GAME` (409)                                                                                                                             | deleting a stack that runs a game                  | delete the game from its own page                                                  |
| `SETUP_ALREADY_DONE` (409)                                                                                                                         | the owner exists                                   | sign in instead                                                                    |
| `CONSOLE_READ_ONLY` (409)                                                                                                                          | a log-only game (Valheim)                          | no input is possible; say why                                                      |
| `CONSOLE_UNAVAILABLE` (409)                                                                                                                        | the game runs but the console did not answer       | wait for it to finish starting; check `docker logs`                                |
| `APP_STANDALONE` (409)                                                                                                                             | updating a container no Compose file made          | update it with its own tool                                                        |
| `NOTHING_TO_ROLL_BACK` (422)                                                                                                                       | no update in the last 24 h                         | nothing to undo                                                                    |
| `GAME_INVALID`, `STACK_INVALID`, `STACK_READONLY` (422)                                                                                            | the request was understood and refused             | read the sentence; a read-only stack must be adopted first                         |
| `PORT_IN_USE` (422)                                                                                                                                | another app holds the host port                    | stop it or pick another port; the body names `port` and `usedBy`                   |
| `INSUFFICIENT_DISK` (422)                                                                                                                          | the backup cannot fit                              | free space, or delete old archives                                                 |
| `WEAK_PASSWORD` (422)                                                                                                                              | under 10 characters                                | choose a longer one                                                                |
| `WRONG_PASSWORD` (422)                                                                                                                             | the current password is wrong                      | retry with the right one                                                           |
| `MONITOR_INVALID`, `NOTIFICATION_INVALID` (422)                                                                                                    | a target or a required field is wrong              | read the sentence                                                                  |
| `RATE_LIMITED` (429)                                                                                                                               | too many attempts (sign-in, commands, file writes) | wait for `Retry-After`                                                             |
| `INTERNAL_ERROR` (500)                                                                                                                             | a bug in Hearth                                    | keep the `requestId` and the log lines; report it                                  |
| `DOCKER_UNREACHABLE` (502)                                                                                                                         | the daemon is down or the socket is wrong          | `sudo systemctl start docker`; check `HEARTH_DOCKER_SOCKET`                        |
| `AGENT_OFFLINE` (503)                                                                                                                              | the remote machine's agent is not connected        | start `hearth-agent` there; see `../adding-a-machine.md`                           |
| `GAMES_UNAVAILABLE`, `OPS_UNAVAILABLE` (503)                                                                                                       | that part failed to start                          | read the journal at boot                                                           |
| `STACKS_UNSUPPORTED`, `GAMES_UNSUPPORTED` (501)                                                                                                    | the host has no such service (remote hosts today)  | use the machine Hearth runs on                                                     |

## Symptoms without a code

| Symptom                      | Check                                        | Fix                                                                 |
| ---------------------------- | -------------------------------------------- | ------------------------------------------------------------------- |
| Page loads, everything empty | `health` says `"docker":"error"`             | start Docker; the socket path must exist                            |
| Blank page after a rebuild   | the browser asked for an old asset name      | reload; a running core serves the assets it saw at boot, restart it |
| Sign-in refused              | five wrong passwords                         | wait a minute (per address), then retry                             |
| Agent disconnects            | `journalctl -u hearth-agent` on that machine | re-run the install command from Machines                            |
| Disk full                    | `df -h`                                      | remove old backups in `/var/lib/hearth/backups`                     |
| Stack fails to start         | the job log on the stack page                | usually a port or a bad image name; Compose's own sentence is shown |
| Game crashes                 | game page, exit code and console             | 137 = memory limit; raise it                                        |
