# kou — production image.
# Node 22 (required: node:sqlite with FTS5 needs >=22.16 without the experimental flag).
# Runs via tsx, so TypeScript sources load without a build step (no stale dist).
FROM node:22-bookworm-slim AS protocol-build

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json ./packages/protocol/
RUN npm ci
COPY packages/protocol/tsconfig.json ./packages/protocol/
COPY packages/protocol/src ./packages/protocol/src
RUN npm run build -w @kou/protocol

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    DATA_DIR=/app/data \
    KOU_CODE_DIR=/app/code \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

# Git supports the agent. FFmpeg encodes saved in-app calls.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ffmpeg \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies (tsx is a runtime dependency).
COPY package.json package-lock.json ./
COPY packages/protocol/package.json ./packages/protocol/
# onnxruntime-node tries to download the CUDA build and fails without nvcc; the CPU build
# is the one this image uses.
RUN ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci --omit=dev && npm cache clean --force

# Bundled Chromium for the browser tool (self-contained, reproducible image).
RUN npx patchright install --with-deps chromium && chmod -R 755 /ms-playwright

# Built shared protocol package (workspace link resolves node_modules/@kou/protocol here).
COPY --from=protocol-build --chown=node:node /app/packages/protocol/dist ./packages/protocol/dist

# Code and configuration, owned by the unprivileged runtime user. Test files are
# excluded via .dockerignore. node_modules stays root-owned but world-readable
# (the app never writes into it), so there is no recursive `chown -R /app` —
# that walked node_modules for ~8 minutes on every build.
# kou.config.json is deliberately NOT copied: it is operator-specific (permission
# profile, channel settings) and must not be baked into the image. Compose
# mounts it writable instead; loadConfig() tolerates a missing file.
COPY --chown=node:node tsconfig.json providers.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node skills ./skills
COPY --chown=node:node scripts/serve.mjs scripts/restore-database.mjs ./scripts/

# Persistent state dir, the workspace root and the code volume (updated releases live
# here so a new version runs without rebuilding the image), writable by `node`.
RUN mkdir -p /app/data /app/code && chown node:node /app /app/data /app/code
VOLUME ["/app/data", "/app/code"]
# The same command for the person and for the agent inside the container. It runs the same
# release as the server: an older one cannot open an upgraded database.
RUN printf '%s\n' '#!/bin/sh' \
  'entry=$(node --input-type=module -e "import { resolveEntry } from \"/app/scripts/serve.mjs\"; console.log(resolveEntry(\"/app\"))" 2>/dev/null)' \
  'exec node --import tsx "${entry%index.ts}cli.ts" "$@"' > /usr/local/bin/kou \
 && chmod +x /usr/local/bin/kou
USER node

COPY --chown=node:node entrypoint.sh ./
RUN chmod +x entrypoint.sh

# Headless daemon: Chromium CDP + gateway + cron (no REPL, no inbound port).
CMD ["./entrypoint.sh"]
