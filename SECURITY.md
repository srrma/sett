# Security policy

## Reporting a problem

Do not open a public issue for a security problem. Use GitHub's private reporting:

1. Open the repository's **Security** tab and choose **Report a vulnerability**.
2. Say what you did, what happened, the version, and your system.
3. Keep the details private until the fix is out.

You will get an answer as soon as a maintainer can give one, usually within a few days.
Please do not test against someone else's installation.

## Supported versions

The newest release gets fixes. Older tags are not patched; upgrade instead.

## The posture, in one paragraph

Hearth drives the Docker socket, which is root-equivalent: anyone who can sign in can control the machine. It is meant for your own network or a VPN, never for the open internet. Passwords are Argon2id hashes, sessions are stored hashed, secrets are encrypted with a key that lives beside the database, and file paths from the browser are checked against the game's data folder. The full description is in [docs/security.md](docs/security.md).
