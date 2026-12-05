# ADR-0230: Acquire Bun as a digest-verified tarball and refresh the pin on security releases

- Status: Accepted
- Date: 2026-12-05
- Related issue: [#2122](https://github.com/AiHub-Ecosystem/aihub-be/issues/2122)
- Amends: [ADR-0161](0161-bun-lint-replaces-oxlint.md) for the Bun version pin, [ADR-0139](0139-bun-is-the-package-manager-node-stays-the-runtime.md) for how CI and the `Dockerfile` acquire Bun

## Context

ADR-0161 pinned `1.4.4-canary.20261109.1` because only canary builds had `bun lint`. Bun 1.4.5 (2026-11-19) was then a security release that the pinned build predates, and the pin had no refresh rule. CI and the `Dockerfile` also acquired Bun with `npm install --global`, which runs the package lifecycle and ties the executable to a version string only, not to a recorded digest.

Stable 1.4.5 still has no `bun lint`.

## Decision

Pin the following toolchain:

| Item                   | Value                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `packageManager`       | `bun@1.4.5-canary.20261204.1`                                                                                                      |
| CI and Docker artifact | `@oven/bun-linux-x64@1.4.5-canary.20261204.1+39b4945`                                                                              |
| Tarball sha512         | `ae2a337d2e68ad46194e4877c944cb356c6e293eb0ff899c5a2083461d326e513c6a57c6f07bd875dcf7aa3f63a01d300764fa407654b6874aadb8cb83c7e490` |

Every CI job and the `Dockerfile` fetch that tarball with `npm pack`, check it with `sha512sum -c` against the digest above, and only then extract `package/bin/bun`. No package lifecycle script runs and there is no fallback to another source.

`bun run check:bun-toolchain` holds the same record and fails when `packageManager`, a workflow, or the `Dockerfile` disagrees with it, when a site stops verifying the digest, or when a site uses another acquisition path (`npm install` of `bun`, a setup action, the install script, or a Bun image). It runs in `bun run verify` and in CI's static job.

Developer machines install the same version with `npm install --global bun@1.4.5-canary.20261204.1`. The digest requirement applies to CI and the image build.

### Refresh rule

- Bump when Bun publishes a security release, to a build that includes its fixes.
- Move to a stable release once stable ships `bun lint`.
- A bump changes the check's record, `packageManager`, every acquisition site, and this table (or a successor ADR) together, and reruns `bun run verify`, including the lint rule parity that ADR-0161 requires.

## Security-fix evidence for this build

The npm version suffix (`39b4945`) is not the commit the binary reports. The published binary identifies itself as `1.4.6-canary.1+97931a5cd`, so the check below uses `97931a5cd`.

1.4.5 was released from a release branch, so that commit is not a descendant of the `bun-v1.4.5` tag. The tag has 24 commits it lacks. Their security content is accounted for as follows:

| 1.4.5 fix  | State at `97931a5cd`                                                       |
| ---------- | -------------------------------------------------------------------------- |
| BoringSSL  | Same pinned commit, `fe703e9f`                                             |
| lsquic     | Same pinned commit, `f52c0017`                                             |
| SQLite     | Same version, 3.54.1                                                       |
| c-ares     | C library replaced by Rust code (oven-sh/bun#49429)                        |
| llhttp     | C parser replaced by a Rust parser (oven-sh/bun#49110)                     |
| zlib, zstd | C libraries replaced by Rust codecs (oven-sh/bun#49187, oven-sh/bun#49205) |

The remaining commits on the tag are release and CI changes. Fixes in Bun's own TLS, DNS, and HTTP code that 1.4.5 shipped predate the branch point. For the replaced libraries this shows that the vulnerable code is gone, not that the Rust replacement was separately audited.

## Consequences

The build depends on a canary that reports a different version from its npm name. Both are recorded here.

The digest covers the platform tarball that CI and Docker use (Linux x64 glibc). Moving either to another platform requires a new recorded digest.

The digest is the integrity record taken from the npm registry when the pin was chosen. It detects a later substitution; it does not prove how the publisher built the binary.
