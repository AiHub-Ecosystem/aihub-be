# Pinned by digest so two builds of one commit cannot differ by a base image
# repoint. Bump when Node publishes a security patch for this version, or
# monthly, whichever comes first (ADR-0064).
FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS base

WORKDIR /app

# Bun installs the dependencies; Node stays the runtime. `npm pack` only
# downloads the platform tarball, so no lifecycle script runs, and its recorded
# sha512 is verified before the binary is extracted (ADR-0230). The instruction
# below is matched exactly by scripts/checks/structure/check-bun-toolchain.mjs.
RUN npm pack --pack-destination /tmp @oven/bun-linux-x64@1.5.0 \
  && echo "0f8d9d2902aa10918627b102487905f0157633f9d33fa6493ebd69d698772c7a3bf51e163e270b4437b077d3bbc8b467131131366af4df761e6d613c20d1c03e  /tmp/oven-bun-linux-x64-1.5.0.tgz" | sha512sum -c - \
  && tar -xzf /tmp/oven-bun-linux-x64-1.5.0.tgz -C /tmp package/bin/bun \
  && install -m 0755 /tmp/package/bin/bun /usr/local/bin/bun \
  && test "$(bun --revision)" = "1.5.0+9749a871a" \
  && rm -rf /tmp/oven-bun-linux-x64-1.5.0.tgz /tmp/package

# Keep production dependencies cached until package manifests change.
FROM base AS prod-deps

COPY package.json bun.lock ./
RUN HUSKY=0 bun install --frozen-lockfile --production --ignore-scripts \
  && rm -rf node_modules/prisma node_modules/.bin/prisma

FROM base AS build

COPY package.json bun.lock ./
RUN HUSKY=0 bun install --frozen-lockfile

COPY . .
RUN bun run build

# Prisma's CLI is used only to sign the deployed database contract. Keep it in
# a separately published one-shot image instead of the application image.
FROM base AS contract-signer-deps

WORKDIR /signer
COPY scripts/runtime/prisma-signer/package.json ./package.json
COPY scripts/runtime/prisma-signer/bun.lock ./bun.lock
RUN HUSKY=0 bun install --frozen-lockfile --production

# This signer only targets PostgreSQL; the unused MySQL driver chain brings in vulnerable tar 7.x.
RUN rm -rf node_modules/mysql2 node_modules/tar

FROM node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS hardened-node-runtime

