# Hearth core, as one image: the API, the local agent and the built web app.
#
# The build runs the whole monorepo (the web app is a separate package), then
# ships only the core's production dependency tree plus the static files.

FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm build
# One package with its workspace dependencies resolved and built.
RUN pnpm --filter @hearth/core deploy --prod /out

FROM node:22-bookworm-slim
# It runs as root on purpose: it drives the Docker socket, which is
# root-equivalent already. The deploy file does not mount anything else.
WORKDIR /app
COPY --from=build /out ./
COPY --from=build /src/apps/web/dist ./web/dist
COPY --from=build /src/LICENSE /src/NOTICE /src/THIRD_PARTY_LICENSES.md ./
ENV NODE_ENV=production \
    HEARTH_DATA_DIR=/var/lib/hearth \
    HEARTH_STACKS_DIR=/opt/hearth/stacks \
    HEARTH_WEB_ROOT=/app/web/dist \
    HEARTH_LISTEN=:8080
RUN mkdir -p /var/lib/hearth /opt/hearth/stacks
EXPOSE 8080
ENTRYPOINT ["node", "dist/index.js"]
