# Hearth, as one image: the Go server (API, local agent, remote link) and the
# built web app. The web app is still a Vite/React package, so the first stage
# is Node; the runtime image carries one static binary.

FROM node:22-bookworm-slim AS web
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/web apps/web
COPY packages packages
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @hearth/web build

FROM golang:1.27-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd cmd
COPY internal internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/hearth ./cmd/hearth \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/hearth-agent ./cmd/hearth-agent

FROM debian:bookworm-slim
# It runs as root on purpose: it drives the Docker socket, which is
# root-equivalent already. The deploy file does not mount anything else.
WORKDIR /app
COPY --from=build /out/hearth /usr/local/bin/hearth
COPY --from=build /out/hearth-agent /usr/local/bin/hearth-agent
COPY --from=web /src/apps/web/dist ./web/dist
COPY LICENSE NOTICE THIRD_PARTY_LICENSES.md THIRD_PARTY_LICENSES_GO.md ./
ENV HEARTH_DATA_DIR=/var/lib/hearth \
    HEARTH_STACKS_DIR=/opt/hearth/stacks \
    HEARTH_WEB_ROOT=/app/web/dist \
    HEARTH_LISTEN=:8080
RUN mkdir -p /var/lib/hearth /opt/hearth/stacks
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/hearth"]

# The remote agent on its own: one static binary, no web app, no Docker CLI.
# Build it with `docker build --target agent -t hearth-agent .`.
FROM debian:bookworm-slim AS agent
COPY --from=build /out/hearth-agent /usr/local/bin/hearth-agent
ENV HEARTH_AGENT_DATA_DIR=/var/lib/hearth-agent \
    HEARTH_HOST_PROC=/host/proc \
    HEARTH_HOST_SYS=/host/sys
RUN mkdir -p /var/lib/hearth-agent
VOLUME ["/var/lib/hearth-agent"]
ENTRYPOINT ["/usr/local/bin/hearth-agent"]