# #2123: the base image still ships the bookworm zlib and PAM builds that
# Debian LTS fixed (DLA-4951-1, DLA-4941-1); exact versions keep two builds of
# one commit identical. Both runtime images run only `node`, so they drop npm and npx,
# whose bundled dependencies carry the image's other fixable advisories.
# #2387: the glibc build fixed in 2.36-9+deb12u15 clears CVE-2026-136270
# (High), CVE-2026-121758 and CVE-2026-115819 (Medium) in libc6/libc-bin.
# The util-linux family build fixed in 2.38.1-5+deb12u4 clears
# CVE-2026-53613 and CVE-2026-53615 (High) and CVE-2026-13595 and
# CVE-2026-27456 (Medium); libzstd1 1.5.4+dfsg2-5+deb12u1 clears
# CVE-2026-124851 (Low). login/passwd 4.13.1+dfsg1-0+deb12u1 clears
# CVE-2026-150246 (High).
RUN apt-get update \
  && apt-get install --yes --no-install-recommends --only-upgrade \
    zlib1g=1:1.2.13.dfsg-1+deb12u1 \
    login=1:4.13.1+dfsg1-0+deb12u1 \
    passwd=1:4.13.1+dfsg1-0+deb12u1 \
    libpam0g=1.5.2-6+deb12u3 \
    libpam-modules=1.5.2-6+deb12u3 \
    libpam-modules-bin=1.5.2-6+deb12u3 \
    libpam-runtime=1.5.2-6+deb12u3 \
    libc6=2.36-9+deb12u15 \
    libc-bin=2.36-9+deb12u15 \
    bsdutils=1:2.38.1-5+deb12u4 \
    util-linux=2.38.1-5+deb12u4 \
    util-linux-extra=2.38.1-5+deb12u4 \
    libblkid1=2.38.1-5+deb12u4 \
    libmount1=2.38.1-5+deb12u4 \
    libsmartcols1=2.38.1-5+deb12u4 \
    libuuid1=2.38.1-5+deb12u4 \
    mount=2.38.1-5+deb12u4 \
    libzstd1=1.5.4+dfsg2-5+deb12u1 \
  && rm -rf /var/lib/apt/lists/* \
    /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

FROM hardened-node-runtime AS contract-signer

ARG VCS_REF
LABEL org.opencontainers.image.source="https://github.com/AiHub-Ecosystem/aihub-be" \
      org.opencontainers.image.revision="${VCS_REF}"

WORKDIR /app
ENV DO_NOT_TRACK=1
RUN groupadd --system --gid 10001 aihub \
  && useradd --system --uid 10001 --gid 10001 --no-create-home aihub
COPY --from=contract-signer-deps --chown=10001:10001 /signer/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/dist/modules/secrets/infrastructure/runtime-connection.environment.js ./dist/modules/secrets/infrastructure/runtime-connection.environment.js
COPY --from=build --chown=10001:10001 /app/dist/modules/secrets/infrastructure/runtime-tier.verification.js ./dist/modules/secrets/infrastructure/runtime-tier.verification.js
COPY --from=build --chown=10001:10001 /app/dist/common/security/secret-document.js ./dist/common/security/secret-document.js
COPY --from=build --chown=10001:10001 /app/dist/common/is-record.js ./dist/common/is-record.js
COPY --from=build --chown=10001:10001 /app/dist/generated/prisma ./dist/generated/prisma
COPY --from=build --chown=10001:10001 /app/prisma/schema.prisma ./prisma/schema.prisma
COPY --from=build --chown=10001:10001 /app/prisma.config.ts ./prisma.config.ts
COPY --from=build --chown=10001:10001 /app/scripts/runtime/runtime-entrypoint.mjs ./scripts/runtime/runtime-entrypoint.mjs
COPY --from=build --chown=10001:10001 /app/scripts/runtime/prisma-signer/sign-database-contract.mjs ./scripts/runtime/prisma-signer/sign-database-contract.mjs

USER 10001:10001
ENTRYPOINT ["node", "scripts/runtime/runtime-entrypoint.mjs"]

FROM hardened-node-runtime AS runtime

# `revision` is the commit the running image came from. The deployed checkout
# has no `.git`, so without this label `docker inspect` cannot tell an operator
# which commit is live, and an incident starts with guessing.
ARG VCS_REF
LABEL org.opencontainers.image.source="https://github.com/AiHub-Ecosystem/aihub-be" \
      org.opencontainers.image.revision="${VCS_REF}" \
      io.aihub.rate-counter-format="3"

ENV NODE_ENV=production \
    OTEL_NODE_EXPERIMENTAL_SDK_METRICS=true \
    AIHUB_DEPLOYED_REVISION=${VCS_REF} \
    PORT=3000 \
    UV_THREADPOOL_SIZE=4

WORKDIR /app

RUN groupadd --system --gid 10001 aihub \
  && useradd --system --uid 10001 --gid 10001 --no-create-home aihub

COPY --from=prod-deps --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/dist ./dist
COPY --from=build --chown=10001:10001 /app/package.json ./package.json
COPY --from=build --chown=10001:10001 /app/src/common/request-context/aihub-environment.ts ./src/common/request-context/aihub-environment.ts
COPY --from=build --chown=10001:10001 /app/scripts/cli/cli.mjs /app/scripts/cli/cli-options.cjs /app/scripts/cli/load-cli-runner.cjs /app/scripts/cli/operator-safety.cjs /app/scripts/cli/avatar-sweep-exit-code.cjs ./scripts/cli/
COPY --from=build --chown=10001:10001 /app/scripts/cli/migrate.mjs ./scripts/cli/migrate.mjs
COPY --from=build --chown=10001:10001 /app/scripts/ops/monitoring/probe-runtime-dependencies.cjs ./scripts/ops/monitoring/probe-runtime-dependencies.cjs
COPY --from=build --chown=10001:10001 /app/scripts/ops/monitoring/pgbouncer-exporter.mjs ./scripts/ops/monitoring/pgbouncer-exporter.mjs
COPY --from=build --chown=10001:10001 /app/scripts/runtime/runtime-entrypoint.mjs ./scripts/runtime/runtime-entrypoint.mjs
COPY --from=build --chown=10001:10001 /app/prisma/migrations ./prisma/migrations

USER 10001:10001
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/health').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "scripts/runtime/runtime-entrypoint.mjs"]
