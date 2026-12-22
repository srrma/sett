# Contributing

Thanks for helping. This page is the short contract.

## Before you start

- For a bug, open an issue with what you did, what happened and what you expected. The issue form asks for the version and your system.
- For a larger change, say what you plan in an issue first. It saves a rewrite.
- Small fixes can go straight to a pull request.

## Setting up

```bash
pnpm install                      # the dashboard's dependencies
pnpm --filter @hearth/web build    # the dashboard the Go server serves
go run ./cmd/hearth                # the server
```

You need Go 1.27 or newer for the server, and Node 22 with pnpm 12 for the dashboard. Docker is needed for anything that talks to containers; the server and the Go tests run without it.

## The gate

A change is done when this passes:

```bash
go vet ./... && go test ./... && pnpm --filter @hearth/web build && pnpm docs:check
```

`pnpm exec playwright test -c e2e/playwright.go.config.ts` runs the browser suite against a running server when you touched a page.

## House rules

- **Small commits.** One logical change each, in the imperative: `fix(games): stop a game before restoring`.
- **Tests come with the change.** New branching logic, a parser, money, security or data writes need a test; security code needs an adversarial one.
- **The wire format is a contract.** Change `internal/wire` first, then its callers.
- **Migrations are forward-only.** Add a new numbered file; never edit an applied one.
- **Plain words.** Every error a person can see is a sentence they can act on. The technical detail goes to the log.
- **Never delete user data.** Removal moves data aside or leaves it.
- **No new dependency without a licence check.** `pnpm licenses:check` is the gate; copyleft in-process is refused.
- **Public docs have no build-process commentary.** `pnpm docs:check` enforces the word list.

## Reporting a security problem

Do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## Licence

By contributing you agree that your work is released under the project's MIT licence.
