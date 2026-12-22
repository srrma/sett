# Sett, as one image: the Go server (API, local agent, remote link) and the
# built web app. The web app is still a Vite/React package, so the first stage
# is Node; the runtime image carries one static binary.

FROM node:22-bookworm-slim AS web
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web apps/web
COPY packages packages
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @sett/web build

FROM golang:1.27-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd cmd
COPY internal internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/sett ./cmd/sett \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/sett-agent ./cmd/sett-agent

# The remote agent on its own: one static binary, no web app, no Docker CLI.
# Build it with `docker build --target agent -t sett-agent .`. It stays before
# the server stage because Docker builds the LAST stage by default.
FROM alpine:3.22 AS agent
# The agent runs `docker exec` for RCON and reads the daemon's versions, so it
# carries the CLI (and the Compose plugin, so version detection is honest).
RUN apk add --no-cache ca-certificates docker-cli docker-cli-compose
COPY --from=build /out/sett-agent /usr/local/bin/sett-agent
ENV SETT_AGENT_DATA_DIR=/var/lib/sett-agent \
    SETT_HOST_PROC=/host/proc \
    SETT_HOST_SYS=/host/sys
RUN mkdir -p /var/lib/sett-agent
VOLUME ["/var/lib/sett-agent"]
ENTRYPOINT ["/usr/local/bin/sett-agent"]

# The server is the default target: `docker build .` makes this image.
FROM alpine:3.22
# It runs as root on purpose: it drives the Docker socket, which is
# root-equivalent already. The deploy file does not mount anything else.
# The Docker CLI and Compose plugin are here because stack actions run
# `docker compose` in this process: without them a container install could
# not manage a stack, and onboarding would wrongly report Compose missing.
RUN apk add --no-cache ca-certificates docker-cli docker-cli-compose
WORKDIR /app
COPY --from=build /out/sett /usr/local/bin/sett
COPY --from=build /out/sett-agent /usr/local/bin/sett-agent
COPY --from=web /src/apps/web/dist ./web/dist
COPY apps/installer/install-agent.sh ./install-agent.sh
COPY LICENSE NOTICE THIRD_PARTY_LICENSES.md ./
ENV SETT_DATA_DIR=/var/lib/sett \
    SETT_STACKS_DIR=/opt/sett/stacks \
    SETT_WEB_ROOT=/app/web/dist \
    SETT_LISTEN=:8080
RUN mkdir -p /var/lib/sett /opt/sett/stacks
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/sett"]
