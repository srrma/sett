# Contributing

Thanks for helping. This page is the short contract.

## Before you start

- For a bug, open an issue with what you did, what happened and what you expected. The issue form asks for the version and your system.
- For a larger change, say what you plan in an issue first. It saves a rewrite.
- Small fixes can go straight to a pull request.

## Setting up

```bash
pnpm install
pnpm dev        # core + agent + web with hot reload
```

You need Node 22 or newer and pnpm 12. Docker is needed for anything that talks to containers; the web app and the tests run without it.

## The gate

A change is done when this passes:

```bash
pnpm format:check && pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm docs:check && pnpm licenses:check
```

`pnpm e2e` runs the browser suite against a throwaway server when you touched a page.

## House rules

- **Small commits.** One logical change each, in the imperative: `fix(games): stop a game before restoring`.
- **Tests come with the change.** New branching logic, a parser, money, security or data writes need a test; security code needs an adversarial one.
- **The wire format is a contract.** Change `packages/shared` first, then its callers.
- **Migrations are forward-only.** Add a new numbered file; never edit an applied one.
- **Plain words.** Every error a person can see is a sentence they can act on. The technical detail goes to the log.
- **Never delete user data.** Removal moves data aside or leaves it.
- **No new dependency without a licence check.** `pnpm licenses:check` is the gate; copyleft in-process is refused.
- **Public docs have no build-process commentary.** `pnpm docs:check` enforces the word list.

## Reporting a security problem

Do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## Licence

By contributing you agree that your work is released under the project's MIT licence.
