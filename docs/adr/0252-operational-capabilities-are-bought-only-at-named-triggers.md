# ADR-0252: Operational capabilities are bought outside the core only at named triggers

- Status: Accepted by the AIHUB owner on 2026-12-12 — aggregate ceiling USD 100/month confirmed (see Confirmation).
- Date: 2026-12-12
- Related: [ADR-0012](0012-defer-distributed-tracing.md),
  [ADR-0190](0190-centralized-log-pipeline-with-loki-and-alloy.md),
  [ADR-0244](0244-sandbox-is-its-own-deployment-secret-realm.md),
  [ADR-0246](0246-aihub-runs-its-own-postgresql-with-owner-and-runtime-roles.md),
  [#281](https://github.com/AiHub-Ecosystem/aihub-be/issues/281),
  [#291](https://github.com/AiHub-Ecosystem/aihub-be/issues/291),
  [#298](https://github.com/AiHub-Ecosystem/aihub-be/issues/298),
  [#380](https://github.com/AiHub-Ecosystem/aihub-be/issues/380),
  [#412](https://github.com/AiHub-Ecosystem/aihub-be/issues/412),
  [#455](https://github.com/AiHub-Ecosystem/aihub-be/issues/455),
  [#465](https://github.com/AiHub-Ecosystem/aihub-be/issues/465),
  [#472](https://github.com/AiHub-Ecosystem/aihub-be/issues/472),
  [#475](https://github.com/AiHub-Ecosystem/aihub-be/issues/475),
  [#481](https://github.com/AiHub-Ecosystem/aihub-be/issues/481)

## Context

AIHUB's core — authentication, tenant isolation, metering, and the API
contract — stays in-house; spec 01 settled that, and no API or LLM gateway
product can carry the per-Organization logic. Everything around the core is
the open question this record settles once, so individual issues do not
re-argue it.

AIHUB is run by a 2–3 person team without dedicated operations, on one shared
production VPS plus a monitoring host (#362 keeps the register of shared
infrastructure and who must warn AIHUB before changing it). Several gaps from
the 2026-10-09 review have since closed with self-run or adopted choices:
off-host backups leave the VPS encrypted to Cloudflare R2 with a proven
restore (#281, deployed 2026-10-18); uptime probing and job heartbeats run
self-hosted on the monitoring host (#291, closed); the databases moved to
AIHUB's own `aihub-postgres` under ADR-0246 (#298, closed); metrics, logs, and
traces run self-hosted under ADR-0190 (#474, continuing under #237). What
remains genuinely open is error tracking beyond the sandbox pilot (#465),
alert catalog completion (#412), object backups (#386), secret-realm recovery
(#364, #414), edge abuse handling (#455, #464), and the first SLA customer
(#475) as a commercial trigger.

Each commodity service that fills one of those gaps is also a potential
sub-processor, and several sit near the request path where latency is decided
by geography (#472: a Redis 60 ms away broke the protection budget). Buying
versus running therefore needs one rule for cost, one for personal data, and
one for latency — not a fresh negotiation per issue.

## Decision

**Default: run it ourselves on the existing hosts. Buy only where the
classification below says adopt, and only when its trigger fires.** Adopting
at a trigger means amending this record (a successor ADR for that row) before
the service sees data, recording the purchase in the processor inventory, and
updating the served issue.

| Capability                                                      | Decision                                         | Reason / trigger                                                                                                                                                                                                                                                                                                                                           | Issues           |
| --------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| External uptime probe, cron heartbeat, dead man's switch (SaaS) | Defer; self-run adopted                          | Self-hosted black-box edge probe, authenticated sandbox mint, and host-job metrics already alert (#291 closed). Adopt an external vantage when the co-location blind spot is shown to matter (#1664), e.g. a monitoring-host loss that went undetected                                                                                                     | #291, #463, #412 |
| Off-host backup storage                                         | Adopt now (adopted)                              | Cloudflare R2 with client-side `age` encryption and lifecycle retention; the service sees only ciphertext (#281 closed, deployed 2026-10-18)                                                                                                                                                                                                               | #281, #454       |
| Error tracking                                                  | Adopt now (sandbox pilot); production at trigger | Hosted Sentry Developer (EU) runs the #465 sandbox pilot behind the allowlist scrub, 30-day error retention, production DSN unset. Production destination (hosted Team vs self-hosted GlitchTip) is chosen at the pilot review triggers: quota over 50% of plan in a month, a second regular viewer is needed, or the production rollout decision is taken | #465             |
| Customer status page                                            | Adopt at trigger                                 | First SLA customer (#475), or a signed enterprise contract requiring public incident communication; the incident process itself already exists (#293 closed)                                                                                                                                                                                               | #293             |
| Managed PostgreSQL in the application's region                  | Adopt at trigger                                 | First SLA customer (#475) needing PITR/HA, or a demonstrated availability or operability failure of the self-run `aihub-postgres` (ADR-0246) that lesser fixes did not close                                                                                                                                                                               | #298, #281, #480 |
| CDN or WAF in front of the edge                                 | Decline now; adopt at trigger                    | No adopted edge product while host nginx and firewall work (#455, #464) is the current line. Adopt when a documented flood reaches the application despite those controls. Any adoption must record that TLS termination exposes credential headers to the provider and must satisfy the latency rule below                                                | #455, #464       |
| Hosted metrics, logs, and traces                                | Decline now; self-run adopted                    | Prometheus/Loki/Tempo on the monitoring host under ADR-0190, with its accepted history-loss risk. Revisit if a clean-host recovery drill (#1907) fails materially or the operating burden becomes the bottleneck                                                                                                                                           | #237, #474, #456 |
| External object storage as primary store                        | Decline now                                      | SeaweedFS on the shared host with per-deployment buckets (#350) remains primary. External storage is adopted first for object _backups_ under #386, client-side encrypted; primary migration only after a VPS-loss or operability incident proves the current store cannot meet the recovery requirement                                                   | #350, #386, #206 |
| Secret manager independent of the shared Vault                  | Adopt at trigger                                 | Per-tier Vault realms (ADR-0244) are the current line. Adopt when the shared Vault is lost or sealed without recovery (#364), the hosting relationship changes, or a customer contract requires an independent manager                                                                                                                                     | #364, #414       |
| Remote managed Redis                                            | Decline                                          | Latency: Redis must sit beside the application (#472). Revisit only inside an adopted multi-host topology with a measured round-trip budget recorded by amendment                                                                                                                                                                                          | #472             |
| API or LLM gateway product                                      | Decline                                          | Spec 01: the core's per-Organization logic is the product; a gateway product cannot carry it                                                                                                                                                                                                                                                               | —                |
| Kubernetes                                                      | Decline                                          | One production VPS is the proven topology. Revisit only after a multi-host topology is adopted for a measured reason (e.g. the managed-PostgreSQL trigger plus demonstrated one-host saturation)                                                                                                                                                           | —                |
| Managed queues or feature-flag services                         | Decline                                          | BullMQ runs self-hosted and the operator suspension switch shipped in-house (#399 closed). Revisit only on a measured operability gap in either                                                                                                                                                                                                            | #399, #401       |
| Second email provider                                           | Decline                                          | One provider plus the durable outbox queue is the accepted degraded mode (#410): an outage delays mail instead of losing it                                                                                                                                                                                                                                | #410             |
| Redlock (including NestJS wrappers)                             | Decline now                                      | No fencing token is enforced by the protected resources, so a paused lease holder can still act after expiry; the topology also lacks independent Redis nodes for quorum. Reconsider only for a named cross-process lease PostgreSQL cannot serve, with stale-holder fencing and an independent-node topology                                              | #886, #951       |

**Budget.** Recurring external operational services under this record are
capped at **USD 100 per month in aggregate**, one-time costs excluded.
Current committed spend is USD 0 for error tracking (Developer plan) plus
usage-based R2 backup storage. Exceeding the ceiling requires the AIHUB
owner's approval recorded in this record's Confirmation (or its successor)
before purchase; the approver is the AIHUB maintainer/owner, and any
delegation is recorded here rather than assumed.

**Personal data.** Any service that can see personal data must, before the
first datum flows:

- be added to the processor table in
  [personal-data-inventory.md](../privacy/personal-data-inventory.md)
  (data received, hosting country/region, recipient-side retention), with
  unknowns marked unknown rather than assumed;
- be cleared for production personal data under #380 and #466 (role, legal
  basis, cross-border transfer); the inventory is an engineering record, not
  legal advice;
- be configured to see none or the minimum: client-side encryption where the
  service only stores (backups), allowlist scrubbing where it only observes
  (error tracking), and no third-party TLS termination by default.

**Latency.** Anything on the request path runs in the application's region —
the same host or region as the tier it serves (#472). Off-path services
(backups, error ingest, probes) may run remotely only when they are
asynchronous and bounded: failures, queues, and shutdown flushes must never
block or slow a request beyond the budgets the application already declares.

## Consequences

The self-run stack's operating burden is accepted consciously and converts to
a purchase only on evidence: an SLA signature, a drill failure, a quota
ceiling, or an incident the current line demonstrably cannot catch. The
error-tracking pilot/production split is explicit — #465 stays open until the
production destination is chosen under its trigger and alerting is wired into
#412 — and the budget ceiling forces prioritization when several triggers
fire at once (for example a status page against a Sentry Team upgrade).

Accepted risks until their triggers fire: the monitoring host is co-located
with what it monitors; Loki history dies with that host (ADR-0190); objects
have no off-host backup yet (#386); runtime secrets depend on the shared
Vault's recovery (#364). The shared-infrastructure register (#362) remains
the contact and change-notice record these decisions rely on.

## Confirmation

Operating evidence behind the classifications above, checked 2026-12-12:

- #281 closed and deployed: hourly `age`-encrypted dumps to Cloudflare R2
  with proven restore (commits `07bcfdc5`, `2c312add`, `c3aaa163`).
- #291 closed: self-hosted edge probe, authenticated sandbox mint probe, and
  host-job alerting all met the issue's criteria.
- #298 closed: Production and Sandbox moved to the self-run
  `aihub-postgres` under ADR-0246 (commits `dd25ba8fd`, `3acb4e2c5`,
  `ece39c78e`, `e4550d971`), reported healthy after cutover.
- #465 sandbox pilot: capture code and specs on `main` (`9c23c5e8c`),
  sandbox-only DSN wiring resolved in compose config to the two Sandbox
  services and to no Production service (`0012db4f8`), DSN provisioned on the
  host sandbox env, active sandbox slot healthy with the DSN present, and a
  synthetic envelope visible as issue `AIHUB-BE-SANDBOX-1`. Processor row
  recorded in [personal-data-inventory.md](../privacy/personal-data-inventory.md)
  (`d69eb2a14`). Sentry Developer error retention of 30 days verified in the
  Sentry retention docs on 2026-12-12.

Owner confirmation: on 2026-12-12 the AIHUB owner confirmed the USD
100/month aggregate ceiling and the approver designation (AIHUB
owner/maintainer; spend above the ceiling requires approval recorded here or
in a successor record before purchase). This record is Accepted from that
confirmation; the rows already operating (R2 backups, the error-tracking
pilot, and the self-run stack) remain authorized within the ceiling.
