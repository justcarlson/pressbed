# The image runs Node natively. Node 26 strips TypeScript types, so the server needs no compile step.
FROM node:26-slim AS source

# Node 25 and later do not ship corepack. Install the pnpm version that package.json pins.
RUN npm install --global pnpm@12.23.0

# pnpm stops to ask before it changes node_modules when it sees no terminal. CI=true answers for it.
ENV CI=true
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages ./packages
# The packages read these data folders from the repository root.
COPY tailplan_themes ./tailplan_themes
COPY tailplan_web ./tailplan_web

# Build the dashboard script and the artifact browser files now. The runtime filesystem is read-only and has no esbuild step.
FROM source AS dashboard
RUN pnpm install --frozen-lockfile --ignore-scripts \
    && pnpm --filter @pressbed/server run build:dashboard \
    && node packages/server/src/artifacts/build.ts

# Install only the packages that the server needs at run time.
FROM source AS production
RUN pnpm install --frozen-lockfile --prod --ignore-scripts
COPY --from=dashboard /app/packages/server/dist/dashboard.js ./packages/server/dist/dashboard.js
COPY --from=dashboard /app/packages/server/dist/artifacts ./packages/server/dist/artifacts

# Optional worker image: `docker build --target worker .` or the `worker` compose profile.
# It runs the ingest worker with ffmpeg and a headless Chromium. The server image stays the last
# stage, so a plain `docker build .` still builds it.
FROM node:26-slim AS worker

LABEL org.opencontainers.image.title="Pressbed worker" \
      org.opencontainers.image.source="https://github.com/justcarlson/pressbed" \
      org.opencontainers.image.licenses="MIT"

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg chromium fonts-liberation \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 pressbed \
    && useradd --uid 10001 --gid pressbed --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin pressbed

# The container is the sandbox: no capabilities, a read-only root and one job at a time per slot.
# Chromium cannot nest its own sandbox in such a container, so the wrapper turns it off.
RUN printf '%s\n' '#!/bin/sh' 'exec chromium --no-sandbox --disable-crash-reporter "$@"' \
      > /usr/local/bin/chromium-in-container \
    && chmod 0755 /usr/local/bin/chromium-in-container

# The bundle finds its assets two folders above its own, so keep the npm/bin layout.
COPY --chmod=0755 npm/bin/pressbed.mjs /opt/pressbed/npm/bin/pressbed.mjs
RUN ln -s /opt/pressbed/npm/bin/pressbed.mjs /usr/local/bin/pressbed

ENV NODE_ENV=production \
    PRESSBED_WORKER_CHROMIUM=chromium-in-container
USER 10001:10001
ENTRYPOINT ["pressbed"]
CMD ["worker"]

FROM node:26-slim AS runtime

LABEL org.opencontainers.image.title="Pressbed" \
      org.opencontainers.image.source="https://github.com/justcarlson/pressbed" \
      org.opencontainers.image.licenses="MIT"

# No PRESSBED_* or TAILPLAN_* defaults here: an image default would clash with whichever name
# the operator sets. The entrypoint applies the defaults (host 0.0.0.0, port 9127, data
# /var/lib/tailplan) when neither name is set. The entrypoint uses the token file
# /run/secrets/tailplan_upload_token only when it exists. With no token at all, the server makes one
# in the data folder. The image also runs as `--user 10001:10001 --read-only --cap-drop=ALL`.
ENV NODE_ENV=production

RUN groupadd --gid 10001 tailplan \
    && useradd --uid 10001 --gid tailplan --no-create-home --home-dir /var/lib/tailplan --shell /usr/sbin/nologin tailplan \
    && install -d -o tailplan -g tailplan -m 0700 /var/lib/tailplan

WORKDIR /app
COPY --from=production /app ./
COPY README.md LICENSE THIRD_PARTY_NOTICES.md ./

# The wrapper names the prebuilt dashboard script. The old command name stays as a link.
# It also makes `docker exec <container> pressbed-server link-principal ...` work. With no data
# folder set, it uses /var/lib/tailplan. A root exec drops to the runtime user first: the hardened
# container has no CAP_DAC_OVERRIDE, and root must not create root-owned WAL or SHM files.
RUN printf '%s\n' \
      '#!/bin/sh' \
      'PRESSBED_DASHBOARD_BUNDLE=${PRESSBED_DASHBOARD_BUNDLE:-/app/packages/server/dist/dashboard.js}' \
      'export PRESSBED_DASHBOARD_BUNDLE' \
      'PRESSBED_ARTIFACT_BUNDLE=${PRESSBED_ARTIFACT_BUNDLE:-/app/packages/server/dist/artifacts/artifact.js}' \
      'PRESSBED_ARTIFACT_ASSETS_DIR=${PRESSBED_ARTIFACT_ASSETS_DIR:-/app/packages/server/dist/artifacts}' \
      'export PRESSBED_ARTIFACT_BUNDLE PRESSBED_ARTIFACT_ASSETS_DIR' \
      'is_blank() { case $1 in *[![:space:]]*) return 1 ;; *) return 0 ;; esac; }' \
      'if is_blank "${PRESSBED_DATA_DIR-}" && is_blank "${TAILPLAN_DATA_DIR-}"; then' \
      '  unset TAILPLAN_DATA_DIR' \
      '  PRESSBED_DATA_DIR=/var/lib/tailplan' \
      '  export PRESSBED_DATA_DIR' \
      'fi' \
      'if [ "$(id -u)" = 0 ]; then' \
      '  HOME=/var/lib/tailplan' \
      '  export HOME' \
      '  exec setpriv --reuid=10001 --regid=10001 --clear-groups -- node --conditions=production /app/packages/server/src/main.ts "$@"' \
      'fi' \
      'exec node --conditions=production /app/packages/server/src/main.ts "$@"' \
      > /usr/local/bin/pressbed-server \
    && chmod 0755 /usr/local/bin/pressbed-server \
    && ln -s pressbed-server /usr/local/bin/tailplan-server
COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/tailplan-container-entrypoint

EXPOSE 9127
VOLUME ["/var/lib/tailplan"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["pressbed-server", "healthcheck"]

ENTRYPOINT ["tailplan-container-entrypoint"]
CMD ["pressbed-server"]
