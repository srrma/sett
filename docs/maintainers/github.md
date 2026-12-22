# The GitHub side

State as of 2026-12-22:

- Repository: `srrma/hearth`, **private**, remote `origin` = `git@github.com:srrma/hearth.git`.
- `main` and the annotated tag `v0.1.0` are pushed.
- The Release workflow ran on that tag: it published `ghcr.io/srrma/hearth:0.1.0` and
  `ghcr.io/srrma/hearth-agent:0.1.0` and created the GitHub release `v0.1.0` with
  `hearth-0.1.0.tar.gz` attached.
- The description and ten topics are set. `gh` is signed in as `srrma`. `gh` is signed in as the owner's account.
- After the Go rewrite the Release workflow builds the Go binaries: the Hearth image, the agent image (the `agent` target of the same Dockerfile) and a native bundle carrying one binary per architecture plus the web app.

Everything below that is a setting is still done by a person in the web page.

## What is still a human setting

```bash
# Badges render for everyone only once the repository is public.
gh repo edit srrma/hearth --visibility public

# Then, in the web page:
#   Settings > Branches: require the CI checks on main, no force pushes.
#   Settings > Security: private vulnerability reporting on (SECURITY.md).
#   Actions > General: the workflow token may write packages (the release job needs it).
#   Packages: make the ghcr packages public if they should be.
```

The ghcr packages are not listed by the CLI token (it lacks `read:packages`), so their
visibility is changed in the package settings page.

## Cutting the next release

1. Bump the version in `internal/wire/version.go` (the one number for server, agent and
   web), the root `package.json` and `install.sh`'s `HEARTH_VERSION` default, then
   `pnpm install` so the lockfile follows.
2. Add a `CHANGELOG.md` section for the version.
3. Run the whole gate: `go vet ./... && go test ./...`, `pnpm --filter @hearth/web typecheck test build`,
   `pnpm docs:check licenses:check` (and the Playwright suite when the interface changed).
4. Commit, then tag the commit:
   ```bash
   git tag -a vX.Y.Z -m "Hearth X.Y.Z"
   git push origin main
   git push origin vX.Y.Z
   ```
5. Watch it: `gh run list --workflow Release -L 1`, then `gh run watch <id>`.
6. If a workflow setting was wrong, fix it, then `git push origin :refs/tags/vX.Y.Z` and push
   the tag again. Never move a tag people have already pulled.

## Notes that have bitten before

- The image tags in `deploy/docker-compose.yml` and `apps/installer/install-agent.sh` name the
  owner; they change with the owner, not with the version alone.
- pnpm 12 asks before running a dependency's build scripts; `allowBuilds` lives in
  `pnpm-workspace.yaml`. A fresh CI install fails without it.
- CI runs the Go server job and the dashboard job separately; the dashboard tests do not
  need the server, and the server tests do not need Node.
- The licence notice has to stay platform-neutral (`scripts/licenses.ts` filters one-platform
  optional binaries), or the check passes on one OS and fails on the other. The Go module
  licences are in `THIRD_PARTY_LICENSES_GO.md` by hand: the JS generator does not walk Go
  modules.
- Dependabot opens grouped minor/patch updates; a major bump of the Node base image is
  ignored on purpose.
