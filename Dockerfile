# Pinned by digest so two builds of one commit cannot differ by a base image
# repoint. Bump when Node publishes a security patch for this version, or
# monthly, whichever comes first (ADR-0064).
FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS base

WORKDIR /app

# Bun installs the dependencies; Node stays the runtime. Bun is acquired as
# the `@oven/bun-linux-x64` platform tarball: `npm pack` only downloads it
# (the package has no lifecycle scripts), the sha512 recorded in
# scripts/checks/structure/check-bun-toolchain.mjs is verified before the
# tarball is extracted, and no package-manager lifecycle ever runs. Bump
# the version and digest together (ADR-0230); the check fails on any drift
# between this file, the workflows, and `packageManager`.
RUN npm pack --pack-destination /tmp @oven/bun-linux-x64@1.4.5-canary.20261204.1+39b4945 \
  && echo "ae2a337d2e68ad46194e4877c944cb356c6e293eb0ff899c5a2083461d326e513c6a57c6f07bd875dcf7aa3f63a01d300764fa407654b6874aadb8cb83c7e490  /tmp/oven-bun-linux-x64-1.4.5-canary.20261204.1.tgz" | sha512sum -c - \
  && mkdir -p /tmp/bun-toolchain \
  && tar -xzf /tmp/oven-bun-linux-x64-1.4.5-canary.20261204.1.tgz -C /tmp/bun-toolchain package/bin/bun \
  && install -m 0755 /tmp/bun-toolchain/package/bin/bun /usr/local/bin/bun \
  && bun --version \
  && rm -rf /tmp/oven-bun-linux-x64-1.4.5-canary.20261204.1.tgz /tmp/bun-toolchain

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

FROM node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS runtime

# `revision` is the commit the running image came from. The deployed checkout
# has no `.git`, so without this label `docker inspect` cannot tell an operator
# which commit is live, and an incident starts with guessing.
ARG VCS_REF
LABEL org.opencontainers.image.source="https://github.com/AiHub-Ecosystem/aihub-be" \
      org.opencontainers.image.revision="${VCS_REF}" \
      io.aihub.rate-counter-format="2"

ENV NODE_ENV=production \
    OTEL_NODE_EXPERIMENTAL_SDK_METRICS=true \
    PORT=3000 \
    UV_THREADPOOL_SIZE=4

WORKDIR /app

# #2123: the base image still ships the bookworm zlib and PAM builds that
# Debian LTS fixed (DLA-4951-1, DLA-4941-1); exact versions keep two builds of
# one commit identical. The runtime runs only `node`, so it drops npm and npx,
# whose bundled dependencies carry the image's other fixable advisories.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends --only-upgrade \
    zlib1g=1:1.2.13.dfsg-1+deb12u1 \
    libpam0g=1.5.2-6+deb12u3 \
    libpam-modules=1.5.2-6+deb12u3 \
    libpam-modules-bin=1.5.2-6+deb12u3 \
    libpam-runtime=1.5.2-6+deb12u3 \
  && rm -rf /var/lib/apt/lists/* \
    /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

RUN groupadd --system --gid 10001 aihub \
  && useradd --system --uid 10001 --gid 10001 --no-create-home aihub

COPY --from=prod-deps --chown=10001:10001 /app/node_modules ./node_modules
COPY --from=build --chown=10001:10001 /app/dist ./dist
COPY --from=build --chown=10001:10001 /app/package.json ./package.json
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
