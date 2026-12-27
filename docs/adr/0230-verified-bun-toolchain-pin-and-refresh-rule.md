# ADR-0230: Acquire Bun as a digest-verified tarball and refresh the pin on security releases

- Status: Accepted
- Date: 2026-12-05
- Related issue: [#2122](https://github.com/AiHub-Ecosystem/aihub-be/issues/2122)
- Amends: [ADR-0161](0161-bun-lint-replaces-oxlint.md) for the Bun version pin, [ADR-0139](0139-bun-is-the-package-manager-node-stays-the-runtime.md) for how CI and the `Dockerfile` acquire Bun

## Context

ADR-0161 pinned `1.4.4-canary.20261109.1` because only canary builds had `bun lint`. Bun 1.4.5 (2026-11-19) was then a security release that the pinned build predates, and the pin had no refresh rule. CI and the `Dockerfile` also acquired Bun with `npm install --global`, which runs the package lifecycle and ties the executable to a version string only, not to a recorded digest.

Stable 1.4.5 still has no `bun lint`, so the first pin under this decision was the canary `1.4.5-canary.20261204.1`. Stable 1.5.0 ships it, and the pin moved there on 2026-12-27 under the refresh rule below.

## Decision

Pin the following toolchain:

| Item                   | Value                                                                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `packageManager`       | `bun@1.5.0`                                                                                                                        |
| CI and Docker artifact | `@oven/bun-linux-x64@1.5.0`                                                                                                        |
| Tarball sha512         | `0f8d9d2902aa10918627b102487905f0157633f9d33fa6493ebd69d698772c7a3bf51e163e270b4437b077d3bbc8b467131131366af4df761e6d613c20d1c03e` |

Every CI job that runs Bun uses the composite action `.github/actions/install-bun`, and the `Dockerfile` has one equivalent `RUN` instruction. Both fetch that tarball with `npm pack`, check it with `sha512sum -c` against the digest above, extract only `package/bin/bun`, and fail unless `bun --revision` reports `1.5.0+9749a871a`. No package lifecycle script runs and there is no fallback to another source.

`bun run check:bun-toolchain` holds the same record. It fails when `packageManager` differs, or when the action or the `Dockerfile` instruction differs from the recorded text in any character. It also fails when another workflow, action, or `Dockerfile` line acquires Bun by a known route (npm, yarn, a setup action, the install script, a release download, or a Bun image). That second part is a pattern list: it catches drift and mistakes, not an author determined to hide a download. The check runs in `bun run verify` and in CI's static job.

Developer machines install the same version with `npm install --global bun@1.5.0`. The digest requirement applies to CI and the image build.

### Refresh rule

- Bump when Bun publishes a security release, to a build that includes its fixes.
- Stay on stable releases. A canary needs a recorded reason, because it reports a different version from its npm name.
- A bump changes the check's record, `packageManager`, the action, the `Dockerfile`, and this table (or a successor ADR) together, and reruns `bun run verify`, including the lint rule parity that ADR-0161 requires.

## Refresh to stable 1.5.0 (2026-12-27)

Both refresh rules applied: 1.5.0 (2026-12-18) is a stable release with `bun lint`, and its [release notes](https://bun.com/blog/bun-v1.5#security) list security fixes since 1.4.5, including TLS, HTTP and `bun install`.

- The recorded digest equals the npm registry's `dist.integrity` for `@oven/bun-linux-x64@1.5.0`.
- Lint rule parity (ADR-0161), comparing both versions on Windows with inline disables ignored: the configured rules without the overrides that relax them give the same 1,241 findings. With every rule category on, both give 202,722 findings from 241 rules at the same positions; 38 differ only in the label text of `typescript/no-unsafe-type-assertion`, which this repository does not enable.
- Type-aware `bun lint` 1.5.0 reports "Identifier has already been declared" for a JavaScript function with JSDoc `@overload` blocks. Node.js and `tsc` accept that code. The one such function, in the capacity benchmark, is now four functions with one return type each; do not add `@overload` to JavaScript files while this remains.
- An HTTP/2 server under 1.5.0 no longer emits the streams that its GOAWAY excluded. The replay test harness counted them, so it now counts the GOAWAY itself. The `REFUSED_STREAM` specs, skipped under Bun until now, run and pass.

## Security-fix evidence for the first pin (1.4.5-canary.20261204.1)

The npm version suffix (`39b4945`) is not the commit the binary reports. The published binary identifies itself as `1.4.6-canary.1+97931a5cd`, so the evidence below uses `97931a5cd`.

1.4.5 was released from a release branch, so that commit is not a descendant of the `bun-v1.4.5` tag. The tag has 24 commits it lacks. Their security content is accounted for as follows:

| 1.4.5 fix  | State at `97931a5cd`                                                       |
| ---------- | -------------------------------------------------------------------------- |
| BoringSSL  | Same pinned commit, `fe703e9f`                                             |
| lsquic     | Same pinned commit, `f52c0017`                                             |
| SQLite     | Same version, 3.54.1                                                       |
| c-ares     | C library replaced by Rust code (oven-sh/bun#49429)                        |
| llhttp     | C parser replaced by a Rust parser (oven-sh/bun#49110)                     |
| zlib, zstd | C libraries replaced by Rust codecs (oven-sh/bun#49187, oven-sh/bun#49205) |

The remaining commits on the tag are release and CI changes. None of the 24 is a fix to Bun's own TLS, DNS, or HTTP code, so those 1.4.5 fixes predate the branch point and are in that build. For the replaced libraries this shows that the vulnerable code is gone, not that the Rust replacement was separately audited.

## Verification evidence for the first pin

On 2026-12-05 a local production image build on Linux x64 printed `sha512sum: OK` for the tarball above, passed the revision assertion, installed dependencies with `bun install v1.4.6-canary.1 (97931a5cd)`, and completed. `bun run verify` passed with the same revision. No CI run has used this pin yet: the first run after the change is pushed is recorded on #2122.

## Consequences

The digest covers the platform tarball that CI and Docker use (Linux x64 glibc). Moving either to another platform requires a new recorded digest.

The digest is the integrity record taken from the npm registry when the pin was chosen. It detects a later substitution; it does not prove how the publisher built the binary.
