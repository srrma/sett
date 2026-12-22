# Build the remote agent image from a release bundle unpacked into build context.
# The same image is offered by install-agent.sh --container.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HEARTH_AGENT_DATA_DIR=/var/lib/hearth-agent \
    HEARTH_HOST_PROC=/host/proc \
    HEARTH_HOST_SYS=/host/sys

WORKDIR /app
COPY . /app

RUN mkdir -p /var/lib/hearth-agent
VOLUME ["/var/lib/hearth-agent"]

ENTRYPOINT ["node", "/app/dist/index.js"]
