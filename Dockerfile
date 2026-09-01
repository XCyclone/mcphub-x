# syntax=docker/dockerfile:1.7
#
# MCPHub container image.
#
# The base image bundles:
#   - Python 3.13 with astral-sh/uv (so `uvx` works for Python-based MCP
#     servers like the default `fetch` server)
#   - Node.js 22.x (nodesource) + pnpm 10
#
# Optional extra tooling (opt-in only):
#   Build with `--build-arg INSTALL_EXT=true` to also install:
#     - Playwright browsers (Chrome + Firefox) on x86_64
#     - Rust toolchain + Docker Engine CLI/daemon (for MCP servers that need
#       to launch sibling containers)
#
# Runtime notes (for this repo's modified architecture):
#   * Business data  -> MySQL  (USE_DB=true + DB_URL=mysql://...)
#   * Vector search   -> Qdrant (QDRANT_URL=http://qdrant:6333 ...)
#   * Legacy Postgres mode is still supported via DB_URL=postgresql://...,
#     but the compose example under docker-compose.local.yml uses MySQL.

# -------- Base: system deps shared by build and runtime ----------------------
FROM python:3.13-slim-trixie AS base

COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /bin/

# procps provides `ps`, which tree-kill walks stdio process trees with.
# `curl` + `git` + `build-essential` are needed by pnpm postinstall and the
# optional Playwright/Docker install block below.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
       ca-certificates curl gnupg git build-essential procps tini \
  && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
  && apt-get install -y --no-install-recommends nodejs \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable \
  && corepack prepare pnpm@10.12.4 --activate \
  && node --version \
  && npm --version \
  && pnpm --version \
  && uv --version

# Pre-install the Python `mcp-server-fetch` server used by the default
# settings. Doing it here avoids a cold-start latency hit on first launch.
RUN uv tool install mcp-server-fetch

ENV RUSTUP_HOME=/usr/local/rustup \
  CARGO_HOME=/usr/local/cargo \
  PATH=/usr/local/cargo/bin:$PATH \
  # Node: prefer production behaviour even if NODE_ENV is unset.
  NODE_ENV=production

ARG INSTALL_EXT=false
RUN if [ "$INSTALL_EXT" = "true" ]; then \
  set -eux; \
  ARCH=$(uname -m); \
  if [ "$ARCH" = "x86_64" ]; then \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    npx -y playwright install --with-deps chrome firefox; \
  else \
    echo "Skipping Chrome and Firefox installation on non-amd64 architecture: $ARCH"; \
  fi; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates curl iptables lsof; \
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --profile minimal; \
  cargo --version && rustc --version; \
  install -m 0755 -d /etc/apt/keyrings; \
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc; \
  chmod a+r /etc/apt/keyrings/docker.asc; \
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    | tee /etc/apt/sources.list.d/docker.list > /dev/null; \
  apt-get update; \
  apt-get install -y --no-install-recommends \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin; \
  apt-get clean; \
  rm -rf /var/lib/apt/lists/*; \
fi

WORKDIR /app

# -------- Dependencies layer (keeps the pnpm cache stable across code edits) -
FROM base AS deps

COPY package.json pnpm-lock.yaml ./

# BuildKit mount reuses the host pnpm store. `pnpm fetch` downloads packages
# without a node_modules; `pnpm install --offline` materialises it from the
# store. Separating them means the network step can be cached.
RUN --mount=type=cache,id=mcphub-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm config set store-dir /pnpm/store \
  && pnpm fetch --frozen-lockfile

RUN --mount=type=cache,id=mcphub-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm config set store-dir /pnpm/store \
  && pnpm install --frozen-lockfile --offline --prod=false

# -------- Build layer --------------------------------------------------------
FROM deps AS build

# Copy source *after* deps so code changes don't bust the install cache.
COPY . .

# Refresh the latest servers.json from mcpm.sh if reachable; fall back to the
# bundled one without failing the build on an air-gapped host.
RUN curl -s -f --connect-timeout 10 https://mcpm.sh/api/servers.json -o servers.json \
  || echo "Failed to download servers.json, using bundled version" >&2

RUN --mount=type=cache,id=mcphub-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm config set store-dir /pnpm/store \
  && pnpm build \
  && node scripts/verify-dist.js

# -------- Runtime layer ------------------------------------------------------
FROM base AS runtime

# Standard OCI image labels. Override at build time with `--label`.
ARG IMAGE_VERSION=dev
ARG IMAGE_CREATED
ARG IMAGE_REVISION
LABEL org.opencontainers.image.title="MCPHub" \
  org.opencontainers.image.description="MCP aggregator with React dashboard, MySQL persistence and Qdrant vector search." \
  org.opencontainers.image.url="https://github.com/samanhappy/mcphub" \
  org.opencontainers.image.source="https://github.com/samanhappy/mcphub" \
  org.opencontainers.image.version="${IMAGE_VERSION}" \
  org.opencontainers.image.revision="${IMAGE_REVISION}" \
  org.opencontainers.image.created="${IMAGE_CREATED}" \
  org.opencontainers.image.licenses="Apache-2.0"

# Only ship what the app actually needs: installed node_modules (pruned to
# production for a smaller image), built dist artifacts, configs & entrypoint.
COPY --from=deps /app/node_modules /app/node_modules

# Prune to production dependencies in-place. We do this on the COPY'd tree
# instead of rerunning pnpm install --prod to avoid network access in runtime.
RUN --mount=type=cache,id=mcphub-pnpm-store,target=/pnpm/store,sharing=locked \
  pnpm config set store-dir /pnpm/store \
  && cd /app \
  && pnpm prune --prod

COPY --from=build /app/dist /app/dist
COPY --from=build /app/frontend/dist /app/frontend/dist
COPY --from=build /app/package.json /app/pnpm-lock.yaml /app/
COPY --from=build /app/mcp_settings.json /app/servers.json /app/
COPY --from=build /app/locales /app/locales
COPY --from=build /app/bin /app/bin
COPY --from=build /app/entrypoint.sh /usr/local/bin/entrypoint.sh

RUN chmod +x /usr/local/bin/entrypoint.sh

# Default admin password is randomized at first launch unless ADMIN_PASSWORD
# is set. Exposing this here makes it obvious in `docker inspect`.
ENV PORT=3000 \
  NODE_ENV=production \
  USE_DB=false \
  # Fallbacks below — override via `docker run -e` or compose `environment:`.
  DB_URL="" \
  QDRANT_URL="" \
  QDRANT_API_KEY="" \
  QDRANT_COLLECTION="mcphub_embeddings"

EXPOSE 3000

# Lightweight HTTP health check. Returns healthy when the backend is listening
# AND its own health endpoint says "healthy" or "degraded" (servers can be
# offline without marking the whole container unhealthy).
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 \
  CMD curl -fsS --max-time 4 -o /dev/null http://127.0.0.1:3000/health \
    || exit 1

# `tini` reaps zombie MCP subprocesses correctly — important for stdio servers
# whose children exit before the Node.js runtime does.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
CMD ["pnpm", "start"]
