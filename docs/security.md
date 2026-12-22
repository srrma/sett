# Security

What Hearth's posture actually is, so you can decide what to trust it with.

## Anyone who can sign in can control the machine

Hearth drives the Docker socket, and the Docker socket is root-equivalent: a container started through it can mount the host's filesystem. Treat a Hearth account as an account on the machine itself.

- Keep Hearth on your own network, or behind a VPN or reverse proxy you control.
- Use a long password. The first-run page has no default one.
- Give people the lowest role they need: viewers read, operators change apps and games, administrators manage users, stacks and notification channels.

## What is protected, and how

- **Passwords** are stored as Argon2id hashes, never in plain text.
- **Sessions** are random tokens; only their SHA-256 hash is stored, in an httpOnly cookie. The CSRF token is a second cookie that must accompany a change.
- **Secrets** Hearth must use again (RCON passwords, notification tokens) are encrypted with AES-256-GCM under `secret.key`, which is created on first start with mode 0600.
- **File access** from the game file browser and the settings editor goes through one path guard: the requested path is resolved against the game's data folder and refused if a link would leave it.
- **The remote agent** dials out to Hearth and never listens. Pairing tokens are single-use, expire in 15 minutes, and are stored hashed.
- **Child processes** take argument arrays; Hearth never builds a shell string from user input.

## What Hearth does not do

- It does not terminate TLS. Use a reverse proxy if you need HTTPS.
- It does not sandbox the apps you run: they have whatever access their Compose file gives them.
- It does not hide anything in a container's environment from an administrator who can read the Docker socket - redaction in the page is for convenience, not a boundary.

## Backups and leaving

`hearth db backup` copies the database while Hearth runs. Removing Hearth never touches your containers, images, Compose files or game worlds.

If you think you found a problem, keep the log (`/var/lib/hearth`) and report it with what you did.

## If it didn't work

**Sign-in is refused after several wrong passwords.** The block is per address and clears by itself; wait a minute.

**An account says it is disabled.** An administrator runs `hearth user unlock <email>` on the machine, then the person signs in again.

**You lost the encryption key.** Saved secrets (console passwords, notification tokens) cannot be read; the rest of the database still opens. Restore `secret.key` from a backup, or enter the secrets again.
