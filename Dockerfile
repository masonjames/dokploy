# syntax=docker/dockerfile:1
FROM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install -g npm@12.0.1 pnpm@10.34.10

FROM docker:29.10.2-cli@sha256:cc8dfc3346c62e18fef4a763004e6a4a09edbe23c2796b5a531bc416fea27439 AS docker-cli

FROM --platform=$BUILDPLATFORM golang:1.26.12-bookworm@sha256:d82c8c8dab5c865232fec0667bc1d1e7796800739ec1cac0c9ba88dd744adeb0 AS patched-tools
# All patched tools disable CGO and target the existing Linux AMD64 release.
ENV GOOS=linux GOARCH=amd64
ARG X_CRYPTO_VERSION=v0.62.0
ARG X_NET_VERSION=v0.65.0

ARG RCLONE_REVISION=687d264b689b8c49a67e2e52a8a5e0caa01c04ce
RUN git clone --filter=blob:none https://github.com/rclone/rclone.git /src/rclone \
    && git -C /src/rclone checkout "$RCLONE_REVISION" \
    && test "$(git -C /src/rclone rev-parse HEAD)" = "$RCLONE_REVISION"
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    cd /src/rclone \
    && go get "golang.org/x/crypto@$X_CRYPTO_VERSION" "golang.org/x/net@$X_NET_VERSION" \
    && CGO_ENABLED=0 go build -trimpath -ldflags "-s -X github.com/rclone/rclone/fs.Version=v1.75.1" -o /out/rclone .

ARG KANIKO_VERSION=v1.25.20
ARG PACK_REVISION=8210eb15f191cad25a3f7745618417270ec07709
RUN git clone --filter=blob:none https://github.com/buildpacks/pack.git /src/pack \
    && git -C /src/pack checkout "$PACK_REVISION" \
    && test "$(git -C /src/pack rev-parse HEAD)" = "$PACK_REVISION"
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    cd /src/pack \
    && go get "golang.org/x/crypto@$X_CRYPTO_VERSION" "golang.org/x/net@$X_NET_VERSION" "github.com/chainguard-dev/kaniko@$KANIKO_VERSION" \
    && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X github.com/buildpacks/pack/pkg/client.Version=0.40.9" -o /out/pack .

ARG BUILDX_REVISION=1d8dde89b8aba914e05e45366770736fea1fd690
RUN git clone --filter=blob:none https://github.com/docker/buildx.git /src/buildx \
    && git -C /src/buildx checkout "$BUILDX_REVISION" \
    && test "$(git -C /src/buildx rev-parse HEAD)" = "$BUILDX_REVISION"
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    cd /src/buildx \
    && GOFLAGS=-mod=mod go get "golang.org/x/crypto@$X_CRYPTO_VERSION" "golang.org/x/net@$X_NET_VERSION" \
    && CGO_ENABLED=0 GOFLAGS=-mod=mod go build -trimpath -ldflags "-s -w -X github.com/docker/buildx/version.Version=v0.36.1 -X github.com/docker/buildx/version.Revision=$BUILDX_REVISION -X github.com/docker/buildx/version.Package=github.com/docker/buildx" -o /out/docker-buildx ./cmd/buildx

ARG COMPOSE_REVISION=870908cc8f07f5e90acdf5d34dd1b96a4fe51d16
RUN git clone --filter=blob:none https://github.com/docker/compose.git /src/compose \
    && git -C /src/compose checkout "$COMPOSE_REVISION" \
    && test "$(git -C /src/compose rev-parse HEAD)" = "$COMPOSE_REVISION"
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    cd /src/compose \
    && go get "golang.org/x/crypto@$X_CRYPTO_VERSION" "golang.org/x/net@$X_NET_VERSION" \
    && CGO_ENABLED=0 go build -trimpath -ldflags "-w -X github.com/docker/compose/v5/internal.Version=v5.5.0" -o /out/docker-compose ./cmd

# Railpack's release and Debian's git-lfs are built with Go versions that have known vulnerabilities.
ARG RAILPACK_REVISION=a42cbf5a4c0879cfbb60c08330321c53521a0bfd
RUN git clone --filter=blob:none https://github.com/railwayapp/railpack.git /src/railpack \
    && git -C /src/railpack checkout "$RAILPACK_REVISION" \
    && test "$(git -C /src/railpack rev-parse HEAD)" = "$RAILPACK_REVISION"
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    cd /src/railpack \
    && go get "golang.org/x/crypto@$X_CRYPTO_VERSION" "golang.org/x/net@$X_NET_VERSION" \
    && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X main.version=0.39.0 -X main.commit=$RAILPACK_REVISION" -o /out/railpack ./cmd/cli

ARG GIT_LFS_REVISION=a662a6dbfedf706cfa9fc7a5b7bcc7ba2e2c8a65
RUN git clone --filter=blob:none https://github.com/git-lfs/git-lfs.git /src/git-lfs \
    && git -C /src/git-lfs checkout "$GIT_LFS_REVISION" \
    && test "$(git -C /src/git-lfs rev-parse HEAD)" = "$GIT_LFS_REVISION"
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    cd /src/git-lfs \
    && go get "golang.org/x/crypto@$X_CRYPTO_VERSION" "golang.org/x/net@$X_NET_VERSION" \
    && GOOS= GOARCH= go generate ./commands ./tr \
    && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w -X github.com/git-lfs/git-lfs/v3/config.GitCommit=$GIT_LFS_REVISION" -o /out/git-lfs .

