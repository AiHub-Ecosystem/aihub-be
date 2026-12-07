# OpenAPI representations and conditional reads (#696)

## Runtime and storage policy

`GET /openapi.json` and `GET /openapi/:document` build and serialize each
supported major once per process. A pending promise coalesces concurrent first
reads; the latest alias uses the same entry as the newest major. Failed initial
builds can be retried. The lazy import remains so ordinary application startup
does not load the document builder. A release/process restart picks up catalog
changes; this is not a disk-backed or cross-process cache.

`src/catalog/public-routes/openapi-document-routes.ts` declares Bearer authentication and
`Cache-Control: no-store` for both endpoints. The global security-headers hook
applies that policy to full, conditional, HEAD and error responses. This follows
#425's intended default without introducing a shared-cache or privacy exception.
The server's reusable representation does not grant clients permission to store
the response. In particular, browsers and compliant HTTP caches must not retain
it merely because it carries an ETag; automatic cache-driven bandwidth savings
are not claimed. #1053 still owns broader route-specific adoption decisions.

The validator is `W/"<SHA-256 of the serialized JSON>"`. Weak comparison is
intentional: content coding can change representation bytes without changing the
document's meaning. Both `200` and `304` carry the same ETag, `no-store` and
`Vary: Accept-Encoding`; `304` has no content. Strong and weak request tags,
comma-separated lists and `*` are supported. Malformed conditions receive the
full representation. Authentication, active-account checks, revocation, the
Bearer rate limit and supported-major validation precede conditional success.

The application does not compress these documents, and the shipped nginx
catch-all has `gzip off`. HTTP tests cover identity delivery with identity,
gzip and Brotli negotiation, plus an actual downstream gzip transformation
retaining the weak validator. No nginx configuration is changed.

The document remains derived from the running catalog. Documentation endpoints
are outside the versioned OpenAPI `paths` contract, so the Integration Guide
documents their policy; generated public contract artifacts are unchanged.
There is no filesystem or package-version read on repeated document reads. #702
is still open and its proposed request-path check is not yet present; this
change needs no exemption for a synchronous filesystem call.

## Local baseline and repeated-read measurement

Before: **2026-11-30 23:56 Asia/Saigon** (16:56 UTC), source
`2bb314f176e95e684bc228f8c422145b8fde94cd`. After: **2026-12-01 00:07
Asia/Saigon** (2026-11-30 17:07 UTC), the #696 implementation on source
`106c6c4665aba0c64284a7670eb2add3b32f01aa`, before the concurrent #2081 merge.
Both runs used Bun 1.4.4, Windows `10.0.26300`, and an Intel Core i5-12450H.

The harness uses Nest/Fastify injection and the normal request hooks, with the
authentication guard replaced by an allow decision. No network, nginx, database,
JWT verification or real rate-limit latency is included. It discards 20 warmups,
then samples 200 builds/serializations and 500 sequential HTTP reads per major.
These developer-machine measurements are not production capacity estimates.

Baseline generation costs, in milliseconds:

| Major | UTF-8 JSON bytes | Build p50 / p95 | Serialize p50 / p95 |
| ----- | ---------------: | --------------: | ------------------: |
| v1    |          194,087 |  5.461 / 50.389 |      2.315 / 14.648 |
| v2    |          214,740 |   3.499 / 7.197 |       1.523 / 3.546 |

Repeated HTTP reads, in milliseconds; representation sizes were identical:

| Major | Before full p50 / p95 | After full p50 / p95 | After conditional p50 / p95 |
| ----- | --------------------: | -------------------: | --------------------------: |
| v1    |        6.935 / 12.978 |        1.523 / 4.604 |               0.174 / 0.739 |
| v2    |        6.944 / 12.854 |        1.227 / 3.205 |               0.074 / 0.294 |

After #2081 expanded the v2 contract, a final repeat at **2026-12-01 00:33
Asia/Saigon** (2026-11-30 17:33 UTC) used source
`77a8b985b6d080b9ce330db4bea4db30119277b8` plus the #696 changes, with the same
environment and sampling method. Its larger v2 payload is a catalog change,
not a representation-cache change; use the paired measurements above for the
same-payload before/after comparison. All durations below are p50 / p95 milliseconds:

| Major | UTF-8 JSON bytes |         Build |     Serialize | Full HTTP read | Conditional HTTP read |
| ----- | ---------------: | ------------: | ------------: | -------------: | --------------------: |
| v1    |          194,087 | 2.773 / 5.579 | 1.355 / 2.448 |  1.061 / 1.823 |         0.133 / 0.443 |
| v2    |          230,480 | 3.984 / 5.684 | 1.699 / 2.509 |  1.141 / 1.818 |         0.046 / 0.170 |

A full response transfers the JSON bytes above, excluding headers. A conditional
response transfers zero content bytes. Tests count builds and serializations
under concurrent first reads and verify that warm reads do neither again;
unchanged and changed documents are also checked against their validators.

Reproduce from the repository root:

```powershell
bun run benchmark:openapi
```

The same harness can measure the starting controller: it reports no conditional
samples when no ETag is present. It asserts full content matches the catalog and
that every conditional sample is a bodyless `304`. The pre-change run used the
same sampling loops in a temporary harness. CPU scheduling and GC cause noise,
particularly in p95; do not extrapolate these figures to an authenticated
production workload. The older approximately 149 KB / 2.8 ms figures in #696 were
developer-machine observations from **2026-10-16**, not this baseline.