RUN set -eu; for binary in rclone pack docker-buildx docker-compose railpack git-lfs; do \
      go version -m "/out/$binary" | grep -Eq 'dep[[:space:]]+golang.org/x/crypto[[:space:]]+v0\.62\.0'; \
      go version -m "/out/$binary" | grep -Eq 'dep[[:space:]]+golang.org/x/net[[:space:]]+v0\.65\.0'; \
      go version -m "/out/$binary" | grep -Eq 'build[[:space:]]+GOOS=linux'; \
      go version -m "/out/$binary" | grep -Eq 'build[[:space:]]+GOARCH=amd64'; \
    done; \
    go version -m /out/pack | grep -Eq 'dep[[:space:]]+github.com/chainguard-dev/kaniko[[:space:]]+v1\.25\.20'

# Compile JavaScript on the builder architecture; runtime dependencies stay target-native.
FROM --platform=$BUILDPLATFORM node:26.15.1-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS build
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install -g npm@12.0.1 pnpm@10.34.10
WORKDIR /usr/src/app

RUN apt-get update && apt-get install -y python3 make g++ git pkg-config libsecret-1-dev && rm -rf /var/lib/apt/lists/*

# Install dependencies from manifests first so source-only changes reuse the
# frozen dependency layer without changing resolution or build inputs.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches ./patches
COPY apps/api/package.json ./apps/api/package.json
COPY apps/dokploy/package.json ./apps/dokploy/package.json
COPY apps/schedules/package.json ./apps/schedules/package.json
COPY packages/server/package.json ./packages/server/package.json
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

COPY . .

ENV NODE_ENV=production
RUN pnpm --filter=./apps/dokploy run build
RUN find apps/dokploy/dist-server -name "*.map" -delete

# Install native add-ons for the runtime architecture without copying the source, so code changes reuse it.
FROM base AS package
WORKDIR /usr/src/app
RUN apt-get update && apt-get install -y python3 make g++ git pkg-config libsecret-1-dev && rm -rf /var/lib/apt/lists/*
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs ./
COPY patches ./patches
COPY apps/api/package.json ./apps/api/package.json
COPY apps/dokploy/package.json ./apps/dokploy/package.json
COPY apps/schedules/package.json ./apps/schedules/package.json
COPY packages/server/package.json ./packages/server/package.json
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
# Only the API server's externals are runtime dependencies; the UI and the SSR bundle are self-contained.
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
    pnpm --filter=./apps/dokploy --prod deploy --legacy /prod/dokploy

# Drops node-pty's Windows/macOS binaries (it is compiled for Linux above), type declarations, docs and sourcemaps.
RUN rm -rf /prod/dokploy/node_modules/.pnpm/node-pty@*/node_modules/node-pty/prebuilds \
    && find /prod/dokploy/node_modules/.pnpm -type f \( -name "*.d.ts" -o -name "*.d.mts" -o -name "*.d.cts" -o -name "*.map" -o -name "*.md" \) -delete

FROM base AS dokploy
WORKDIR /app

# Set production
ENV NODE_ENV=production

RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y tini curl unzip zip apache2-utils iproute2 rsync git python3 procps util-linux \
    && rm -rf /var/lib/apt/lists/*

COPY apps/dokploy/docker/build-admission/host-capacity-gate /usr/local/bin/dokploy-host-capacity-gate
COPY apps/dokploy/docker/build-admission/df /usr/local/libexec/dokploy-build-admission/df
COPY apps/dokploy/docker/build-admission/verify-builder-env-transport /usr/local/libexec/dokploy-build-admission/verify-builder-env-transport
RUN chmod 0755 /usr/local/bin/dokploy-host-capacity-gate /usr/local/libexec/dokploy-build-admission/df /usr/local/libexec/dokploy-build-admission/verify-builder-env-transport

# Copy only the necessary files
COPY --from=package /prod/dokploy/node_modules ./node_modules
COPY --from=package /prod/dokploy/package.json ./package.json
COPY --from=build /usr/src/app/apps/dokploy/dist ./dist
COPY --from=build /usr/src/app/apps/dokploy/dist-server ./dist-server
COPY --from=build /usr/src/app/apps/dokploy/drizzle ./drizzle
COPY apps/dokploy/.env.production.example ./.env

# Install only the Docker client and its patched CLI plugins. Dokploy uses the
# host socket and does not need a second daemon or rootless runtime in its image.
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=patched-tools /out/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --from=patched-tools /out/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=patched-tools /out/rclone /usr/local/bin/rclone
COPY --from=patched-tools /out/git-lfs /usr/local/bin/git-lfs
RUN git lfs install --system

# Install Nixpacks
ARG NIXPACKS_VERSION=1.41.0
RUN curl -sSL https://nixpacks.com/install.sh -o install.sh \
    && chmod +x install.sh \
    && ./install.sh \
    && rm install.sh

# Install Railpack
COPY --from=patched-tools /out/railpack /usr/local/bin/railpack

# Install buildpacks
COPY --from=patched-tools /out/pack /usr/local/bin/pack
RUN /usr/local/libexec/dokploy-build-admission/verify-builder-env-transport

ARG SOURCE_REVISION=unknown
ARG SOURCE_URL=https://github.com/masonjames/dokploy-caddy
LABEL org.opencontainers.image.source="$SOURCE_URL" \
  org.opencontainers.image.revision="$SOURCE_REVISION"

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 \
  CMD curl -fs http://localhost:3000/api/trpc/settings.health || exit 1

# tini reaps HEALTHCHECK child processes that Node (as PID 1) leaves defunct.
ENTRYPOINT ["/usr/bin/tini", "--"]

CMD ["sh", "-c", "node -r dotenv/config dist-server/wait-for-postgres.mjs && node -r dotenv/config dist-server/migration.mjs && exec node -r dotenv/config dist-server/server.mjs"]
